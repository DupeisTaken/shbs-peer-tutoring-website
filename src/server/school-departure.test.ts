import { beforeEach, afterAll, expect, it, vi } from "vitest";
vi.mock("~/server/auth", () => ({ auth: async () => null }));
import { db } from "./db";
import { createCaller } from "./api/root";
import { changeSchoolDeparture } from "./school-departure";
import { requireParticipantSourceParticipation } from "./participant-source-restrictions";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { resetTestDatabase } from "~/test/db-reset";
import { resetRateLimitsForTest } from "~/server/rate-limit";
import { DEPARTURE_REQUEST_RATE_LIMIT } from "~/server/api/routers/departure";
import { currentPolicy } from "~/server/policy-acceptance";

assertIsolatedTestDatabase(process.env.DATABASE_URL);
const head = "c194000000000000000000001";
const person = "c194000000000000000000002";
const viewer = "c194000000000000000000003";
const admin = "c194000000000000000000004";
const tutorId = "c194000000000000000000005";
const studentId = "c194000000000000000000006";
const caller = (id = person) =>
  createCaller({
    db,
    headers: new Headers(),
    session: {
      user: { id, name: "Synthetic user" },
      role: "HEAD",
      tutorId,
      expires: "2099-01-01",
    },
  });
const change = (
  action: "GRADUATED" | "TRANSFERRED" | "RETURN" | "REVOKE" | "RESTORE",
  expectedRevision = 0,
) => ({
  userId: person,
  action,
  expectedRevision,
  explanation: "Synthetic departure review",
});

beforeEach(async () => {
  resetRateLimitsForTest();
  await resetTestDatabase(db);
  await db.tutor.create({
    data: {
      id: tutorId,
      englishName: "Departure Tutor",
      status: "ACTIVE",
      email: "private-tutor@example.test",
    },
  });
  await db.tutee.create({
    data: { id: studentId, englishName: "Departure Student", status: "ACTIVE" },
  });
  await db.user.createMany({
    data: [
      { id: head, role: "HEAD", email: "head194@example.test", emailVerifiedAt: new Date() },
      {
        id: person,
        role: "TUTOR",
        tutorId,
        studentId,
        tuteeMember: true,
        email: "participant194@example.test",
        emailVerifiedAt: new Date(),
      },
      { id: viewer, role: "VIEWER", email: "viewer194@example.test", emailVerifiedAt: new Date() },
      { id: admin, role: "ADMIN", email: "admin194@example.test", emailVerifiedAt: new Date() },
    ],
  });
  await db.term.create({
    data: { schoolYear: "26-27", quarter: "Q1", name: "Current", active: true },
  });
});
afterAll(async () => {
  // Clean up synthetic fixtures (including legacy retired-login rows with
  // tutorId still set) so subsequent non-truncating integration suites can
  // insert ProgramSettings without tripping combined_account_guard.
  await resetTestDatabase(db);
  await db.$disconnect();
});

async function retiredDepartedSource() {
  await changeSchoolDeparture(db, change("TRANSFERRED"), head);
  await changeSchoolDeparture(db, change("REVOKE", 1), head);
  await db.user.update({ where: { id: person }, data: { mergedIntoId: viewer, tutorId: null, studentId: null } });
  await db.historyRowOwnership.create({ data: { entity: "Tutor", recordId: tutorId, readerUserId: viewer, sourceUserIds: [person], receiptId: "synthetic-source-correction" } });
  await db.tutorProfileOwnership.upsert({ where: { tutorId }, create: { tutorId, userId: viewer }, update: { userId: viewer } });
  return db.user.findUniqueOrThrow({ where: { id: viewer } });
}

it("rejects roster activation of retained-only corrected Tutor and Tutee sources while B remains departed", async () => {
  await retiredDepartedSource();
  await db.historyRowOwnership.create({ data: { entity: "Tutee", recordId: studentId, readerUserId: viewer, sourceUserIds: [person], receiptId: "synthetic-source-correction" } });
  await db.studentProfileOwnership.upsert({ where: { tuteeId: studentId }, create: { tuteeId: studentId, userId: viewer }, update: { userId: viewer } });
  await expect(caller(head).admin.updateTutor({ id: tutorId, status: "ACTIVE" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  const student = await db.tutee.findUniqueOrThrow({ where: { id: studentId } });
  await expect(caller(head).admin.setTuteeStatus({ id: studentId, status: "ACTIVE", expectedUpdatedAt: student.updatedAt })).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect((await db.tutor.findUniqueOrThrow({ where: { id: tutorId } })).status).toBe("TRANSFERRED");
  expect((await db.tutee.findUniqueOrThrow({ where: { id: studentId } })).status).toBe("INACTIVE");
});

it("records a retired source's factual return without restoring credentials, profiles or observation", async () => {
  const reader = await retiredDepartedSource();
  const before = await db.user.findUniqueOrThrow({ where: { id: person } });
  await expect(requireParticipantSourceParticipation(db, "TUTOR", tutorId)).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect((await caller(head).departure.state({ userId: person })).retired).toBe(true);
  await caller(head).departure.setState(change("RETURN", 2));
  const original = await db.user.findUniqueOrThrow({ where: { id: person }, include: { schoolDeparture: true } });
  expect(original).toMatchObject({ mergedIntoId: viewer, tutorId: null, studentId: null,
    passwordHash: before.passwordHash, sessionVersion: before.sessionVersion,
    schoolDeparture: { reason: null, observerRevoked: true, revision: 3 } });
  expect((await db.tutor.findUniqueOrThrow({ where: { id: tutorId } })).status).toBe("TRANSFERRED");
  expect((await db.tutee.findUniqueOrThrow({ where: { id: studentId } })).status).toBe("INACTIVE");
  expect((await db.user.findUniqueOrThrow({ where: { id: viewer } })).historyAccessRevision).toBe(reader.historyAccessRevision + 1);
  expect(await db.schoolDepartureEvent.findUnique({ where: { userId_revision: { userId: person, revision: 3 } } })).toMatchObject({ action: "RETURN", actorId: head });
  expect((await requireParticipantSourceParticipation(db, "TUTOR", tutorId)).blockers).toEqual([]);
  await expect(caller(head).departure.setState(change("RETURN", 2))).rejects.toMatchObject({ code: "CONFLICT" });
});

it.each(["GRADUATED", "TRANSFERRED", "REVOKE", "RESTORE"] as const)("rejects %s as a retired source capability change", async (action) => {
  await retiredDepartedSource();
  await expect(changeSchoolDeparture(db, change(action, 2), head)).rejects.toMatchObject({ code: "CONFLICT" });
  expect((await db.schoolDeparture.findUniqueOrThrow({ where: { userId: person } })).revision).toBe(2);
});

it("rechecks actual staff authority for retired-source RETURN and leaves suspension independent", async () => {
  await retiredDepartedSource();
  await expect(changeSchoolDeparture(db, change("RETURN", 2), viewer)).rejects.toMatchObject({ code: "FORBIDDEN" });
  await db.user.update({ where: { id: admin }, data: { suspendedAt: new Date() } });
  await expect(changeSchoolDeparture(db, change("RETURN", 2), admin)).rejects.toMatchObject({ code: "FORBIDDEN" });
  await db.user.update({ where: { id: person }, data: { suspendedAt: new Date() } });
  await changeSchoolDeparture(db, change("RETURN", 2), head);
  await expect(requireParticipantSourceParticipation(db, "TUTOR", tutorId)).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect((await db.user.findUniqueOrThrow({ where: { id: person } })).suspendedAt).not.toBeNull();
});

it("requires a reviewed return before reinstating a departed learner's older removal", async () => {
  const removal = await db.tuteeRemovalRequest.create({
    data: { tuteeId: studentId, state: "APPROVED" },
  });
  await caller(head).departure.setState(change("TRANSFERRED"));
  await expect(
    caller(head).admin.reinstateTutee({ requestId: removal.id }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(
    (await db.tutee.findUniqueOrThrow({ where: { id: studentId } })).status,
  ).toBe("INACTIVE");
  expect(
    (
      await db.tuteeRemovalRequest.findUniqueOrThrow({
        where: { id: removal.id },
      })
    ).state,
  ).toBe("APPROVED");
  await caller(head).departure.setState(change("RETURN", 1));
  await caller(head).admin.reinstateTutee({ requestId: removal.id });
  expect(
    (await db.tutee.findUniqueOrThrow({ where: { id: studentId } })).status,
  ).toBe("PENDING");
});

it.each(["GRADUATED", "TRANSFERRED"] as const)(
  "%s keeps history while granting viewer-equivalent responses",
  async (action) => {
    await caller(head).departure.setState(change(action));
    expect(await caller().tutor.me()).toMatchObject({ status: action });
    const observer = await caller().admin.tutors();
    expect(observer).toEqual(await caller(viewer).admin.tutors());
    expect(JSON.stringify(observer)).not.toContain(
      "private-tutor@example.test",
    );
    await expect(
      caller().tutor.setAvailability({ slotIds: [] }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      caller().admin.createSubject({ name: "Illegal" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(
      await db.user.findUniqueOrThrow({ where: { id: person } }),
    ).toMatchObject({ role: "TUTOR", tutorId, studentId });
  },
);
it("lets Admin review participant departure requests without granting access early", async () => {
  const input = {
    action: "TRANSFERRED" as const,
    expectedRevision: 0,
    explanation: "Synthetic departure review",
  };
  const proposal = await caller().departure.request(input);
  await expect(caller().admin.tutors()).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  await caller(admin).approval.decide({
    id: proposal.id,
    approve: true,
    note: "Confirmed school transfer",
  });
  expect((await caller().departure.state()).departure?.reason).toBe(
    "TRANSFERRED",
  );
});
it("supports tutee-only departure, revocation and return without inventing a tutor", async () => {
  await db.user.update({
    where: { id: person },
    data: { tutorId: null, role: "STUDENT", tutorAccessRevoked: true },
  });
  await caller(head).departure.setState(change("TRANSFERRED"));
  expect((await caller().departure.state()).access.canReadManagement).toBe(
    true,
  );
  await caller(head).departure.setState(change("REVOKE", 1));
  await expect(caller().admin.tutors()).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  await expect(
    caller().departure.request({
      action: "RESTORE",
      expectedRevision: 2,
      explanation: "Bypass",
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await caller(head).departure.setState(change("RESTORE", 2));
  expect((await caller().departure.state()).access.canReadManagement).toBe(
    true,
  );
  await caller(head).departure.setState(change("RETURN", 3));
  expect((await caller().departure.state()).access.canReadManagement).toBe(
    false,
  );
  expect(
    (await db.user.findUniqueOrThrow({ where: { id: person } })).tutorId,
  ).toBeNull();
  expect(
    (await db.tutee.findUniqueOrThrow({ where: { id: studentId } })).status,
  ).toBe("INACTIVE");
  expect(await db.schoolDepartureEvent.count()).toBe(4);
});
it("return requires activation and never restores revoked tutor permissions", async () => {
  await caller(head).departure.setState(change("GRADUATED"));
  await caller(head).departure.setState(change("RETURN", 1));
  expect((await caller().tutor.me()).status).toBe("PENDING");
  await caller(head).departure.setState(change("TRANSFERRED", 2));
  await db.user.update({
    where: { id: person },
    data: { tutorAccessRevoked: true },
  });
  await caller(head).departure.setState(change("RETURN", 3));
  await expect(caller().tutor.me()).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
});
it("deactivates active crew membership on departure while retaining translator and management grants independently", async () => {
  await db.user.update({
    where: { id: person },
    data: { role: "ADMIN", crewStatus: "ACTIVE", canTranslate: true },
  });
  await caller(head).departure.setState(change("TRANSFERRED"));
  expect(
    await db.user.findUniqueOrThrow({ where: { id: person } }),
  ).toMatchObject({ role: "ADMIN", crewStatus: "INACTIVE", canTranslate: true });
  expect((await caller().departure.state()).access).toMatchObject({
    canReadManagement: true,
    managementReadOnly: false,
  });
});
it("honors live suspension and revocation despite stale elevated session claims", async () => {
  await caller(head).departure.setState(change("GRADUATED"));
  await db.user.update({
    where: { id: person },
    data: { suspendedAt: new Date() },
  });
  await expect(caller().admin.tutors()).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  await db.user.update({
    where: { id: person },
    data: { suspendedAt: null, tutorAccessRevoked: true },
  });
  await expect(caller().admin.tutors()).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
});
it("raw roster graduation and academic reports do not grant portal access", async () => {
  await db.tutor.update({
    where: { id: tutorId },
    data: { status: "GRADUATED", academicallyGraduated: true },
  });
  await db.academicProfile.create({
    data: { userId: person, status: "GRADUATED" },
  });
  await expect(caller().admin.tutors()).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
});
it("serializes concurrent decisions and rolls back stale attempts", async () => {
  const outcomes = await Promise.allSettled([
    changeSchoolDeparture(db, change("GRADUATED"), head),
    changeSchoolDeparture(db, change("TRANSFERRED"), head),
  ]);
  expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
  expect(await db.schoolDepartureEvent.count()).toBe(1);
});
it("masks private reasons and registration codes, including unmasked report requests", async () => {
  await db.serviceHourAdjustment.create({
    data: {
      tutorId,
      month: "2026-09",
      schoolYear: "26-27",
      quarter: "Q1",
      amount: 1,
      type: "EXTRA",
      reason: "PRIVATE_STAFF_NOTE",
    },
  });
  await db.registrationCode.create({
    data: {
      code: "PRIVATE_INVITATION_CODE",
      kind: "TUTOR",
      expiresAt: new Date("2099-01-01"),
      issuedById: head,
    },
  });
  await caller(head).departure.setState(change("GRADUATED"));
  for (const id of [person, viewer]) {
    expect(JSON.stringify(await caller(id).admin.adjustments())).not.toContain(
      "PRIVATE_STAFF_NOTE",
    );
    expect(
      JSON.stringify(await caller(id).admin.registrationCodes()),
    ).not.toContain("PRIVATE_INVITATION_CODE");
    const report = await caller(id).admin.periodReport({
      schoolYear: "26-27",
      depth: "full",
      maskPii: false,
    });
    expect(JSON.stringify(report)).not.toContain("PRIVATE_STAFF_NOTE");
    expect(JSON.stringify(report)).not.toContain("private-tutor@example.test");
  }
});
it("blocks roster shortcuts and preserves departure after a rejected stale proposal", async () => {
  await caller(head).departure.setState(change("TRANSFERRED"));
  const student = await db.tutee.findUniqueOrThrow({
    where: { id: studentId },
  });
  await expect(
    caller(head).admin.setTuteeStatus({
      id: studentId,
      status: "ACTIVE",
      expectedUpdatedAt: student.updatedAt,
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    caller(head).admin.setUserCanTutor({ userId: person, canTutor: true }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    caller(head).departure.setState(change("RETURN", 0)),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect((await caller().departure.state()).departure?.reason).toBe(
    "TRANSFERRED",
  );
});
it("detaches current assignments across owned profiles but preserves past pairing history", async () => {
  const current = await db.term.findFirstOrThrow({ where: { active: true } });
  const past = await db.term.create({
    data: { schoolYear: "25-26", quarter: "Q4", name: "Past" },
  });
  const learner = await db.tutee.create({
    data: { englishName: "Affected learner", status: "ACTIVE" },
  });
  const second = await db.tutee.create({
    data: { englishName: "Owned prior profile", status: "ACTIVE" },
  });
  await db.studentProfileOwnership.create({
    data: { userId: person, tuteeId: second.id },
  });
  for (const termId of [current.id, past.id])
    await db.pairing.create({
      data: {
        tutorId,
        termId,
        subject: "History",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 960,
        tutees: {
          create: [learner.id, studentId, second.id].map((tuteeId) => ({
            tuteeId,
          })),
        },
      },
    });
  await caller(head).departure.setState(change("TRANSFERRED"));
  expect(
    await db.pairingTutee.count({ where: { pairing: { termId: current.id } } }),
  ).toBe(0);
  expect(
    await db.pairingTutee.count({ where: { pairing: { termId: past.id } } }),
  ).toBe(3);
  expect(
    (await db.tutee.findUniqueOrThrow({ where: { id: learner.id } })).status,
  ).toBe("PENDING");
  expect(
    (await db.tutee.findUniqueOrThrow({ where: { id: second.id } })).status,
  ).toBe("INACTIVE");
});

it.each(["GRADUATED", "TRANSFERRED"] as const)(
  "%s keeps multi-tutor tutees ACTIVE when another eligible active-term tutor still serves them",
  async (action) => {
    const current = await db.term.findFirstOrThrow({ where: { active: true } });
    const [activeTutor, rosterOnlyTutor, returnedTutor] = await Promise.all([
      db.tutor.create({
        data: { englishName: "Remaining Active Tutor", status: "ACTIVE" },
      }),
      db.tutor.create({
        data: { englishName: "Roster Only Tutor", status: "ACTIVE" },
      }),
      db.tutor.create({
        data: { englishName: "Returned Active Tutor", status: "ACTIVE" },
      }),
    ]);
    await db.user.createMany({
      data: [
        {
          role: "TUTOR",
          tutorId: activeTutor.id,
          email: "remaining-active@example.test",
          emailVerifiedAt: new Date(),
        },
        {
          id: "c194000000000000000000010",
          role: "TUTOR",
          tutorId: returnedTutor.id,
          email: "returned-active@example.test",
          emailVerifiedAt: new Date(),
        },
      ],
    });
    await db.schoolDeparture.create({
      data: {
        userId: "c194000000000000000000010",
        reason: null,
        revision: 2,
        source: "HEAD",
      },
    });
    const [onlyDeparting, withActiveUser, withRosterOnly, withReturned] =
      await Promise.all([
        db.tutee.create({
          data: { englishName: "Single Tutor Tutee", status: "ACTIVE" },
        }),
        db.tutee.create({
          data: { englishName: "Multi Tutor Tutee", status: "ACTIVE" },
        }),
        db.tutee.create({
          data: { englishName: "Roster Tutor Tutee", status: "ACTIVE" },
        }),
        db.tutee.create({
          data: { englishName: "Returned Tutor Tutee", status: "ACTIVE" },
        }),
      ]);
    const departingPairing = await db.pairing.create({
      data: {
        tutorId,
        termId: current.id,
        subject: "Calculus",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 960,
        tutees: {
          create: [
            onlyDeparting.id,
            withActiveUser.id,
            withRosterOnly.id,
            withReturned.id,
          ].map((tuteeId) => ({ tuteeId })),
        },
      },
    });
    const survivingPairing = await db.pairing.create({
      data: {
        tutorId: activeTutor.id,
        termId: current.id,
        subject: "Physics",
        dayOfWeek: 2,
        startMin: 900,
        endMin: 960,
        tutees: { create: [{ tuteeId: withActiveUser.id }] },
      },
    });
    await db.pairing.create({
      data: {
        tutorId: rosterOnlyTutor.id,
        termId: current.id,
        subject: "Chemistry",
        dayOfWeek: 3,
        startMin: 900,
        endMin: 960,
        tutees: { create: [{ tuteeId: withRosterOnly.id }] },
      },
    });
    await db.pairing.create({
      data: {
        tutorId: returnedTutor.id,
        termId: current.id,
        subject: "Biology",
        dayOfWeek: 4,
        startMin: 900,
        endMin: 960,
        tutees: { create: [{ tuteeId: withReturned.id }] },
      },
    });

    await changeSchoolDeparture(db, change(action), head);

    expect(
      await db.pairingTutee.count({ where: { pairingId: departingPairing.id } }),
    ).toBe(0);
    expect(
      await db.pairingTutee.count({ where: { pairingId: survivingPairing.id } }),
    ).toBe(1);
    expect(
      (await db.tutee.findUniqueOrThrow({ where: { id: onlyDeparting.id } }))
        .status,
    ).toBe("PENDING");
    expect(
      (await db.tutee.findUniqueOrThrow({ where: { id: withActiveUser.id } }))
        .status,
    ).toBe("ACTIVE");
    expect(
      (await db.tutee.findUniqueOrThrow({ where: { id: withRosterOnly.id } }))
        .status,
    ).toBe("ACTIVE");
    expect(
      (await db.tutee.findUniqueOrThrow({ where: { id: withReturned.id } }))
        .status,
    ).toBe("ACTIVE");
  },
);

it("requeues tutees to PENDING when their only other pairing is inactive-term, superseded, or with an ineligible tutor", async () => {
  const current = await db.term.findFirstOrThrow({ where: { active: true } });
  const past = await db.term.create({
    data: { schoolYear: "25-26", quarter: "Q4", name: "Past", active: false },
  });
  const [
    pastTermTutor,
    inactiveTutor,
    revokedTutor,
    suspendedTutor,
    retiredTutor,
    voidedTutor,
    departedUserTutor,
    supersededSourceTutor,
    supersededTargetTutor,
  ] = await Promise.all([
    db.tutor.create({ data: { englishName: "Past Term Tutor", status: "ACTIVE" } }),
    db.tutor.create({ data: { englishName: "Inactive Tutor", status: "OPTED_OUT" } }),
    db.tutor.create({ data: { englishName: "Revoked Tutor", status: "ACTIVE" } }),
    db.tutor.create({ data: { englishName: "Suspended Tutor", status: "ACTIVE" } }),
    db.tutor.create({ data: { englishName: "Retired Tutor", status: "ACTIVE" } }),
    db.tutor.create({ data: { englishName: "Voided Tutor", status: "ACTIVE" } }),
    db.tutor.create({ data: { englishName: "Departed User Tutor", status: "ACTIVE" } }),
    db.tutor.create({ data: { englishName: "Superseded Source Tutor", status: "ACTIVE" } }),
    db.tutor.create({ data: { englishName: "Superseded Target Tutor", status: "ACTIVE" } }),
  ]);
  await db.user.createMany({
    data: [
      {
        role: "TUTOR",
        tutorId: revokedTutor.id,
        tutorAccessRevoked: true,
        email: "revoked-other@example.test",
        emailVerifiedAt: new Date(),
      },
      {
        role: "TUTOR",
        tutorId: suspendedTutor.id,
        suspendedAt: new Date(),
        email: "suspended-other@example.test",
        emailVerifiedAt: new Date(),
      },
      {
        role: "TUTOR",
        tutorId: retiredTutor.id,
        mergedIntoId: viewer,
        email: "retired-other@example.test",
        emailVerifiedAt: new Date(),
      },
      {
        role: "TUTOR",
        tutorId: voidedTutor.id,
        recoveryVoidedAt: new Date(),
        email: "voided-other@example.test",
        emailVerifiedAt: new Date(),
      },
      {
        id: "c194000000000000000000020",
        role: "TUTOR",
        tutorId: departedUserTutor.id,
        email: "departed-other@example.test",
        emailVerifiedAt: new Date(),
      },
    ],
  });
  await db.schoolDeparture.create({
    data: {
      userId: "c194000000000000000000020",
      reason: "TRANSFERRED",
      revision: 1,
      source: "HEAD",
    },
  });

  const [
    pastTermTutee,
    inactiveTutorTutee,
    revokedTutorTutee,
    suspendedTutorTutee,
    retiredTutorTutee,
    voidedTutorTutee,
    departedUserTutee,
    supersededPairingTutee,
  ] = await Promise.all([
    db.tutee.create({ data: { englishName: "Past Term Tutee", status: "ACTIVE" } }),
    db.tutee.create({ data: { englishName: "Inactive Tutor Tutee", status: "ACTIVE" } }),
    db.tutee.create({ data: { englishName: "Revoked Tutor Tutee", status: "ACTIVE" } }),
    db.tutee.create({ data: { englishName: "Suspended Tutor Tutee", status: "ACTIVE" } }),
    db.tutee.create({ data: { englishName: "Retired Tutor Tutee", status: "ACTIVE" } }),
    db.tutee.create({ data: { englishName: "Voided Tutor Tutee", status: "ACTIVE" } }),
    db.tutee.create({ data: { englishName: "Departed User Tutee", status: "ACTIVE" } }),
    db.tutee.create({ data: { englishName: "Superseded Pairing Tutee", status: "ACTIVE" } }),
  ]);

  const allAffected = [
    pastTermTutee,
    inactiveTutorTutee,
    revokedTutorTutee,
    suspendedTutorTutee,
    retiredTutorTutee,
    voidedTutorTutee,
    departedUserTutee,
    supersededPairingTutee,
  ];
  await db.pairing.create({
    data: {
      tutorId,
      termId: current.id,
      subject: "English",
      dayOfWeek: 1,
      startMin: 900,
      endMin: 960,
      tutees: { create: allAffected.map((t) => ({ tuteeId: t.id })) },
    },
  });
  const pastPairing = await db.pairing.create({
    data: {
      tutorId: pastTermTutor.id,
      termId: past.id,
      subject: "English",
      dayOfWeek: 2,
      startMin: 900,
      endMin: 960,
      tutees: { create: [{ tuteeId: pastTermTutee.id }] },
    },
  });
  for (const [otherTutorId, tuteeId, dayOfWeek] of [
    [inactiveTutor.id, inactiveTutorTutee.id, 2],
    [revokedTutor.id, revokedTutorTutee.id, 3],
    [suspendedTutor.id, suspendedTutorTutee.id, 4],
    [retiredTutor.id, retiredTutorTutee.id, 5],
    [voidedTutor.id, voidedTutorTutee.id, 2],
    [departedUserTutor.id, departedUserTutee.id, 3],
  ] as const) {
    await db.pairing.create({
      data: {
        tutorId: otherTutorId,
        termId: current.id,
        subject: "Math",
        dayOfWeek,
        startMin: 960,
        endMin: 1020,
        tutees: { create: [{ tuteeId }] },
      },
    });
  }
  const supersededSource = await db.pairing.create({
    data: {
      tutorId: supersededSourceTutor.id,
      termId: current.id,
      subject: "Math",
      dayOfWeek: 4,
      startMin: 960,
      endMin: 1020,
      tutees: { create: [{ tuteeId: supersededPairingTutee.id }] },
    },
  });
  const supersededTarget = await db.pairing.create({
    data: {
      tutorId: supersededTargetTutor.id,
      termId: current.id,
      subject: "Math",
      dayOfWeek: 5,
      startMin: 960,
      endMin: 1020,
    },
  });
  await db.pairingExecutionSuccessor.create({
    data: {
      sourcePairingId: supersededSource.id,
      targetPairingId: supersededTarget.id,
      receiptId: "synthetic-departure-superseded",
      effectiveAt: new Date(),
    },
  });

  await changeSchoolDeparture(db, change("TRANSFERRED"), head);

  for (const tutee of allAffected) {
    expect(
      (await db.tutee.findUniqueOrThrow({ where: { id: tutee.id } })).status,
    ).toBe("PENDING");
  }
  expect(
    await db.pairingTutee.count({ where: { pairingId: pastPairing.id } }),
  ).toBe(1);
});

it.each(["GRADUATED", "TRANSFERRED"] as const)(
  "departure (%s) deactivates active Crew, denies pending CrewStatusRequests, and closes pending StudentSignupAppeals (#1111)",
  async (action) => {
    await db.user.update({
      where: { id: person },
      data: { crewStatus: "ACTIVE" },
    });
    const crewReq = await db.crewStatusRequest.create({
      data: { userId: person, kind: "OPT_OUT", state: "PENDING" },
    });
    const activeTerm = await db.term.findFirstOrThrow({
      where: { active: true },
    });
    const policy = await currentPolicy(db, "tutee-policy");
    const survey = await db.studentSurvey.create({
      data: {
        email: "participant194@example.test",
        tokenHash: `dep-appeal-${action}`,
        expiresAt: new Date(Date.now() + 86_400_000),
        state: "OPEN",
        intakeTermId: activeTerm.id,
        tuteeId: studentId,
        policyRevision: policy.revision,
        policySnapshot: policy.documents,
        invalidityVersion: 1,
        invalidatedAt: new Date(),
        payload: {},
        currentPayload: {},
      },
    });
    const appeal = await db.studentSignupAppeal.create({
      data: {
        surveyId: survey.id,
        invalidityVersion: 1,
        actorUserId: person,
        reason: "Pending appeal before departure",
        inputHash: `hash-${action}`,
        state: "PENDING",
      },
    });

    await caller(head).departure.setState(change(action));

    expect(
      (await db.user.findUniqueOrThrow({ where: { id: person } })).crewStatus,
    ).toBe("INACTIVE");
    expect(
      await db.crewStatusRequest.findUniqueOrThrow({ where: { id: crewReq.id } }),
    ).toMatchObject({
      state: "DENIED",
      decidedByName: "School departure",
    });
    expect(
      await db.studentSurvey.findUniqueOrThrow({ where: { id: survey.id } }),
    ).toMatchObject({ state: "ABORTED" });
    expect(
      await db.studentSignupAppeal.findUniqueOrThrow({ where: { id: appeal.id } }),
    ).toMatchObject({
      state: "REJECTED",
      resolvedByUserId: head,
    });
  },
);

it("blocks VIEWER departure requests, enforces one pending request per user, and rate-limits churn (#1068)", async () => {
  await expect(
    caller(viewer).departure.request({
      action: "GRADUATED",
      expectedRevision: 0,
      explanation: "Viewer attempting departure",
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await db.approvalRequest.count()).toBe(0);

  const first = await caller(person).departure.request({
    action: "TRANSFERRED",
    expectedRevision: 0,
    explanation: "First departure explanation",
  });
  // Exact repeat returns the existing pending request idempotently.
  const exactRepeat = await caller(person).departure.request({
    action: "TRANSFERRED",
    expectedRevision: 0,
    explanation: "First departure explanation",
  });
  expect(exactRepeat.id).toBe(first.id);

  // Varying explanation cannot bypass deduplication or flood reviewer notifications.
  const notificationsBefore = await db.notification.count();
  await expect(
    caller(person).departure.request({
      action: "TRANSFERRED",
      expectedRevision: 0,
      explanation: "Altered explanation attempting duplicate queue entry",
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await db.approvalRequest.count({ where: { state: "PENDING" } })).toBe(1);
  expect(await db.notification.count()).toBe(notificationsBefore);

  // After rejection, a fresh request succeeds until the per-user rate limit is reached.
  await caller(admin).approval.decide({
    id: first.id,
    approve: false,
    note: "Declined for retry test",
  });
  for (let i = 3; i < DEPARTURE_REQUEST_RATE_LIMIT.max; i++) {
    const req = await caller(person).departure.request({
      action: "TRANSFERRED",
      expectedRevision: 0,
      explanation: `Retry ${i}`,
    });
    await caller(admin).approval.decide({
      id: req.id,
      approve: false,
      note: "Declined",
    });
  }
  await expect(
    caller(person).departure.request({
      action: "TRANSFERRED",
      expectedRevision: 0,
      explanation: "Over rate limit",
    }),
  ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
});
