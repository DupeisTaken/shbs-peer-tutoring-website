import { afterAll, beforeEach, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
vi.mock("~/server/auth", () => ({ auth: async () => null }));
import { createCaller } from "~/server/api/root";
import { getDashboardTriage } from "~/server/admin/queue-counts";
import { db } from "~/server/db";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { resetTestDatabase } from "~/test/db-reset";

const ADMIN_ID = "c000000000000000000000927";
const HEAD_ID = "c000000000000000000000928";
const COORD_ID = "c000000000000000000000929";
const VIEWER_ID = "c000000000000000000000930";
const DEPARTED_ID = "c000000000000000000000931";

function callerFor(role: Session["role"], id: string) {
  return createCaller({
    db,
    headers: new Headers(),
    session: {
      user: { id, name: role },
      role,
      tutorId: null,
      expires: "2099-01-01",
    },
  });
}

function surveyPayload(email: string, name: string, subjectId: string) {
  return {
    englishName: name,
    email,
    firstChoiceId: subjectId,
    agreed: true,
    policyRevision: "test-rev",
  };
}

beforeEach(async () => {
  assertIsolatedTestDatabase(process.env.DATABASE_URL);
  if (new URL(process.env.DATABASE_URL!).pathname !== "/shbs_shipping_test") {
    throw new Error("navQueueCounts tests require serial local shbs_shipping_test");
  }
  await resetTestDatabase(db);

  await db.user.createMany({
    data: [
      { id: ADMIN_ID, email: "admin-nav@example.test", emailVerifiedAt: new Date(), role: "ADMIN", name: "Admin" },
      { id: HEAD_ID, email: "head-nav@example.test", emailVerifiedAt: new Date(), role: "HEAD", name: "Head" },
      { id: COORD_ID, email: "coord-nav@example.test", emailVerifiedAt: new Date(), role: "COORDINATOR", name: "Coord" },
      { id: VIEWER_ID, email: "viewer-nav@example.test", emailVerifiedAt: new Date(), role: "VIEWER", name: "Viewer" },
      { id: DEPARTED_ID, email: "departed-nav@example.test", emailVerifiedAt: new Date(), role: "STUDENT", name: "Departed" },
    ],
  });
  await db.schoolDeparture.create({
    data: {
      userId: DEPARTED_ID,
      reason: "GRADUATED",
      effectiveAt: new Date("2026-06-01T00:00:00Z"),
      confirmedAt: new Date("2026-06-01T00:00:00Z"),
      confirmedById: HEAD_ID,
      source: "STAFF",
    },
  });
});

afterAll(() => db.$disconnect());

it("returns role- and feature-scoped queue counts matching Activity rules and blocks read-only observers", async () => {
  const term = await db.term.create({
    data: { name: "26-27 Q1", schoolYear: "26-27", quarter: "Q1", active: true },
  });
  const subject = await db.subject.create({ data: { name: "Math" } });
  const tutor = await db.tutor.create({
    data: { englishName: "Tutor One", status: "ACTIVE" },
  });
  const linkedTutee = await db.tutee.create({
    data: { englishName: "Linked Pending", status: "PENDING" },
  });
  const legacyPending = await db.tutee.create({
    data: { englishName: "Legacy Pending", status: "PENDING" },
  });
  const unverifiedLegacy = await db.tutee.create({
    data: {
      englishName: "Unverified Legacy",
      email: "unverified-legacy@example.test",
      status: "PENDING",
    },
  });
  await db.user.create({
    data: {
      email: "unverified-legacy@example.test",
      emailVerifiedAt: null,
      role: "STUDENT",
      studentId: unverifiedLegacy.id,
      name: "Unverified Legacy",
    },
  });
  const invalidLegacy = await db.tutee.create({
    data: { englishName: "Invalid Legacy", status: "PENDING" },
  });
  await db.tuteeRequestInvalidity.create({
    data: {
      tuteeId: invalidLegacy.id,
      invalidReason: "Duplicate entry",
      invalidatedAt: new Date(),
      invalidatedById: ADMIN_ID,
      invalidatedByName: "Admin",
    },
  });

  // Unverified survey + confirmed survey linked to linkedTutee + invalid survey (excluded).
  const unverifiedSurvey = await db.studentSurvey.create({
    data: {
      intakeTermId: term.id,
      email: "unverified@example.test",
      payload: surveyPayload("unverified@example.test", "Unverified Student", subject.id),
      policyRevision: "test-rev",
      policySnapshot: [],
      tokenHash: "unverified-nav-token",
      expiresAt: new Date("2099-01-01T00:00:00Z"),
    },
  });
  await db.studentSurvey.create({
    data: {
      intakeTermId: term.id,
      email: "confirmed@example.test",
      payload: surveyPayload("confirmed@example.test", "Confirmed Student", subject.id),
      policyRevision: "test-rev",
      policySnapshot: [],
      tokenHash: "confirmed-nav-token",
      confirmedAt: new Date(),
      tuteeId: linkedTutee.id,
      expiresAt: new Date("2099-01-01T00:00:00Z"),
    },
  });
  await db.studentSurvey.create({
    data: {
      intakeTermId: term.id,
      email: "invalid@example.test",
      payload: surveyPayload("invalid@example.test", "Invalid Survey", subject.id),
      policyRevision: "test-rev",
      policySnapshot: [],
      tokenHash: "invalid-nav-token",
      invalidatedAt: new Date(),
      expiresAt: new Date("2099-01-01T00:00:00Z"),
    },
  });
  await db.studentRequestReview.create({
    data: {
      surveyId: unverifiedSurvey.id,
      kind: "SCHEDULE_CONFLICT",
      requestedByUserId: ADMIN_ID,
      reason: "Time mismatch",
    },
  });

  // 1 open valid tutor application + 1 invalidated (excluded) + 1 accepted (excluded).
  await db.tutorApplication.createMany({
    data: [
      { name: "Open App", email: "open@example.test", status: "PENDING" },
      {
        name: "Invalid App",
        email: "invalid-app@example.test",
        status: "PENDING",
        invalidatedAt: new Date(),
      },
      { name: "Accepted App", email: "accepted@example.test", status: "ACCEPTED" },
    ],
  });
  await db.tutorStatusRequest.create({
    data: { tutorId: tutor.id, kind: "OPT_OUT", state: "PENDING" },
  });
  await db.tuteeRemovalRequest.create({
    data: { tuteeId: legacyPending.id, kind: "VOLUNTARY", state: "PENDING" },
  });
  const card = await db.disciplinaryCard.create({
    data: {
      tuteeId: legacyPending.id,
      color: "YELLOW",
      source: "TUTOR",
      reviewStatus: "VALID",
      reason: "Late",
    },
  });
  await db.studentAppeal.create({
    data: {
      studentId: legacyPending.id,
      cardId: card.id,
      body: "Appeal reason",
    },
  });
  const pairing = await db.pairing.create({
    data: {
      termId: term.id,
      tutorId: tutor.id,
      subject: "Math",
      dayOfWeek: 1,
      startMin: 930,
      endMin: 975,
    },
  });
  const session = await db.session.create({
    data: {
      pairingId: pairing.id,
      tutorId: tutor.id,
      date: new Date("2026-10-01T00:00:00Z"),
      month: "2026-10",
      startMin: 930,
      endMin: 975,
      schoolYear: "26-27",
      quarter: "Q1",
      durationMin: 45,
      shFactor: 2,
      tutorStatus: "PRESENT",
      shCount: 1,
    },
  });
  await db.sessionFlag.create({
    data: {
      sessionId: session.id,
      tutorId: tutor.id,
      expected: 2,
      observed: 0,
      state: "PENDING",
    },
  });
  await db.approvalRequest.create({
    data: {
      requesterId: COORD_ID,
      requesterName: "Coord",
      operation: "admin.setTutorStatus",
      payload: {},
      fingerprint: "nav-counts-fp",
      targets: {},
    },
  });

  // Admin & Head see all enabled queues including approvals; unverified signups (survey + legacy) are excluded.
  const adminCounts = await callerFor("ADMIN", ADMIN_ID).admin.navQueueCounts();
  expect(adminCounts).toEqual({
    // (1 confirmed survey + 1 non-linked verified/unknown legacy pending) + 1 review = 3
    signupRequests: 3,
    tutorApplications: 1,
    tutorRequests: 1,
    tuteeRequests: 1,
    studentSupport: 1,
    sessionFlags: 1,
    crewReview: 0,
    approvals: 1,
    activity: 9,
  });
  expect(await callerFor("HEAD", HEAD_ID).admin.navQueueCounts()).toEqual(adminCounts);

  // Coordinator sees their permitted queues, NEVER the collective approvals count.
  const coordCounts = await callerFor("COORDINATOR", COORD_ID).admin.navQueueCounts();
  expect(coordCounts.approvals).toBeUndefined();
  expect(coordCounts).toEqual({
    signupRequests: 3,
    tutorApplications: 1,
    tutorRequests: 1,
    tuteeRequests: 1,
    studentSupport: 1,
    sessionFlags: 1,
    crewReview: 0,
    activity: 8,
  });

  // Viewer and departure observers are strictly rejected from staff queue counts,
  // but still receive the shared integer Pending Signups count matching Activity.
  await expect(
    callerFor("VIEWER", VIEWER_ID).admin.navQueueCounts(),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    callerFor("STUDENT", DEPARTED_ID).admin.navQueueCounts(),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });

  // Shared Pending Signups rule (1 confirmed survey + 1 non-linked legacy = 2;
  // excludes unverified survey, unverified legacy tutee, invalid legacy tutee,
  // and survey-linked tutee) applies to everyone.
  for (const [role, id] of [
    ["HEAD", HEAD_ID],
    ["ADMIN", ADMIN_ID],
    ["COORDINATOR", COORD_ID],
    ["VIEWER", VIEWER_ID],
    ["STUDENT", DEPARTED_ID],
  ] as const) {
    expect(await callerFor(role, id).admin.pendingSignupCount()).toEqual({
      count: 2,
    });
  }

  // Dashboard triage matches navQueueCounts.activity, omits unverified signups, and respects role permissions.
  const adminTriage = await getDashboardTriage(db, "ADMIN");
  expect(adminTriage.totalOpen).toBe(adminCounts.activity);
  expect(adminTriage.items.map((item) => item.key)).toContain("approvals");
  expect(adminTriage.items.map((item) => item.key)).not.toContain("unverified");

  const coordTriage = await getDashboardTriage(db, "COORDINATOR");
  expect(coordTriage.totalOpen).toBe(coordCounts.activity);
  expect(coordTriage.items.map((item) => item.key)).not.toContain("approvals");
  expect(coordTriage.items.map((item) => item.key)).not.toContain("unverified");

  expect(await getDashboardTriage(db, "VIEWER")).toEqual({
    totalOpen: 0,
    activeQueues: 0,
    items: [],
  });

  // Feature gates omit disabled module queues from counts and from the activity total.
  await db.programFeature.createMany({
    data: [
      { key: "CREW", enabled: false },
      { key: "DISCIPLINE", enabled: false },
    ],
  });
  const gatedCounts = await callerFor("ADMIN", ADMIN_ID).admin.navQueueCounts();
  // Session flags stay visible when CREW is off because attendance submission-warning flags
  // still hold service hours unconditionally (#1030).
  expect(gatedCounts.sessionFlags).toBe(1);
  expect(gatedCounts.crewReview).toBeUndefined();
  expect(gatedCounts.studentSupport).toBeUndefined();
  expect(gatedCounts).toEqual({
    signupRequests: 3,
    tutorApplications: 1,
    tutorRequests: 1,
    tuteeRequests: 1,
    sessionFlags: 1,
    approvals: 1,
    activity: 8,
  });
  const gatedTriage = await getDashboardTriage(db, "ADMIN");
  expect(gatedTriage.totalOpen).toBe(8);
  expect(gatedTriage.items.map((item) => item.key)).toContain("flags");
  expect(gatedTriage.items.map((item) => item.key)).not.toContain("crewApps");
  expect(gatedTriage.items.map((item) => item.key)).not.toContain("crewReq");
  expect(gatedTriage.items.map((item) => item.key)).not.toContain("studentAppeals");
  expect(gatedTriage.items.map((item) => item.key)).not.toContain("unverified");
});

it("keeps signup and activity badges at zero when only unverified signups exist", async () => {
  const term = await db.term.create({
    data: { name: "26-27 Q1", schoolYear: "26-27", quarter: "Q1", active: true },
  });
  const subject = await db.subject.create({ data: { name: "Math" } });
  await db.studentSurvey.create({
    data: {
      intakeTermId: term.id,
      email: "only-unverified@example.test",
      payload: surveyPayload(
        "only-unverified@example.test",
        "Only Unverified",
        subject.id,
      ),
      policyRevision: "test-rev",
      policySnapshot: [],
      tokenHash: "only-unverified-token",
      expiresAt: new Date("2099-01-01T00:00:00Z"),
    },
  });
  const unverifiedLegacy = await db.tutee.create({
    data: {
      englishName: "Only Unverified Legacy",
      email: "only-unverified-legacy@example.test",
      status: "PENDING",
    },
  });
  await db.user.create({
    data: {
      email: "only-unverified-legacy@example.test",
      emailVerifiedAt: null,
      role: "STUDENT",
      studentId: unverifiedLegacy.id,
      name: "Only Unverified Legacy",
    },
  });

  const adminCounts = await callerFor("ADMIN", ADMIN_ID).admin.navQueueCounts();
  expect(adminCounts.signupRequests).toBe(0);
  expect(adminCounts.activity).toBe(0);
  expect(await callerFor("ADMIN", ADMIN_ID).admin.pendingSignupCount()).toEqual({
    count: 0,
  });
  expect(await getDashboardTriage(db, "ADMIN")).toEqual({
    totalOpen: 0,
    activeQueues: 0,
    items: [],
  });
});
