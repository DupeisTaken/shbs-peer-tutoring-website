import { afterAll, beforeEach, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
vi.mock("~/server/auth", () => ({ auth: async () => null }));
import { db } from "~/server/db";
import { createCaller } from "~/server/api/root";
import { currentPolicy } from "~/server/policy-acceptance";
import {
  approveQualification,
  assertQualifiedByName,
  eligibleSubjectIds,
} from "~/server/qualifications";
import { changeSchoolDeparture } from "~/server/school-departure";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { reconcileApplication } from "~/server/tutors/application-status";
import { qualificationSnapshot } from "~/lib/qualification-applications";
import { resetTestDatabase } from "~/test/db-reset";

// Session claims are deliberately stale: procedures must use the database role/link, not the cookie.
const caller = (id = "applicant") =>
  createCaller({
    db,
    headers: new Headers(),
    session: {
      user: { id, name: "Synthetic account", email: `${id}@example.test` },
      role: "HEAD" as Session["role"],
      tutorId: "forged-link",
      expires: "2099-01-01",
    },
  });
const request = (subjectId = "history-ap", id = "applicant") =>
  caller(id).qualificationApplication.submit({
    subjectId,
    reason: "Synthetic qualification evidence",
  });
async function decide(id: string, accept = true, reviewer = "admin") {
  const app = await db.tutorApplication.findUniqueOrThrow({ where: { id }, include: { interviewers: true } });
  return caller(reviewer).qualificationApplication.decide({
    id,
    accept,
    comment: "Reviewed synthetic evidence",
    expectedUpdatedAt: app.updatedAt,
    ...(accept && app.interviewers.length ? { completion: {
      completedAt: app.interviewCompletedAt ?? new Date("2026-09-15T04:00:00Z"),
      durationMin: app.interviewDurationMin ?? 30,
      attendedTutorIds: app.interviewers.filter((person) => !app.interviewCompletedAt || person.attended).map((person) => person.tutorId),
    } } : {}),
  });
}
async function panel(id: string, chair = "admin-tutor") {
  const app = await db.tutorApplication.findUniqueOrThrow({ where: { id } });
  return caller("admin").admin.assignInterviewers({
    applicationId: id,
    tutorIds: [chair, "panel-a-tutor", "panel-b-tutor"],
    headTutorId: chair,
    expectedUpdatedAt: app.updatedAt,
  });
}

beforeEach(async () => {
  assertIsolatedTestDatabase(process.env.DATABASE_URL);
  if (new URL(process.env.DATABASE_URL!).pathname !== "/shbs_shipping_test")
    throw new Error("Use the serial shbs_shipping_test database");
  await resetTestDatabase(db);
  await db.term.create({ data: { name: "Test Q1", schoolYear: "26-27", quarter: "Q1", active: true } });
  for (const [id, role] of [
    ["applicant", "TUTOR"],
    ["other", "TUTOR"],
    ["admin", "ADMIN"],
    ["head", "HEAD"],
    ["coordinator", "COORDINATOR"],
    ["panel-a", "TUTOR"],
    ["panel-b", "TUTOR"],
  ] as const) {
    await db.tutor.create({
      data: {
        id: `${id}-tutor`,
        englishName: `Synthetic ${id}`,
        email: `${id}@example.test`,
        status: "ACTIVE",
      },
    });
    await db.user.create({
      data: {
        id,
        role,
        username: id,
        email: `${id}@example.test`,
        tutorId: `${id}-tutor`,
        emailVerifiedAt: new Date(),
      },
    });
  }
  await db.policyDocument.create({
    data: {
      slug: "tutor-policy",
      locale: "en",
      title: "Synthetic tutor policy",
      body: "Synthetic tutor policy body",
      version: "1",
    },
  });
  const tutorPolicy = await currentPolicy(db, "tutor-policy");
  await db.policyAcceptance.createMany({
    data: [
      "applicant",
      "other",
      "admin",
      "head",
      "coordinator",
      "panel-a",
      "panel-b",
    ].map((userId) => ({
      userId,
      slug: "tutor-policy",
      revision: tutorPolicy.revision,
      snapshot: tutorPolicy.documents,
      signature: `Synthetic ${userId}`,
    })),
  });
  await db.courseGroup.createMany({
    data: [
      { id: "history", name: "History", rank: 0 },
      { id: "science", name: "Science", rank: 1 },
    ],
  });
  await db.subjectLevel.createMany({
    data: [
      { id: "standard", name: "Standard", prefix: "", rank: 0 },
      { id: "honors", name: "Honors", prefix: "Honors", rank: 1 },
      { id: "ap", name: "AP", prefix: "AP", rank: 2 },
    ],
  });
  await db.subject.createMany({
    data: [
      ...["standard", "honors", "ap"].map((levelId) => ({
        id: `history-${levelId}`,
        name: `History ${levelId}`,
        baseName: "History",
        groupId: "history",
        levelId,
      })),
      {
        id: "science-standard",
        name: "Science",
        baseName: "Science",
        groupId: "science",
        levelId: "standard",
      },
    ],
  });
  await db.$transaction(async (tx) => {
    await approveQualification(
      tx,
      "applicant-tutor",
      "science-standard",
      "head",
    );
    await approveQualification(tx, "panel-a-tutor", "history-ap", "head");
  });
});
afterAll(() => db.$disconnect());

it("records a self-owned new subject request without granting eligibility or exposing other tutors' history", async () => {
  const { id } = await request();
  expect(
    await db.tutorApplication.findUniqueOrThrow({ where: { id } }),
  ).toMatchObject({
    type: "ADDITIONAL_SUBJECT",
    requestedTutorId: "applicant-tutor",
    requestedSubjectId: "history-ap",
    status: "PENDING",
    promotedTutorId: null,
  });
  expect(await eligibleSubjectIds(db, "applicant-tutor")).toEqual([
    "science-standard",
  ]);
  expect(
    (await caller().qualificationApplication.mine()).requests.map(
      (row) => row.id,
    ),
  ).toEqual([id]);
  expect(
    (await caller("other").qualificationApplication.mine()).requests,
  ).toEqual([]);
  await expect(
    caller().qualificationApplication.submit({
      subjectId: "history-ap",
      reason: "Evidence",
      tutorId: "other-tutor",
    } as never),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

it.each(["admin", "head"])(
  "lets %s approve directly with interviews enabled while preserving roles and prior grants",
  async (reviewer) => {
    const userBefore = await db.user.findUniqueOrThrow({
      where: { id: "applicant" },
    });
    const original = await db.tutorQualification.findUniqueOrThrow({
      where: {
        tutorId_subjectId: {
          tutorId: "applicant-tutor",
          subjectId: "science-standard",
        },
      },
    });
    const { id } = await request();
    await decide(id, true, reviewer);
    const app = await db.tutorApplication.findUniqueOrThrow({ where: { id } });
    expect(app).toMatchObject({
      status: "ACCEPTED",
      qualificationDecidedById: reviewer,
      promotedTutorId: null,
    });
    expect(
      qualificationSnapshot(app.qualificationSnapshot)
        .map((subject) => subject.id)
        .sort(),
    ).toEqual(["history-ap", "history-honors", "history-standard"]);
    expect((await eligibleSubjectIds(db, "applicant-tutor")).sort()).toEqual([
      "history-ap",
      "history-honors",
      "history-standard",
      "science-standard",
    ]);
    expect(
      await db.user.findUniqueOrThrow({ where: { id: "applicant" } }),
    ).toEqual(userBefore);
    expect(
      await db.tutorQualification.findUniqueOrThrow({
        where: {
          tutorId_subjectId: {
            tutorId: "applicant-tutor",
            subjectId: "science-standard",
          },
        },
      }),
    ).toEqual(original);
    expect(await db.registrationCode.count()).toBe(0);
    expect(await db.approvalRequest.count()).toBe(0);
    expect(
      await db.tutorSubjectWillingness.count({
        where: { tutorId: "applicant-tutor" },
      }),
    ).toBe(0);
    expect(
      await db.notification.count({
        where: {
          userId: "applicant",
          link: "/dashboard#qualification-requests",
        },
      }),
    ).toBe(1);
  },
);

it("classifies higher-level requests, snapshots missing intermediate offerings and survives later reordering", async () => {
  await db.$transaction((tx) =>
    approveQualification(tx, "applicant-tutor", "history-standard", "head"),
  );
  await db.subject.update({
    where: { id: "history-honors" },
    data: { active: false },
  });
  const { id } = await request();
  expect(
    (await db.tutorApplication.findUniqueOrThrow({ where: { id } })).type,
  ).toBe("HIGHER_LEVEL");
  await decide(id);
  const snapshot = (
    await db.tutorApplication.findUniqueOrThrow({ where: { id } })
  ).qualificationSnapshot;
  await db.subjectLevel.update({ where: { id: "ap" }, data: { rank: -1 } });
  await db.subject.update({
    where: { id: "history-honors" },
    data: { active: true },
  });
  expect((await eligibleSubjectIds(db, "applicant-tutor")).sort()).toEqual([
    "history-ap",
    "history-standard",
    "science-standard",
  ]);
  expect(
    (await caller().qualificationApplication.mine()).requests[0]
      ?.qualificationSnapshot,
  ).toEqual(snapshot);
});

it("takes inheritance at decision time and not submission time", async () => {
  const { id } = await request();
  await db.subjectLevel.update({ where: { id: "honors" }, data: { rank: 10 } });
  await decide(id);
  expect((await eligibleSubjectIds(db, "applicant-tutor")).sort()).toEqual([
    "history-ap",
    "history-standard",
    "science-standard",
  ]);
});

// The entry dialog calls this same route for both request types, regardless of
// interview availability. A direct decision closes queue work without inventing
// interview service or removing the approved qualification's immutable history.
it.each(
  [false, true].flatMap((higher) =>
    [false, true].flatMap((interviews) =>
      ["admin", "head"].map((reviewer) => ({ higher, interviews, reviewer })),
    ),
  ),
)(
  "requires a note and closes only open interview work after direct approval ($higher/$interviews/$reviewer)",
  async ({ higher, interviews, reviewer }) => {
    await db.programFeature.create({
      data: { key: "INTERVIEWS", enabled: interviews },
    });
    if (higher)
      await db.$transaction((tx) =>
        approveQualification(tx, "applicant-tutor", "history-standard", "head"),
      );
    await db.tutorSubjectWillingness.create({
      data: {
        tutorId: "applicant-tutor",
        subjectId: "history-ap",
        willing: false,
      },
    });
    const { id } = await request();
    const app = await db.tutorApplication.findUniqueOrThrow({ where: { id } });
    expect(app.type).toBe(higher ? "HIGHER_LEVEL" : "ADDITIONAL_SUBJECT");
    const queue = caller(reviewer).interviewManagement;
    expect(
      (await queue.options({ applicationId: id, completion: "OPEN" }))
        .applications,
    ).toMatchObject({ total: 1, rows: [{ id, status: "PENDING" }] });
    const input = {
      id,
      accept: true,
      expectedUpdatedAt: app.updatedAt,
      comment: " \n ",
    };
    await expect(
      caller(reviewer).qualificationApplication.decide(input),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(
      (await db.tutorApplication.findUniqueOrThrow({ where: { id } })).status,
    ).toBe("PENDING");
    expect(
      await db.auditLog.count({
        where: { operation: "qualificationApplication.decide", kind: { not: "ATTEMPT" } },
      }),
    ).toBe(0);
    expect(await db.auditLog.findFirst({ where: { operation: "qualificationApplication.decide", kind: "ATTEMPT" } })).toMatchObject({
      details: { actorRole: reviewer.toUpperCase(), outcome: "FAILED", applied: false },
    });
    await caller(reviewer).qualificationApplication.decide({
      ...input,
      comment: " Reviewed evidence ",
    });
    const approved = await db.tutorApplication.findUniqueOrThrow({ where: { id } });
    expect(approved).toMatchObject({
      status: "ACCEPTED",
      decisionComment: "Reviewed evidence",
      qualificationDecidedById: reviewer,
      decidedByTutorId: null,
      interviewAt: null,
      interviewCompletedAt: null,
      interviewDurationMin: null,
    });
    expect(approved.decidedAt).not.toBeNull();
    for (const status of ["", "ACCEPTED"] as const)
      expect(
        (await queue.options({ applicationId: id, completion: "OPEN", status }))
          .applications,
      ).toMatchObject({ total: 0, rows: [] });
    expect(
      (await queue.options({ applicationId: id, completion: "COMPLETED" }))
        .applications,
    ).toMatchObject({ total: 0, rows: [] });
    expect(
      (await queue.options({ applicationId: id, completion: "ALL", status: "ACCEPTED" }))
        .applications,
    ).toMatchObject({ total: 1, rows: [{ id, status: "ACCEPTED", interviewCompletedAt: null }] });
    expect(
      (await caller().qualificationApplication.mine()).requests,
    ).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id,
        status: "ACCEPTED",
        decisionComment: "Reviewed evidence",
        qualificationSnapshot: approved.qualificationSnapshot,
      }),
    ]));
    expect(
      qualificationSnapshot(approved.qualificationSnapshot).map((subject) => subject.id).sort(),
    ).toEqual(["history-ap", "history-honors", "history-standard"]);
    expect(await db.interviewAssignment.count({ where: { applicationId: id } })).toBe(0);
    expect(await db.interviewVote.count({ where: { applicationId: id } })).toBe(0);
    expect(await db.serviceHourAdjustment.count()).toBe(0);
    expect(
      (await eligibleSubjectIds(db, "applicant-tutor")).includes("history-ap"),
    ).toBe(true);
    expect(
      await db.tutorSubjectWillingness.findFirst({
        where: { tutorId: "applicant-tutor", subjectId: "history-ap" },
      }),
    ).toMatchObject({ willing: false });
    expect(
      await db.notification.count({
        where: {
          userId: "applicant",
          link: "/dashboard#qualification-requests",
        },
      }),
    ).toBe(1);
    expect(
      await db.auditLog.count({
        where: {
          operation: "qualificationApplication.decide",
          userId: reviewer,
          kind: { not: "ATTEMPT" },
        },
      }),
    ).toBe(1);
    await expect(
      caller(reviewer).qualificationApplication.decide({
        ...input,
        comment: "Duplicate decision",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  },
);

it.each(
  [false, true].flatMap((higher) =>
    [false, true].flatMap((interviews) =>
      ["admin", "head"].map((reviewer) => ({ higher, interviews, reviewer })),
    ),
  ),
)(
  "refuses direct rejection without side effects ($higher/$interviews/$reviewer)",
  async ({ higher, interviews, reviewer }) => {
    await db.programFeature.create({
      data: { key: "INTERVIEWS", enabled: interviews },
    });
    if (higher)
      await db.$transaction((tx) =>
        approveQualification(tx, "applicant-tutor", "history-standard", "head"),
      );
    const { id } = await request();
    const before = await db.tutorApplication.findUniqueOrThrow({
      where: { id },
    });
    const grants = await eligibleSubjectIds(db, "applicant-tutor");
    const notifications = await db.notification.count();
    expect(before.type).toBe(higher ? "HIGHER_LEVEL" : "ADDITIONAL_SUBJECT");
    await expect(decide(id, false, reviewer)).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message:
        "An interview is required before rejecting a qualification request.",
    });
    // Failed decisions preserve the request's version, evidence and prior grants.
    expect(
      await db.tutorApplication.findUniqueOrThrow({ where: { id } }),
    ).toEqual(before);
    expect(await eligibleSubjectIds(db, "applicant-tutor")).toEqual(grants);
    expect(await db.notification.count()).toBe(notifications);
    expect(
      await db.auditLog.count({
        where: { operation: "qualificationApplication.decide", kind: { not: "ATTEMPT" } },
      }),
    ).toBe(0);
    expect(await db.auditLog.findFirst({ where: { operation: "qualificationApplication.decide", kind: "ATTEMPT" } })).toMatchObject({
      details: { outcome: "FAILED", applied: false },
    });
  },
);

it.each([true, false])(
  "cannot bypass an assigned panel when interviews are disabled (accept=%s)",
  async (accept) => {
    const { id } = await request();
    await panel(id);
    await db.programFeature.create({
      data: { key: "INTERVIEWS", enabled: false },
    });
    await expect(decide(id, accept, "admin")).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(
      (await db.tutorApplication.findUniqueOrThrow({ where: { id } })).status,
    ).toBe("INTERVIEW");
    expect(
      await db.interviewAssignment.count({ where: { applicationId: id } }),
    ).toBe(3);
    expect(
      (await eligibleSubjectIds(db, "applicant-tutor")).includes("history-ap"),
    ).toBe(false);
  },
);

it.each(["TUTOR", "VIEWER", "COORDINATOR"] as const)(
  "refuses direct qualification decisions for a current %s despite forged Head session claims",
  async (role) => {
    const { id } = await request();
    await db.user.update({
      where: { id: "other" },
      data: {
        role,
        ...(role === "VIEWER" ? { tutorAccessRevoked: true } : {}),
      },
    });
    await expect(decide(id, true, "other")).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(
      (await db.tutorApplication.findUniqueOrThrow({ where: { id } })).status,
    ).toBe("PENDING");
    expect(
      await db.auditLog.count({
        where: { operation: "qualificationApplication.decide", kind: { not: "ATTEMPT" } },
      }),
    ).toBe(0);
    expect(await db.auditLog.findFirst({ where: { operation: "qualificationApplication.decide", kind: "ATTEMPT" } })).toMatchObject({
      details: { actorRole: role, outcome: "DENIED", applied: false },
    });
  },
);

it("serializes duplicate submissions and refuses already approved or inactive subjects", async () => {
  const attempts = await Promise.allSettled([request(), request()]);
  expect(
    attempts.filter((result) => result.status === "fulfilled"),
  ).toHaveLength(1);
  expect(await db.tutorApplication.count()).toBe(1);
  await expect(request("science-standard")).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
  await db.subjectLevel.update({
    where: { id: "honors" },
    data: { active: false },
  });
  await expect(request("history-honors")).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
});

it("rejects Coordinator decisions and legacy entry points before queuing any proposal", async () => {
  const { id } = await request();
  const app = await db.tutorApplication.findUniqueOrThrow({ where: { id } });
  await expect(decide(id, true, "coordinator")).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  await expect(
    caller("coordinator").admin.assignInterviewers({
      applicationId: id,
      tutorIds: ["coordinator-tutor", "panel-a-tutor", "panel-b-tutor"],
      headTutorId: "coordinator-tutor",
      expectedUpdatedAt: app.updatedAt,
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  for (const reviewer of ["coordinator", "admin", "head"]) {
    await expect(
      caller(reviewer).admin.setApplicationStatus({
        id,
        status: "ACCEPTED",
        expectedUpdatedAt: app.updatedAt,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      caller(reviewer).admin.deleteApplication({ id }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      caller(reviewer).tutor.decideInterview({
        applicationId: id,
        accept: true,
        comment: "Legacy bypass",
        expectedUpdatedAt: app.updatedAt,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  }
  expect(await db.approvalRequest.count()).toBe(0);
  expect(
    (await db.tutorApplication.findUniqueOrThrow({ where: { id } })).status,
  ).toBe("PENDING");
});

it.each(
  [false, true].flatMap((higher) =>
    [false, true].map((accept) => ({ higher, accept })),
  ),
)(
  "retains qualification interview evidence with an Admin chair and Head panelist (higher=$higher, accept=$accept)",
  async ({ higher, accept }) => {
    if (higher)
      await db.$transaction((tx) =>
        approveQualification(tx, "applicant-tutor", "history-standard", "head"),
      );
    const { id } = await request();
    await expect(panel(id, "coordinator-tutor")).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    const application = await db.tutorApplication.findUniqueOrThrow({
      where: { id },
    });
    await caller("admin").admin.assignInterviewers({
      applicationId: id,
      tutorIds: ["admin-tutor", "head-tutor", "panel-a-tutor"],
      headTutorId: "admin-tutor",
      expectedUpdatedAt: application.updatedAt,
    });
    expect(await caller("panel-a").tutor.myInterviews()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id,
          type: higher ? "HIGHER_LEVEL" : "ADDITIONAL_SUBJECT",
          qualificationReason: "Synthetic qualification evidence",
        }),
      ]),
    );
    await expect(decide(id, accept)).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    for (const voter of ["admin", "head", "panel-a"])
      await caller(voter).tutor.castInterviewVote({
        applicationId: id,
        accept,
        comment: "Synthetic panel vote",
      });
    await expect(decide(id, !accept)).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(decide(id, accept, "head")).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await decide(id, accept);
    const service = await db.serviceHourAdjustment.findMany({ orderBy: { id: "asc" } });
    expect(service).toHaveLength(accept ? 3 : 0);
    if (accept) {
      expect(service.every((row) => row.amount === 0.5 && row.schoolYear === "26-27" && row.quarter === "Q1")).toBe(true);
      const notices = await db.notification.findMany({ where: { event: "interview_approved" }, orderBy: { userId: "asc" } });
      expect(notices.map((row) => row.userId)).toEqual(["admin", "head"]);
      expect(notices.every((row) => row.inAppOnly)).toBe(true);
      await decide(id, accept);
      expect(await db.serviceHourAdjustment.findMany({ orderBy: { id: "asc" } })).toEqual(service);
      expect(await db.notification.findMany({ where: { event: "interview_approved" }, orderBy: { userId: "asc" } })).toEqual(notices);
    }
    expect(await db.registrationCode.count()).toBe(0);
    expect(
      await db.interviewAssignment.count({ where: { applicationId: id } }),
    ).toBe(3);
    expect(await db.interviewVote.count({ where: { applicationId: id } })).toBe(
      3,
    );
    expect(
      (await db.tutorApplication.findUniqueOrThrow({ where: { id } })).status,
    ).toBe(accept ? "ACCEPTED" : "REJECTED");
    expect(
      (await eligibleSubjectIds(db, "applicant-tutor")).includes("history-ap"),
    ).toBe(accept);
    await expect(panel(id)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(decide(id, !accept)).rejects.toMatchObject({
      code: "CONFLICT",
    });
  },
);

it("preserves old qualifications after rejection, permits resubmission, and never archives the existing tutor", async () => {
  const first = await request();
  await panel(first.id);
  for (const voter of ["admin", "panel-a", "panel-b"])
    await caller(voter).tutor.castInterviewVote({
      applicationId: first.id,
      accept: false,
      comment: "Interview evidence reviewed",
    });
  await decide(first.id, false);
  await reconcileApplication(db, first.id);
  expect(await eligibleSubjectIds(db, "applicant-tutor")).toEqual([
    "science-standard",
  ]);
  expect(
    (await db.tutor.findUniqueOrThrow({ where: { id: "applicant-tutor" } }))
      .status,
  ).toBe("ACTIVE");
  expect((await request()).id).not.toBe(first.id);
  expect(
    (await caller().qualificationApplication.mine()).requests,
  ).toHaveLength(2);
});

it("blocks revoked and inactive tutor submissions, self-review and stale decisions", async () => {
  await db.user.update({
    where: { id: "applicant" },
    data: { tutorAccessRevoked: true },
  });
  await expect(request()).rejects.toMatchObject({ code: "FORBIDDEN" });
  await db.user.update({
    where: { id: "applicant" },
    data: { tutorAccessRevoked: false },
  });
  await db.tutor.update({
    where: { id: "applicant-tutor" },
    data: { status: "OPTED_OUT" },
  });
  await expect(request()).rejects.toMatchObject({ code: "FORBIDDEN" });
  await db.tutor.update({
    where: { id: "applicant-tutor" },
    data: { status: "ACTIVE" },
  });
  const { id } = await request("history-ap", "admin");
  await expect(decide(id, true, "admin")).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  await db.user.update({
    where: { id: "admin" },
    data: { tutorAccessRevoked: true },
  });
  await expect(decide(id, true, "admin")).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  await expect(
    caller("head").qualificationApplication.decide({
      id,
      accept: true,
      comment: "Old form",
      expectedUpdatedAt: new Date(0),
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
});

it("keeps direct review available without interviews but rolls back approval of removed offerings", async () => {
  await db.programFeature.create({
    data: { key: "INTERVIEWS", enabled: false },
  });
  const first = await request();
  await decide(first.id);
  const second = await request("history-ap", "other");
  await db.subjectLevel.update({
    where: { id: "ap" },
    data: { active: false },
  });
  await expect(decide(second.id)).rejects.toMatchObject({
    code: "PRECONDITION_FAILED",
  });
  await db.subjectLevel.update({ where: { id: "ap" }, data: { active: true } });
  await db.subject.update({
    where: { id: "history-ap" },
    data: { active: false },
  });
  await expect(decide(second.id)).rejects.toMatchObject({
    code: "PRECONDITION_FAILED",
  });
  expect(
    (await db.tutorApplication.findUniqueOrThrow({ where: { id: second.id } }))
      .status,
  ).toBe("PENDING");
  expect(await eligibleSubjectIds(db, "other-tutor")).toEqual([]);
});

async function recall(id: string, actor = "applicant") {
  const app = await db.tutorApplication.findUniqueOrThrow({ where: { id } });
  return caller(actor).qualificationApplication.recall({
    id,
    expectedUpdatedAt: app.updatedAt,
  });
}

it.each([false, true])(
  "recalls an owned request with interview=%s, retains evidence and permits resubmission",
  async (interview) => {
    if (interview)
      await db.$transaction((tx) =>
        approveQualification(tx, "applicant-tutor", "history-standard", "head"),
      );
    const { id } = await request();
    if (interview) {
      await panel(id);
      await caller("panel-a").tutor.castInterviewVote({
        applicationId: id,
        accept: true,
      });
    }
    const grants = await eligibleSubjectIds(db, "applicant-tutor");
    await recall(id);
    const app = await db.tutorApplication.findUniqueOrThrow({ where: { id } });
    expect(app).toMatchObject({
      status: "RECALLED",
      recalledById: "applicant",
      decidedAt: null,
      qualificationDecidedById: null,
      qualificationReason: "Synthetic qualification evidence",
    });
    expect(app.recalledAt).toBeInstanceOf(Date);
    expect(app.type).toBe(interview ? "HIGHER_LEVEL" : "ADDITIONAL_SUBJECT");
    expect(await eligibleSubjectIds(db, "applicant-tutor")).toEqual(grants);
    expect(await db.tutorSubjectWillingness.count()).toBe(0);
    expect(
      await db.auditLog.count({
        where: {
          entityId: id,
          userId: "applicant",
          action: "Recalled subject qualification request",
        },
      }),
    ).toBe(1);
    expect(
      (await caller().qualificationApplication.mine()).options.some(
        (s) => s.id === "history-ap",
      ),
    ).toBe(true);
    await expect(decide(id)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(panel(id)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(recall(id)).rejects.toMatchObject({ code: "CONFLICT" });
    // The database protects history even if a future route bypasses the recall procedure.
    await expect(
      db.tutorApplication.update({
        where: { id },
        data: { status: "PENDING", recalledAt: null, recalledById: null },
      }),
    ).rejects.toThrow();
    await expect(
      db.tutorApplication.delete({ where: { id } }),
    ).rejects.toThrow();
    if (interview) {
      expect(
        await db.interviewAssignment.count({ where: { applicationId: id } }),
      ).toBe(3);
      expect(
        await db.interviewVote.count({ where: { applicationId: id } }),
      ).toBe(1);
      await expect(
        caller("panel-a").tutor.castInterviewVote({
          applicationId: id,
          accept: false,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(
        caller("admin").tutor.setInterviewTime({
          applicationId: id,
          interviewAt: new Date(),
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(
        (
          await caller("admin").interviewManagement.options({
            completion: "OPEN",
          })
        ).applications.rows.map((a) => a.id),
      ).not.toContain(id);
      expect(
        (
          await caller("admin").interviewManagement.options({
            completion: "ALL",
          })
        ).applications.rows.map((a) => a.id),
      ).toContain(id);
    }
    expect((await request()).id).not.toBe(id);
    expect(
      (await caller().qualificationApplication.mine()).requests,
    ).toHaveLength(2);
  },
);

it("refuses other applicants, initial applications, missing IDs, stale forms and inactive/revoked accounts", async () => {
  const { id } = await request();
  await expect(recall(id, "other")).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await expect(
    caller().qualificationApplication.recall({
      id: "missing",
      expectedUpdatedAt: new Date(),
    }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(
    caller().qualificationApplication.recall({
      id,
      expectedUpdatedAt: new Date(0),
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  const initial = await db.tutorApplication.create({
    data: { name: "Initial", email: "initial@example.test" },
  });
  await expect(recall(initial.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(
    db.tutorApplication.update({
      where: { id: initial.id },
      data: {
        status: "RECALLED",
        recalledAt: new Date(),
        recalledById: "applicant",
      },
    }),
  ).rejects.toThrow();
  await expect(
    db.tutorApplication.update({ where: { id }, data: { status: "RECALLED" } }),
  ).rejects.toThrow();
  await db.tutor.update({
    where: { id: "applicant-tutor" },
    data: { status: "OPTED_OUT" },
  });
  await expect(recall(id)).rejects.toMatchObject({ code: "FORBIDDEN" });
  await db.tutor.update({
    where: { id: "applicant-tutor" },
    data: { status: "ACTIVE" },
  });
  await db.user.update({
    where: { id: "applicant" },
    data: { tutorAccessRevoked: true },
  });
  await expect(recall(id)).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(
    (await db.tutorApplication.findUniqueOrThrow({ where: { id } })).status,
  ).toBe("PENDING");
});

it.each([true, false])(
  "cannot recall a completed decision (accepted=%s)",
  async (accept) => {
    const { id } = await request();
    if (!accept) {
      await panel(id);
      for (const voter of ["admin", "panel-a", "panel-b"])
        await caller(voter).tutor.castInterviewVote({
          applicationId: id,
          accept: false,
          comment: "Interview evidence reviewed",
        });
    }
    await decide(id, accept);
    await expect(recall(id)).rejects.toMatchObject({ code: "CONFLICT" });
  },
);

it("serializes recall against approval so only one terminal outcome wins", async () => {
  const { id } = await request();
  const app = await db.tutorApplication.findUniqueOrThrow({ where: { id } });
  const attempts = await Promise.allSettled([
    caller().qualificationApplication.recall({
      id,
      expectedUpdatedAt: app.updatedAt,
    }),
    caller("admin").qualificationApplication.decide({
      id,
      accept: true,
      comment: "Concurrent decision",
      expectedUpdatedAt: app.updatedAt,
    }),
  ]);
  expect(
    attempts.filter((result) => result.status === "fulfilled"),
  ).toHaveLength(1);
  const after = await db.tutorApplication.findUniqueOrThrow({ where: { id } });
  expect(["RECALLED", "ACCEPTED"]).toContain(after.status);
  expect(
    (await eligibleSubjectIds(db, "applicant-tutor")).includes("history-ap"),
  ).toBe(after.status === "ACCEPTED");
});

it.each([
  ["suspended", async () => db.user.update({ where: { id: "applicant" }, data: { suspendedAt: new Date() } })],
  ["revoked", async () => db.user.update({ where: { id: "applicant" }, data: { tutorAccessRevoked: true } })],
  ["inactive (OPTED_OUT)", async () => db.tutor.update({ where: { id: "applicant-tutor" }, data: { status: "OPTED_OUT" } })],
  ["inactive (PENDING)", async () => db.tutor.update({ where: { id: "applicant-tutor" }, data: { status: "PENDING" } })],
  ["inactive (ARCHIVED)", async () => db.tutor.update({ where: { id: "applicant-tutor" }, data: { status: "ARCHIVED" } })],
  ["departed (GRADUATED)", async () => db.schoolDeparture.create({ data: { userId: "applicant", reason: "GRADUATED", revision: 1, source: "HEAD" } })],
  ["departed (TRANSFERRED)", async () => db.schoolDeparture.create({ data: { userId: "applicant", reason: "TRANSFERRED", revision: 1, source: "HEAD" } })],
  ["retired (mergedIntoId)", async () => db.user.update({ where: { id: "applicant" }, data: { mergedIntoId: "other" } })],
  ["recovery-voided", async () => db.user.update({ where: { id: "applicant" }, data: { recoveryVoidedAt: new Date() } })],
  ["VIEWER role", async () => db.user.update({ where: { id: "applicant" }, data: { role: "VIEWER", tutorAccessRevoked: true } })],
  ["unlinked user", async () => db.user.update({ where: { id: "applicant" }, data: { tutorId: null } })],
  [
    "source-account restriction via HistoryRowOwnership",
    async () => {
      await db.user.create({
        data: {
          id: "restricted-source",
          role: "TUTOR",
          email: "restricted-source@example.test",
          suspendedAt: new Date(),
          emailVerifiedAt: new Date(),
        },
      });
      await db.historyRowOwnership.create({
        data: {
          entity: "Tutor",
          recordId: "applicant-tutor",
          readerUserId: "applicant",
          sourceUserIds: ["restricted-source"],
          receiptId: "synthetic-qual-source-restriction",
        },
      });
    },
  ],
] as const)(
  "rejects approving a pending qualification request when the applicant tutor is %s (#1276)",
  async (_label, mutate) => {
    const { id } = await request("history-ap", "applicant");
    await mutate();
    await expect(decide(id, true, "admin")).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(
      (await db.tutorApplication.findUniqueOrThrow({ where: { id } })).status,
    ).toBe("PENDING");
    expect(await eligibleSubjectIds(db, "applicant-tutor")).toEqual([
      "science-standard",
    ]);
    expect(
      await db.tutorQualification.count({
        where: { tutorId: "applicant-tutor", subjectId: "history-ap" },
      }),
    ).toBe(0);
  },
);

it("blocks approval of an interview qualification request after applicant suspension while still allowing rejection (#1276)", async () => {
  const { id } = await request("history-ap", "applicant");
  await panel(id);
  for (const voter of ["admin", "panel-a", "panel-b"]) {
    await caller(voter).tutor.castInterviewVote({
      applicationId: id,
      accept: true,
      comment: "Strong interview",
    });
  }
  await db.user.update({
    where: { id: "applicant" },
    data: { suspendedAt: new Date() },
  });
  await expect(decide(id, true, "admin")).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  expect(
    (await db.tutorApplication.findUniqueOrThrow({ where: { id } })).status,
  ).toBe("INTERVIEW");
  expect(
    await db.serviceHourAdjustment.count({ where: { reason: { contains: id } } }),
  ).toBe(0);
  expect(await eligibleSubjectIds(db, "applicant-tutor")).toEqual([
    "science-standard",
  ]);
  // Panel can still reject an open interview request for a suspended applicant.
  for (const voter of ["admin", "panel-a", "panel-b"]) {
    await caller(voter).tutor.castInterviewVote({
      applicationId: id,
      accept: false,
      comment: "Closing after suspension",
    });
  }
  await decide(id, false, "admin");
  expect(
    (await db.tutorApplication.findUniqueOrThrow({ where: { id } })).status,
  ).toBe("REJECTED");
  expect(await eligibleSubjectIds(db, "applicant-tutor")).toEqual([
    "science-standard",
  ]);
});

it("blocks approving a pending qualification request after changeSchoolDeparture marks the applicant departed (#1276)", async () => {
  const { id } = await request("history-ap", "applicant");
  const beforeDeparture = await db.tutorApplication.findUniqueOrThrow({
    where: { id },
  });
  await changeSchoolDeparture(
    db,
    {
      userId: "applicant",
      action: "TRANSFERRED",
      expectedRevision: 0,
      explanation: "Departed before qualification decision",
    },
    "head",
  );
  const afterDeparture = await db.tutorApplication.findUniqueOrThrow({
    where: { id },
  });
  expect(afterDeparture.status).toBe("REJECTED");
  await expect(
    caller("admin").qualificationApplication.decide({
      id,
      accept: true,
      comment: "Late approval attempt",
      expectedUpdatedAt: beforeDeparture.updatedAt,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await eligibleSubjectIds(db, "applicant-tutor")).toEqual([
    "science-standard",
  ]);
});

it("enforces tutor eligibility in approveQualification while permitting active unlinked roster tutors (#1276)", async () => {
  const unlinked = await db.tutor.create({
    data: {
      id: "unlinked-active-tutor",
      englishName: "Unlinked Active Tutor",
      status: "ACTIVE",
    },
  });
  await expect(
    db.$transaction((tx) =>
      approveQualification(tx, unlinked.id, "history-ap", "head"),
    ),
  ).resolves.toMatchObject({ status: "APPROVED" });

  await db.tutor.update({
    where: { id: unlinked.id },
    data: { status: "OPTED_OUT" },
  });
  await expect(
    db.$transaction((tx) =>
      approveQualification(tx, unlinked.id, "science-standard", "head"),
    ),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });

  await db.user.update({
    where: { id: "applicant" },
    data: { tutorAccessRevoked: true },
  });
  await expect(
    db.$transaction((tx) =>
      approveQualification(tx, "applicant-tutor", "history-ap", "head"),
    ),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
});

it("rejects subjects with deactivated SubjectLevel in assertQualifiedByName (#1287)", async () => {
  await db.$transaction((tx) =>
    approveQualification(tx, "applicant-tutor", "history-ap", "head"),
  );
  await expect(
    db.$transaction((tx) =>
      assertQualifiedByName(tx, "applicant-tutor", "History ap"),
    ),
  ).resolves.toBeUndefined();

  await db.subjectLevel.update({
    where: { id: "ap" },
    data: { active: false },
  });
  await expect(
    db.$transaction((tx) =>
      assertQualifiedByName(tx, "applicant-tutor", "History ap"),
    ),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  // Active-level inherited subject remains valid.
  await expect(
    db.$transaction((tx) =>
      assertQualifiedByName(tx, "applicant-tutor", "History standard"),
    ),
  ).resolves.toBeUndefined();
});

it("blocks admin.setApplicationStatus for ADDITIONAL_SUBJECT and HIGHER_LEVEL under both INTERVIEWS enabled and disabled while preserving INITIAL behavior (#1319)", async () => {
  // 1. ADDITIONAL_SUBJECT
  const additional = await request("history-ap");
  const additionalRow = await db.tutorApplication.findUniqueOrThrow({
    where: { id: additional.id },
  });
  expect(additionalRow.type).toBe("ADDITIONAL_SUBJECT");

  // 2. HIGHER_LEVEL (grant history-standard first so history-ap classifies as HIGHER_LEVEL)
  await db.$transaction((tx) =>
    approveQualification(tx, "other-tutor", "history-standard", "head"),
  );
  const higher = await request("history-ap", "other");
  const higherRow = await db.tutorApplication.findUniqueOrThrow({
    where: { id: higher.id },
  });
  expect(higherRow.type).toBe("HIGHER_LEVEL");

  for (const interviewsEnabled of [true, false]) {
    await db.programFeature.upsert({
      where: { key: "INTERVIEWS" },
      create: { key: "INTERVIEWS", enabled: interviewsEnabled },
      update: { enabled: interviewsEnabled },
    });
    for (const app of [additionalRow, higherRow]) {
      for (const status of ["ACCEPTED", "REJECTED"] as const) {
        await expect(
          caller("admin").admin.setApplicationStatus({
            id: app.id,
            status,
            expectedUpdatedAt: app.updatedAt,
          }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
      }
      const unchanged = await db.tutorApplication.findUniqueOrThrow({
        where: { id: app.id },
      });
      expect(unchanged.status).toBe("PENDING");
      expect(unchanged.promotedTutorId).toBeNull();
      expect(unchanged.qualificationSnapshot).toBeNull();
    }
  }
  expect(await eligibleSubjectIds(db, "applicant-tutor")).toEqual([
    "science-standard",
  ]);
  expect(await eligibleSubjectIds(db, "other-tutor")).toEqual([
    "history-standard",
  ]);

  // 3. INITIAL applications still work: screening rejection with INTERVIEWS=true,
  // and direct acceptance with INTERVIEWS=false.
  await db.programFeature.upsert({
    where: { key: "INTERVIEWS" },
    create: { key: "INTERVIEWS", enabled: true },
    update: { enabled: true },
  });
  const initReject = await db.tutorApplication.create({
    data: {
      type: "INITIAL",
      name: "Initial Reject Applicant",
      email: "init-reject@example.test",
      status: "PENDING",
    },
  });
  await expect(
    caller("admin").admin.setApplicationStatus({
      id: initReject.id,
      status: "REJECTED",
      expectedUpdatedAt: initReject.updatedAt,
    }),
  ).resolves.toEqual({ ok: true });
  expect(
    (await db.tutorApplication.findUniqueOrThrow({ where: { id: initReject.id } }))
      .status,
  ).toBe("REJECTED");

  await db.programFeature.update({
    where: { key: "INTERVIEWS" },
    data: { enabled: false },
  });
  const initAccept = await db.tutorApplication.create({
    data: {
      type: "INITIAL",
      name: "Initial Accept Applicant",
      email: "init-accept@example.test",
      status: "PENDING",
    },
  });
  await expect(
    caller("admin").admin.setApplicationStatus({
      id: initAccept.id,
      status: "ACCEPTED",
      expectedUpdatedAt: initAccept.updatedAt,
    }),
  ).resolves.toEqual({ ok: true });
  expect(
    (await db.tutorApplication.findUniqueOrThrow({ where: { id: initAccept.id } }))
      .status,
  ).toBe("ACCEPTED");
});

it("keeps administratively closed no-interview qualifications out of Open Interview Records while preserving ALL history and real rejected interviews (#1489)", async () => {
  // 1. Admitted tutor with a PENDING additional-subject request (no panel, appointment, votes, or completion).
  const initialApp = await db.tutorApplication.create({
    data: {
      type: "INITIAL",
      name: "Applicant Tutor",
      email: "applicant@example.test",
      status: "ACCEPTED",
      promotedTutorId: "applicant-tutor",
    },
  });
  const { id: pendingQualId } = await request("history-ap");

  // Confirm the pending qualification appears in Open Interview Records before reversal.
  const queue = caller("admin").interviewManagement;
  expect(
    (await queue.options({ applicationId: pendingQualId, completion: "OPEN" }))
      .applications,
  ).toMatchObject({ total: 1, rows: [{ id: pendingQualId, status: "PENDING" }] });

  // Reverse the initial admission so reconcileApplication administratively closes the pending qualification.
  await db.tutorApplication.update({
    where: { id: initialApp.id },
    data: { status: "REJECTED" },
  });
  await reconcileApplication(db, initialApp.id, { id: "head", name: "Head" });

  const closedQual = await db.tutorApplication.findUniqueOrThrow({
    where: { id: pendingQualId },
  });
  expect(closedQual).toMatchObject({
    status: "REJECTED",
    decisionComment: "Closed due to initial application reversal.",
    qualificationDecidedById: "head",
    decidedByTutorId: null,
    interviewAt: null,
    interviewCompletedAt: null,
  });

  // Administrative closure without interview work stays out of OPEN (both unfiltered and status=REJECTED) and COMPLETED.
  for (const status of ["", "REJECTED"] as const) {
    expect(
      (
        await queue.options({
          applicationId: pendingQualId,
          completion: "OPEN",
          status,
        })
      ).applications,
    ).toMatchObject({ total: 0, rows: [] });
  }
  expect(
    (
      await queue.options({
        applicationId: pendingQualId,
        completion: "COMPLETED",
      })
    ).applications,
  ).toMatchObject({ total: 0, rows: [] });
  // Retained in ALL history (both unfiltered and status=REJECTED).
  for (const status of ["", "REJECTED"] as const) {
    expect(
      (
        await queue.options({
          applicationId: pendingQualId,
          completion: "ALL",
          status,
        })
      ).applications,
    ).toMatchObject({
      total: 1,
      rows: [{ id: pendingQualId, status: "REJECTED", interviewCompletedAt: null }],
    });
  }

  // 2. A real rejected qualification interview (panel + votes + chair decision, uncompleted service)
  //    MUST remain in Open Interview Records for service follow-up.
  await db.tutor.update({
    where: { id: "applicant-tutor" },
    data: { status: "ACTIVE" },
  });
  const { id: interviewedQualId } = await request("history-ap");
  await db.tutorApplication.update({
    where: { id: interviewedQualId },
    data: { status: "INTERVIEW" },
  });
  await db.interviewAssignment.createMany({
    data: [
      { applicationId: interviewedQualId, tutorId: "admin-tutor", isHead: true },
      { applicationId: interviewedQualId, tutorId: "panel-a-tutor", isHead: false },
      { applicationId: interviewedQualId, tutorId: "panel-b-tutor", isHead: false },
    ],
  });
  await db.interviewVote.createMany({
    data: [
      { applicationId: interviewedQualId, tutorId: "admin-tutor", accept: false },
      { applicationId: interviewedQualId, tutorId: "panel-a-tutor", accept: false },
      { applicationId: interviewedQualId, tutorId: "panel-b-tutor", accept: false },
    ],
  });
  await decide(interviewedQualId, false, "admin");

  for (const status of ["", "REJECTED"] as const) {
    expect(
      (
        await queue.options({
          applicationId: interviewedQualId,
          completion: "OPEN",
          status,
        })
      ).applications,
    ).toMatchObject({
      total: 1,
      rows: [
        {
          id: interviewedQualId,
          status: "REJECTED",
          interviewCompletedAt: null,
        },
      ],
    });
  }

  // 3. Even if panel rows are later removed on a legacy rejected interview,
  //    retained decidedByTutorId evidence keeps it in Open Interview Records.
  await db.interviewAssignment.deleteMany({
    where: { applicationId: interviewedQualId },
  });
  await db.interviewVote.deleteMany({
    where: { applicationId: interviewedQualId },
  });
  expect(
    (
      await queue.options({
        applicationId: interviewedQualId,
        completion: "OPEN",
        status: "REJECTED",
      })
    ).applications,
  ).toMatchObject({
    total: 1,
    rows: [{ id: interviewedQualId, status: "REJECTED" }],
  });

  // 4. Administrative closure from school departure on a pending qualification
  //    likewise stays out of OPEN and remains in ALL history.
  const { id: departedQualId } = await request("history-ap");
  await changeSchoolDeparture(
    db,
    {
      userId: "applicant",
      action: "GRADUATED",
      expectedRevision: 0,
      explanation: "Synthetic departure",
    },
    "head",
  );
  expect(
    (
      await queue.options({
        applicationId: departedQualId,
        completion: "OPEN",
        status: "REJECTED",
      })
    ).applications,
  ).toMatchObject({ total: 0, rows: [] });
  expect(
    (
      await queue.options({
        applicationId: departedQualId,
        completion: "ALL",
        status: "REJECTED",
      })
    ).applications,
  ).toMatchObject({
    total: 1,
    rows: [{ id: departedQualId, status: "REJECTED", interviewCompletedAt: null }],
  });
});
