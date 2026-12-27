import type { Session } from "next-auth";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { createCaller } from "~/server/api/root";
import { ABOUT_CUSTOM_MODE_KEY, ABOUT_PAGE_SLUG } from "~/lib/about-content";
import {
  ApprovalQueued,
  CATALOGUE_AUTHORITY_OPERATIONS,
  proposalAuthority,
} from "~/server/approvals";
import { db } from "~/server/db";
import { GLOBAL_LOCALE } from "~/server/home/content";
import { inTransaction, type TransactionDb } from "~/server/transactions";
import { resetTestDatabase } from "~/test/db-reset";

function makeSession(
  id: string,
  role: Session["role"],
  name: string,
  email: string,
  tutorId: string | null = null,
): Session {
  return {
    user: { id, name, email },
    role,
    tutorId,
    expires: "2099-01-01T00:00:00.000Z",
  };
}

const adminSession = makeSession(
  "approvals-admin",
  "ADMIN",
  "Approvals Admin",
  "approvals-admin@example.test",
);
const coordinatorSession = makeSession(
  "approvals-coordinator",
  "COORDINATOR",
  "Approvals Coordinator",
  "approvals-coordinator@example.test",
);
const studentSession = makeSession(
  "approvals-student",
  "STUDENT",
  "Approvals Student",
  "approvals-student@example.test",
);
const tutorSession = makeSession(
  "approvals-tutor",
  "TUTOR",
  "Approvals Tutor",
  "approvals-tutor@example.test",
);
const crewSession = makeSession(
  "approvals-crew",
  "CREW",
  "Approvals Crew",
  "approvals-crew@example.test",
);
const viewerSession = makeSession(
  "approvals-viewer",
  "VIEWER",
  "Approvals Viewer",
  "approvals-viewer@example.test",
);

const callerFor = (session: Session) =>
  createCaller({ db, session, headers: new Headers() });

async function expectQueued(work: () => Promise<unknown>) {
  try {
    await work();
  } catch (error) {
    if (error && typeof error === "object" && "cause" in error) {
      const cause = (error as { cause?: unknown }).cause;
      if (cause instanceof ApprovalQueued) {
        return db.approvalRequest.findUniqueOrThrow({
          where: { id: cause.approvalId },
        });
      }
    }
    throw error;
  }
  expect.unreachable("Expected mutation to queue an approval request");
}

async function readNamespaceGuardRevision(): Promise<bigint | null> {
  const row = await db.usernameNamespaceGuard.findUnique({ where: { id: 1 } });
  return row ? row.revision : null;
}

beforeEach(async () => {
  await resetTestDatabase(db);
  await db.user.createMany({
    data: [
      {
        id: adminSession.user.id,
        name: adminSession.user.name,
        email: adminSession.user.email!,
        role: "ADMIN",
        emailVerifiedAt: new Date(),
      },
      {
        id: coordinatorSession.user.id,
        name: coordinatorSession.user.name,
        email: coordinatorSession.user.email!,
        role: "COORDINATOR",
        emailVerifiedAt: new Date(),
      },
      {
        id: studentSession.user.id,
        name: studentSession.user.name,
        email: studentSession.user.email!,
        role: "STUDENT",
        emailVerifiedAt: new Date(),
      },
      {
        id: tutorSession.user.id,
        name: tutorSession.user.name,
        email: tutorSession.user.email!,
        role: "TUTOR",
        emailVerifiedAt: new Date(),
      },
      {
        id: crewSession.user.id,
        name: crewSession.user.name,
        email: crewSession.user.email!,
        role: "CREW",
        crewStatus: "ACTIVE",
        emailVerifiedAt: new Date(),
      },
      {
        id: viewerSession.user.id,
        name: viewerSession.user.name,
        email: viewerSession.user.email!,
        role: "VIEWER",
        emailVerifiedAt: new Date(),
      },
    ],
  });
});

afterAll(async () => {
  await db.$disconnect();
});

describe("#1185: admin.decideCrewApplication proposalTargets mapping", () => {
  it("captures CrewApplication (not TutorApplication) and invalidates replay with CONFLICT when modified after queueing", async () => {
    const application = await db.crewApplication.create({
      data: {
        name: "Initial Crew Applicant",
        email: "crew-1185@example.test",
        status: "PENDING",
      },
    });

    const request = await expectQueued(() =>
      callerFor(coordinatorSession).admin.decideCrewApplication({
        applicationId: application.id,
        action: "REJECT",
        comment: "Insufficient availability",
      }),
    );

    const targets = request.targets as Record<string, unknown>;
    expect(targets).toHaveProperty("CrewApplication");
    expect(targets).not.toHaveProperty("TutorApplication");
    expect(targets.CrewApplication).toEqual([
      {
        record: expect.objectContaining({
          id: application.id,
          name: "Initial Crew Applicant",
          status: "PENDING",
        }) as unknown,
      },
    ]);

    // Mutate the CrewApplication after queueing: approval replay must reject with CONFLICT.
    await db.crewApplication.update({
      where: { id: application.id },
      data: { name: "Edited Crew Applicant" },
    });

    await expect(
      callerFor(adminSession).approval.decide({
        id: request.id,
        approve: true,
        note: "Approving stale crew application decision",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // A fresh proposal against the unchanged record succeeds cleanly.
    const freshRequest = await expectQueued(() =>
      callerFor(coordinatorSession).admin.decideCrewApplication({
        applicationId: application.id,
        action: "REJECT",
        comment: "Confirmed rejection",
      }),
    );
    await callerFor(adminSession).approval.decide({
      id: freshRequest.id,
      approve: true,
      note: "Approved against current state",
    });

    const updated = await db.crewApplication.findUniqueOrThrow({
      where: { id: application.id },
    });
    expect(updated.status).toBe("REJECTED");
  });
});

describe("#1186: CATALOGUE_AUTHORITY_OPERATIONS pre-RBAC and autocommit UsernameNamespaceGuard safety", () => {
  it("rejects STUDENT, TUTOR, CREW, and VIEWER callers with FORBIDDEN and zero UsernameNamespaceGuard writes across all 4 catalogue authority operations", async () => {
    const level = await db.subjectLevel.create({
      data: { name: "Standard", prefix: "", rank: 0, active: false },
    });
    const group = await db.courseGroup.create({
      data: { name: "Physics", rank: 0 },
    });
    const subject = await db.subject.create({
      data: {
        name: "Physics",
        baseName: "Physics",
        groupId: group.id,
        levelId: level.id,
        active: false,
      },
    });

    expect(await readNamespaceGuardRevision()).toBeNull();

    const unprivilegedSessions = [
      studentSession,
      tutorSession,
      crewSession,
      viewerSession,
    ];

    for (const session of unprivilegedSessions) {
      const caller = callerFor(session);
      await expect(
        caller.admin.updateSubject({
          id: subject.id,
          name: "Physics",
          levelId: level.id,
          active: true,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      await expect(
        caller.admin.batchUpdateSubjects({
          ids: [subject.id],
          active: true,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      await expect(
        caller.admin.updateSubjectLevel({
          id: level.id,
          active: true,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      await expect(
        caller.admin.saveCourseGroup({
          id: group.id,
          name: "Physics",
          offerings: [
            {
              subjectId: subject.id,
              levelId: level.id,
              baseName: "Physics",
            },
          ],
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    }

    // Zero writes to UsernameNamespaceGuard across all 16 forbidden attempts.
    expect(await readNamespaceGuardRevision()).toBeNull();
  });

  it("does not bump UsernameNamespaceGuard in autocommit pre-classification and bumps at most once inside an authorized transaction", async () => {
    const level = await db.subjectLevel.create({
      data: { name: "AP", prefix: "AP", rank: 1, active: true },
    });
    const group = await db.courseGroup.create({
      data: { name: "Chemistry", rank: 0 },
    });
    const archived = await db.subject.create({
      data: {
        name: "AP Chemistry",
        baseName: "Chemistry",
        groupId: group.id,
        levelId: level.id,
        active: false,
      },
    });

    // Root-client / lock:false pre-classification performs zero UsernameNamespaceGuard writes.
    for (const op of CATALOGUE_AUTHORITY_OPERATIONS) {
      const payload =
        op === "admin.batchUpdateSubjects"
          ? { ids: [archived.id], active: true }
          : op === "admin.saveCourseGroup"
            ? {
                id: group.id,
                offerings: [{ subjectId: archived.id, levelId: level.id }],
              }
            : op === "admin.updateSubjectLevel"
              ? { id: level.id, active: true }
              : { id: archived.id, active: true };

      await proposalAuthority(db, op, payload);
      await proposalAuthority(db, op, payload, { lock: false });
    }
    expect(await readNamespaceGuardRevision()).toBeNull();

    // A failing direct ADMIN mutation rolls back completely: zero autocommit guard leak.
    await expect(
      callerFor(adminSession).admin.updateSubject({
        id: "nonexistent-subject-id",
        name: "Missing",
        levelId: null,
        active: true,
      }),
    ).rejects.toThrow();
    expect(await readNamespaceGuardRevision()).toBeNull();

    // A succeeding direct ADMIN call bumps UsernameNamespaceGuard exactly once (inside the tx).
    await callerFor(adminSession).admin.updateSubject({
      id: archived.id,
      name: "Chemistry",
      levelId: level.id,
      active: true,
    });
    expect(await readNamespaceGuardRevision()).toBe(1n);

    // Authoritative locked re-check inside a real transaction still locks and detects restoration.
    await db.subject.update({
      where: { id: archived.id },
      data: { active: false },
    });
    const lockedAuthority = await inTransaction(db, (tx) =>
      proposalAuthority(tx, "admin.updateSubject", {
        id: archived.id,
        active: true,
      }),
    );
    expect(lockedAuthority?.category).toBe("REVERSAL");
    expect(await readNamespaceGuardRevision()).toBe(2n);
  });
});

describe("#1194: proposalTargets snapshots parent/child state across all 6 operations", () => {
  it("1. admin.requeueTutorTutees captures Pairing and Pairing.PairingTutee and rejects post-queue roster drift", async () => {
    const [term, tutor, tutee1, tutee2] = await Promise.all([
      db.term.create({
        data: {
          schoolYear: "25-26",
          quarter: "Q3",
          name: "25-26 Q3",
          active: true,
        },
      }),
      db.tutor.create({
        data: { englishName: "Opted Out Tutor", status: "OPTED_OUT" },
      }),
      db.tutee.create({
        data: { englishName: "First Learner", status: "ACTIVE" },
      }),
      db.tutee.create({
        data: { englishName: "Second Learner", status: "ACTIVE" },
      }),
    ]);
    const pairing = await db.pairing.create({
      data: {
        subject: "Biology",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 945,
        tutorId: tutor.id,
        termId: term.id,
        tutees: { create: [{ tuteeId: tutee1.id }] },
      },
    });

    const request = await expectQueued(() =>
      callerFor(coordinatorSession).admin.requeueTutorTutees({
        tutorId: tutor.id,
        reason: "Tutor opted out mid-term",
      }),
    );
    const targets = request.targets as Record<string, unknown>;
    expect(targets).toHaveProperty("Pairing");
    expect(targets).toHaveProperty("Pairing.PairingTutee");
    expect(targets["Pairing.PairingTutee"]).toEqual([
      {
        record: expect.objectContaining({
          pairingId: pairing.id,
          tuteeId: tutee1.id,
        }) as unknown,
      },
    ]);

    // Mutate PairingTutee after queueing: approval must reject with CONFLICT.
    await db.pairingTutee.create({
      data: { pairingId: pairing.id, tuteeId: tutee2.id },
    });

    await expect(
      callerFor(adminSession).approval.decide({
        id: request.id,
        approve: true,
        note: "Approve stale requeue",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("2. admin.decideTutorRequest captures Tutor (and pairings/linked User) and rejects post-queue Tutor drift", async () => {
    const tutor = await db.tutor.create({
      data: { englishName: "Requesting Tutor", status: "ACTIVE" },
    });
    const linkedUser = await db.user.create({
      data: {
        name: "Requesting Tutor",
        email: "tutor-req-1194@example.test",
        role: "TUTOR",
        tutorId: tutor.id,
        emailVerifiedAt: new Date(),
      },
    });
    const statusReq = await db.tutorStatusRequest.create({
      data: {
        tutorId: tutor.id,
        kind: "OPT_OUT",
        state: "PENDING",
        eligibleAt: new Date(Date.now() - 86_400_000),
      },
    });

    const request = await expectQueued(() =>
      callerFor(coordinatorSession).admin.decideTutorRequest({
        requestId: statusReq.id,
        approve: true,
      }),
    );
    const targets = request.targets as Record<string, unknown>;
    expect(targets).toHaveProperty("TutorStatusRequest");
    expect(targets).toHaveProperty("Tutor");
    expect(targets).toHaveProperty("User");
    expect(targets.Tutor).toEqual([
      {
        record: expect.objectContaining({
          id: tutor.id,
          status: "ACTIVE",
        }) as unknown,
      },
    ]);
    expect(targets.User).toEqual([
      {
        record: expect.objectContaining({
          id: linkedUser.id,
          tutorId: tutor.id,
        }) as unknown,
      },
    ]);

    // Mutate the Tutor record after queueing: approval must reject with CONFLICT.
    await db.tutor.update({
      where: { id: tutor.id },
      data: { englishName: "Renamed Tutor" },
    });

    await expect(
      callerFor(adminSession).approval.decide({
        id: request.id,
        approve: true,
        note: "Approve stale tutor status request",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("3. admin.decideCrewRequest captures target User and rejects post-queue crewStatus drift", async () => {
    const crewUser = await db.user.create({
      data: {
        name: "Requesting Crew Member",
        email: "crew-req-1194@example.test",
        role: "CREW",
        crewStatus: "ACTIVE",
        emailVerifiedAt: new Date(),
      },
    });
    const crewReq = await db.crewStatusRequest.create({
      data: {
        userId: crewUser.id,
        kind: "OPT_OUT",
        state: "PENDING",
        eligibleAt: new Date(Date.now() - 86_400_000),
      },
    });

    const request = await expectQueued(() =>
      callerFor(coordinatorSession).admin.decideCrewRequest({
        requestId: crewReq.id,
        action: "APPROVE",
      }),
    );
    const targets = request.targets as Record<string, unknown>;
    expect(targets).toHaveProperty("CrewStatusRequest");
    expect(targets).toHaveProperty("User");
    expect(targets.User).toEqual([
      {
        record: expect.objectContaining({
          id: crewUser.id,
          crewStatus: "ACTIVE",
        }) as unknown,
      },
    ]);

    // Mutate target User's crewStatus after queueing: approval must reject with CONFLICT.
    await db.user.update({
      where: { id: crewUser.id },
      data: { crewStatus: "OPTED_OUT" },
    });

    await expect(
      callerFor(adminSession).approval.decide({
        id: request.id,
        approve: true,
        note: "Approve stale crew status request",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("4. admin.decideSessionFlag captures Session and Session.SessionTutee (including merged blocks) and rejects post-queue attendance drift", async () => {
    const [term, tutor, tutee1, tutee2] = await Promise.all([
      db.term.create({
        data: {
          schoolYear: "25-26",
          quarter: "Q3",
          name: "25-26 Q3",
          active: true,
        },
      }),
      db.tutor.create({
        data: { englishName: "Flagged Tutor", status: "ACTIVE" },
      }),
      db.tutee.create({
        data: { englishName: "Primary Attendee", status: "ACTIVE" },
      }),
      db.tutee.create({
        data: { englishName: "Merged Sibling Attendee", status: "ACTIVE" },
      }),
    ]);
    const [pairing1, pairing2] = await Promise.all([
      db.pairing.create({
        data: {
          subject: "Math",
          dayOfWeek: 2,
          startMin: 600,
          endMin: 645,
          tutorId: tutor.id,
          termId: term.id,
        },
      }),
      db.pairing.create({
        data: {
          subject: "Physics",
          dayOfWeek: 2,
          startMin: 600,
          endMin: 645,
          tutorId: tutor.id,
          termId: term.id,
        },
      }),
    ]);
    const primarySession = await db.session.create({
      data: {
        date: new Date("2026-03-10T00:00:00Z"),
        startMin: 600,
        endMin: 645,
        month: "2026-03",
        schoolYear: "25-26",
        quarter: "Q3",
        durationMin: 45,
        shFactor: 0,
        shCount: 0,
        pairingId: pairing1.id,
        tutorId: tutor.id,
        tutees: { create: [{ tuteeId: tutee1.id, status: "PRESENT" }] },
      },
    });
    const siblingSession = await db.session.create({
      data: {
        date: new Date("2026-03-10T00:00:00Z"),
        startMin: 600,
        endMin: 645,
        month: "2026-03",
        schoolYear: "25-26",
        quarter: "Q3",
        durationMin: 45,
        shFactor: 0,
        shCount: 0,
        mergeGroupId: primarySession.id,
        pairingId: pairing2.id,
        tutorId: tutor.id,
        tutees: { create: [{ tuteeId: tutee2.id, status: "PRESENT" }] },
      },
    });
    const flag = await db.sessionFlag.create({
      data: {
        sessionId: primarySession.id,
        tutorId: tutor.id,
        expected: -1,
        observed: 0,
        state: "PENDING",
      },
    });

    const request = await expectQueued(() =>
      callerFor(coordinatorSession).admin.decideSessionFlag({
        flagId: flag.id,
        action: "DISMISS",
        note: "Verified submission warning",
      }),
    );
    const targets = request.targets as Record<string, unknown>;
    expect(targets).toHaveProperty("Session");
    expect(targets).toHaveProperty("Session.SessionTutee");
    const sessionRows = targets.Session as Array<{ record: { id: string } }>;
    expect(sessionRows.map((row) => row.record.id).sort()).toEqual(
      [primarySession.id, siblingSession.id].sort(),
    );
    const sessionTuteeRows = targets["Session.SessionTutee"] as Array<{
      record: { sessionId: string; tuteeId: string; status: string };
    }>;
    expect(sessionTuteeRows).toEqual(
      expect.arrayContaining([
        {
          record: expect.objectContaining({
            sessionId: primarySession.id,
            tuteeId: tutee1.id,
            status: "PRESENT",
          }) as unknown,
        },
        {
          record: expect.objectContaining({
            sessionId: siblingSession.id,
            tuteeId: tutee2.id,
            status: "PRESENT",
          }) as unknown,
        },
      ]),
    );

    // Mutate a merged sibling's SessionTutee status after queueing: approval must reject with CONFLICT.
    await db.sessionTutee.update({
      where: {
        sessionId_tuteeId: {
          sessionId: siblingSession.id,
          tuteeId: tutee2.id,
        },
      },
      data: { status: "UNEXCUSED_ABSENT" },
    });

    await expect(
      callerFor(adminSession).approval.decide({
        id: request.id,
        approve: true,
        note: "Approve stale session flag dismissal",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("5. admin.importSubjects captures catalogue, levels, and groups and rejects post-queue catalogue drift", async () => {
    await db.subjectLevel.create({
      data: { name: "Honors", prefix: "Honors", rank: 1, active: true },
    });

    const request = await expectQueued(() =>
      callerFor(coordinatorSession).admin.importSubjects({
        subjects: [{ name: "Linear Algebra", level: "Honors" }],
      }),
    );
    const targets = request.targets as Record<string, unknown>;
    expect(targets).toHaveProperty("catalogue");
    expect(targets).toHaveProperty("levels");
    expect(targets).toHaveProperty("groups");

    // Mutate the catalogue after queueing: approval must reject with CONFLICT.
    await db.subject.create({
      data: {
        name: "Honors Linear Algebra",
        baseName: "Linear Algebra",
        active: true,
      },
    });

    await expect(
      callerFor(adminSession).approval.decide({
        id: request.id,
        approve: true,
        note: "Approve stale subject import",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("6. home.deletePage captures PageLayout (ownerKey page:<id>) under targets.layout and rejects post-queue layout drift", async () => {
    const page = await db.customPage.create({
      data: {
        slug: "delete-target-1194",
        title: { en: "Delete Target" },
        published: true,
      },
    });
    const ownerKey = `page:${page.id}`;
    await db.pageLayout.create({
      data: {
        ownerKey,
        blocks: [{ type: "markdown", content: { en: "Initial content" } }],
      },
    });

    const request = await expectQueued(() =>
      callerFor(coordinatorSession).home.deletePage({ id: page.id }),
    );
    const targets = request.targets as Record<string, unknown>;
    expect(targets).toHaveProperty("CustomPage");
    expect(targets.layout).toEqual([
      expect.objectContaining({
        ownerKey,
        blocks: [{ type: "markdown", content: { en: "Initial content" } }],
      }) as unknown,
    ]);

    // Mutate PageLayout without touching CustomPage: approval must reject with CONFLICT.
    await db.pageLayout.update({
      where: { ownerKey },
      data: {
        blocks: [{ type: "markdown", content: { en: "Updated content" } }],
      },
    });

    await expect(
      callerFor(adminSession).approval.decide({
        id: request.id,
        approve: true,
        note: "Approve stale page deletion",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Fresh proposal with unchanged page & layout approves cleanly.
    const freshRequest = await expectQueued(() =>
      callerFor(coordinatorSession).home.deletePage({ id: page.id }),
    );
    await callerFor(adminSession).approval.decide({
      id: freshRequest.id,
      approve: true,
      note: "Approve current page deletion",
    });
    expect(
      await db.customPage.findUnique({ where: { id: page.id } }),
    ).toBeNull();
    expect(
      await db.pageLayout.findUnique({ where: { ownerKey } }),
    ).toBeNull();
  });

  it("6b. home.deletePage on the custom /about page also snapshots HomeContent(about.useCustom) and rejects post-queue About-mode toggles", async () => {
    const aboutPage = await db.customPage.create({
      data: {
        slug: ABOUT_PAGE_SLUG,
        title: { en: "Custom About" },
        published: true,
      },
    });
    const ownerKey = `page:${aboutPage.id}`;
    await db.pageLayout.create({
      data: {
        ownerKey,
        blocks: [{ type: "markdown", content: { en: "Custom About body" } }],
      },
    });
    await db.homeContent.create({
      data: {
        key: ABOUT_CUSTOM_MODE_KEY,
        locale: GLOBAL_LOCALE,
        value: "true",
      },
    });

    const request = await expectQueued(() =>
      callerFor(coordinatorSession).home.deletePage({ id: aboutPage.id }),
    );
    const targets = request.targets as Record<string, unknown>;
    expect(targets.layout).toEqual([
      expect.objectContaining({ ownerKey }) as unknown,
    ]);
    expect(targets.content).toEqual([
      expect.objectContaining({
        key: ABOUT_CUSTOM_MODE_KEY,
        locale: GLOBAL_LOCALE,
        value: "true",
      }) as unknown,
    ]);

    // Toggle about.useCustom without touching CustomPage or PageLayout: approval must reject with CONFLICT.
    await db.homeContent.update({
      where: {
        key_locale: { key: ABOUT_CUSTOM_MODE_KEY, locale: GLOBAL_LOCALE },
      },
      data: { value: "false" },
    });

    await expect(
      callerFor(adminSession).approval.decide({
        id: request.id,
        approve: true,
        note: "Approve stale about page deletion",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });
});

describe("#1195 (Part 2): admin.updateTutor policy & zero unused tutor query", () => {
  it("classifies admin.updateTutor as ACCOUNT_ACCESS without executing tutor.findUnique", async () => {
    const findUnique = vi.fn(() => {
      throw new Error("Should not query tutor.findUnique for admin.updateTutor");
    });
    const mockTx = {
      tutor: { findUnique },
      user: { findUnique: vi.fn().mockResolvedValue(null) },
    } as unknown as TransactionDb;

    const authority = await proposalAuthority(mockTx, "admin.updateTutor", {
      id: "tutor-1195",
      status: "ACTIVE",
      firstName: "Renamed",
    });

    expect(findUnique).not.toHaveBeenCalled();
    expect(authority).toEqual({
      category: "ACCOUNT_ACCESS",
      directRoles: ["ADMIN", "HEAD"],
      requesterRoles: ["COORDINATOR", "ADMIN", "HEAD"],
      reviewerRoles: ["ADMIN", "HEAD"],
    });
  });
});
