import { createHash, randomUUID } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { db } from "~/server/db";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { currentPolicy } from "~/server/policy-acceptance";
import * as auditEvidence from "~/server/audit/evidence";
import {
  saveSchoolCalendar,
  saveSchoolCalendarHoliday,
  resetSchoolCalendar,
} from "~/server/program/school-calendar";
import { saveProgramCalendar, removeProgramCalendar } from "~/server/program/calendar";
import {
  getPeriodEndDateSettings,
  savePeriodEndDate,
} from "~/server/program/period-end-date";
import { assertRoomBlackoutAvailable } from "~/server/room-bookings";
import { changeSchoolDeparture } from "~/server/school-departure";
import * as transactionHelpers from "~/server/transactions";
import * as sessionNoticeWrites from "./notice-inserts";
import { plannedWindow, SESSION_REFRESH_BOUNDARY_ERROR, type PlanningTime } from "~/lib/session-planning";
import { schoolCalendarRangeDates } from "~/lib/school-calendar";
import { assertNoPublishedTuteeDeletion } from "./deletion-guards";
import { sessionCalendarFeed } from "~/server/session-planning-calendar";
import { sessionPlanningNoticeCopy } from "~/server/session-planning-notice-copy";
import { readPairingGroups, savePairingGroups } from "~/server/pairing-groups";
import {
  ensureSessionPlanningWindow,
  refreshTutorSessionPlanning,
  proposeSession,
  proposeSessionCancellation,
  respondSession,
  suggestSessionTime,
  requestSeparateSession,
  formalizeSeparateSessions,
  markSessionResponseDelivered,
  sweepSessionPlanning,
  sessionAttendanceContext,
  readSessionAgenda,
  readSessionAgendaHistory,
  previewSessionLocation,
  previewProgramCalendarImpact,
  readCurrentSessionReminderCohort,
  assertSessionPlanningWeeklyAvailable,
  releaseSessionLegacyParticipation,
  applyNewSessionSchedule,
} from ".";
import { createCaller } from "~/server/api/root";
import { resetTestDatabase } from "~/test/db-reset";

assertIsolatedTestDatabase(process.env.DATABASE_URL);
const admin = { id: "planning-admin-user" };
const tutor = { id: "planning-tutor-user", tutorId: "planning-tutor" };
const one = { id: "planning-one-user" },
  two = { id: "planning-two-user" };
const now = new Date("2026-10-26T00:00:00Z");
function signal() {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const time = (date = "2026-11-03") => ({ date, startMin: 900, online: false });
const read = (id: string) =>
  db.sessionPlanningRequest.findUniqueOrThrow({
    where: { id },
    include: { offers: { include: { responses: true } } },
  });
async function current(id: string) {
  const request = await read(id);
  return {
    request,
    offer: request.offers.find((offer) => offer.id === request.currentOfferId)!,
  };
}
async function source() {
  return db.sessionPlanCohort.findFirstOrThrow({
    where: { date: "2026-11-02", plan: { tutorId: tutor.tutorId } },
  });
}
async function propose(
  scope: "ONE" | "ALL" = "ONE",
  kind: "RESCHEDULE" | "EXTRA" = "RESCHEDULE",
  date?: string,
) {
  const cohort = await source();
  return proposeSession(db, tutor, {
    cohortId: cohort.id,
    expectedVersion: cohort.version,
    clientKey: randomUUID(),
    scope,
    kind,
    tuteeId: "planning-one",
    ...time(date),
  });
}
async function respond(
  id: string,
  actor: { id: string },
  decision: "ACCEPT" | "REJECT",
  alternative?: PlanningTime,
) {
  const { request, offer } = await current(id);
  return respondSession(db, actor, {
    requestId: id,
    offerId: offer.id,
    expectedVersion: request.version,
    clientKey: randomUUID(),
    decision,
    alternative,
  });
}

async function returnOneToOrdinaryCohort() {
  const original = await source();
  const first = await propose();
  await respond(first.id, one, "ACCEPT");
  const participant = await db.sessionPlanParticipant.findUniqueOrThrow({
    where: {
      planId_tuteeId: { planId: original.planId, tuteeId: "planning-one" },
    },
  });
  const away = await db.sessionPlanCohort.findUniqueOrThrow({
    where: { id: participant.cohortId! },
  });
  const back = await proposeSession(db, tutor, {
    cohortId: away.id,
    expectedVersion: away.version,
    clientKey: randomUUID(),
    scope: "ONE",
    kind: "RESCHEDULE",
    tuteeId: "planning-one",
    date: original.date,
    startMin: original.startMin,
    roomId: original.roomId,
    online: original.online,
  });
  await respond(back.id, one, "ACCEPT");
  return { original, participantId: participant.id };
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  // All destructive fixtures require the explicitly isolated local test database guard above.
  await resetTestDatabase(db);
  await db.programSettings.create({ data: { timeZone: "Asia/Shanghai" } });
  await db.term.create({
    data: {
      id: "planning-term",
      name: "Synthetic",
      schoolYear: "26-27",
      quarter: "Q1",
      active: true,
      startDate: new Date("2026-10-01T00:00:00Z"),
      endDate: new Date("2026-12-01T00:00:00Z"),
    },
  });
  await db.tutor.create({
    data: {
      id: tutor.tutorId,
      englishName: "Synthetic Tutor",
      status: "ACTIVE",
    },
  });
  await db.tutee.createMany({
    data: [
      { id: "planning-one", englishName: "Synthetic One", status: "ACTIVE" },
      { id: "planning-two", englishName: "Synthetic Two", status: "ACTIVE" },
    ],
  });
  await db.user.createMany({
    data: [
      {
        id: admin.id,
        email: "planning-admin@example.test",
        role: "ADMIN",
        emailVerifiedAt: now,
      },
      {
        id: tutor.id,
        email: "planning-tutor@example.test",
        tutorId: tutor.tutorId,
        role: "TUTOR",
        emailVerifiedAt: now,
      },
      {
        id: one.id,
        email: "planning-one@example.test",
        studentId: "planning-one",
        tuteeMember: true,
        emailVerifiedAt: now,
      },
      {
        id: two.id,
        email: "planning-two@example.test",
        studentId: "planning-two",
        tuteeMember: true,
        emailVerifiedAt: now,
      },
    ],
  });
  await db.policyDocument.createMany({
    data: [
      {
        slug: "tutor-policy",
        locale: "en",
        title: "Synthetic policy",
        body: "Synthetic tutoring rules",
        version: "1",
      },
      {
        slug: "tutee-policy",
        locale: "en",
        title: "Synthetic tutee policy",
        body: "Synthetic tutee rules",
        version: "1",
      },
    ],
  });
  const [policy, tuteePolicy] = await Promise.all([
    currentPolicy(db, "tutor-policy"),
    currentPolicy(db, "tutee-policy"),
  ]);
  await db.policyAcceptance.createMany({
    data: [
      {
        userId: tutor.id,
        slug: "tutor-policy",
        revision: policy.revision,
        snapshot: policy.documents,
        signature: "Synthetic Tutor",
      },
      {
        userId: one.id,
        slug: "tutee-policy",
        revision: tuteePolicy.revision,
        snapshot: tuteePolicy.documents,
        signature: "Synthetic One",
      },
      {
        userId: two.id,
        slug: "tutee-policy",
        revision: tuteePolicy.revision,
        snapshot: tuteePolicy.documents,
        signature: "Synthetic Two",
      },
    ],
  });
  await db.pairing.create({
    data: {
      id: "planning-pairing",
      tutorId: tutor.tutorId,
      termId: "planning-term",
      subject: "Math",
      dayOfWeek: 1,
      startMin: 900,
      endMin: 945,
      scheduleConfirmed: true,
      roomMode: "NONE",
      tutees: {
        create: [{ tuteeId: "planning-one" }, { tuteeId: "planning-two" }],
      },
    },
  });
  await ensureSessionPlanningWindow(db, now);
});
afterEach(() => vi.useRealTimers());
afterAll(async () => {
  await db.$disconnect();
});

describe("scheduled program refresh boundary", () => {
  async function cutoff(executeAt: Date, state: "SCHEDULED" | "CANCELLED" | "BLOCKED" | "FAILED" | "COMPLETED" = "SCHEDULED") {
    return db.scheduledProgramRefresh.upsert({
      where: { sourceTermId: "planning-term" },
      create: {
        sourceTermId: "planning-term", sourceSchoolYear: "26-27", sourceQuarter: "Q1",
        destinationSchoolYear: "26-27", destinationQuarter: "Q2", semesterMode: false,
        executeAt, timeZone: "Asia/Shanghai", state, expectedPreparation: {}, updatedAt: new Date(),
        authorizedById: tutor.id, authorityRevision: 0,
      },
      update: { executeAt, state, updatedAt: new Date(), version: { increment: 1 } },
    });
  }
  const stored = (id: string) => db.sessionPlanCohort.findUniqueOrThrow({ where: { id } });

  it("does not generate old-quarter dates beyond the exact cutoff or report expected suppression as a failure", async () => {
    await db.$executeRawUnsafe('TRUNCATE "SessionPlan" CASCADE');
    await cutoff(new Date("2026-11-02T07:44:59.999Z"));
    expect((await ensureSessionPlanningWindow(db, now)).unavailable).toBe(0);
    expect(await db.sessionPlan.count({ where: { originalDate: "2026-11-02" } })).toBe(0);
    await cutoff(new Date("2026-11-02T07:45:00Z"));
    await ensureSessionPlanningWindow(db, now);
    expect(await db.sessionPlan.count({ where: { originalDate: "2026-11-02" } })).toBe(1);
  });

  it("suppresses already-published live sources, preserving status, consent and calendar identity on restoration", async () => {
    const original = await source();
    await db.sessionPlanParticipant.updateMany({ where: { cohortId: original.id }, data: { scheduleOverride: true } });
    const roster = await db.sessionPlanParticipant.findMany({ where: { cohortId: original.id }, orderBy: { id: "asc" } });
    await cutoff(new Date("2026-11-02T07:44:59.999Z"));
    await ensureSessionPlanningWindow(db, now);
    const hidden = await readSessionAgenda(db, tutor, "tutor", now);
    expect(hidden.cohorts.some((row) => row.id === original.id)).toBe(false);
    expect(hidden.weeklyPublication.unavailable).toBe(0);
    expect(await stored(original.id)).toMatchObject({ refreshSuppressed: true, status: "SCHEDULED" });
    expect((await db.sessionPlanParticipant.findMany({ where: { cohortId: original.id }, orderBy: { id: "asc" } })).map((row) => [row.id, row.status, row.scheduleOverride])).toEqual(roster.map((row) => [row.id, row.status, row.scheduleOverride]));
    await expect(propose()).rejects.toMatchObject({ code: "CONFLICT" });
    await cutoff(new Date("2026-11-10T00:00:00Z"), "CANCELLED");
    await ensureSessionPlanningWindow(db, now);
    const restored = await readSessionAgenda(db, tutor, "tutor", now);
    expect(restored.cohorts.find((row) => row.id === original.id)).toMatchObject({ status: "SCHEDULED" });
    expect(await stored(original.id)).toMatchObject({ refreshSuppressed: false, status: "SCHEDULED", version: original.version + 2 });
    expect(await db.session.count()).toBe(0);
  });

  it("invalidates a warm publication on schedule creation and state changes without disturbing internal metrics", async () => {
    for (let pass = 0; pass < 4; pass++) await ensureSessionPlanningWindow(db, now);
    const [clean] = await db.$queryRaw<{ count: bigint }[]>`SELECT count(*) FROM "SchedulingDirtyEvent" WHERE "publicationPending"`;
    expect(Number(clean!.count)).toBe(0);
    const original = await source();
    await cutoff(new Date("2026-10-30T00:00:00Z"));
    const dirty = await db.$queryRaw<{ sourceTable: string }[]>`SELECT "sourceTable" FROM "SchedulingDirtyEvent" WHERE "publicationPending"`;
    expect(dirty.some((row) => row.sourceTable === "ScheduledProgramRefresh")).toBe(true);
    expect(await ensureSessionPlanningWindow(db, now)).toHaveProperty("unavailable", 0);
    expect((await stored(original.id)).refreshSuppressed).toBe(true);
    await cutoff(new Date("2026-10-30T00:00:00Z"), "BLOCKED");
    await ensureSessionPlanningWindow(db, now);
    expect((await stored(original.id)).refreshSuppressed).toBe(false);
  });

  it("retains a zero-valued compatibility field for each personal agenda while unrelated global failures remain internal", async () => {
    const unrelated = await db.tutor.create({ data: {
      englishName: "Synthetic unrelated tutor", status: "ACTIVE",
    } });
    await db.user.create({ data: {
      name: "Synthetic unrelated tutor",
      email: `unrelated-${unrelated.id}@example.test`,
      role: "TUTOR",
      tutorId: unrelated.id,
      emailVerifiedAt: now,
    } });
    // A confirmed legacy arrangement with no current learners is a genuine
    // publisher failure, but is unrelated to every participant in this fixture.
    await db.pairing.create({ data: {
      tutorId: unrelated.id, termId: "planning-term", subject: "Synthetic unrelated subject",
      dayOfWeek: 2, startMin: 900, endMin: 945, scheduleConfirmed: true, roomMode: "NONE",
    } });
    expect((await ensureSessionPlanningWindow(db, now)).unavailable).toBe(1);
    for (const [actor, role] of [[tutor, "tutor"], [one, "tutee"], [two, "tutee"]] as const) {
      const agenda = await readSessionAgenda(db, actor, role, now);
      expect(agenda.weeklyPublication.unavailable).toBe(0);
    }
    expect((await ensureSessionPlanningWindow(db, now)).unavailable).toBe(1);
  });

  it("does not mint or churn SessionPlan revisions for active tutors without an eligible login account", async () => {
    const unlinked = await db.tutor.create({ data: {
      englishName: "Synthetic unlinked tutor", status: "ACTIVE",
    } });
    const learner = await db.tutee.create({ data: {
      englishName: "Synthetic unlinked learner", status: "ACTIVE", intakeTermId: "planning-term",
    } });
    const unlinkedPairing = await db.pairing.create({ data: {
      tutorId: unlinked.id, termId: "planning-term", subject: "Synthetic unlinked subject",
      dayOfWeek: 3, startMin: 900, endMin: 945, scheduleConfirmed: true, roomMode: "NONE",
      tutees: { create: [{ tuteeId: learner.id }] },
    } });
    for (let pass = 0; pass < 3; pass++) {
      await ensureSessionPlanningWindow(db, now);
    }
    expect(await db.sessionPlan.count({ where: { tutorId: unlinked.id } })).toBe(0);
    expect(await db.sessionPlanAssignment.count({ where: { pairingId: unlinkedPairing.id } })).toBe(0);
    const [dirty] = await db.$queryRaw<{ count: bigint }[]>`SELECT count(*) FROM "SchedulingDirtyEvent" WHERE "publicationPending"`;
    expect(Number(dirty!.count)).toBe(0);
  });

  it("hides a paused optional source past refresh and never admits an exception from it", async () => {
    const original = await source();
    await db.programCalendarDay.create({ data: { date: original.date, endDate: original.date, reason: "Synthetic pause", schedulingEffect: "PAUSE_REGULAR" } });
    await ensureSessionPlanningWindow(db, now);
    const before = await readSessionAgenda(db, one, "tutee", now);
    expect(before.cohorts.find((row) => row.id === original.id)).toMatchObject({ tutoringPaused: true, canArrangeException: true });
    await cutoff(new Date("2026-10-30T00:00:00Z"));
    expect((await readSessionAgenda(db, one, "tutee", now)).cohorts.some((row) => row.id === original.id)).toBe(false);
    const latest = await stored(original.id);
    await expect(proposeSession(db, tutor, { cohortId: latest.id, expectedVersion: latest.version, clientKey: randomUUID(), kind: "EXTRA", scope: "ALL", pausedOnly: true, ...time("2026-11-04") })).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("suppresses agreed extra sessions without rewriting accepted negotiation evidence", async () => {
    const request = await propose("ALL", "EXTRA", "2026-11-04");
    await respond(request.id, one, "ACCEPT");
    await respond(request.id, two, "ACCEPT");
    const extra = await db.sessionPlanCohort.findFirstOrThrow({ where: { plan: { kind: "EXTRA" }, status: "SCHEDULED" } });
    const accepted = await read(request.id);
    await cutoff(new Date("2026-11-03T00:00:00Z"));
    await ensureSessionPlanningWindow(db, now);
    const agenda = await readSessionAgenda(db, tutor, "tutor", now);
    expect(agenda.cohorts.some((row) => row.id === extra.id)).toBe(false);
    expect(await stored(extra.id)).toMatchObject({ refreshSuppressed: true, status: "SCHEDULED" });
    expect(await read(request.id)).toEqual(accepted);
    await cutoff(new Date("2026-11-03T00:00:00Z"), "CANCELLED");
    await ensureSessionPlanningWindow(db, now);
    expect(await stored(extra.id)).toMatchObject({ refreshSuppressed: false, status: "SCHEDULED" });
    expect(await read(request.id)).toEqual(accepted);
  });

  it.each(["CANCELLED", "BLOCKED", "FAILED", "COMPLETED"] as const)("does not treat a %s schedule as a planning cutoff", async (state) => {
    const original = await source();
    await cutoff(new Date("2026-10-30T00:00:00Z"), state);
    const agenda = await readSessionAgenda(db, tutor, "tutor", now);
    expect(agenda.cohorts.some((row) => row.id === original.id)).toBe(true);
    expect((await stored(original.id)).refreshSuppressed).toBe(false);
  });

  it("rejects new cross-boundary targets and makes an already-pending cross-boundary proposal stale", async () => {
    await cutoff(new Date("2026-11-03T07:44:59.999Z"));
    await expect(propose("ONE", "EXTRA")).rejects.toMatchObject({ code: "CONFLICT", message: SESSION_REFRESH_BOUNDARY_ERROR });
    // Admit an ordinary request before tightening the boundary, so a duplicate
    // request guard cannot stand in for validation of the cross-boundary time.
    await cutoff(new Date("2026-11-03T07:45:00Z"));
    const request = await propose();
    await cutoff(new Date("2026-11-03T07:44:59.999Z"));
    await sweepSessionPlanning(db, now);
    expect((await read(request.id)).status).toBe("STALE");
    expect(await db.sessionPlan.count({ where: { kind: "EXTRA" } })).toBe(0);
    await cutoff(new Date("2026-11-03T07:45:00Z"));
    await expect(propose("ONE", "EXTRA")).resolves.toHaveProperty("id");
  });

  it("makes a pending offer stale when only its source exceeds the refresh cutoff", async () => {
    const request = await propose("ALL", "RESCHEDULE", "2026-10-29");
    await cutoff(new Date("2026-10-30T00:00:00Z"));
    await expect(db.$transaction((tx) => assertSessionPlanningWeeklyAvailable(tx, {
      tutorId: tutor.tutorId, termId: "planning-term", dayOfWeek: 4, startMin: 900, tuteeIds: ["planning-one"],
    }, now))).resolves.toBeUndefined();
    await sweepSessionPlanning(db, now);
    expect((await read(request.id)).status).toBe("STALE");
  });

  it("keeps already-started evidence and attendance authority when a refresh is scheduled after publication", async () => {
    const original = await source();
    const started = new Date(original.startsAt.getTime() + 1);
    vi.setSystemTime(started);
    await cutoff(new Date(original.endsAt.getTime() - 1));
    await ensureSessionPlanningWindow(db, started);
    expect((await stored(original.id)).refreshSuppressed).toBe(false);
    const attendance = await db.$transaction((tx) => sessionAttendanceContext(tx, tutor, original.id, undefined, new Date(original.endsAt.getTime() + 1)));
    expect(attendance.tuteeIds.sort()).toEqual(["planning-one", "planning-two"]);
  });

  it.each([1, 46 * 60_000])("keeps a preannounced cutoff effective when maintenance first runs %s ms after the lesson starts", async (delay) => {
    const original = await source();
    await cutoff(new Date(original.endsAt.getTime() - 1));
    const late = new Date(original.startsAt.getTime() + delay);
    vi.setSystemTime(late);
    await expect(db.$transaction((tx) => sessionAttendanceContext(tx, tutor, original.id, undefined, new Date(original.endsAt.getTime() + 1)))).rejects.toMatchObject({ code: "CONFLICT" });
    await ensureSessionPlanningWindow(db, late);
    const agenda = await readSessionAgenda(db, tutor, "tutor", late);
    expect(agenda.cohorts.some((row) => row.id === original.id)).toBe(false);
    expect(await stored(original.id)).toMatchObject({ refreshSuppressed: true, status: "SCHEDULED" });
    expect(await db.session.count()).toBe(0);
  });

  it("preserves recorded attendance even when its future timestamp exceeds a newly scheduled cutoff", async () => {
    const original = await source();
    const recorded = await db.session.create({ data: {
      planningCohortId: original.id, pairingId: "planning-pairing", tutorId: tutor.tutorId,
      date: original.startsAt, startMin: original.startMin, endMin: original.endMin,
      durationMin: 45, shFactor: 1, shCount: 0.75, month: "2026-11", schoolYear: "26-27", quarter: "Q1",
    } });
    await cutoff(new Date("2026-10-30T00:00:00Z"));
    await ensureSessionPlanningWindow(db, now);
    expect((await stored(original.id)).refreshSuppressed).toBe(false);
    expect(await db.session.findUniqueOrThrow({ where: { id: recorded.id } })).toEqual(recorded);
  });

  it("retains calendar UIDs and increases revisions across cutoff cancellation and safe maintenance restoration", async () => {
    const original = await source();
    const token = createHash("sha256").update(randomUUID()).digest("base64url");
    await db.sessionCalendarToken.create({ data: { userId: tutor.id, tokenHash: createHash("sha256").update(token).digest("hex") } });
    const event = async () => {
      const feed = await sessionCalendarFeed(db, token, now);
      const record = feed!.split("BEGIN:VEVENT\r\n").find((row) => row.includes(`UID:cohort-${original.id}@shbs-session\r\n`))!;
      return { record, revision: Number(/SEQUENCE:(\d+)/.exec(record)![1]) };
    };
    const first = await event();
    await cutoff(new Date(original.endsAt.getTime() - 1));
    const projected = await event();
    expect(projected.record).toContain("STATUS:CANCELLED");
    expect(projected.revision).toBeGreaterThan(first.revision);
    expect((await stored(original.id)).refreshSuppressed).toBe(false);
    await ensureSessionPlanningWindow(db, now);
    const suppressed = await event();
    expect(suppressed.record).toContain("STATUS:CANCELLED");
    expect(suppressed.revision).toBeGreaterThan(projected.revision);
    await cutoff(new Date(original.endsAt.getTime() - 1), "CANCELLED");
    await ensureSessionPlanningWindow(db, now);
    const restored = await event();
    expect(restored.record).toContain("STATUS:CONFIRMED");
    expect(restored.revision).toBeGreaterThan(suppressed.revision);
  });

  it("allows restoring a suppressed dated commitment across a recurring room blackout", async () => {
    const original = await source();
    const room = await db.room.create({ data: { name: "Synthetic boundary room" } });
    await db.sessionPlanCohort.update({ where: { id: original.id }, data: { roomId: room.id, rescheduled: true } });
    await db.sessionPlanParticipant.updateMany({ where: { cohortId: original.id }, data: { scheduleOverride: true } });
    await cutoff(new Date("2026-10-30T00:00:00Z"));
    await ensureSessionPlanningWindow(db, now);
    await db.roomUnavailability.create({ data: { roomId: room.id, dayOfWeek: 1, startMin: 900, endMin: 945 } });
    await cutoff(new Date("2026-10-30T00:00:00Z"), "CANCELLED");
    await ensureSessionPlanningWindow(db, now);
    expect((await stored(original.id)).refreshSuppressed).toBe(false);
  });
});

describe("agreed extra-session cancellation", () => {
  async function extra(scope: "ONE" | "ALL" = "ALL") {
    const proposed = await propose(scope, "EXTRA");
    await respond(proposed.id, one, "ACCEPT");
    if (scope === "ALL") await respond(proposed.id, two, "ACCEPT");
    return db.sessionPlanCohort.findFirstOrThrow({
      where: { plan: { kind: "EXTRA" }, status: "SCHEDULED" },
      include: { participants: true },
    });
  }
  async function cancel(
    cohort: { id: string; version: number },
    scope: "ONE" | "ALL" = "ALL",
  ) {
    return proposeSessionCancellation(db, tutor, {
      cohortId: cohort.id,
      expectedVersion: cohort.version,
      clientKey: randomUUID(),
      scope,
      tuteeId: "planning-one",
    });
  }
  async function feed(userId: string) {
    // Feed capabilities use exactly 43 base64url characters, unlike receipt UUIDs.
    const token = createHash("sha256").update(randomUUID()).digest("base64url");
    await db.sessionCalendarToken.create({
      data: {
        userId,
        tokenHash: createHash("sha256").update(token).digest("hex"),
      },
    });
    return () => sessionCalendarFeed(db, token, now);
  }
  function event(calendar: string | null, uid: string) {
    return calendar
      ?.split("BEGIN:VEVENT\r\n")
      .find((part) => part.includes(`UID:${uid}\r\n`));
  }

  it("keeps a group extra until agreement, then cancels only that dated commitment with stable calendar identities", async () => {
    const original = await source();
    const cohort = await extra();
    const tutorFeed = await feed(tutor.id),
      oneFeed = await feed(one.id);
    const tutorUid = `cohort-${cohort.id}@shbs-session`;
    const oneUid = `commitment-${cohort.participants.find((row) => row.tuteeId === "planning-one")!.id}@shbs-session`;
    const before = event(await tutorFeed(), tutorUid);
    expect(before).toContain("STATUS:CONFIRMED");
    const request = await cancel(cohort);
    await respond(request.id, one, "ACCEPT");
    expect((await read(request.id)).status).toBe("PENDING");
    expect(
      await db.sessionPlanCohort.findUniqueOrThrow({
        where: { id: cohort.id },
      }),
    ).toMatchObject({ status: "SCHEDULED", version: cohort.version });
    const { request: pending, offer } = await current(request.id);
    const input = {
      requestId: request.id,
      offerId: offer.id,
      expectedVersion: pending.version,
      clientKey: randomUUID(),
      decision: "ACCEPT" as const,
    };
    await respondSession(db, two, input);
    await respondSession(db, two, input);
    expect((await read(request.id)).status).toBe("ACCEPTED");
    expect(
      await db.sessionPlanCohort.findUniqueOrThrow({
        where: { id: cohort.id },
      }),
    ).toMatchObject({ status: "CANCELLED", version: cohort.version + 1 });
    expect(event(await tutorFeed(), tutorUid)).toContain("STATUS:CANCELLED");
    expect(event(await oneFeed(), oneUid)).toContain("STATUS:CANCELLED");
    expect(event(await tutorFeed(), tutorUid)).toContain(
      `SEQUENCE:${cohort.version + 1}`,
    );
    expect(
      await db.sessionPlanParticipant.count({
        where: {
          planId: cohort.planId,
          status: "CANCELLED",
          calendarSuppressed: false,
          tutoringPauseSuppressed: false,
        },
      }),
    ).toBe(2);
    expect(
      await db.sessionPlanCohort.findUniqueOrThrow({
        where: { id: original.id },
      }),
    ).toMatchObject({ status: "SCHEDULED", version: original.version });
    expect(await db.pairingTutee.count()).toBe(2);
    expect(await db.session.count()).toBe(0);
    expect(await db.disciplinaryCard.count()).toBe(0);
    expect(
      await db.sessionNotice.count({
        where: { requestId: request.id, event: "cancelled" },
      }),
    ).toBe(3);
    await ensureSessionPlanningWindow(db, now);
    expect(
      await db.sessionPlanCohort.findUniqueOrThrow({
        where: { id: cohort.id },
      }),
    ).toMatchObject({ status: "CANCELLED" });
  });

  it("cancels one learner in a moved extra while preserving the other learner's commitment", async () => {
    const cohort = await extra();
    const moved = await proposeSession(db, tutor, {
      cohortId: cohort.id,
      expectedVersion: cohort.version,
      clientKey: randomUUID(),
      scope: "ALL",
      kind: "RESCHEDULE",
      ...time("2026-11-04"),
    });
    await respond(moved.id, one, "ACCEPT");
    await respond(moved.id, two, "ACCEPT");
    const currentCohort = await db.sessionPlanCohort.findUniqueOrThrow({
      where: { id: cohort.id },
    });
    expect(currentCohort.rescheduled).toBe(true);
    const request = await cancel(currentCohort, "ONE");
    await respond(request.id, one, "ACCEPT");
    expect(
      await db.sessionPlanParticipant.findMany({
        where: { planId: cohort.planId },
        orderBy: { tuteeId: "asc" },
      }),
    ).toMatchObject([
      { tuteeId: "planning-one", status: "CANCELLED" },
      { tuteeId: "planning-two", status: "SCHEDULED" },
    ]);
    expect(
      await db.sessionPlanCohort.findUniqueOrThrow({
        where: { id: cohort.id },
      }),
    ).toMatchObject({ status: "SCHEDULED", date: "2026-11-04" });
    const attendance = await db.$transaction((tx) =>
      sessionAttendanceContext(
        tx,
        tutor,
        cohort.id,
        undefined,
        new Date(currentCohort.endsAt.getTime() + 1),
      ),
    );
    expect(attendance.tuteeIds).toEqual(["planning-two"]);
  });

  it("declines cancellation without a counter-time or split and keeps the confirmed extra", async () => {
    const cohort = await extra();
    const request = await cancel(cohort);
    await respond(request.id, one, "REJECT");
    expect((await read(request.id)).status).toBe("REJECTED");
    expect(
      await db.sessionPlanCohort.findUniqueOrThrow({
        where: { id: cohort.id },
      }),
    ).toMatchObject({ status: "SCHEDULED", version: cohort.version });
    const latest = await read(request.id);
    await expect(
      requestSeparateSession(db, one, {
        requestId: request.id,
        expectedVersion: latest.version,
        clientKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(
      await db.sessionNotice.count({
        where: { requestId: request.id, event: "cancellation_rejected" },
      }),
    ).toBe(3);
    const again = await cancel(cohort);
    expect(again.id).not.toBe(request.id);
  });

  it("serializes concurrent cancellation acceptance and refusal against one captured version", async () => {
    const cohort = await extra("ONE");
    const proposal = await cancel(cohort, "ONE");
    const { request, offer } = await current(proposal.id);
    const clientKeys = [randomUUID(), randomUUID()];
    const results = await Promise.allSettled(
      (["ACCEPT", "REJECT"] as const).map((decision, index) =>
        respondSession(db, one, {
          requestId: request.id,
          offerId: offer.id,
          expectedVersion: request.version,
          clientKey: clientKeys[index]!,
          decision,
        }),
      ),
    );
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected).toMatchObject({
      status: "rejected",
      reason: { code: "CONFLICT" },
    });
    const accepted = results[0]!.status === "fulfilled";
    const latest = await read(request.id);
    expect(latest.status).toBe(accepted ? "ACCEPTED" : "REJECTED");
    expect(
      latest.offers
        .find((row) => row.id === offer.id)!
        .responses.find((row) => row.actorKey === "tutee:planning-one")!.state,
    ).toBe(accepted ? "ACCEPTED" : "REJECTED");
    expect(
      await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: cohort.id } }),
    ).toMatchObject({
      status: accepted ? "CANCELLED" : "SCHEDULED",
      version: cohort.version + Number(accepted),
    });
    expect(
      await db.sessionPlanParticipant.findMany({
        where: { planId: cohort.planId },
      }),
    ).toMatchObject([{ status: accepted ? "CANCELLED" : "SCHEDULED" }]);
    expect(
      await db.sessionPlanningReceipt.count({
        where: { actorId: one.id, clientKey: { in: clientKeys } },
      }),
    ).toBe(1);
    expect(
      await db.sessionNotice.count({
        where: {
          requestId: request.id,
          event: accepted ? "cancellation_rejected" : "cancelled",
        },
      }),
    ).toBe(0);
    expect(await db.session.count()).toBe(0);
  });

  it("rolls back cancellation, responses and notices when the final audit fails, then retries the same receipt once", async () => {
    const cohort = await extra("ONE");
    const proposal = await cancel(cohort, "ONE");
    const { request, offer } = await current(proposal.id);
    const before = await db.sessionPlanCohort.findUniqueOrThrow({
      where: { id: cohort.id },
      include: { participants: true },
    });
    const noticesBefore = await db.sessionNotice.count({
      where: { requestId: request.id },
    });
    const input = {
      requestId: request.id,
      offerId: offer.id,
      expectedVersion: request.version,
      clientKey: randomUUID(),
      decision: "ACCEPT" as const,
    };
    const originalAudit = auditEvidence.recordDomainAudit;
    const failedAudit = vi
      .spyOn(auditEvidence, "recordDomainAudit")
      .mockImplementation(async (tx, args) => {
        if (
          args.operation === "sessionPlanning.cancelled" &&
          args.entityId === request.id
        )
          throw new Error("Synthetic cancellation audit failure");
        return originalAudit(tx, args);
      });
    try {
      await expect(respondSession(db, one, input)).rejects.toThrow(
        "Synthetic cancellation audit failure",
      );
    } finally {
      failedAudit.mockRestore();
    }
    expect(await read(request.id)).toEqual(request);
    expect(
      await db.sessionPlanCohort.findUniqueOrThrow({
        where: { id: cohort.id },
        include: { participants: true },
      }),
    ).toEqual(before);
    expect(
      await db.sessionNotice.count({ where: { requestId: request.id } }),
    ).toBe(noticesBefore);
    expect(
      await db.sessionPlanningReceipt.count({
        where: { actorId: one.id, clientKey: input.clientKey },
      }),
    ).toBe(0);
    expect(
      await db.auditLog.count({
        where: { entityId: request.id, operation: "sessionPlanning.cancelled" },
      }),
    ).toBe(0);
    await respondSession(db, one, input);
    await respondSession(db, one, input);
    expect((await read(request.id)).status).toBe("ACCEPTED");
    expect(
      await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: cohort.id } }),
    ).toMatchObject({ status: "CANCELLED", version: cohort.version + 1 });
    expect(
      await db.sessionNotice.count({
        where: { requestId: request.id, event: "cancelled" },
      }),
    ).toBe(2);
    expect(
      await db.auditLog.count({
        where: { entityId: request.id, operation: "sessionPlanning.cancelled" },
      }),
    ).toBe(1);
  });

  it("enforces tutor ownership, extra-only eligibility, versions and the active roster", async () => {
    const original = await source();
    await expect(cancel(original)).rejects.toMatchObject({ code: "CONFLICT" });
    const cohort = await extra();
    const input = {
      cohortId: cohort.id,
      expectedVersion: cohort.version,
      clientKey: randomUUID(),
      scope: "ONE" as const,
      tuteeId: "planning-one",
    };
    await expect(
      proposeSessionCancellation(db, one, input),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      proposeSessionCancellation(db, tutor, {
        ...input,
        expectedVersion: cohort.version + 1,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      proposeSessionCancellation(db, tutor, { ...input, tuteeId: "unrelated" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await db.user.update({
      where: { id: tutor.id },
      data: { tutorAccessRevoked: true },
    });
    await expect(
      proposeSessionCancellation(db, tutor, input),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(
      await db.sessionPlanningRequest.count({ where: { kind: "CANCEL" } }),
    ).toBe(0);
  });

  it("replays exact proposal receipts and rejects duplicate pending requests or altered receipt payloads", async () => {
    const cohort = await extra();
    const input = {
      cohortId: cohort.id,
      expectedVersion: cohort.version,
      clientKey: randomUUID(),
      scope: "ALL" as const,
    };
    const first = await proposeSessionCancellation(db, tutor, input);
    expect(await proposeSessionCancellation(db, tutor, input)).toEqual(first);
    await expect(cancel(cohort)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      proposeSessionCancellation(db, tutor, {
        ...input,
        scope: "ONE",
        tuteeId: "planning-one",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(
      await db.sessionPlanningRequest.count({ where: { kind: "CANCEL" } }),
    ).toBe(1);
  });

  it("starts the cancellation silence clock only after delivery and settles at the exact 24-hour deadline", async () => {
    const cohort = await extra("ONE");
    const request = await cancel(cohort, "ONE");
    await sweepSessionPlanning(db, new Date("2026-10-27T01:00:00Z"));
    expect((await read(request.id)).status).toBe("PENDING");
    const { offer } = await current(request.id);
    const response = offer.responses.find(
      (row) => row.actorKey === "tutee:planning-one",
    )!;
    const deliveredAt = new Date("2026-10-27T02:00:00Z");
    await db.$transaction((tx) =>
      markSessionResponseDelivered(tx, response.id, deliveredAt),
    );
    const persisted = await db.sessionPlanningResponse.findUniqueOrThrow({
      where: { id: response.id },
    });
    expect(persisted.deadline).toEqual(new Date("2026-10-28T02:00:00Z"));
    await sweepSessionPlanning(db, new Date(persisted.deadline!.getTime() - 1));
    expect((await read(request.id)).status).toBe("PENDING");
    await sweepSessionPlanning(db, persisted.deadline!);
    expect((await read(request.id)).status).toBe("ACCEPTED");
    expect(
      await db.sessionPlanCohort.findUniqueOrThrow({
        where: { id: cohort.id },
      }),
    ).toMatchObject({ status: "CANCELLED" });
  });

  it("expires a short-notice cancellation at start and refuses a new cancellation after start", async () => {
    const cohort = await extra("ONE");
    vi.setSystemTime(new Date(cohort.startsAt.getTime() - 60_000));
    const request = await cancel(cohort, "ONE");
    const { offer } = await current(request.id);
    const response = offer.responses.find(
      (row) => row.actorKey === "tutee:planning-one",
    )!;
    await db.$transaction((tx) =>
      markSessionResponseDelivered(tx, response.id, new Date()),
    );
    expect(
      await db.sessionPlanningResponse.findUniqueOrThrow({
        where: { id: response.id },
      }),
    ).toMatchObject({ deadline: null });
    vi.setSystemTime(cohort.startsAt);
    await sweepSessionPlanning(db, cohort.startsAt);
    expect((await read(request.id)).status).toBe("EXPIRED");
    expect(
      await db.sessionPlanCohort.findUniqueOrThrow({
        where: { id: cohort.id },
      }),
    ).toMatchObject({ status: "SCHEDULED" });
    await expect(cancel(cohort, "ONE")).rejects.toMatchObject({
      code: "CONFLICT",
    });
  });

  it("never cancels a changed source time on agreement", async () => {
    const cohort = await extra("ONE");
    const request = await cancel(cohort, "ONE");
    await db.sessionPlanCohort.update({
      where: { id: cohort.id },
      data: {
        startMin: cohort.startMin + 15,
        endMin: cohort.endMin + 15,
        startsAt: new Date(cohort.startsAt.getTime() + 15 * 60_000),
        endsAt: new Date(cohort.endsAt.getTime() + 15 * 60_000),
        version: { increment: 1 },
      },
    });
    await respond(request.id, one, "ACCEPT");
    expect((await read(request.id)).status).toBe("STALE");
    expect(
      await db.sessionPlanCohort.findUniqueOrThrow({
        where: { id: cohort.id },
      }),
    ).toMatchObject({ status: "SCHEDULED" });
  });

  it("refuses cancellation when attendance exists, including attendance added before agreement", async () => {
    const cohort = await extra("ONE");
    const request = await cancel(cohort, "ONE");
    await db.session.create({
      data: {
        planningCohortId: cohort.id,
        pairingId: "planning-pairing",
        tutorId: tutor.tutorId,
        date: cohort.startsAt,
        startMin: cohort.startMin,
        endMin: cohort.endMin,
        durationMin: 45,
        shFactor: 1,
        shCount: 0.75,
        month: "2026-11",
        schoolYear: "26-27",
        quarter: "Q1",
      },
    });
    await respond(request.id, one, "ACCEPT");
    expect((await read(request.id)).status).toBe("STALE");
    await expect(cancel(cohort, "ONE")).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(await db.session.count()).toBe(1);
    expect(
      await db.sessionPlanParticipant.count({
        where: { planId: cohort.planId, status: "SCHEDULED" },
      }),
    ).toBe(1);
  });

  it("requires affirmative cancellation on a paused date and never restores its cancelled commitment on reset", async () => {
    const cohort = await extra("ONE");
    await db.programCalendarDay.create({
      data: {
        date: cohort.date,
        endDate: cohort.date,
        reason: "Synthetic pause",
        schedulingEffect: "PAUSE_REGULAR",
      },
    });
    const request = await cancel(cohort, "ONE");
    const { offer } = await current(request.id);
    const response = offer.responses.find(
      (row) => row.actorKey === "tutee:planning-one",
    )!;
    await db.$transaction((tx) =>
      markSessionResponseDelivered(tx, response.id, now),
    );
    expect(
      await db.sessionPlanningResponse.findUniqueOrThrow({
        where: { id: response.id },
      }),
    ).toMatchObject({ deadline: null });
    await sweepSessionPlanning(db, new Date(now.getTime() + 25 * 60 * 60_000));
    expect((await read(request.id)).status).toBe("PENDING");
    await respond(request.id, one, "ACCEPT");
    await db.programCalendarDay.update({
      where: { date: cohort.date },
      data: { active: false },
    });
    await ensureSessionPlanningWindow(db, now);
    expect(
      await db.sessionPlanParticipant.count({
        where: {
          planId: cohort.planId,
          status: "CANCELLED",
          tutoringPauseSuppressed: false,
        },
      }),
    ).toBe(1);
    expect(
      await db.sessionPlanCohort.findUniqueOrThrow({
        where: { id: cohort.id },
      }),
    ).toMatchObject({ status: "CANCELLED" });
  });
});

describe("regular tutoring pauses and affirmative exceptions", () => {
  async function pause(date = "2026-11-02", endDate = date) {
    // Domain-clock fixtures exercise the real scheduler against PostgreSQL.
    // Production writers use the DB semantic clock; never backdate that clock.
    const saved = await db.programCalendarDay.upsert({ where: { date },
      create: { date, endDate, reason: "Synthetic pause", schedulingEffect: "PAUSE_REGULAR" },
      update: { endDate, active: true, schedulingEffect: "PAUSE_REGULAR", version: { increment: 1 } },
    });
    await db.programCalendarPolicyRevision.create({ data: { date, endDate, schedulingEffect: "PAUSE_REGULAR", active: true, version: saved.version, effectiveAt: new Date() } });
    await ensureSessionPlanningWindow(db, new Date());
    return saved;
  }
  async function remove(date: string) {
    const saved = await db.programCalendarDay.update({ where: { date }, data: { active: false, version: { increment: 1 } } });
    await db.programCalendarPolicyRevision.create({ data: { date, endDate: saved.endDate, schedulingEffect: saved.schedulingEffect, active: false, version: saved.version, effectiveAt: new Date() } });
    await ensureSessionPlanningWindow(db, new Date());
    return saved;
  }
  const members = (cohortId: string) => db.sessionPlanParticipant.findMany({ where: { cohortId }, orderBy: { tuteeId: "asc" } });
  async function feeds() {
    const tokens = { tutor: "T".repeat(43), one: "A".repeat(43), two: "B".repeat(43) };
    const actors = [[tutor.id, tokens.tutor], [one.id, tokens.one], [two.id, tokens.two]] as const;
    for (const [userId, token] of actors)
      await db.sessionCalendarToken.create({ data: { userId, tokenHash: createHash("sha256").update(token).digest("hex") } });
    return async () => ({
      tutor: await sessionCalendarFeed(db, tokens.tutor, new Date()),
      one: await sessionCalendarFeed(db, tokens.one, new Date()),
      two: await sessionCalendarFeed(db, tokens.two, new Date()),
    });
  }
  function calendarEvent(feed: string | null, uid: string) {
    const block = feed?.split("BEGIN:VEVENT\r\n").find((part) => part.includes(`UID:${uid}\r\n`));
    expect(block).toBeDefined();
    const line = (name: string) => block?.split("\r\n").find((value) => value.startsWith(`${name}:`))?.slice(name.length + 1);
    return { uid: line("UID"), sequence: Number(line("SEQUENCE")), status: line("STATUS"), startsAt: line("DTSTART") };
  }

  it.each(["tutoring pause", "school closure"] as const)(
    "coalesces an unchanged-clock restoration into the exact agreed sibling after %s",
    async (restriction) => {
      const room = await db.room.create({ data: { name: "Synthetic A101" } });
      await db.pairing.update({
        where: { id: "planning-pairing" },
        data: { roomId: room.id, roomMode: "FIXED" },
      });
      await ensureSessionPlanningWindow(db, now);
      const original = await source();
      const originalPeople = await members(original.id);
      const readFeeds = await feeds();
      const originalUid = `cohort-${original.id}@shbs-session`;
      const learnerUids = {
        one: `commitment-${originalPeople.find((person) => person.tuteeId === "planning-one")!.id}@shbs-session`,
        two: `commitment-${originalPeople.find((person) => person.tuteeId === "planning-two")!.id}@shbs-session`,
      };
      const published = await readFeeds();
      // A school-closed source supports finishing its existing negotiation. A
      // tutoring pause also permits starting an explicit exception from it.
      if (restriction === "tutoring pause")
        await pause(original.date, "2026-11-06");
      const pending = await proposeSession(db, tutor, {
        cohortId: original.id,
        expectedVersion: (await source()).version,
        clientKey: randomUUID(),
        scope: "ONE",
        kind: "RESCHEDULE",
        tuteeId: "planning-one",
        date: "2026-11-03",
        startMin: 950,
        online: true,
      });
      const closure = restriction === "school closure"
        ? await saveSchoolCalendar(db, {
          date: original.date, isSchoolDay: false, timetableWeekday: null,
          note: "Synthetic closure before counteroffer", expectedVersion: 0,
        }, admin.id)
        : null;
      await respond(pending.id, one, "REJECT", {
        date: original.date, startMin: original.startMin,
        roomId: original.roomId, online: original.online,
      });
      await respond(pending.id, tutor, "ACCEPT");
      const agreement = await read(pending.id);
      expect(agreement.status).toBe("ACCEPTED");
      const agreed = await db.sessionPlanParticipant.findUniqueOrThrow({
        where: { planId_tuteeId: { planId: original.planId, tuteeId: "planning-one" } },
      });
      const sibling = await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: agreed.cohortId! } });
      expect(sibling.id).not.toBe(original.id);
      expect(sibling).toMatchObject({
        planId: original.planId, date: original.date,
        startMin: original.startMin, endMin: original.endMin,
        roomId: room.id, online: false, status: "SCHEDULED",
      });
      expect(agreed.scheduleOverride).toBe(true);
      const suppressedSource = await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: original.id } });
      expect(suppressedSource.status).toBe("CANCELLED");
      const beforeReset = await readFeeds();
      if (closure)
        await resetSchoolCalendar(db, { date: original.date, expectedVersion: closure.version }, admin.id);
      else
        await remove(original.date);

      const active = await db.sessionPlanCohort.findMany({
        where: { planId: original.planId, date: original.date, status: "SCHEDULED" },
      });
      expect(active.map((row) => row.id)).toEqual([sibling.id]);
      expect(active[0]?.version).toBe(sibling.version + 1);
      const restored = await members(sibling.id);
      expect(restored.map((person) => person.id).sort()).toEqual(originalPeople.map((person) => person.id).sort());
      expect(restored.map((person) => person.tuteeId)).toEqual(["planning-one", "planning-two"]);
      expect(restored.every((person) => person.status === "SCHEDULED" && !person.calendarSuppressed && !person.tutoringPauseSuppressed)).toBe(true);
      expect(restored.find((person) => person.tuteeId === "planning-one")).toEqual(agreed);
      expect(restored.find((person) => person.tuteeId === "planning-two")?.scheduleOverride).toBe(false);
      expect(await read(pending.id)).toEqual(agreement);
      const retired = await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: original.id } });
      expect(retired).toMatchObject({ status: "CANCELLED", sourceInvalidated: false, version: suppressedSource.version + 1 });
      expect(await members(original.id)).toEqual([]);

      const resetFeeds = await readFeeds();
      const siblingUid = `cohort-${sibling.id}@shbs-session`;
      expect(calendarEvent(resetFeeds.tutor, siblingUid)).toMatchObject({ uid: siblingUid, status: "CONFIRMED", sequence: sibling.version + 1 });
      expect(calendarEvent(resetFeeds.tutor, originalUid)).toMatchObject({ uid: originalUid, status: "CANCELLED", sequence: retired.version });
      expect(calendarEvent(resetFeeds.tutor, originalUid).sequence).toBeGreaterThan(calendarEvent(beforeReset.tutor, originalUid).sequence);
      expect(calendarEvent(resetFeeds.one, learnerUids.one)).toEqual(calendarEvent(beforeReset.one, learnerUids.one));
      expect(calendarEvent(resetFeeds.two, learnerUids.two)).toMatchObject({ uid: learnerUids.two, status: "CONFIRMED", startsAt: calendarEvent(published.two, learnerUids.two).startsAt });
      expect(calendarEvent(resetFeeds.two, learnerUids.two).sequence).toBeGreaterThan(calendarEvent(beforeReset.two, learnerUids.two).sequence);
      const context = await db.$transaction((tx) => sessionAttendanceContext(
        tx, tutor, sibling.id, active[0]!.version, new Date(original.endsAt.getTime() + 1),
      ));
      expect(context.tuteeIds.sort()).toEqual(["planning-one", "planning-two"]);
      expect(context.assignments).toEqual([{ pairingId: "planning-pairing", subject: "Math", primary: true, tuteeIds: ["planning-one", "planning-two"] }]);
      expect(await db.session.count()).toBe(0);
      await ensureSessionPlanningWindow(db, now);
      await ensureSessionPlanningWindow(db, now);
      expect(await members(sibling.id)).toEqual(restored);
      expect(await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: sibling.id } })).toEqual(active[0]);
      expect(await readFeeds()).toEqual(resetFeeds);

      await pause(original.date);
      const pausedAgain = await members(sibling.id);
      expect(pausedAgain.find((person) => person.tuteeId === "planning-one")).toEqual(agreed);
      expect(pausedAgain.find((person) => person.tuteeId === "planning-two")).toMatchObject({ status: "CANCELLED", tutoringPauseSuppressed: true, scheduleOverride: false });
      expect(await read(pending.id)).toEqual(agreement);
      const secondPauseFeeds = await readFeeds();
      expect(calendarEvent(secondPauseFeeds.one, learnerUids.one)).toEqual(calendarEvent(resetFeeds.one, learnerUids.one));
      expect(calendarEvent(secondPauseFeeds.two, learnerUids.two).status).toBe("CANCELLED");

      // Once peers have merged, another complete cycle must restore them into
      // that same agreed lesson, rather than revive its now-empty source.
      await remove(original.date);
      const repeatedActive = await db.sessionPlanCohort.findMany({
        where: { planId: original.planId, date: original.date, status: "SCHEDULED" },
      });
      expect(repeatedActive.map((row) => row.id)).toEqual([sibling.id]);
      expect(await db.sessionPlanCohort.count({ where: { planId: original.planId, date: original.date } })).toBe(2);
      expect(await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: original.id } })).toEqual(retired);
      expect(await members(original.id)).toEqual([]);
      const restoredAgain = await members(sibling.id);
      expect(restoredAgain.map((person) => person.id).sort()).toEqual(originalPeople.map((person) => person.id).sort());
      expect(restoredAgain.find((person) => person.tuteeId === "planning-one")).toEqual(agreed);
      expect(restoredAgain.find((person) => person.tuteeId === "planning-two")).toMatchObject({
        status: "SCHEDULED", tutoringPauseSuppressed: false, calendarSuppressed: false,
        scheduleOverride: false, version: pausedAgain.find((person) => person.tuteeId === "planning-two")!.version + 1,
      });
      expect(await read(pending.id)).toEqual(agreement);
      const repeatedContext = await db.$transaction((tx) => sessionAttendanceContext(
        tx, tutor, sibling.id, repeatedActive[0]!.version, new Date(original.endsAt.getTime() + 1),
      ));
      expect(repeatedContext.tuteeIds.sort()).toEqual(["planning-one", "planning-two"]);
      const secondResetFeeds = await readFeeds();
      expect(calendarEvent(secondResetFeeds.one, learnerUids.one)).toEqual(calendarEvent(resetFeeds.one, learnerUids.one));
      expect(calendarEvent(secondResetFeeds.two, learnerUids.two)).toMatchObject({ uid: learnerUids.two, status: "CONFIRMED", startsAt: calendarEvent(resetFeeds.two, learnerUids.two).startsAt });
      expect(calendarEvent(secondResetFeeds.two, learnerUids.two).sequence).toBeGreaterThan(calendarEvent(secondPauseFeeds.two, learnerUids.two).sequence);
      expect(calendarEvent(secondResetFeeds.tutor, originalUid)).toEqual(calendarEvent(resetFeeds.tutor, originalUid));
      await ensureSessionPlanningWindow(db, now);
      await ensureSessionPlanningWindow(db, now);
      expect(await members(sibling.id)).toEqual(restoredAgain);
      expect(await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: sibling.id } })).toEqual(repeatedActive[0]);
      expect(await readFeeds()).toEqual(secondResetFeeds);
      expect(await db.session.count()).toBe(0);
    },
  );

  it("preserves ordinary no-pause projection shapes and the baseline publication/reconciliation fingerprint", async () => {
    const original = await source();
    const ordinaryHash = (startMin: number) => createHash("sha256")
      .update(JSON.stringify([1, startMin, null, "Asia/Shanghai", []])).digest("hex");
    expect((await db.sessionPlan.findUniqueOrThrow({ where: { id: original.planId } })).sourceScheduleFingerprint).toBe(ordinaryHash(900));
    await db.pairing.update({ where: { id: "planning-pairing" }, data: { startMin: 915, endMin: 960 } });
    await ensureSessionPlanningWindow(db, now);
    expect((await db.sessionPlan.findUniqueOrThrow({ where: { id: original.planId } })).sourceScheduleFingerprint).toBe(ordinaryHash(915));
    const request = await propose();
    const agenda = await readSessionAgenda(db, tutor, "tutor");
    expect(agenda).not.toHaveProperty("tutoringPauses");
    const cohort = agenda.cohorts.find((row) => row.id === original.id);
    expect(cohort).toBeDefined();
    for (const key of ["tutoringPaused", "canArrangeException", "pausedTutees"])
      expect(cohort).not.toHaveProperty(key);
    expect(agenda.requests.find((row) => row.id === request.id)?.currentOffer).not.toHaveProperty("requiresExplicitAcceptance");
  });

  it("keeps ended pause cancellations historical without claiming a current restoration error", async () => {
    const original = await source();
    await pause();
    const before = await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: original.id }, include: { participants: true } });
    const ended = new Date(original.endsAt.getTime() + 1);
    for (const [actor, role] of [[tutor, "tutor"], [one, "tutee"]] as const) {
      const history = await readSessionAgendaHistory(db, actor, { role }, ended);
      const recorded = history.cohorts.find((row) => row.id === original.id);
      expect(recorded).toMatchObject({ status: "CANCELLED", unavailable: false, canRecordAttendance: false });
      expect(recorded).not.toHaveProperty("canArrangeException");
    }
    expect(await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: original.id }, include: { participants: true } })).toEqual(before);
    expect(await db.session.count()).toBe(0);
  });

  it("exports real private-feed cancellation and restoration with stable participant/cohort UIDs and increasing sequences", async () => {
    const original = await source();
    const people = await members(original.id);
    const oneId = people.find((person) => person.tuteeId === "planning-one")!.id;
    const twoId = people.find((person) => person.tuteeId === "planning-two")!.id;
    const readFeeds = await feeds();
    const before = await readFeeds();
    const keys = { tutor: `cohort-${original.id}@shbs-session`, one: `commitment-${oneId}@shbs-session`, two: `commitment-${twoId}@shbs-session` };
    await pause();
    await db.programCalendarDay.update({ where: { date: original.date }, data: { reason: "PRIVATE SYNTHETIC BREAK REASON" } });
    const cancelled = await readFeeds();
    await remove(original.date);
    const restored = await readFeeds();
    for (const kind of ["tutor", "one", "two"] as const) {
      const first = calendarEvent(before[kind], keys[kind]);
      const middle = calendarEvent(cancelled[kind], keys[kind]);
      const last = calendarEvent(restored[kind], keys[kind]);
      expect(first.status).toBe("CONFIRMED");
      expect(middle).toMatchObject({ uid: first.uid, startsAt: first.startsAt, status: "CANCELLED" });
      expect(middle.sequence).toBeGreaterThan(first.sequence);
      expect(last).toMatchObject({ uid: first.uid, startsAt: first.startsAt, status: "CONFIRMED" });
      expect(last.sequence).toBeGreaterThan(middle.sequence);
      expect(cancelled[kind]).not.toContain("PRIVATE SYNTHETIC BREAK REASON");
      expect(restored[kind]).not.toContain("ATTENDEE");
    }
    expect(before.one).not.toContain(keys.two);
    expect(before.two).not.toContain(keys.one);
    expect(before.tutor).not.toContain("commitment-");
    await ensureSessionPlanningWindow(db, now);
    await ensureSessionPlanningWindow(db, now);
    const repeated = await readFeeds();
    for (const kind of ["tutor", "one", "two"] as const)
      expect(calendarEvent(repeated[kind], keys[kind])).toEqual(calendarEvent(restored[kind], keys[kind]));
  });

  it("retains an explicitly agreed learner's feed identity, sequence and status while only the ordinary peer is paused", async () => {
    const { original } = await returnOneToOrdinaryCohort();
    const people = await members(original.id);
    const oneUid = `commitment-${people.find((person) => person.tuteeId === "planning-one")!.id}@shbs-session`;
    const twoUid = `commitment-${people.find((person) => person.tuteeId === "planning-two")!.id}@shbs-session`;
    const tutorUid = `cohort-${original.id}@shbs-session`;
    const readFeeds = await feeds();
    const before = await readFeeds();
    await pause();
    const paused = await readFeeds();
    expect(calendarEvent(paused.one, oneUid)).toEqual(calendarEvent(before.one, oneUid));
    expect(calendarEvent(paused.tutor, tutorUid).status).toBe("CONFIRMED");
    expect(calendarEvent(paused.two, twoUid).status).toBe("CANCELLED");
    expect(calendarEvent(paused.two, twoUid).sequence).toBeGreaterThan(calendarEvent(before.two, twoUid).sequence);
    expect(paused.one).not.toContain(twoUid);
    expect(paused.one).not.toContain("Synthetic Two");
    expect(paused.one).not.toContain("Synthetic pause");
    await remove(original.date);
    const restored = await readFeeds();
    expect(calendarEvent(restored.one, oneUid)).toEqual(calendarEvent(before.one, oneUid));
    expect(calendarEvent(restored.two, twoUid).status).toBe("CONFIRMED");
  });

  it("retains NOTICE semantics and pauses already-published ordinary commitments", async () => {
    const original = await source();
    const notice = await saveProgramCalendar(db, { date: original.date, endDate: original.date, reason: "Synthetic information", schedulingEffect: "NOTICE", expectedVersion: 0 });
    expect(await previewProgramCalendarImpact(db, { date: notice.date, endDate: notice.endDate }, now)).toMatchObject({ pauseCount: 0, confirmationCount: 0 });
    expect(await saveProgramCalendar(db, { date: notice.date, endDate: notice.endDate, reason: "Synthetic edited information", expectedVersion: notice.version })).toMatchObject({ schedulingEffect: "NOTICE" });
    expect((await members(original.id)).every((person) => person.status === "SCHEDULED")).toBe(true);
    await pause();
    expect(await members(original.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: "CANCELLED", tutoringPauseSuppressed: true, calendarSuppressed: false }),
    ]));
    const paused = await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: original.id } });
    expect(paused).toMatchObject({ status: "CANCELLED", sourceInvalidated: false });
    const agenda = await readSessionAgenda(db, tutor, "tutor");
    expect(agenda.cohorts.find((row) => row.id === original.id)).toMatchObject({
      tutoringPaused: true, canArrangeException: true, canRecordAttendance: false,
      primaryPairingId: "planning-pairing", tutees: expect.arrayContaining([{ id: "planning-one", name: "Synthetic One" }]) as unknown,
    });
    expect(await db.session.count()).toBe(0);
  });

  it("defaults new no-tutoring ranges to a synchronous pause and restores on removal", async () => {
    vi.useRealTimers();
    await db.term.update({ where: { id: "planning-term" }, data: { startDate: null, endDate: null } });
    const realNow = new Date();
    await ensureSessionPlanningWindow(db, realNow);
    const future = await db.sessionPlanCohort.findFirstOrThrow({ where: { startsAt: { gt: realNow }, status: "SCHEDULED" }, orderBy: { startsAt: "asc" } });
    expect(await previewProgramCalendarImpact(db, { date: future.date, endDate: future.date }, realNow)).toMatchObject({ pauseCount: 2 });
    const saved = await saveProgramCalendar(db, { date: future.date, endDate: future.date, reason: "Synthetic real-clock policy", expectedVersion: 0 });
    expect(saved.schedulingEffect).toBe("PAUSE_REGULAR");
    expect((await members(future.id)).every((person) => person.status === "CANCELLED" && person.tutoringPauseSuppressed)).toBe(true);
    await removeProgramCalendar(db, { date: saved.date, expectedVersion: saved.version });
    expect((await members(future.id)).every((person) => person.status === "SCHEDULED" && !person.tutoringPauseSuppressed)).toBe(true);
  });

  it("retains confirmed timeout extras and explicit moves while cancelling only automatic lessons", async () => {
    const original = await source();
    const extra = await propose("ALL", "EXTRA");
    await respond(extra.id, one, "ACCEPT");
    const extraOffer = (await current(extra.id)).offer;
    const silentLearner = extraOffer.responses.find((response) => response.actorKey === "tutee:planning-two")!;
    await db.$transaction((tx) => markSessionResponseDelivered(tx, silentLearner.id, now));
    vi.setSystemTime(new Date(now.getTime() + 86_400_001));
    await sweepSessionPlanning(db, new Date());
    expect((await current(extra.id)).request.status).toBe("ACCEPTED");
    expect((await current(extra.id)).offer.responses.find((response) => response.id === silentLearner.id)?.acceptedBy).toBe("TIMEOUT");
    let extraCohort = await db.sessionPlanCohort.findFirstOrThrow({ where: { plan: { generationKey: `extra:${extra.id}` } } });
    const cancellation = await proposeSessionCancellation(db, tutor, {
      cohortId: extraCohort.id, expectedVersion: extraCohort.version,
      clientKey: randomUUID(), scope: "ONE", tuteeId: "planning-one",
    });
    await respond(cancellation.id, one, "ACCEPT");
    extraCohort = await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: extraCohort.id } });
    const move = await proposeSession(db, tutor, {
      cohortId: original.id, expectedVersion: (await source()).version,
      clientKey: randomUUID(), scope: "ONE", tuteeId: "planning-one",
      kind: "RESCHEDULE", date: "2026-11-03", startMin: 960, online: true,
    });
    await respond(move.id, one, "ACCEPT");
    const moved = await db.sessionPlanParticipant.findUniqueOrThrow({ where: { planId_tuteeId: { planId: original.planId, tuteeId: "planning-one" } } });
    const beforeExtra = await members(extraCohort.id);
    expect(await previewProgramCalendarImpact(db, { date: original.date, endDate: extraCohort.date }, new Date())).toMatchObject({ pauseCount: 1, retainedExceptionCount: 2, confirmationCount: 0 });
    await pause(original.date, extraCohort.date);
    expect(await members(extraCohort.id)).toEqual(beforeExtra);
    expect(await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: extraCohort.id } })).toEqual(extraCohort);
    expect(await db.sessionPlanParticipant.findUniqueOrThrow({ where: { id: moved.id } })).toEqual(moved);
    expect((await members(original.id)).find((person) => person.tuteeId === "planning-two")).toMatchObject({ status: "CANCELLED", tutoringPauseSuppressed: true });
    const cancellations = await db.sessionNotice.findMany({ where: { context: { path: ["outcomeReason"], equals: "TUTORING_PAUSE" } } });
    expect(cancellations.map((notice) => notice.recipientUserId).sort()).toEqual([tutor.id, two.id].sort());
    for (const notice of cancellations) expect(notice).toMatchObject({ event: "cancelled", context: {
      outcomeReason: "TUTORING_PAUSE", pauseStartDate: original.date, pauseEndDate: extraCohort.date,
      recipientRole: notice.recipientUserId === tutor.id ? "tutor" : "tutee",
    } });
    expect(await readCurrentSessionReminderCohort(db, extraCohort.id)).not.toBeNull();
    await readSessionAgenda(db, tutor, "tutor");
    await ensureSessionPlanningWindow(db, new Date());
    expect(await members(extraCohort.id)).toEqual(beforeExtra);
    vi.setSystemTime(new Date(extraCohort.endsAt.getTime() + 1));
    const attendance = await db.$transaction((tx) => sessionAttendanceContext(tx, tutor, extraCohort.id));
    expect(attendance.tuteeIds).toEqual(["planning-two"]);
  });

  it("keeps repeated publication stable and overlapping pauses effective until both are removed", async () => {
    const original = await source();
    await pause("2026-11-01", "2026-11-03");
    await pause("2026-11-02", "2026-11-04");
    const before = await members(original.id);
    const cohortBefore = await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: original.id } });
    await ensureSessionPlanningWindow(db, now);
    await ensureSessionPlanningWindow(db, now);
    expect(await members(original.id)).toEqual(before);
    expect(await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: original.id } })).toEqual(cohortBefore);
    await remove("2026-11-01");
    expect((await members(original.id)).every((row) => row.tutoringPauseSuppressed)).toBe(true);
    await remove("2026-11-02");
    expect((await members(original.id)).every((row) => row.status === "SCHEDULED" && !row.tutoringPauseSuppressed)).toBe(true);
  });

  it("publishes paused source tombstones when policy predates the publication window", async () => {
    await pause("2026-11-09", "2026-11-13");
    vi.setSystemTime(new Date("2026-11-01T00:00:00Z"));
    await ensureSessionPlanningWindow(db, new Date());
    const future = await db.sessionPlanCohort.findFirstOrThrow({ where: { date: "2026-11-09" } });
    expect(future.status).toBe("CANCELLED");
    expect((await members(future.id)).every((person) => person.tutoringPauseSuppressed)).toBe(true);
    const notices = await db.sessionNotice.findMany({ where: { dedupeKey: { startsWith: `cohort:${future.id}:` } } });
    expect(notices.map((notice) => notice.recipientUserId).sort()).toEqual([tutor.id, one.id, two.id].sort());
    for (const notice of notices) expect(notice).toMatchObject({ event: "cancelled", context: {
      outcomeReason: "TUTORING_PAUSE", pauseStartDate: "2026-11-09", pauseEndDate: "2026-11-13",
      recipientRole: notice.recipientUserId === tutor.id ? "tutor" : "tutee",
    } });
    await ensureSessionPlanningWindow(db, new Date());
    expect(await db.sessionNotice.findMany({ where: { dedupeKey: { startsWith: `cohort:${future.id}:` } } })).toEqual(notices);
    const result = await proposeSession(db, tutor, { cohortId: future.id, expectedVersion: future.version, clientKey: randomUUID(), scope: "ONE", tuteeId: "planning-one", kind: "EXTRA", ...time("2026-11-10") });
    expect((await current(result.id)).request.status).toBe("PENDING");
  });

  it("adds independent pause markers to school-cancelled lessons without another cancellation notice", async () => {
    const original = await source();
    await saveSchoolCalendar(db, { date: original.date, isSchoolDay: false, timetableWeekday: null, note: "Synthetic school closure", expectedVersion: 0 }, admin.id);
    const noticesBefore = await db.sessionNotice.count();
    await pause(original.date);
    expect((await members(original.id)).every((person) => person.status === "CANCELLED" && person.calendarSuppressed && person.tutoringPauseSuppressed)).toBe(true);
    expect(await db.sessionNotice.count()).toBe(noticesBefore);
  });

  it("rolls back a pause and its automatic cancellations when essential notice insertion fails", async () => {
    vi.useRealTimers();
    await db.term.update({ where: { id: "planning-term" }, data: { startDate: null, endDate: null } });
    const realNow = new Date();
    await ensureSessionPlanningWindow(db, realNow);
    const future = await db.sessionPlanCohort.findFirstOrThrow({ where: { startsAt: { gt: realNow }, status: "SCHEDULED" }, orderBy: { startsAt: "asc" } });
    const before = await members(future.id);
    const noticesBefore = await db.sessionNotice.count();
    const originalInsert = sessionNoticeWrites.insertSessionNotices;
    const insert = vi.spyOn(sessionNoticeWrites, "insertSessionNotices").mockImplementation(async (tx, notices) => {
      if (notices.some((notice) => {
        const context = notice.context;
        return !!context && typeof context === "object" && !Array.isArray(context) &&
          "outcomeReason" in context && context.outcomeReason === "TUTORING_PAUSE";
      }))
        throw new Error("Synthetic essential notice failure");
      return originalInsert(tx, notices);
    });
    try {
      await expect(saveProgramCalendar(db, { date: future.date, endDate: future.date, reason: "Synthetic rollback pause", expectedVersion: 0 })).rejects.toThrow("Synthetic essential notice failure");
    } finally {
      insert.mockRestore();
    }
    expect(await db.programCalendarDay.findUnique({ where: { date: future.date } })).toBeNull();
    expect(await members(future.id)).toEqual(before);
    expect(await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: future.id } })).toEqual(future);
    expect(await db.sessionNotice.count()).toBe(noticesBefore);
  });

  it("retains both automatic reasons when a paused source is first published on a school closure", async () => {
    await pause("2026-11-09", "2026-11-13");
    await db.schoolCalendarDay.create({ data: { date: "2026-11-09", isSchoolDay: false, note: "Synthetic closure" } });
    vi.setSystemTime(new Date("2026-11-01T00:00:00Z"));
    await ensureSessionPlanningWindow(db, new Date());
    const future = await db.sessionPlanCohort.findFirstOrThrow({ where: { date: "2026-11-09" } });
    expect((await members(future.id)).every((person) => person.status === "CANCELLED" && person.calendarSuppressed && person.tutoringPauseSuppressed)).toBe(true);
    // Sunday has prepared this source, but it enters the visible window Monday.
    vi.setSystemTime(new Date("2026-11-02T00:00:00Z"));
    const agenda = await readSessionAgenda(db, tutor, "tutor");
    expect(agenda.cohorts.find((row) => row.id === future.id)).toMatchObject({ tutoringPaused: true, canArrangeException: true, unavailable: false });
  });

  it("supports moving out from a paused source and an extra exception on the paused date", async () => {
    const original = await source();
    await pause();
    const moved = await propose("ONE", "RESCHEDULE", "2026-11-03");
    await respond(moved.id, one, "ACCEPT");
    const movedPerson = await db.sessionPlanParticipant.findUniqueOrThrow({ where: { planId_tuteeId: { planId: original.planId, tuteeId: "planning-one" } }, include: { cohort: true } });
    expect(movedPerson).toMatchObject({ status: "SCHEDULED", tutoringPauseSuppressed: false, cohort: { date: "2026-11-03" } });
    const pausedSource = await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: original.id } });
    const extra = await proposeSession(db, tutor, { cohortId: original.id, expectedVersion: pausedSource.version, clientKey: randomUUID(), scope: "ONE", tuteeId: "planning-two", kind: "EXTRA", date: original.date, startMin: 960, online: true });
    await respond(extra.id, two, "ACCEPT");
    expect(await db.sessionPlanParticipant.count({ where: { plan: { kind: "EXTRA" }, status: "SCHEDULED" } })).toBe(1);
    expect((await members(original.id)).find((person) => person.tuteeId === "planning-two")).toMatchObject({ status: "CANCELLED", tutoringPauseSuppressed: true });
  });

  it("never accepts a paused target through delivered silence and issues no new autoaccept clock", async () => {
    await pause("2026-11-03");
    const proposed = await propose();
    const { offer } = await current(proposed.id);
    const response = offer.responses.find((row) => row.actorKey === "tutee:planning-one")!;
    await db.$transaction((tx) => markSessionResponseDelivered(tx, response.id, now));
    expect(await db.sessionPlanningResponse.findUniqueOrThrow({ where: { id: response.id } })).toMatchObject({ deliveredAt: now, deadline: null, state: "PENDING" });
    vi.setSystemTime(new Date(now.getTime() + 2 * 86_400_000));
    await sweepSessionPlanning(db, new Date());
    expect((await current(proposed.id)).request.status).toBe("PENDING");
    const agenda = await readSessionAgenda(db, tutor, "tutor");
    expect(agenda.requests.find((row) => row.id === proposed.id)?.currentOffer).toMatchObject({ requiresExplicitAcceptance: true });
    await respond(proposed.id, one, "ACCEPT");
    expect((await current(proposed.id)).request.status).toBe("ACCEPTED");
  });

  it("clears an existing pending deadline during pause and never converts paused silence into acceptance after removal", async () => {
    const proposed = await propose();
    const { offer } = await current(proposed.id);
    const response = offer.responses.find((row) => row.actorKey === "tutee:planning-one")!;
    await db.$transaction((tx) => markSessionResponseDelivered(tx, response.id, now));
    expect((await current(proposed.id)).offer.responses.find((row) => row.id === response.id)?.deadline).not.toBeNull();
    await pause("2026-11-03");
    expect(await db.sessionPlanningResponse.findUniqueOrThrow({ where: { id: response.id } })).toMatchObject({ state: "PENDING", deliveredAt: now, deadline: null });
    const corrected = await read(proposed.id);
    const notices = await db.sessionNotice.count({ where: { requestId: proposed.id } });
    await sweepSessionPlanning(db, now);
    await sweepSessionPlanning(db, now);
    expect((await read(proposed.id)).version).toBe(corrected.version);
    expect(await db.sessionNotice.count({ where: { requestId: proposed.id } })).toBe(notices);
    vi.setSystemTime(new Date(now.getTime() + 2 * 86_400_000));
    await remove("2026-11-03");
    await sweepSessionPlanning(db, new Date());
    expect((await current(proposed.id)).request.status).toBe("PENDING");
    expect(await db.$transaction((tx) => markSessionResponseDelivered(tx, response.id, new Date()))).toBe(false);
    expect((await current(proposed.id)).offer.responses.find((row) => row.id === response.id)?.deadline).toBeNull();
  });

  it("does not start an automatic clock after pause removal for an explicitly-only transport admission", async () => {
    await pause("2026-11-03");
    const proposed = await propose();
    const { offer } = await current(proposed.id);
    const response = offer.responses.find((row) => row.actorKey === "tutee:planning-one")!;
    await remove("2026-11-03");
    expect(await db.$transaction((tx) => markSessionResponseDelivered(tx, response.id, now, true))).toBe(true);
    expect(await db.sessionPlanningResponse.findUniqueOrThrow({ where: { id: response.id } })).toMatchObject({ deliveredAt: now, deadline: null, state: "PENDING" });
    expect(await db.$transaction((tx) => markSessionResponseDelivered(tx, response.id, new Date(now.getTime() + 1000)))).toBe(false);
    vi.setSystemTime(new Date(now.getTime() + 2 * 86_400_000));
    await sweepSessionPlanning(db, new Date());
    expect((await current(proposed.id)).request.status).toBe("PENDING");
  });

  it("honors another admitted explicit receipt when an older normal completion arrives after removal", async () => {
    const proposed = await propose();
    const { offer } = await current(proposed.id);
    const response = offer.responses.find((row) => row.actorKey === "tutee:planning-one")!;
    await db.sessionNotice.create({ data: {
      dedupeKey: `synthetic-explicit-flight:${response.id}`, requestId: proposed.id, offerId: offer.id,
      responseId: response.id, recipientUserId: one.id, recipientEmail: "planning-one@example.test",
      event: "proposed", context: { isActionable: true, requiresExplicitAcceptance: true },
      status: "SENDING", attemptId: randomUUID(), attemptStartedAt: now,
    } });
    expect(await db.$transaction((tx) => markSessionResponseDelivered(tx, response.id, now, false))).toBe(true);
    expect(await db.sessionPlanningResponse.findUniqueOrThrow({ where: { id: response.id } })).toMatchObject({ deliveredAt: now, deadline: null });
    // Model a previously stored normal timer from an older provider race. The
    // stricter completion clears it while preserving the original delivery time.
    await db.sessionPlanningResponse.update({ where: { id: response.id }, data: { deadline: new Date(now.getTime() + 86_400_000) } });
    expect(await db.$transaction((tx) => markSessionResponseDelivered(tx, response.id, new Date(now.getTime() + 1000), true))).toBe(false);
    expect(await db.sessionPlanningResponse.findUniqueOrThrow({ where: { id: response.id } })).toMatchObject({ deliveredAt: now, deadline: null });
    await db.sessionPlanningResponse.update({ where: { id: response.id }, data: { deadline: new Date(now.getTime() + 86_400_000) } });
    vi.setSystemTime(new Date(now.getTime() + 2 * 86_400_000));
    await sweepSessionPlanning(db, new Date());
    expect((await current(proposed.id)).request.status).toBe("PENDING");
    expect(await db.sessionPlanningResponse.findUniqueOrThrow({ where: { id: response.id } })).toMatchObject({ state: "PENDING", deadline: null });
  });

  it("preserves exact explicit agreements per learner while suppressing ordinary peers", async () => {
    const { original } = await returnOneToOrdinaryCohort();
    await pause();
    const people = await members(original.id);
    expect(people.find((person) => person.tuteeId === "planning-one")).toMatchObject({ status: "SCHEDULED", tutoringPauseSuppressed: false });
    expect(people.find((person) => person.tuteeId === "planning-two")).toMatchObject({ status: "CANCELLED", tutoringPauseSuppressed: true });
    const tutorAgenda = await readSessionAgenda(db, tutor, "tutor");
    expect(tutorAgenda.cohorts.find((row) => row.id === original.id)).toMatchObject({
      tutoringPaused: false, tutees: [{ id: "planning-one", name: "Synthetic One" }],
      pausedTutees: [{ id: "planning-two", name: "Synthetic Two" }], canArrangeException: true,
    });
    const activeAgenda = await readSessionAgenda(db, one, "tutee");
    const activeView = activeAgenda.cohorts.find((row) => row.id === original.id);
    for (const key of ["tutoringPaused", "canArrangeException", "pausedTutees"])
      expect(activeView).not.toHaveProperty(key);
    expect(await readCurrentSessionReminderCohort(db, original.id)).not.toBeNull();
  });

  it("keeps ordinary group proposals confined to the scheduled roster of a mixed cohort", async () => {
    const { original } = await returnOneToOrdinaryCohort();
    await pause();
    const cohort = await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: original.id } });
    const input = {
      cohortId: cohort.id, expectedVersion: cohort.version,
      kind: "RESCHEDULE", scope: "ALL", ...time("2026-11-04"),
    } as const;
    const preview = { ...input, mode: "propose" } as const;
    await previewSessionLocation(db, tutor, preview);
    const ordinary = await proposeSession(db, tutor, { ...input, clientKey: randomUUID() });
    const { request, offer } = await current(ordinary.id);
    expect(request.participantIds).toEqual(["planning-one"]);
    expect(offer.responses.map((row) => row.actorUserId).sort()).toEqual([one.id, tutor.id].sort());
    expect(await db.sessionNotice.count({
      where: { requestId: request.id, recipientUserId: two.id },
    })).toBe(0);
    await respond(request.id, one, "ACCEPT");
    expect((await read(request.id)).status).toBe("ACCEPTED");
    expect(await members(original.id)).toMatchObject([
      { tuteeId: "planning-two", tutoringPauseSuppressed: true, status: "CANCELLED" },
    ]);
  });

  it("selects paused learners only through the mixed cohort's exception action", async () => {
    const { original } = await returnOneToOrdinaryCohort();
    await pause();
    const cohort = await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: original.id } });
    const input = {
      cohortId: cohort.id, expectedVersion: cohort.version,
      kind: "RESCHEDULE", scope: "ONE", tuteeId: "planning-two", ...time(),
    } as const;
    await expect(previewSessionLocation(db, tutor, { ...input, mode: "propose" }))
      .rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(proposeSession(db, tutor, { ...input, clientKey: randomUUID() }))
      .rejects.toMatchObject({ code: "BAD_REQUEST" });
    const exception = { ...input, scope: "ALL", pausedOnly: true } as const;
    await previewSessionLocation(db, tutor, { ...exception, mode: "propose" });
    const proposed = await proposeSession(db, tutor, { ...exception, clientKey: randomUUID() });
    expect((await read(proposed.id)).participantIds).toEqual(["planning-two"]);
    await respond(proposed.id, two, "ACCEPT");
    expect(await members(original.id)).toMatchObject([{ tuteeId: "planning-one", status: "SCHEDULED" }]);
  });

  it("does not treat an old timeout or scheduleOverride flag as explicit pause consent", async () => {
    const first = await propose();
    const { offer } = await current(first.id);
    const response = offer.responses.find((row) => row.actorKey === "tutee:planning-one")!;
    await db.$transaction((tx) => markSessionResponseDelivered(tx, response.id, now));
    vi.setSystemTime(new Date(now.getTime() + 86_400_000 + 1));
    await sweepSessionPlanning(db, new Date());
    expect((await current(first.id)).request.status).toBe("ACCEPTED");
    const person = await db.sessionPlanParticipant.findUniqueOrThrow({ where: { planId_tuteeId: { planId: (await source()).planId, tuteeId: "planning-one" } } });
    expect(person.scheduleOverride).toBe(true);
    await pause("2026-11-03");
    expect(await db.sessionPlanParticipant.findUniqueOrThrow({ where: { id: person.id } })).toMatchObject({ status: "CANCELLED", tutoringPauseSuppressed: true });
  });

  it("does not promote split-parent timeout consent into a fresh MATCHED exception", async () => {
    const proposed = await propose("ALL");
    const { offer } = await current(proposed.id);
    // A captured split can contain previous timer evidence for one learner;
    // another group member still needs to respond to the shared offer.
    await db.sessionPlanningResponse.updateMany({ where: { offerId: offer.id, actorKey: "tutee:planning-one" }, data: { state: "ACCEPTED", acceptedBy: "TIMEOUT" } });
    const parent = await db.sessionPlanningRequest.update({ where: { id: proposed.id }, data: { status: "SPLIT_REQUESTED", version: { increment: 1 } } });
    await pause("2026-11-03");
    await formalizeSeparateSessions(db, tutor, { requestId: parent.id, expectedVersion: parent.version, clientKey: randomUUID() });
    const child = await db.sessionPlanningRequest.findFirstOrThrow({ where: { parentRequestId: parent.id, participantIds: { equals: ["planning-one"] } } });
    const childOffer = await current(child.id);
    expect(childOffer.request.status).toBe("PENDING");
    expect(childOffer.offer.responses.find((row) => row.actorKey === "tutee:planning-one")).toMatchObject({ state: "PENDING", acceptedBy: null });
    await respond(child.id, one, "ACCEPT");
    expect((await current(child.id)).request.status).toBe("ACCEPTED");
  });

  it("requires confirmation for historical MATCHED split children whose parent evidence was TIMEOUT", async () => {
    const original = await source();
    const proposed = await propose("ALL");
    const { offer } = await current(proposed.id);
    await db.sessionPlanningResponse.updateMany({ where: { offerId: offer.id, actorKey: "tutee:planning-one" }, data: { state: "ACCEPTED", acceptedBy: "TIMEOUT" } });
    const parent = await db.sessionPlanningRequest.update({ where: { id: proposed.id }, data: { status: "SPLIT_REQUESTED", version: { increment: 1 } } });
    await formalizeSeparateSessions(db, tutor, { requestId: parent.id, expectedVersion: parent.version, clientKey: randomUUID() });
    const child = await db.sessionPlanningRequest.findFirstOrThrow({ where: { parentRequestId: parent.id, participantIds: { equals: ["planning-one"] } } });
    const childOffer = await current(child.id);
    // Model the former writer's durable lossy provenance, without running it.
    await db.sessionPlanningResponse.updateMany({ where: { offerId: childOffer.offer.id, actorKey: "tutee:planning-one" }, data: { state: "ACCEPTED", acceptedBy: "MATCHED" } });
    await db.sessionPlanningRequest.update({ where: { id: child.id }, data: { status: "ACCEPTED" } });
    const moved = await db.sessionPlanCohort.create({ data: { planId: original.planId, ...plannedWindow(time(), "Asia/Shanghai"), rescheduled: true } });
    await db.sessionPlanParticipant.updateMany({ where: { planId: original.planId, tuteeId: "planning-one" }, data: { cohortId: moved.id, scheduleOverride: true } });
    await pause("2026-11-03");
    expect((await members(moved.id))[0]).toMatchObject({ status: "CANCELLED", tutoringPauseSuppressed: true });
  });

  it.each(["TIMEOUT", null])("requires confirmation for pending %s evidence while retaining delivery evidence", async (acceptedBy) => {
    const proposed = await propose("ALL");
    const { offer } = await current(proposed.id);
    const response = offer.responses.find((row) => row.actorKey === "tutee:planning-one")!;
    await db.sessionPlanningResponse.update({ where: { id: response.id }, data: { state: "ACCEPTED", acceptedBy, deliveredAt: now, deadline: new Date(now.getTime() + 86_400_000) } });
    await pause("2026-11-03");
    expect(await db.sessionPlanningResponse.findUniqueOrThrow({ where: { id: response.id } })).toMatchObject({ state: "PENDING", acceptedBy: null, deliveredAt: now, deadline: null });
    await respond(proposed.id, one, "ACCEPT");
    await respond(proposed.id, two, "ACCEPT");
    expect((await current(proposed.id)).request.status).toBe("ACCEPTED");
  });

  it("does not resurrect user cancellations or school-closed sources on pause removal", async () => {
    const original = await source();
    await db.sessionPlanParticipant.updateMany({ where: { cohortId: original.id, tuteeId: "planning-one" }, data: { status: "CANCELLED", calendarSuppressed: false, tutoringPauseSuppressed: false } });
    await pause();
    await saveSchoolCalendar(db, { date: original.date, isSchoolDay: false, timetableWeekday: null, note: "Synthetic closure", expectedVersion: 0 }, admin.id);
    await remove(original.date);
    const people = await members(original.id);
    expect(people.find((person) => person.tuteeId === "planning-one")).toMatchObject({ status: "CANCELLED", calendarSuppressed: false, tutoringPauseSuppressed: false });
    expect(people.find((person) => person.tuteeId === "planning-two")).toMatchObject({ status: "CANCELLED", calendarSuppressed: true, tutoringPauseSuppressed: false });
    const school = await db.schoolCalendarDay.findUniqueOrThrow({ where: { date: original.date } });
    await resetSchoolCalendar(db, { date: original.date, expectedVersion: school.version }, admin.id);
    expect((await members(original.id)).find((person) => person.tuteeId === "planning-two")?.status).toBe("SCHEDULED");
  });

  it("reconciles future commitments beyond the current publication window and preserves started evidence", async () => {
    vi.setSystemTime(new Date("2026-11-15T00:00:00Z"));
    await ensureSessionPlanningWindow(db, new Date());
    const future = await db.sessionPlanCohort.findFirstOrThrow({ where: { date: "2026-11-23" } });
    vi.setSystemTime(now);
    await pause("2026-11-23");
    expect((await members(future.id)).every((person) => person.tutoringPauseSuppressed)).toBe(true);
    const original = await source();
    vi.setSystemTime(new Date(original.startsAt.getTime() + 1));
    await pause(original.date);
    expect((await members(original.id)).every((person) => person.status === "SCHEDULED")).toBe(true);
  });

  it.each(["closure-first", "pause-first"] as const)("retains independent pause exception entry for %s school-calendar transitions", async (order) => {
    const original = await source();
    if (order === "pause-first") await pause();
    await saveSchoolCalendar(db, { date: original.date, isSchoolDay: false, timetableWeekday: null, note: "Synthetic closure", expectedVersion: 0 }, admin.id);
    if (order === "closure-first") await pause();
    const school = await db.schoolCalendarDay.findUniqueOrThrow({ where: { date: original.date } });
    await resetSchoolCalendar(db, { date: original.date, expectedVersion: school.version }, admin.id);
    const agenda = await readSessionAgenda(db, tutor, "tutor");
    expect(agenda.cohorts.find((row) => row.id === original.id)).toMatchObject({ tutoringPaused: true, canArrangeException: true, unavailable: false, canRecordAttendance: false });
    const proposed = await propose("ONE", "RESCHEDULE", "2026-11-03");
    await respond(proposed.id, one, "ACCEPT");
    expect((await current(proposed.id)).request.status).toBe("ACCEPTED");
  });

  it("expires paused-target offers without restoring paused source commitments", async () => {
    await pause("2026-11-02", "2026-11-03");
    const proposed = await propose();
    const { offer } = await current(proposed.id);
    vi.setSystemTime(offer.cutoffAt);
    await sweepSessionPlanning(db, new Date());
    expect((await current(proposed.id)).request.status).toBe("EXPIRED");
    expect((await members((await source()).id)).every((person) => person.status === "CANCELLED" && person.tutoringPauseSuppressed)).toBe(true);
  });

  it("clears automatic pause reasons when the only paused source loses its assignment authority", async () => {
    const original = await source();
    await pause();
    await db.tutor.update({ where: { id: tutor.tutorId }, data: { status: "ARCHIVED" } });
    await ensureSessionPlanningWindow(db, now);
    expect((await members(original.id)).every((person) => person.status === "CANCELLED" && !person.tutoringPauseSuppressed)).toBe(true);
    await remove(original.date);
    expect((await members(original.id)).every((person) => person.status === "CANCELLED")).toBe(true);
  });

  it("does not revive an unconfirmed ordinary schedule when a pause is removed while retaining agreed exceptions", async () => {
    const { original } = await returnOneToOrdinaryCohort();
    await pause();
    await db.pairing.update({ where: { id: "planning-pairing" }, data: { scheduleConfirmed: false } });
    await remove(original.date);
    const people = await members(original.id);
    expect(people.find((person) => person.tuteeId === "planning-one")).toMatchObject({ status: "SCHEDULED", tutoringPauseSuppressed: false });
    expect(people.find((person) => person.tuteeId === "planning-two")).toMatchObject({ status: "CANCELLED", tutoringPauseSuppressed: false, calendarSuppressed: true });
    await db.pairing.update({ where: { id: "planning-pairing" }, data: { scheduleConfirmed: true } });
    await ensureSessionPlanningWindow(db, now);
    expect((await members(original.id)).every((person) => person.status === "SCHEDULED")).toBe(true);
  });

  it("previews published participant impact without creating or changing commitments", async () => {
    const { original } = await returnOneToOrdinaryCohort();
    const before = await members(original.id);
    expect(await previewProgramCalendarImpact(db, { date: original.date, endDate: original.date, schedulingEffect: "PAUSE_REGULAR" }, now)).toMatchObject({ scope: "publishedFutureParticipants", pauseCount: 1, retainedExceptionCount: 1, confirmationCount: 0 });
    expect(await members(original.id)).toEqual(before);
  });

  it("keeps default agenda shapes unchanged and enriches recurring slots only when requested", async () => {
    const plain = await readSessionAgenda(db, tutor, "tutor");
    expect(plain.cohorts.length).toBeGreaterThan(0);
    for (const cohort of plain.cohorts) expect(cohort).not.toHaveProperty("recurringSchedule");
    expect(await readSessionAgenda(db, tutor, "tutor", now, { includeRecurringSchedule: false })).toEqual(plain);
    const enriched = await readSessionAgenda(db, tutor, "tutor", now, { includeRecurringSchedule: true });
    expect(enriched.cohorts.map(({ recurringSchedule: _recurringSchedule, ...cohort }) => cohort)).toEqual(plain.cohorts);
    for (const cohort of enriched.cohorts) expect(cohort.recurringSchedule).toEqual({
      dayOfWeek: 1, startMin: 900, endMin: 945, scheduleConfirmed: true,
    });
  });

  it("projects an opted-in recurring pairing slot separately from a rescheduled lesson", async () => {
    const move = await propose();
    await respond(move.id, one, "ACCEPT");
    const agenda = await readSessionAgenda(db, tutor, "tutor", now, { includeRecurringSchedule: true });
    const moved = agenda.cohorts.find((cohort) => cohort.rescheduled && cohort.date === "2026-11-03");
    expect(moved).toMatchObject({ date: "2026-11-03", recurringSchedule: {
      dayOfWeek: 1, startMin: 900, endMin: 945, scheduleConfirmed: true,
    } });
  });

  it("shows restoration conflicts as unavailable after pause removal and retries after the dated conflict is released", async () => {
    const original = await source();
    await pause();
    const paused = await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: original.id } });
    const extra = await proposeSession(db, tutor, { cohortId: original.id, expectedVersion: paused.version, clientKey: randomUUID(), scope: "ONE", tuteeId: "planning-one", kind: "EXTRA", date: original.date, startMin: original.startMin, online: true });
    await respond(extra.id, one, "ACCEPT");
    await remove(original.date);
    const agenda = await readSessionAgenda(db, tutor, "tutor");
    const blocked = agenda.cohorts.find((row) => row.id === original.id);
    expect(blocked).toMatchObject({ unavailable: true, status: "CANCELLED" });
    expect(blocked).not.toHaveProperty("tutoringPaused");
    expect(blocked).not.toHaveProperty("canArrangeException");
    const extraPlan = await db.sessionPlan.findFirstOrThrow({ where: { kind: "EXTRA" } });
    await db.sessionPlanCohort.updateMany({ where: { planId: extraPlan.id }, data: { status: "CANCELLED" } });
    await db.sessionPlanParticipant.updateMany({ where: { planId: extraPlan.id }, data: { status: "CANCELLED", tutoringPauseSuppressed: false } });
    await ensureSessionPlanningWindow(db, now);
    expect((await members(original.id)).every((person) => person.status === "SCHEDULED" && !person.tutoringPauseSuppressed)).toBe(true);
  });

  it("restores ordinary learners to a changed weekly clock even when an explicit extra now occupies the old clock", async () => {
    const original = await source();
    await pause();
    await db.pairing.update({ where: { id: "planning-pairing" }, data: { startMin: 1000, endMin: 1045 } });
    const paused = await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: original.id } });
    const extra = await proposeSession(db, tutor, { cohortId: original.id, expectedVersion: paused.version, clientKey: randomUUID(), scope: "ONE", tuteeId: "planning-one", kind: "EXTRA", date: original.date, startMin: original.startMin, online: true });
    await respond(extra.id, one, "ACCEPT");
    await remove(original.date);
    expect(await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: original.id } })).toMatchObject({ status: "SCHEDULED", startMin: 1000, endMin: 1045 });
    expect((await members(original.id)).every((person) => person.status === "SCHEDULED" && !person.tutoringPauseSuppressed && !person.calendarSuppressed)).toBe(true);
    expect(await db.sessionPlanCohort.count({ where: { plan: { kind: "EXTRA" }, status: "SCHEDULED", startMin: original.startMin } })).toBe(1);
  });
});

describe("automatic dated-room review", () => {
  async function preview(
    overrides: Partial<Parameters<typeof previewSessionLocation>[2]> = {},
    actor = tutor,
  ) {
    const cohort = await source();
    return previewSessionLocation(db, actor, {
      ...time(),
      mode: "propose",
      cohortId: cohort.id,
      expectedVersion: cohort.version,
      scope: "ALL",
      kind: "EXTRA",
      ...overrides,
    });
  }
  it("skips physically occupied rooms in program order while permitting recurring-blocked rooms for one-off extras", async () => {
    await db.room.createMany({
      data: [
        { id: "occupied", name: "A", programOrder: 0 },
        { id: "blocked-only", name: "B", programOrder: 1 },
      ],
    });
    await db.tutor.create({
      data: { id: "extra-other-tutor", englishName: "Other Tutor" },
    });
    await db.tutee.create({
      data: {
        id: "extra-other-tutee",
        englishName: "Other Learner",
        status: "ACTIVE",
        intakeTermId: "planning-term",
      },
    });
    await db.pairing.create({
      data: {
        id: "extra-other-pairing",
        termId: "planning-term",
        tutorId: "extra-other-tutor",
        subject: "Physics",
        dayOfWeek: 2,
        startMin: 900,
        endMin: 945,
        scheduleConfirmed: true,
        roomMode: "FIXED",
        roomId: "occupied",
        tutees: { create: { tuteeId: "extra-other-tutee" } },
      },
    });
    await db.roomUnavailability.create({
      data: { roomId: "blocked-only", dayOfWeek: 2, startMin: 890, endMin: 960 },
    });
    const before = await db.sessionPlanCohort.count();
    expect(await preview()).toEqual({
      roomId: "blocked-only",
      roomName: "B",
      online: false,
      roomUnavailable: false,
      oddTime: false,
    });
    expect(await db.sessionPlanningRequest.count()).toBe(0);
    expect(await db.sessionPlanningOffer.count()).toBe(0);
    expect(await db.sessionPlanningSuggestion.count()).toBe(0);
    expect(await db.sessionPlanCohort.count()).toBe(before);
  });
  it("falls back to non-binding no-room prompt without physical rooms, flags odd hours, and permits Online", async () => {
    expect(await preview()).toEqual({
      roomId: null,
      roomName: null,
      online: false,
      roomUnavailable: true,
      oddTime: false,
    });
    expect(await preview({ startMin: 60 })).toEqual({
      roomId: null,
      roomName: null,
      online: false,
      roomUnavailable: true,
      oddTime: true,
    });
    expect(await preview({ online: true })).toEqual({
      roomId: null,
      roomName: null,
      online: true,
      roomUnavailable: false,
      oddTime: false,
    });
  });
  it("does not release the original lesson for an extra and denies unrelated actors", async () => {
    await db.room.create({ data: { id: "room", name: "Room" } });
    const cohort = await source();
    await expect(
      preview({ date: cohort.date, startMin: cohort.startMin }),
    ).rejects.toThrow();
    await expect(
      preview({}, { id: one.id, tutorId: tutor.tutorId }),
    ).rejects.toThrow("Only this active tutor");
    await expect(
      preview({ expectedVersion: cohort.version + 1 }),
    ).rejects.toThrow("session changed");
  });
  it("treats room assignments as non-binding on submission while still preferring open rooms in preview", async () => {
    await db.room.createMany({
      data: [
        { id: "room-a", name: "A" },
        { id: "room-b", name: "B" },
      ],
    });
    const allocation = await preview();
    await db.tutor.create({
      data: { id: "race-other-tutor", englishName: "Race Tutor" },
    });
    await db.tutee.create({
      data: {
        id: "race-other-tutee",
        englishName: "Race Learner",
        status: "ACTIVE",
        intakeTermId: "planning-term",
      },
    });
    await db.pairing.create({
      data: {
        id: "race-other-pairing",
        termId: "planning-term",
        tutorId: "race-other-tutor",
        subject: "Biology",
        dayOfWeek: 2,
        startMin: 900,
        endMin: 945,
        scheduleConfirmed: true,
        roomMode: "FIXED",
        roomId: allocation.roomId!,
        tutees: { create: { tuteeId: "race-other-tutee" } },
      },
    });
    expect((await preview()).roomId).toBe("room-b");
    const cohort = await source();
    const created = await proposeSession(db, tutor, {
      ...time(),
      roomId: allocation.roomId,
      cohortId: cohort.id,
      expectedVersion: cohort.version,
      clientKey: randomUUID(),
      scope: "ALL",
      kind: "EXTRA",
    });
    expect(created.id).toBeTruthy();
    expect(await db.sessionPlanningRequest.count()).toBe(1);
  });
  it("allows queueing multiple non-overlapping extra sessions while still blocking overlapping extras", async () => {
    const cohort = await source();
    const first = await proposeSession(db, tutor, {
      date: "2026-11-03",
      startMin: 900,
      online: true,
      cohortId: cohort.id,
      expectedVersion: cohort.version,
      clientKey: randomUUID(),
      scope: "ALL",
      kind: "EXTRA",
    });
    const second = await proposeSession(db, tutor, {
      date: "2026-11-04",
      startMin: 900,
      online: true,
      cohortId: cohort.id,
      expectedVersion: cohort.version,
      clientKey: randomUUID(),
      scope: "ALL",
      kind: "EXTRA",
    });
    expect(second.id).not.toBe(first.id);
    await expect(
      proposeSession(db, tutor, {
        date: "2026-11-03",
        startMin: 915,
        online: true,
        cohortId: cohort.id,
        expectedVersion: cohort.version,
        clientKey: randomUUID(),
        scope: "ALL",
        kind: "EXTRA",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });
  it("allocates suggestions and current counteroffers without recording a response", async () => {
    await db.room.create({ data: { id: "room", name: "Room" } });
    expect(
      (
        await preview(
          { mode: "suggest", kind: "RESCHEDULE" },
          { id: one.id, tutorId: "" },
        )
      ).roomId,
    ).toBe("room");
    const { id } = await propose("ALL");
    const { request, offer } = await current(id);
    const allocation = await preview(
      {
        mode: "alternative",
        requestId: id,
        requestVersion: request.version,
        offerId: offer.id,
        date: "2026-11-04",
      },
      { id: one.id, tutorId: "" },
    );
    expect(allocation.roomId).toBe("room");
    expect((await current(id)).offer.id).toBe(offer.id);
    expect(
      (await current(id)).offer.responses.find(
        (row) => row.actorKey === "tutee:planning-one",
      )?.state,
    ).toBe("PENDING");
    await expect(
      preview(
        {
          mode: "alternative",
          requestId: id,
          requestVersion: request.version + 1,
          offerId: offer.id,
        },
        { id: one.id, tutorId: "" },
      ),
    ).rejects.toThrow("no longer available");
  });
});

describe("durable individual agreement", () => {
  it("serializes a committed departure before concurrent consent and refuses the stale actor", async () => {
    const { id } = await propose();
    const ready = signal(),
      release = signal(),
      attempted = signal();
    let observeAcceptance = false;
    const original = transactionHelpers.lockEntity;
    const spy = vi
      .spyOn(transactionHelpers, "lockEntity")
      .mockImplementation(async (tx, key) => {
        if (observeAcceptance && key === "program:period") {
          observeAcceptance = false;
          attempted.resolve();
        }
        await original(tx, key);
      });
    try {
      const departure = db.$transaction(async (tx) => {
        await changeSchoolDeparture(
          tx,
          {
            userId: one.id,
            action: "TRANSFERRED",
            expectedRevision: 0,
            explanation: "Synthetic race fixture",
          },
          admin.id,
        );
        ready.resolve();
        await release.promise;
      });
      await ready.promise;
      observeAcceptance = true;
      const acceptance = respond(id, one, "ACCEPT").then(
        (value) => ({ ok: true, value }),
        (error: unknown) => ({ ok: false, error }),
      );
      await attempted.promise;
      release.resolve();
      await departure;
      expect(await acceptance).toMatchObject({
        ok: false,
        error: { code: "FORBIDDEN" },
      });
      await sweepSessionPlanning(db, now);
      expect((await read(id)).status).toBe("STALE");
      expect(
        await db.sessionPlanCohort.count({ where: { rescheduled: true } }),
      ).toBe(0);
      expect(await db.session.count()).toBe(0);
    } finally {
      release.resolve();
      spy.mockRestore();
    }
  });

  it("reports a missed eligible deadline after downtime without retroactively moving attendance", async () => {
    const { id } = await propose();
    const { request, offer } = await current(id);
    const response = offer.responses.find(
      (row) => row.actorKey === "tutee:planning-one",
    )!;
    await db.$transaction((tx) =>
      markSessionResponseDelivered(tx, response.id, now),
    );
    const resumed = new Date("2026-11-02T07:01:00Z");
    await sweepSessionPlanning(db, resumed);
    expect((await read(id)).status).toBe("EXPIRED");
    expect(
      (
        await db.sessionPlanParticipant.findUniqueOrThrow({
          where: {
            planId_tuteeId: { planId: request.planId, tuteeId: "planning-one" },
          },
        })
      ).cohortId,
    ).toBe(request.cohortId);
    const notice = await db.sessionNotice.findFirstOrThrow({
      where: {
        requestId: id,
        recipientUserId: one.id,
        event: "deadline_missed",
      },
    });
    expect(notice.context).toMatchObject({
      outcomeReason: "MISSED_AUTOMATIC_RESPONSE_WINDOW",
      isActionable: false,
    });
    const agenda = await readSessionAgenda(db, one, "tutee", resumed);
    expect(agenda.notices.find((row) => row.id === notice.id)).toMatchObject({
      actionRequired: true,
      context: { outcomeReason: "MISSED_AUTOMATIC_RESPONSE_WINDOW" },
    });
    expect(await db.session.count()).toBe(0);
  });

  it("never reuses an ordinary moved cohort as a new extra lesson", async () => {
    const { id } = await propose();
    await respond(id, one, "ACCEPT");
    const sourceCohort = await source();
    await expect(
      proposeSession(db, tutor, {
        cohortId: sourceCohort.id,
        expectedVersion: sourceCohort.version,
        clientKey: randomUUID(),
        scope: "ONE",
        kind: "EXTRA",
        tuteeId: "planning-two",
        ...time(),
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await db.sessionPlan.count({ where: { kind: "EXTRA" } })).toBe(0);
  });
  it("rejects teaching while the same verified account is committed as another lesson's tutee", async () => {
    await db.tutee.create({
      data: {
        id: "planning-tutor-student",
        englishName: "Synthetic dual participant",
        status: "ACTIVE",
      },
    });
    await db.user.update({
      where: { id: tutor.id },
      data: { studentId: "planning-tutor-student", tuteeMember: true },
    });
    await db.tutor.create({
      data: {
        id: "planning-other-tutor",
        englishName: "Synthetic other tutor",
        status: "ACTIVE",
      },
    });
    await db.pairing.create({
      data: {
        id: "planning-cross-role",
        tutorId: "planning-other-tutor",
        termId: "planning-term",
        subject: "Science",
        dayOfWeek: 2,
        startMin: 900,
        endMin: 945,
        scheduleConfirmed: true,
        roomMode: "NONE",
        tutees: { create: { tuteeId: "planning-tutor-student" } },
      },
    });
    await expect(propose()).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await db.sessionPlanningRequest.count()).toBe(0);
  });
  it("bounds A/B/C and cancels only one dated commitment without attendance or cards", async () => {
    const { id } = await propose();
    await respond(id, one, "REJECT", time("2026-11-04"));
    expect((await read(id)).stage).toBe(2);
    await respond(id, tutor, "REJECT", time("2026-11-05"));
    const { request, offer } = await current(id);
    const final = {
      requestId: id,
      offerId: offer.id,
      expectedVersion: request.version,
      clientKey: randomUUID(),
      decision: "REJECT" as const,
    };
    await respondSession(db, one, final);
    await respondSession(db, one, final); // exact accepted cancellation receipt survives retry
    expect((await read(id)).status).toBe("CANCELLED");
    const participants = await db.sessionPlanParticipant.findMany({
      where: { planId: request.planId },
    });
    expect(
      participants.find((person) => person.tuteeId === "planning-one")?.status,
    ).toBe("CANCELLED");
    expect(
      participants.find((person) => person.tuteeId === "planning-two")?.status,
    ).toBe("SCHEDULED");
    expect(await db.session.count()).toBe(0);
    expect(await db.disciplinaryCard.count()).toBe(0);
    expect(await db.pairingTutee.count()).toBe(2);
  });

  it("starts silence consent only after successful essential transport acceptance", async () => {
    const { id } = await propose();
    const notice = await db.sessionNotice.findFirstOrThrow({ where: { requestId: id, event: "proposed", responseId: { not: null } } });
    expect(notice.context).not.toHaveProperty("requiresExplicitAcceptance");
    await sweepSessionPlanning(db, new Date("2026-10-27T01:00:00Z"));
    expect((await read(id)).status).toBe("PENDING");
    const { offer } = await current(id);
    const response = offer.responses.find(
      (row) => row.actorKey === "tutee:planning-one",
    )!;
    const delivered = new Date("2026-10-27T02:00:00Z");
    await db.$transaction((tx) =>
      markSessionResponseDelivered(tx, response.id, delivered),
    );
    await db.$transaction((tx) =>
      markSessionResponseDelivered(
        tx,
        response.id,
        new Date("2026-10-27T03:00:00Z"),
      ),
    );
    const saved = await db.sessionPlanningResponse.findUniqueOrThrow({
      where: { id: response.id },
    });
    expect(saved.deadline?.toISOString()).toBe("2026-10-28T02:00:00.000Z");
    await sweepSessionPlanning(db, new Date("2026-10-28T02:00:00Z"));
    expect((await read(id)).status).toBe("ACCEPTED");
    expect(
      (
        await db.sessionPlanningResponse.findUniqueOrThrow({
          where: { id: response.id },
        })
      ).acceptedBy,
    ).toBe("TIMEOUT");
    expect(await db.session.count()).toBe(0);
  });

  it("supports the tutor's B-stage timeout with the tutee's offered agreement retained", async () => {
    const { id } = await propose();
    await respond(id, one, "REJECT", time("2026-11-04"));
    const { offer } = await current(id);
    const response = offer.responses.find(
      (row) => row.actorKey === `tutor:${tutor.tutorId}`,
    )!;
    await db.$transaction((tx) =>
      markSessionResponseDelivered(tx, response.id, now),
    );
    await sweepSessionPlanning(db, new Date(now.getTime() + 86_400_000));
    expect((await read(id)).status).toBe("ACCEPTED");
  });

  it("does not autoaccept a tutor response after live authority changes to Viewer", async () => {
    const { id } = await propose();
    await respond(id, one, "REJECT", time("2026-11-04"));
    const { offer } = await current(id);
    const response = offer.responses.find(
      (row) => row.actorKey === `tutor:${tutor.tutorId}`,
    )!;
    await db.$transaction((tx) =>
      markSessionResponseDelivered(tx, response.id, now),
    );
    await db.user.update({
      where: { id: tutor.id },
      data: { role: "VIEWER", tutorAccessRevoked: true },
    });
    await sweepSessionPlanning(db, new Date(now.getTime() + 86_400_000));
    expect((await read(id)).status).toBe("STALE");
    expect(
      await db.sessionPlanCohort.count({ where: { rescheduled: true } }),
    ).toBe(0);
    expect(await db.session.count()).toBe(0);
  });

  it("expires short notice at the earlier start without shortening the 24h silence period", async () => {
    const cohort = await source();
    const { id } = await proposeSession(db, tutor, {
      cohortId: cohort.id,
      expectedVersion: cohort.version,
      clientKey: randomUUID(),
      scope: "ONE",
      kind: "RESCHEDULE",
      tuteeId: "planning-one",
      date: "2026-10-26",
      startMin: 1020,
      online: false,
    });
    const { request, offer } = await current(id);
    const response = offer.responses.find(
      (row) => row.actorKey === "tutee:planning-one",
    )!;
    await db.$transaction((tx) =>
      markSessionResponseDelivered(tx, response.id, now),
    );
    expect(
      (
        await db.sessionPlanningResponse.findUniqueOrThrow({
          where: { id: response.id },
        })
      ).deadline,
    ).toBeNull();
    await sweepSessionPlanning(db, offer.startsAt);
    expect((await read(id)).status).toBe("EXPIRED");
    expect(
      (
        await db.sessionPlanParticipant.findUniqueOrThrow({
          where: {
            planId_tuteeId: { planId: request.planId, tuteeId: "planning-one" },
          },
        })
      ).cohortId,
    ).toBe(request.cohortId);
  });

  it("binds immediate formalization to exact current structured suggestion evidence", async () => {
    const cohort = await source();
    const suggestion = await suggestSessionTime(db, one, {
      cohortId: cohort.id,
      expectedVersion: cohort.version,
      clientKey: randomUUID(),
      ...time(),
    });
    await expect(
      proposeSession(db, tutor, {
        cohortId: cohort.id,
        expectedVersion: cohort.version,
        clientKey: randomUUID(),
        scope: "ONE",
        kind: "RESCHEDULE",
        tuteeId: "planning-one",
        suggestionId: suggestion.id,
        ...time("2026-11-04"),
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const result = await proposeSession(db, tutor, {
      cohortId: cohort.id,
      expectedVersion: cohort.version,
      clientKey: randomUUID(),
      scope: "ONE",
      kind: "RESCHEDULE",
      tuteeId: "planning-one",
      suggestionId: suggestion.id,
      ...time(),
    });
    expect((await read(result.id)).status).toBe("ACCEPTED");
    expect(
      (await current(result.id)).offer.responses.find(
        (row) => row.actorKey === "tutee:planning-one",
      )?.acceptedBy,
    ).toBe("MATCHED");
  });

  it("rejects a forged owner and keeps an extra's final rejection separate from ordinary recurrence", async () => {
    const { id } = await propose("ONE", "EXTRA");
    await expect(respond(id, two, "ACCEPT")).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await respond(id, one, "REJECT", time("2026-11-04"));
    await respond(id, tutor, "REJECT", time("2026-11-05"));
    await respond(id, one, "REJECT");
    expect(
      await db.sessionPlanParticipant.count({ where: { status: "CANCELLED" } }),
    ).toBe(0);
    expect(await db.sessionPlan.count({ where: { kind: "EXTRA" } })).toBe(0);
  });
});

describe("whole-group agreement and split", () => {
  it.each([
    { label: "forward insertion and relation order", relation: ["planning-one", "planning-two"], legacy: false },
    { label: "reversed insertion and relation order", relation: ["planning-two", "planning-one"], legacy: false },
    { label: "a legacy reversed stored parent", relation: ["planning-two", "planning-one"], legacy: true },
  ])("persists stable new ALL audiences and preserves split evidence with $label", async ({ relation, legacy }) => {
    const original = await source();
    const previous = await db.sessionPlanParticipant.findMany({ where: { planId: original.planId } });
    await db.sessionPlanParticipant.deleteMany({ where: { planId: original.planId } });
    for (const [index, tuteeId] of relation.entries()) {
      const row = previous.find((row) => row.tuteeId === tuteeId)!;
      await db.sessionPlanParticipant.create({ data: { ...row, id: `planning-roster-order-${index}` } });
    }
    const rootId = "planning-roster-order-root";
    await db.recoveryAction.create({ data: {
      id: rootId, kind: "INITIAL_ADMISSION", applicationId: "planning-roster-order-admission", before: {},
    } });
    await db.recoveryTrackedEntity.create({ data: { actionId: rootId, entity: "Tutor", recordId: tutor.tutorId } });

    const observed: string[][] = [];
    // Both permutations are legal results of this unordered relation. Read the
    // real rows, then control only their returned order so the regression does
    // not depend on a particular PostgreSQL plan or generated participant IDs.
    const reordered = db.$extends({ query: { sessionPlanCohort: { async findUnique({ args, query }) {
      const row = await query(args);
      if (row?.id !== original.id || !("plan" in row) || !row.plan || typeof row.plan !== "object" ||
        !("participants" in row.plan) || !Array.isArray(row.plan.participants)) return row;
      const plan = row.plan as Record<string, unknown> & { participants: { tuteeId: string }[] };
      const participants = [...plan.participants].sort((left, right) =>
        relation.indexOf(left.tuteeId) - relation.indexOf(right.tuteeId));
      observed.push(participants.map((person) => person.tuteeId));
      return { ...row, plan: { ...plan, participants } };
    } } } });
    const workflowDb = reordered as unknown as typeof db;
    const audited = async (
      operation: string,
      actor: { id: string },
      work: (tx: typeof db) => Promise<{ id: string }>,
    ) => {
      const result = await auditEvidence.runAuditedMutation(workflowDb, {
        id: actor.id, name: "Synthetic roster-order actor", role: actor.id === tutor.id ? "TUTOR" : "STUDENT",
      }, operation, async (tx) => ({ ok: true, value: await work(tx) }));
      return result.value;
    };
    const parent = await audited("sessionPlanning.propose", tutor, (tx) => proposeSession(tx, tutor, {
      cohortId: original.id, expectedVersion: original.version, clientKey: randomUUID(),
      scope: "ALL", kind: "RESCHEDULE", ...time(),
    }));
    expect(observed[0]).toEqual(relation);
    expect((await read(parent.id)).participantIds).toEqual(["planning-one", "planning-two"]);
    // A pre-existing request keeps its captured audience order. Only the new
    // proposal boundary is canonicalized, never a later read or split replay.
    const expected = legacy ? ["planning-two", "planning-one"] : ["planning-one", "planning-two"];
    if (legacy) await db.sessionPlanningRequest.update({ where: { id: parent.id }, data: { participantIds: expected } });
    const first = await current(parent.id);
    await audited("sessionPlanning.respond", one, (tx) => respondSession(tx, one, {
      requestId: parent.id, offerId: first.offer.id, expectedVersion: first.request.version,
      clientKey: randomUUID(), decision: "REJECT", alternative: time("2026-11-04"),
    }));
    const counter = await read(parent.id);
    await audited("sessionPlanning.requestSplit", one, (tx) => requestSeparateSession(tx, one, {
      requestId: parent.id, expectedVersion: counter.version, clientKey: randomUUID(),
    }));
    const split = await read(parent.id);
    await audited("sessionPlanning.formalizeSplit", tutor, (tx) => formalizeSeparateSessions(tx, tutor, {
      requestId: parent.id, expectedVersion: split.version, clientKey: randomUUID(),
    }));
    expect(await read(parent.id)).toMatchObject({ participantIds: expected, status: "SPLIT" });
    const children = await db.sessionPlanningRequest.findMany({
      where: { parentRequestId: parent.id }, include: { offers: true },
    });
    expect(children).toHaveLength(2);
    const childById = new Map(children.map((row) => {
      expect(row.participantIds).toHaveLength(1);
      return [row.id, (row.participantIds as string[])[0]!] as const;
    }));
    const offerIds = new Set(children.flatMap((row) => row.offers.map((offer) => offer.id)));
    const record = (value: unknown): Record<string, unknown> => {
      expect(value !== null && typeof value === "object" && !Array.isArray(value)).toBe(true);
      return value as Record<string, unknown>;
    };
    const array = (value: unknown): unknown[] => {
      expect(Array.isArray(value)).toBe(true);
      return value as unknown[];
    };
    const learner = (id: unknown) => typeof id === "string" ? childById.get(id) : undefined;
    const journal = await db.recoveryChange.findMany({ where: { actionId: rootId }, orderBy: { id: "asc" } });
    const inserts = (entity: string) => journal.filter((change) => change.entity === entity && change.operation === "INSERT")
      .map((change) => ({ eventId: change.eventId, after: record(change.after) }));
    const childInserts = inserts("SessionPlanningRequest").filter((change) => learner(change.after.id) !== undefined);
    expect(childInserts.map((change) => learner(change.after.id))).toEqual(expected);
    expect(new Set(childInserts.map((change) => change.eventId)).size).toBe(1);
    const expectedRecipients = expected.flatMap((id) => [tutor.id, id === "planning-one" ? one.id : two.id]);
    expect(inserts("SessionPlanningResponse")
      .filter((change) => typeof change.after.offerId === "string" && offerIds.has(change.after.offerId))
      .map((change) => change.after.actorUserId)).toEqual(expectedRecipients);
    expect(inserts("SessionNotice")
      .filter((change) => learner(change.after.requestId) !== undefined)
      .map((change) => change.after.recipientUserId)).toEqual(expectedRecipients);
    expect((await db.recoveryFence.findUniqueOrThrow({ where: { actionId: rootId } })).revision).toBe(journal.length);

    const audit = await db.auditLog.findFirstOrThrow({ where: { operation: "sessionPlanning.formalizeSplit" } });
    const ordinaryAudit = await db.auditLog.findFirstOrThrow({ where: { operation: "sessionPlanning.respond", userId: one.id } });
    const ordinaryEntities = array(record(ordinaryAudit.details).changes).map((change) => record(change).entity);
    expect(ordinaryEntities).toContain("SessionPlanningResponse");
    expect(ordinaryEntities).not.toContain("SessionResponseExecution");
    const auditChildren = array(record(audit.details).changes).map(record)
      .filter((change) => change.entity === "SessionPlanningRequest" && change.write === "create")
      .flatMap((change) => array(change.after).map(record))
      .map((row) => learner(row.id));
    expect(auditChildren).toEqual(expected);
    expect(await db.auditLog.count({ where: { operation: "sessionPlanning.split", entityId: parent.id } })).toBe(1);
    expect(await db.session.count()).toBe(0);
  });

  it("keeps a manual withdrawal release when a remaining learner accepts an extra session", async () => {
    const initial = await source();
    const plan = await db.sessionPlan.findUniqueOrThrow({
      where: { id: initial.planId },
    });
    await db.$transaction(async (tx) => {
      await tx.pairingTutee.delete({
        where: {
          pairingId_tuteeId: { pairingId: "planning-pairing", tuteeId: "planning-one" },
        },
      });
      await releaseSessionLegacyParticipation(tx, {
        pairingId: "planning-pairing",
        tuteeId: "planning-one",
        sourceTuteeId: "planning-one",
        termId: plan.termId,
      }, now);
    });
    const currentCohort = await source();
    const change = await proposeSession(db, tutor, {
      cohortId: currentCohort.id,
      expectedVersion: currentCohort.version,
      clientKey: randomUUID(),
      scope: "ONE",
      tuteeId: "planning-two",
      kind: "EXTRA",
      ...time(),
    });
    await respond(change.id, two, "ACCEPT");
    const extra = await db.sessionPlan.findFirstOrThrow({
      where: { kind: "EXTRA" },
      include: { continuationMembers: true, participants: true },
    });
    expect(extra.continuationMembers).toMatchObject([{
      pairingId: "planning-pairing",
      tuteeId: "planning-one",
      sourceTuteeId: "planning-one",
      assignmentId: null,
      sourceSurveyId: null,
      releasedAt: now,
    }]);
    expect(extra.participants).toMatchObject([{
      tuteeId: "planning-two",
      status: "SCHEDULED",
    }]);
  });

  it("gives split-extra children one explicit extra root and physical cohort with replay-safe membership", async () => {
    const { id } = await propose("ALL", "EXTRA");
    await respond(id, one, "REJECT", time("2026-11-04"));
    await respond(id, two, "REJECT", time("2026-11-05"));
    const parent = await read(id);
    await requestSeparateSession(db, one, {
      requestId: id,
      expectedVersion: parent.version,
      clientKey: randomUUID(),
    });
    const split = await read(id);
    await formalizeSeparateSessions(db, tutor, {
      requestId: id,
      expectedVersion: split.version,
      clientKey: randomUUID(),
    });
    const children = await db.sessionPlanningRequest.findMany({
      where: { parentRequestId: id },
    });
    const first = children.find(
      (row) =>
        JSON.stringify(row.participantIds) === JSON.stringify(["planning-one"]),
    )!;
    const second = children.find((row) => row.id !== first.id)!;
    await respond(first.id, one, "ACCEPT");
    const target = await db.sessionPlanCohort.findFirstOrThrow({
      where: { plan: { generationKey: `extra:${id}` } },
    });
    const room = await db.room.create({
      data: { name: "Synthetic conflicting extra location" },
    });
    await expect(
      respond(second.id, two, "REJECT", {
        ...time("2026-11-05"),
        roomId: room.id,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      respond(second.id, two, "REJECT", {
        ...time("2026-11-05"),
        startMin: 930,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const latest = await current(second.id);
    const accept = {
      requestId: second.id,
      offerId: latest.offer.id,
      expectedVersion: latest.request.version,
      clientKey: randomUUID(),
      decision: "ACCEPT" as const,
    };
    await respondSession(db, two, accept);
    await respondSession(db, two, accept);
    expect(
      await db.sessionPlan.count({ where: { generationKey: `extra:${id}` } }),
    ).toBe(1);
    expect(
      await db.sessionPlanCohort.count({ where: { planId: target.planId } }),
    ).toBe(1);
    expect(
      await db.sessionPlanParticipant.count({
        where: { cohortId: target.id, status: "SCHEDULED" },
      }),
    ).toBe(2);
    expect(
      (
        await db.sessionPlanCohort.findUniqueOrThrow({
          where: { id: target.id },
        })
      ).version,
    ).toBe(2);
    const context = await db.$transaction((tx) =>
      sessionAttendanceContext(
        tx,
        tutor,
        target.id,
        undefined,
        new Date("2026-11-06T12:00:00Z"),
      ),
    );
    expect(context.tuteeIds.sort()).toEqual(["planning-one", "planning-two"]);
    expect(context.kind).toBe("EXTRA");
    expect(context.pairingIds).toEqual(["planning-pairing"]);
  });
  it.each([
    { sweep: false, timing: "before the deadline sweep" },
    { sweep: true, timing: "after the deadline sweep" },
    { sweep: false, timing: "with two profiles owned by the same account", shared: true },
  ])("accepts a timely group response $timing when another learner times out", async ({ sweep, shared }) => {
    if (shared) {
      await db.user.update({ where: { id: two.id }, data: { studentId: null } });
      await db.studentProfileOwnership.create({ data: { tuteeId: "planning-two", userId: one.id } });
    }
    const responder = shared ? one : two;
    const { id } = await propose("ALL");
    const original = await current(id);
    const first = original.offer.responses.find((row) => row.actorKey === "tutee:planning-one")!;
    const second = original.offer.responses.find((row) => row.actorKey === "tutee:planning-two")!;
    await db.$transaction((tx) => markSessionResponseDelivered(tx, first.id, now));
    const laterDelivery = new Date(now.getTime() + 3_600_000);
    vi.setSystemTime(laterDelivery);
    await db.$transaction((tx) => markSessionResponseDelivered(tx, second.id, laterDelivery));
    const responseTime = new Date(now.getTime() + 86_400_001);
    vi.setSystemTime(responseTime);

    if (sweep) await sweepSessionPlanning(db, responseTime);
    const pending = await current(id);
    expect(pending.request).toMatchObject({ status: "PENDING", currentOfferId: original.offer.id });
    expect(pending.offer.responses).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: first.id, state: sweep ? "ACCEPTED" : "PENDING", acceptedBy: sweep ? "TIMEOUT" : null }),
      expect.objectContaining({ id: second.id, state: "PENDING", deadline: new Date(laterDelivery.getTime() + 86_400_000) }),
    ]));

    const input = {
      requestId: id,
      offerId: original.offer.id,
      expectedVersion: pending.request.version,
      clientKey: randomUUID(),
      decision: "ACCEPT" as const,
    };
    await expect(respondSession(db, responder, {
      ...input,
      expectedVersion: sweep ? original.request.version : input.expectedVersion - 1,
    })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await read(id)).toEqual(pending.request);

    await expect(respondSession(db, responder, input)).resolves.toEqual({ id });
    const completed = await current(id);
    expect(completed.request).toMatchObject({ status: "ACCEPTED", currentOfferId: original.offer.id });
    expect(completed.offer.responses).toEqual(expect.arrayContaining([
      expect.objectContaining({ actorUserId: tutor.id, state: "ACCEPTED", acceptedBy: "AUTHOR" }),
      expect.objectContaining({ id: first.id, state: "ACCEPTED", acceptedBy: "TIMEOUT", respondedAt: responseTime }),
      expect.objectContaining({ id: second.id, state: "ACCEPTED", acceptedBy: "EXPLICIT", respondedAt: responseTime }),
    ]));
    const commitments = await db.sessionPlanParticipant.findMany({
      where: { planId: completed.request.planId },
      include: { cohort: true },
      orderBy: { tuteeId: "asc" },
    });
    expect(commitments.map((row) => row.tuteeId)).toEqual(["planning-one", "planning-two"]);
    for (const row of commitments) {
      expect(row).toMatchObject({
        status: "SCHEDULED",
        cohort: { startsAt: original.offer.startsAt, rescheduled: true },
      });
    }
    await expect(respondSession(db, responder, input)).resolves.toEqual({ id });
    expect(await read(id)).toEqual(completed.request);
  });

  it("serializes concurrent acceptance and counteroffer against one captured version", async () => {
    const { id } = await propose("ALL");
    const { request, offer } = await current(id);
    const results = await Promise.allSettled([
      respondSession(db, one, {
        requestId: id,
        offerId: offer.id,
        expectedVersion: request.version,
        clientKey: randomUUID(),
        decision: "ACCEPT",
      }),
      respondSession(db, two, {
        requestId: id,
        offerId: offer.id,
        expectedVersion: request.version,
        clientKey: randomUUID(),
        decision: "REJECT",
        alternative: time("2026-11-04"),
      }),
    ]);
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      results.filter((result) => result.status === "rejected"),
    ).toHaveLength(1);
    const after = await read(id);
    expect(after.status).toBe("PENDING");
    expect(
      await db.sessionPlanCohort.count({
        where: { planId: request.planId, rescheduled: true },
      }),
    ).toBe(0);
  });
  it("requires unanimous responses to one current version and invalidates obsolete acceptance", async () => {
    const { id } = await propose("ALL");
    const original = await current(id);
    await respond(id, one, "ACCEPT");
    expect((await read(id)).status).toBe("PENDING");
    await respond(id, two, "REJECT", time("2026-11-04"));
    const next = await current(id);
    expect(
      next.offer.responses.find((row) => row.actorKey === "tutee:planning-one")
        ?.state,
    ).toBe("PENDING");
    await expect(
      respondSession(db, one, {
        requestId: id,
        offerId: original.offer.id,
        expectedVersion: original.request.version,
        decision: "ACCEPT",
        clientKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await respond(id, one, "ACCEPT");
    await respond(id, tutor, "ACCEPT");
    expect((await read(id)).status).toBe("ACCEPTED");
    const commitments = await db.sessionPlanParticipant.findMany({
      where: { planId: next.request.planId },
    });
    expect(new Set(commitments.map((person) => person.cohortId)).size).toBe(1);
    expect(commitments.every((person) => person.version === 2)).toBe(true);
  });

  it("preserves one-reject budgets and stops all parent timers immediately on split request", async () => {
    const { id } = await propose("ALL");
    await respond(id, one, "REJECT", time("2026-11-04"));
    await respond(id, two, "REJECT", time("2026-11-05"));
    await expect(
      respond(id, one, "REJECT", time("2026-11-06")),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const parent = await read(id);
    await requestSeparateSession(db, one, {
      requestId: id,
      expectedVersion: parent.version,
      clientKey: randomUUID(),
    });
    await sweepSessionPlanning(db, new Date("2026-10-30T00:00:00Z"));
    expect((await read(id)).status).toBe("SPLIT_REQUESTED");
    const state = await read(id);
    await formalizeSeparateSessions(db, tutor, {
      requestId: id,
      expectedVersion: state.version,
      clientKey: randomUUID(),
    });
    expect((await read(id)).status).toBe("SPLIT");
    expect(
      await db.sessionPlanningRequest.count({
        where: { parentRequestId: id, scope: "ONE", status: "PENDING" },
      }),
    ).toBe(2);
    expect(await db.pairingTutee.count()).toBe(2);
  });
});

describe("publication and scoped attendance", () => {
  it.each([0, 1, 2])(
    "preserves grouped publication keys and concurrent retries with %i continuation members",
    async (continuingPairings) => {
      await db.$executeRawUnsafe('TRUNCATE "SessionPlan" CASCADE');
      const pairingIds = ["planning-pairing", "planning-second-pairing"];
      const group = await db.pairingGroup.create({
        data: {
          tutorId: tutor.tutorId,
          termId: "planning-term",
          primaryPairingId: pairingIds[0]!,
        },
      });
      await db.pairing.update({
        where: { id: pairingIds[0]! },
        data: { groupId: group.id },
      });
      await db.pairing.create({
        data: {
          id: pairingIds[1]!,
          groupId: group.id,
          tutorId: tutor.tutorId,
          termId: "planning-term",
          subject: "Science",
          dayOfWeek: 1,
          startMin: 900,
          endMin: 945,
          scheduleConfirmed: true,
          roomMode: "NONE",
          tutees: {
            create: [{ tuteeId: "planning-one" }, { tuteeId: "planning-two" }],
          },
        },
      });
      if (continuingPairings)
        await db.studentContinuationPairing.createMany({
          data: pairingIds.slice(0, continuingPairings).map((pairingId) => ({
            sourcePairingId: `source-${pairingId}`,
            targetTermId: "planning-term",
            pairingId,
          })),
        });
      expect((await ensureSessionPlanningWindow(db, now)).unavailable).toBe(0);
      const plans = await db.sessionPlan.findMany({
        include: { assignments: true, participants: true },
        orderBy: { generationKey: "asc" },
      });
      expect(plans).toHaveLength(2);
      for (const plan of plans) {
        expect(
          plan.generationKey.startsWith(`regular:planning-term:${group.id}:`),
        ).toBe(true);
        expect(plan.generationKey.endsWith(":continuation:0")).toBe(
          continuingPairings === 2,
        );
        expect(plan.assignments.map((row) => row.pairingId).sort()).toEqual(
          [...pairingIds].sort(),
        );
        expect(plan.participants.map((row) => row.tuteeId).sort()).toEqual([
          "planning-one",
          "planning-two",
        ]);
        expect(
          plan.participants.every((row) => row.status === "SCHEDULED"),
        ).toBe(true);
      }
      const notices = await db.sessionNotice.count();
      await Promise.all([
        ensureSessionPlanningWindow(db, now),
        ensureSessionPlanningWindow(db, now),
      ]);
      expect(
        await db.sessionPlan.findMany({
          include: { assignments: true, participants: true },
          orderBy: { generationKey: "asc" },
        }),
      ).toEqual(plans);
      expect(await db.sessionNotice.count()).toBe(notices);
    },
  );

  it("atomically suppresses a pre-start closure even when no agenda is read until after start", async () => {
    const original = await source();
    vi.setSystemTime(new Date(original.startsAt.getTime() - 60_000));
    await saveSchoolCalendar(
      db,
      {
        date: original.date,
        isSchoolDay: false,
        timetableWeekday: null,
        note: "Synthetic pre-start closure",
        expectedVersion: 0,
      },
      admin.id,
    );
    const saved = await db.sessionPlanCohort.findUniqueOrThrow({
      where: { id: original.id },
    });
    expect(saved.status).toBe("CANCELLED");
    expect(
      await db.sessionPlanParticipant.count({
        where: {
          cohortId: original.id,
          status: "CANCELLED",
          calendarSuppressed: true,
        },
      }),
    ).toBe(2);
    vi.setSystemTime(new Date(original.startsAt.getTime() + 10 * 60_000));
    const agenda = await readSessionAgenda(db, tutor, "tutor");
    expect(agenda.cohorts.find((row) => row.id === original.id)).toMatchObject({
      status: "CANCELLED",
      needsAttendance: false,
      canRecordAttendance: false,
    });
    await expect(
      db.$transaction((tx) =>
        sessionAttendanceContext(
          tx,
          tutor,
          original.id,
          undefined,
          new Date(original.endsAt.getTime() + 60_000),
        ),
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await db.session.count()).toBe(0);
    expect(await db.disciplinaryCard.count()).toBe(0);
  });

  it("preserves already-started published evidence when a calendar edit is retrospective", async () => {
    const original = await source();
    vi.setSystemTime(new Date(original.startsAt.getTime() + 10 * 60_000));
    await saveSchoolCalendar(
      db,
      {
        date: original.date,
        isSchoolDay: false,
        timetableWeekday: null,
        note: "Synthetic retrospective note",
        expectedVersion: 0,
      },
      admin.id,
    );
    expect(
      (
        await db.sessionPlanCohort.findUniqueOrThrow({
          where: { id: original.id },
        })
      ).status,
    ).toBe("SCHEDULED");
    const context = await db.$transaction((tx) =>
      sessionAttendanceContext(
        tx,
        tutor,
        original.id,
        undefined,
        new Date(original.endsAt.getTime() + 60_000),
      ),
    );
    expect(context.tuteeIds.sort()).toEqual(["planning-one", "planning-two"]);
    expect(await db.session.count()).toBe(0);
  });

  it("retains only an explicitly returned learner through closure and reset of a shared ordinary cohort", async () => {
    const { original, participantId } = await returnOneToOrdinaryCohort();
    const before = await db.sessionPlanParticipant.findUniqueOrThrow({
      where: { id: participantId },
    });
    const peerBefore = await db.sessionPlanParticipant.findUniqueOrThrow({
      where: {
        planId_tuteeId: { planId: original.planId, tuteeId: "planning-two" },
      },
    });
    expect(before.cohortId).toBe(original.id);
    expect(before.scheduleOverride).toBe(true);
    expect(peerBefore.scheduleOverride).toBe(false);
    const closed = await saveSchoolCalendar(
      db,
      {
        date: original.date,
        isSchoolDay: false,
        timetableWeekday: null,
        note: "Synthetic shared cohort closure",
        expectedVersion: 0,
      },
      admin.id,
    );
    const kept = await db.sessionPlanParticipant.findUniqueOrThrow({
      where: { id: before.id },
    });
    const suppressed = await db.sessionPlanParticipant.findUniqueOrThrow({
      where: { id: peerBefore.id },
    });
    expect(kept).toEqual(before);
    expect(suppressed).toMatchObject({
      cohortId: original.id,
      status: "CANCELLED",
      calendarSuppressed: true,
      scheduleOverride: false,
    });
    expect(suppressed.version).toBe(peerBefore.version + 1);
    expect(
      (
        await db.sessionPlanCohort.findUniqueOrThrow({
          where: { id: original.id },
        })
      ).status,
    ).toBe("SCHEDULED");
    const ownAgenda = await readSessionAgenda(db, one, "tutee"),
      peerAgenda = await readSessionAgenda(db, two, "tutee");
    expect(
      ownAgenda.cohorts.find((row) => row.id === original.id),
    ).toMatchObject({ status: "SCHEDULED", rescheduled: true });
    expect(
      peerAgenda.cohorts.find((row) => row.id === original.id),
    ).toMatchObject({ status: "CANCELLED", rescheduled: false });
    await resetSchoolCalendar(
      db,
      { date: original.date, expectedVersion: closed.version },
      admin.id,
    );
    const restored = await db.sessionPlanParticipant.findUniqueOrThrow({
      where: { id: peerBefore.id },
    });
    expect(restored).toMatchObject({
      cohortId: original.id,
      status: "SCHEDULED",
      calendarSuppressed: false,
      scheduleOverride: false,
    });
    expect(restored.version).toBe(suppressed.version + 1);
    expect(
      await db.sessionPlanParticipant.findUniqueOrThrow({
        where: { id: before.id },
      }),
    ).toEqual(before);
    const reset = await db.schoolCalendarDay.findUniqueOrThrow({
      where: { date: original.date },
    });
    await saveSchoolCalendar(
      db,
      {
        date: original.date,
        isSchoolDay: false,
        timetableWeekday: null,
        note: "Synthetic second closure",
        expectedVersion: reset.version,
      },
      admin.id,
    );
    const context = await db.$transaction((tx) =>
      sessionAttendanceContext(
        tx,
        tutor,
        original.id,
        undefined,
        new Date(original.endsAt.getTime() + 60_000),
      ),
    );
    expect(context.tuteeIds).toEqual(["planning-one"]);
    expect(context.rescheduled).toBe(true);
    expect(
      await db.sessionPlanCohort.count({
        where: {
          planId: original.planId,
          date: original.date,
          status: "SCHEDULED",
        },
      }),
    ).toBe(1);
    expect(await db.session.count()).toBe(0);
  });

  it("moves ordinary peers with a changed weekly clock while preserving a returned learner's exact agreement", async () => {
    const { original, participantId } = await returnOneToOrdinaryCohort();
    const kept = await db.sessionPlanParticipant.findUniqueOrThrow({
      where: { id: participantId },
    });
    await db.pairing.update({
      where: { id: "planning-pairing" },
      data: { startMin: 960, endMin: 1005 },
    });
    await ensureSessionPlanningWindow(db, now);
    expect(
      await db.sessionPlanParticipant.findUniqueOrThrow({
        where: { id: participantId },
      }),
    ).toEqual(kept);
    expect(
      (
        await db.sessionPlanCohort.findUniqueOrThrow({
          where: { id: original.id },
        })
      ).startMin,
    ).toBe(900);
    const peer = await db.sessionPlanParticipant.findUniqueOrThrow({
      where: {
        planId_tuteeId: { planId: original.planId, tuteeId: "planning-two" },
      },
      include: { cohort: true },
    });
    expect(peer.cohortId).not.toBe(original.id);
    expect(peer.cohort?.startMin).toBe(960);
    expect(peer.scheduleOverride).toBe(false);
    expect(
      await db.sessionPlanCohort.count({
        where: {
          planId: original.planId,
          date: original.date,
          status: "SCHEDULED",
        },
      }),
    ).toBe(2);
    await db.pairing.update({
      where: { id: "planning-pairing" },
      data: { startMin: 900, endMin: 945 },
    });
    await ensureSessionPlanningWindow(db, now);
    const rejoined = await db.sessionPlanParticipant.findUniqueOrThrow({
      where: { id: peer.id },
    });
    expect(rejoined.cohortId).toBe(original.id);
    expect(rejoined.version).toBe(peer.version + 1);
    expect(
      await db.sessionPlanParticipant.findUniqueOrThrow({
        where: { id: participantId },
      }),
    ).toEqual(kept);
    const retired = await db.sessionPlanCohort.findUniqueOrThrow({
      where: { id: peer.cohortId! },
    });
    expect(retired.status).toBe("CANCELLED");
    expect(retired.version).toBe(peer.cohort!.version + 1);
    expect(
      await db.sessionPlanCohort.count({
        where: {
          planId: original.planId,
          date: original.date,
          status: "SCHEDULED",
        },
      }),
    ).toBe(1);
    const context = await db.$transaction((tx) =>
      sessionAttendanceContext(
        tx,
        tutor,
        original.id,
        undefined,
        new Date(original.endsAt.getTime() + 60_000),
      ),
    );
    expect(context.tuteeIds.sort()).toEqual(["planning-one", "planning-two"]);
    // Coalescing is exact: an overlapping different clock must remain unavailable.
    await db.pairing.update({
      where: { id: "planning-pairing" },
      data: { startMin: 915, endMin: 960 },
    });
    await ensureSessionPlanningWindow(db, now);
    expect(
      await db.sessionPlanParticipant.findUniqueOrThrow({
        where: { id: peer.id },
      }),
    ).toMatchObject({
      cohortId: original.id,
      status: "CANCELLED",
      calendarSuppressed: true,
    });
    expect(
      await db.sessionPlanParticipant.findUniqueOrThrow({
        where: { id: participantId },
      }),
    ).toEqual(kept);
    await db.pairing.update({
      where: { id: "planning-pairing" },
      data: { startMin: 900, endMin: 945 },
    });
    await ensureSessionPlanningWindow(db, now);
    expect(
      await db.sessionPlanParticipant.findUniqueOrThrow({
        where: { id: peer.id },
      }),
    ).toMatchObject({
      cohortId: original.id,
      status: "SCHEDULED",
      calendarSuppressed: false,
    });
    expect(
      await db.sessionPlanCohort.count({
        where: {
          planId: original.planId,
          date: original.date,
          status: "SCHEDULED",
        },
      }),
    ).toBe(1);
  });
  it("repairs a future legacy calendar tombstone only for its accepted learner agreement", async () => {
    const room = await db.room.create({
      data: { name: "Synthetic restoration room" },
    });
    await db.pairing.update({
      where: { id: "planning-pairing" },
      data: { roomId: room.id, roomMode: "FIXED" },
    });
    await ensureSessionPlanningWindow(db, now);
    const { original, participantId } = await returnOneToOrdinaryCohort();
    await db.sessionPlanParticipant.update({
      where: { id: participantId },
      data: { calendarSuppressed: true },
    });
    await db.sessionPlanParticipant.updateMany({
      where: { planId: original.planId, tuteeId: "planning-two" },
      data: { status: "CANCELLED", calendarSuppressed: false },
    });
    await db.sessionPlanCohort.update({
      where: { id: original.id },
      data: { status: "CANCELLED", sourceInvalidated: true },
    });
    await db.schoolCalendarDay.create({
      data: { date: original.date, isSchoolDay: false, timetableWeekday: null },
    });
    const before = await db.sessionPlanParticipant.findUniqueOrThrow({
      where: { id: participantId },
    });
    // The ordinary room was released while the lesson was tombstoned. Physical rooms are
    // non-binding, while a competing dated commitment for the same learner prevents
    // restoration until cleared.
    await db.pairing.update({
      where: { id: "planning-pairing" },
      data: { roomId: null, roomMode: "NONE" },
    });
    await db.tutor.create({
      data: { id: "tombstone-other-tutor", englishName: "Competing Tutor" },
    });
    const competingPlan = await db.sessionPlan.create({
      data: {
        generationKey: "tombstone-competing-dated-plan",
        tutorId: "tombstone-other-tutor",
        termId: "planning-term",
        originalDate: original.date,
        timeZone: "Asia/Shanghai",
        kind: "EXTRA",
        sourceFingerprint: "tombstone-competing",
      },
    });
    const competingCohort = await db.sessionPlanCohort.create({
      data: {
        planId: competingPlan.id,
        date: original.date,
        startMin: original.startMin,
        endMin: original.endMin,
        startsAt: original.startsAt,
        endsAt: original.endsAt,
        roomId: room.id,
        online: false,
        rescheduled: true,
      },
    });
    await db.sessionPlanParticipant.create({
      data: {
        planId: competingPlan.id,
        cohortId: competingCohort.id,
        tuteeId: "planning-one",
        status: "SCHEDULED",
        scheduleOverride: true,
      },
    });
    await ensureSessionPlanningWindow(db, now);
    expect(
      await db.sessionPlanParticipant.findUniqueOrThrow({
        where: { id: participantId },
      }),
    ).toEqual(before);
    expect(
      await db.sessionPlanCohort.findUniqueOrThrow({
        where: { id: original.id },
      }),
    ).toMatchObject({ status: "CANCELLED", sourceInvalidated: true });
    await expect(
      db.$transaction((tx) =>
        sessionAttendanceContext(
          tx,
          tutor,
          original.id,
          undefined,
          new Date(original.endsAt.getTime() + 60_000),
        ),
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await db.sessionPlanCohort.update({
      where: { id: competingCohort.id },
      data: { status: "CANCELLED" },
    });
    await db.sessionPlanParticipant.updateMany({
      where: { planId: competingPlan.id },
      data: { status: "CANCELLED" },
    });
    const sibling = await db.sessionPlanCohort.create({
      data: {
        planId: original.planId,
        date: original.date,
        startMin: original.startMin,
        endMin: original.endMin,
        startsAt: original.startsAt,
        endsAt: original.endsAt,
        roomId: original.roomId,
        online: original.online,
        rescheduled: true,
      },
    });
    await db.sessionPlanParticipant.updateMany({
      where: { planId: original.planId, tuteeId: "planning-two" },
      data: {
        cohortId: sibling.id,
        status: "SCHEDULED",
        scheduleOverride: true,
      },
    });
    await ensureSessionPlanningWindow(db, now);
    expect(
      await db.sessionPlanCohort.findUniqueOrThrow({
        where: { id: original.id },
      }),
    ).toMatchObject({ status: "CANCELLED", sourceInvalidated: true });
    expect(
      await db.sessionPlanParticipant.findUniqueOrThrow({
        where: { id: participantId },
      }),
    ).toEqual(before);
    expect(
      await db.sessionPlanCohort.count({
        where: {
          planId: original.planId,
          date: original.date,
          status: "SCHEDULED",
        },
      }),
    ).toBe(1);
    await db.sessionPlanCohort.update({
      where: { id: sibling.id },
      data: { status: "CANCELLED" },
    });
    await db.sessionPlanParticipant.updateMany({
      where: { planId: original.planId, tuteeId: "planning-two" },
      data: { status: "CANCELLED" },
    });
    await ensureSessionPlanningWindow(db, now);
    expect(
      await db.sessionPlanParticipant.findUniqueOrThrow({
        where: { id: participantId },
      }),
    ).toMatchObject({
      cohortId: original.id,
      status: "SCHEDULED",
      scheduleOverride: true,
      calendarSuppressed: false,
      version: before.version + 1,
    });
    expect(
      await db.sessionPlanParticipant.findUniqueOrThrow({
        where: {
          planId_tuteeId: { planId: original.planId, tuteeId: "planning-two" },
        },
      }),
    ).toMatchObject({ status: "CANCELLED", calendarSuppressed: false });
    expect(
      await db.sessionPlanCohort.findUniqueOrThrow({
        where: { id: original.id },
      }),
    ).toMatchObject({ status: "SCHEDULED", sourceInvalidated: false });
    const context = await db.$transaction((tx) =>
      sessionAttendanceContext(
        tx,
        tutor,
        original.id,
        undefined,
        new Date(original.endsAt.getTime() + 60_000),
      ),
    );
    expect(context.tuteeIds).toEqual(["planning-one"]);
  });
  it("requires inactivation rather than deletion once a tutee has published planning evidence", async () => {
    expect(await db.session.count()).toBe(0);
    await expect(
      assertNoPublishedTuteeDeletion(db, "planning-one"),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      assertNoPublishedTuteeDeletion(db, "planning-one"),
    ).rejects.toThrow(/Set them inactive/);
    expect(
      await db.sessionPlanParticipant.count({
        where: { tuteeId: "planning-one" },
      }),
    ).toBeGreaterThan(0);
    expect(
      await db.pairingTutee.count({ where: { tuteeId: "planning-one" } }),
    ).toBe(1);
  });
  it("maps a real Saturday to Monday and resets it without replacing dated identities", async () => {
    expect(
      await db.sessionPlan.count({ where: { originalDate: "2026-10-31" } }),
    ).toBe(0);
    const override = await saveSchoolCalendar(
      db,
      {
        date: "2026-10-31",
        isSchoolDay: true,
        timetableWeekday: 1,
        note: "Synthetic makeup school day",
        expectedVersion: 0,
      },
      admin.id,
    );
    await ensureSessionPlanningWindow(db, now);
    const mapped = await db.sessionPlanCohort.findFirstOrThrow({
      where: { date: "2026-10-31" },
    });
    expect(mapped.status).toBe("SCHEDULED");
    const agenda = await readSessionAgenda(db, tutor, "tutor", now, { includeRecurringSchedule: true });
    expect(agenda.cohorts.find((cohort) => cohort.id === mapped.id)).toMatchObject({
      date: "2026-10-31", recurringSchedule: { dayOfWeek: 1, startMin: 900, endMin: 945, scheduleConfirmed: true },
    });
    await resetSchoolCalendar(
      db,
      { date: "2026-10-31", expectedVersion: override.version },
      admin.id,
    );
    await ensureSessionPlanningWindow(db, now);
    const cancelled = await db.sessionPlanCohort.findUniqueOrThrow({
      where: { id: mapped.id },
    });
    expect(cancelled.status).toBe("CANCELLED");
    expect(cancelled.sourceInvalidated).toBe(true);
    expect(
      await db.sessionPlan.count({ where: { originalDate: "2026-10-31" } }),
    ).toBe(1);
  });

  it("keeps note-only calendar edits from replacing offer, response or cohort versions", async () => {
    const first = await saveSchoolCalendar(
      db,
      {
        date: "2026-11-02",
        isSchoolDay: true,
        timetableWeekday: 1,
        note: "Synthetic first note",
        expectedVersion: 0,
      },
      admin.id,
    );
    await ensureSessionPlanningWindow(db, now);
    const { id } = await propose();
    const before = await current(id),
      cohort = await source();
    const plan = await db.sessionPlan.findUniqueOrThrow({
      where: { id: cohort.planId },
    });
    const noticeCount = await db.sessionNotice.count();
    const edited = await saveSchoolCalendar(
      db,
      {
        date: first.date,
        isSchoolDay: true,
        timetableWeekday: 1,
        note: "Synthetic revised note",
        expectedVersion: first.version,
      },
      admin.id,
    );
    expect(edited.scheduleRevision).toBe(first.scheduleRevision);
    await ensureSessionPlanningWindow(db, now);
    expect(await current(id)).toEqual(before);
    expect(
      await db.sessionPlanCohort.findUniqueOrThrow({
        where: { id: cohort.id },
      }),
    ).toEqual(cohort);
    expect(
      (await db.sessionPlan.findUniqueOrThrow({ where: { id: plan.id } }))
        .sourceScheduleFingerprint,
    ).toBe(plan.sourceScheduleFingerprint);
    expect(await db.sessionNotice.count()).toBe(noticeCount);
  });

  it("publishes the maximum 366-day holiday with real planning and notification adapters inside the transaction budget", async () => {
    const from = "2026-10-27",
      to = "2027-10-27";
    const started = performance.now();
    const saved = await saveSchoolCalendarHoliday(
      db,
      {
        from,
        to,
        note: "Synthetic maximum holiday range",
        expectedVersions: schoolCalendarRangeDates(from, to).map((date) => ({
          date,
          version: 0,
        })),
      },
      admin.id,
    );
    const elapsedMs = Math.round(performance.now() - started);
    expect(saved).toHaveLength(366);
    expect(saved[0]?.date).toBe(from);
    expect(saved.at(-1)?.date).toBe(to);
    expect(
      await db.schoolCalendarDay.count({
        where: { active: true, isSchoolDay: false },
      }),
    ).toBe(366);
    expect(
      await db.auditLog.count({ where: { entity: "SchoolCalendarDay" } }),
    ).toBe(366);
    console.info(
      `[school-calendar maximum range] 366 dates committed in ${elapsedMs} ms (real planning and notification adapters; 20000 ms transaction budget)`,
    );
  }, 30_000);

  it("closes a three-day holiday atomically while retaining an explicitly agreed extra", async () => {
    const mapped = [];
    for (const date of ["2026-11-03", "2026-11-04"])
      mapped.push(
        await saveSchoolCalendar(
          db,
          {
            date,
            isSchoolDay: true,
            timetableWeekday: 1,
            note: "Synthetic make-up timetable",
            expectedVersion: 0,
          },
          admin.id,
        ),
      );
    const ordinary = await db.sessionPlanCohort.findMany({
      where: {
        date: { gte: "2026-11-02", lte: "2026-11-04" },
        plan: { kind: "REGULAR" },
      },
      orderBy: { date: "asc" },
    });
    expect(ordinary.map((cohort) => cohort.date)).toEqual([
      "2026-11-02",
      "2026-11-03",
      "2026-11-04",
    ]);
    expect(ordinary.every((cohort) => cohort.status === "SCHEDULED")).toBe(true);
    const original = await source();
    const extra = await proposeSession(db, tutor, {
      cohortId: original.id,
      expectedVersion: original.version,
      clientKey: randomUUID(),
      scope: "ONE",
      kind: "EXTRA",
      tuteeId: "planning-one",
      date: "2026-11-03",
      startMin: 1000,
      online: false,
    });
    await respond(extra.id, one, "ACCEPT");
    const agreed = await db.sessionPlanCohort.findFirstOrThrow({
      where: { date: "2026-11-03", plan: { kind: "EXTRA" } },
    });
    const closed = await saveSchoolCalendarHoliday(
      db,
      {
        from: "2026-11-02",
        to: "2026-11-04",
        note: "Synthetic three-day holiday",
        expectedVersions: [
          { date: "2026-11-02", version: 0 },
          ...mapped.map((day) => ({ date: day.date, version: day.version })),
        ],
      },
      admin.id,
    );
    expect(closed).toHaveLength(3);
    const changed = await db.sessionPlanCohort.findMany({
      where: { id: { in: ordinary.map((cohort) => cohort.id) } },
    });
    expect(changed.every((cohort) => cohort.status === "CANCELLED")).toBe(true);
    expect(
      await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: agreed.id } }),
    ).toMatchObject({
      status: "SCHEDULED",
      date: agreed.date,
      startMin: agreed.startMin,
    });
  });

  it("suppresses ordinary closure dates while retaining explicit extras and reschedules through reset", async () => {
    const original = await source();
    const { id } = await propose();
    await respond(id, one, "ACCEPT");
    const remaining = await db.sessionPlanCohort.findUniqueOrThrow({
      where: { id: original.id },
    });
    const moved = await db.sessionPlanParticipant.findUniqueOrThrow({
      where: {
        planId_tuteeId: { planId: original.planId, tuteeId: "planning-one" },
      },
    });
    const extra = await proposeSession(db, tutor, {
      cohortId: remaining.id,
      expectedVersion: remaining.version,
      clientKey: randomUUID(),
      scope: "ONE",
      kind: "EXTRA",
      tuteeId: "planning-two",
      ...time("2026-11-04"),
    });
    await respond(extra.id, two, "ACCEPT");
    const added = await db.sessionPlanCohort.findFirstOrThrow({
      where: { plan: { kind: "EXTRA" } },
    });
    const closed = await saveSchoolCalendar(
      db,
      {
        date: original.date,
        isSchoolDay: false,
        timetableWeekday: null,
        note: "Synthetic holiday",
        expectedVersion: 0,
      },
      admin.id,
    );
    for (const date of ["2026-11-03", "2026-11-04"])
      await saveSchoolCalendar(
        db,
        {
          date,
          isSchoolDay: false,
          timetableWeekday: null,
          note: "Synthetic holiday",
          expectedVersion: 0,
        },
        admin.id,
      );
    await ensureSessionPlanningWindow(db, now);
    expect(
      (
        await db.sessionPlanCohort.findUniqueOrThrow({
          where: { id: original.id },
        })
      ).status,
    ).toBe("CANCELLED");
    expect(
      (
        await db.sessionPlanCohort.findUniqueOrThrow({
          where: { id: moved.cohortId! },
        })
      ).status,
    ).toBe("SCHEDULED");
    expect(
      (
        await db.sessionPlanCohort.findUniqueOrThrow({
          where: { id: added.id },
        })
      ).status,
    ).toBe("SCHEDULED");
    await resetSchoolCalendar(
      db,
      { date: closed.date, expectedVersion: closed.version },
      admin.id,
    );
    await ensureSessionPlanningWindow(db, now);
    expect(
      (
        await db.sessionPlanParticipant.findUniqueOrThrow({
          where: { id: moved.id },
        })
      ).cohortId,
    ).toBe(moved.cohortId);
    expect(
      await db.sessionPlanCohort.count({
        where: { planId: original.planId, date: original.date },
      }),
    ).toBe(1);
    expect(
      (
        await db.sessionPlanCohort.findUniqueOrThrow({
          where: { id: original.id },
        })
      ).status,
    ).toBe("SCHEDULED");
  });

  it("allows a pending unanimous alternate from a newly suppressed source without resurrecting the closed original", async () => {
    const original = await source();
    const { id } = await propose("ALL");
    await saveSchoolCalendar(
      db,
      {
        date: original.date,
        isSchoolDay: false,
        timetableWeekday: null,
        note: "Synthetic closure",
        expectedVersion: 0,
      },
      admin.id,
    );
    await ensureSessionPlanningWindow(db, now);
    expect(
      (
        await db.sessionPlanCohort.findUniqueOrThrow({
          where: { id: original.id },
        })
      ).status,
    ).toBe("CANCELLED");
    await expect(
      db.$transaction((tx) =>
        sessionAttendanceContext(
          tx,
          tutor,
          original.id,
          undefined,
          new Date("2026-11-03T12:00:00Z"),
        ),
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await respond(id, one, "ACCEPT");
    await respond(id, two, "ACCEPT");
    const moved = await db.sessionPlanCohort.findUniqueOrThrow({
      where: { id: original.id },
    });
    expect(moved.status).toBe("SCHEDULED");
    expect(moved.rescheduled).toBe(true);
    expect(moved.sourceInvalidated).toBe(false);
    expect(moved.date).toBe("2026-11-03");
    expect(await db.session.count()).toBe(0);
    const override = await db.schoolCalendarDay.findUniqueOrThrow({
      where: { date: original.date },
    });
    await resetSchoolCalendar(
      db,
      { date: original.date, expectedVersion: override.version },
      admin.id,
    );
    await ensureSessionPlanningWindow(db, now);
    expect(
      await db.sessionPlanCohort.count({
        where: {
          planId: original.planId,
          date: original.date,
          status: "SCHEDULED",
        },
      }),
    ).toBe(0);
  });

  it("expires a short-notice alternate while preserving calendar suppression of its original", async () => {
    const original = await source();
    const result = await proposeSession(db, tutor, {
      cohortId: original.id,
      expectedVersion: original.version,
      clientKey: randomUUID(),
      scope: "ONE",
      kind: "RESCHEDULE",
      tuteeId: "planning-one",
      date: "2026-10-26",
      startMin: 1020,
      online: false,
    });
    await saveSchoolCalendar(
      db,
      {
        date: original.date,
        isSchoolDay: false,
        timetableWeekday: null,
        note: "Synthetic closure",
        expectedVersion: 0,
      },
      admin.id,
    );
    await ensureSessionPlanningWindow(db, now);
    await sweepSessionPlanning(db, new Date("2026-10-26T09:00:00Z"));
    expect((await read(result.id)).status).toBe("EXPIRED");
    expect(
      (
        await db.sessionPlanCohort.findUniqueOrThrow({
          where: { id: original.id },
        })
      ).status,
    ).toBe("CANCELLED");
    expect(await db.session.count()).toBe(0);
  });

  it("guards room-block creation and edits against an agreed holiday extra and pending offers", async () => {
    const room = await db.room.create({
      data: { name: "Synthetic planned room" },
    });
    const original = await source();
    await saveSchoolCalendar(
      db,
      {
        date: "2026-11-06",
        isSchoolDay: false,
        timetableWeekday: null,
        note: "Synthetic closure",
        expectedVersion: 0,
      },
      admin.id,
    );
    const extra = await proposeSession(db, tutor, {
      cohortId: original.id,
      expectedVersion: original.version,
      clientKey: randomUUID(),
      scope: "ONE",
      kind: "EXTRA",
      tuteeId: "planning-one",
      date: "2026-11-06",
      startMin: 900,
      roomId: room.id,
      online: false,
    });
    const blackout = {
      roomId: room.id,
      dayOfWeek: 5,
      startMin: 900,
      endMin: 945,
    };
    // Recurring room blocks govern recurring weekly pairings only; pending
    // one-off offers and agreed extra sessions do not block saving a blackout.
    await expect(
      db.$transaction((tx) => assertRoomBlackoutAvailable(tx, blackout)),
    ).resolves.toBeUndefined();
    await respond(extra.id, one, "ACCEPT");
    await expect(
      db.$transaction((tx) => assertRoomBlackoutAvailable(tx, blackout)),
    ).resolves.toBeUndefined();
    const block = await db.roomUnavailability.create({
      data: { roomId: room.id, dayOfWeek: 4, startMin: 900, endMin: 945 },
    });
    await expect(
      db.$transaction((tx) =>
        assertRoomBlackoutAvailable(tx, {
          ...blackout,
          excludeBlockId: block.id,
        }),
      ),
    ).resolves.toBeUndefined();
    await expect(
      db.$transaction((tx) =>
        assertRoomBlackoutAvailable(tx, {
          ...blackout,
          startMin: 945,
          endMin: 990,
        }),
      ),
    ).resolves.toBeUndefined();
  });
  it("serializes concurrent Sunday publication without duplicate identities or notices", async () => {
    const sunday = new Date("2026-11-01T04:00:00Z");
    await Promise.all([
      ensureSessionPlanningWindow(db, sunday),
      ensureSessionPlanningWindow(db, sunday),
    ]);
    expect(
      await db.sessionPlan.count({ where: { originalDate: "2026-11-09" } }),
    ).toBe(1);
    const before = await db.sessionNotice.count();
    await ensureSessionPlanningWindow(db, sunday);
    expect(await db.sessionNotice.count()).toBe(before);
  });

  it("keeps an ended published prior-term lesson recordable using its captured roster", async () => {
    const cohort = await source();
    await db.term.update({
      where: { id: "planning-term" },
      data: { active: false },
    });
    await db.tutee.update({
      where: { id: "planning-one" },
      data: { status: "INACTIVE" },
    });
    const context = await db.$transaction((tx) =>
      sessionAttendanceContext(
        tx,
        tutor,
        cohort.id,
        cohort.version,
        new Date("2026-11-03T00:00:00Z"),
      ),
    );
    expect(context.tuteeIds.sort()).toEqual(["planning-one", "planning-two"]);
    expect(context.primaryPairingId).toBe("planning-pairing");
  });
  it("catches deleted assignments on publication and retains cancellation notices and captured subjects", async () => {
    const cohort = await source();
    await db.pairing.delete({ where: { id: "planning-pairing" } });
    await ensureSessionPlanningWindow(db, now);
    expect(
      (
        await db.sessionPlanCohort.findUniqueOrThrow({
          where: { id: cohort.id },
        })
      ).status,
    ).toBe("CANCELLED");
    expect(
      await db.sessionPlanParticipant.count({
        where: { planId: cohort.planId, status: "CANCELLED" },
      }),
    ).toBe(2);
    expect(
      await db.sessionNotice.count({ where: { event: "cancelled" } }),
    ).toBeGreaterThan(0);
    expect(
      (
        await db.sessionPlanAssignment.findFirstOrThrow({
          where: { planId: cohort.planId },
        })
      ).subject,
    ).toBe("Math");
  });

  it("never fabricates ended appointments on initial publication", async () => {
    await db.$executeRawUnsafe('TRUNCATE "SessionPlan" CASCADE');
    await ensureSessionPlanningWindow(db, new Date("2026-10-28T00:00:00Z"));
    expect(
      await db.sessionPlan.count({ where: { originalDate: "2026-10-26" } }),
    ).toBe(0);
    expect(
      await db.sessionPlan.count({ where: { originalDate: "2026-11-02" } }),
    ).toBe(1);
  });

  it("does not let an ALL extra replace the source booking", async () => {
    const cohort = await source();
    await expect(
      proposeSession(db, tutor, {
        cohortId: cohort.id,
        expectedVersion: cohort.version,
        clientKey: randomUUID(),
        scope: "ALL",
        kind: "EXTRA",
        date: cohort.date,
        startMin: cohort.startMin,
        online: false,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await db.sessionPlanningRequest.count()).toBe(0);
  });

  it("updates future ordinary plans while preserving agreed dated exceptions and commitment identities", async () => {
    const { id } = await propose();
    await respond(id, one, "ACCEPT");
    const moved = await db.sessionPlanParticipant.findFirstOrThrow({
      where: { planId: (await read(id)).planId, tuteeId: "planning-one" },
      include: { cohort: true },
    });
    await db.pairing.update({
      where: { id: "planning-pairing" },
      data: { startMin: 960, endMin: 1005 },
    });
    await ensureSessionPlanningWindow(db, now);
    expect(
      await db.sessionPlanParticipant.findUniqueOrThrow({
        where: { id: moved.id },
        include: { cohort: true },
      }),
    ).toEqual(moved);
    const remaining = await db.sessionPlanParticipant.findUniqueOrThrow({
      where: {
        planId_tuteeId: { planId: moved.planId, tuteeId: "planning-two" },
      },
      include: { cohort: true },
    });
    expect(remaining.cohort?.startMin).toBe(960);
    expect(remaining.version).toBe(2);
  });

  it("leaves a generated default unavailable if it would collide with an agreed exception", async () => {
    const cohort = await source();
    const result = await proposeSession(db, tutor, {
      cohortId: cohort.id,
      expectedVersion: cohort.version,
      clientKey: randomUUID(),
      scope: "ONE",
      kind: "RESCHEDULE",
      tuteeId: "planning-one",
      date: "2026-11-09",
      startMin: 960,
      online: false,
    });
    await respond(result.id, one, "ACCEPT");
    await db.pairing.update({
      where: { id: "planning-pairing" },
      data: { startMin: 960, endMin: 1005 },
    });
    await ensureSessionPlanningWindow(db, new Date("2026-11-01T04:00:00Z"));
    const generated = await db.sessionPlanCohort.findFirstOrThrow({
      where: { plan: { originalDate: "2026-11-09" } },
    });
    expect(generated.status).toBe("CANCELLED");
    expect(generated.sourceInvalidated).toBe(true);
    expect(
      await db.sessionPlanCohort.count({
        where: { date: "2026-11-09", status: "SCHEDULED" },
      }),
    ).toBe(1);
  });

  it("prepares Sunday ahead idempotently without resetting accepted exceptions or IDs", async () => {
    const { id } = await propose();
    await respond(id, one, "ACCEPT");
    const before = await db.sessionPlanParticipant.findMany({
      orderBy: { id: "asc" },
    });
    await ensureSessionPlanningWindow(db, new Date("2026-11-01T04:00:00Z"));
    const after = await db.sessionPlanParticipant.findMany({
      orderBy: { id: "asc" },
    });
    await ensureSessionPlanningWindow(db, new Date("2026-11-01T04:00:00Z"));
    expect(
      await db.sessionPlanParticipant.findMany({ orderBy: { id: "asc" } }),
    ).toEqual(after);
    for (const prior of before)
      expect(after.find((row) => row.id === prior.id)).toEqual(prior);
    expect(
      await db.sessionPlan.count({ where: { originalDate: "2026-11-09" } }),
    ).toBe(1);
  });

  it("returns the exact split roster and derives extra/reschedule provenance without creating evidence", async () => {
    const { id } = await propose();
    await respond(id, one, "ACCEPT");
    const request = await read(id);
    const moved = await db.sessionPlanParticipant.findUniqueOrThrow({
      where: {
        planId_tuteeId: { planId: request.planId, tuteeId: "planning-one" },
      },
    });
    const context = await db.$transaction((tx) =>
      sessionAttendanceContext(
        tx,
        tutor,
        moved.cohortId!,
        undefined,
        new Date("2026-11-03T12:00:00Z"),
      ),
    );
    expect(context.tuteeIds).toEqual(["planning-one"]);
    expect(context.assignments[0]?.tuteeIds).toEqual(["planning-one"]);
    expect(context.rescheduled).toBe(true);
    expect(context.kind).toBe("REGULAR");
    expect(await db.session.count()).toBe(0);
  });
});

describe("bounded conflict evidence queries", () => {
  async function suggestTarget(
    actor = one,
    date = "2026-11-09",
    startMin = 960,
  ) {
    const cohort = await source();
    return suggestSessionTime(db, actor, {
      cohortId: cohort.id,
      expectedVersion: cohort.version,
      clientKey: randomUUID(),
      date,
      startMin,
      online: false,
    });
  }

  async function recurringCandidate(
    id: string,
    exception?: {
      kind: "REGULAR" | "EXTRA";
      originalDate: string;
      cohortDate: string;
      status: "SCHEDULED" | "CANCELLED";
    },
  ) {
    await db.pairing.create({
      data: {
        id,
        tutorId: tutor.tutorId,
        termId: "planning-term",
        subject: "Science",
        dayOfWeek: 1,
        startMin: 960,
        endMin: 1005,
        scheduleConfirmed: true,
        roomMode: "NONE",
        tutees: { create: { tuteeId: "planning-two" } },
      },
    });
    if (!exception) return;
    // Seed retained dated evidence directly: public agreement/cancellation lifecycle
    // is covered above; these cases isolate which assignments suppress a default.
    const plan = await db.sessionPlan.create({
      data: {
        generationKey: `conflict-evidence:${id}`,
        tutorId: tutor.tutorId,
        termId: "planning-term",
        originalDate: exception.originalDate,
        timeZone: "Asia/Shanghai",
        kind: exception.kind,
        sourceFingerprint: "synthetic-conflict-evidence",
        assignments: {
          create: {
            pairingId: id,
            subject: "Science",
            tuteeIds: ["planning-two"],
            primary: true,
          },
        },
      },
    });
    const cohort = await db.sessionPlanCohort.create({
      data: {
        planId: plan.id,
        ...plannedWindow(
          { date: exception.cohortDate, startMin: 960, online: false },
          "Asia/Shanghai",
        ),
        rescheduled: exception.cohortDate !== exception.originalDate,
        status: exception.status,
      },
    });
    await db.sessionPlanParticipant.create({
      data: {
        planId: plan.id,
        cohortId: cohort.id,
        tuteeId: "planning-two",
        status: exception.status,
      },
    });
  }

  it("ignores an overlapping historical offer, blocks the current offer and permits touching endpoints", async () => {
    const { id } = await propose();
    await respond(id, one, "REJECT", time("2026-11-04"));
    const { request, offer } = await current(id);
    expect(request.status).toBe("PENDING");
    expect(request.offers).toHaveLength(2);
    expect(offer.date).toBe("2026-11-04");

    // The original Tuesday offer still matches the database relation filter, but
    // Wednesday's current offer is the only reservation this request can hold.
    const historical = await suggestTarget(two, "2026-11-03", 900);
    await expect(suggestTarget(two, "2026-11-04", 900)).rejects.toMatchObject({
      code: "CONFLICT",
      message: "That time is held by another pending scheduling request.",
    });
    const before = await suggestTarget(two, "2026-11-04", 855);
    const after = await suggestTarget(two, "2026-11-04", 945);
    const suggestions = await db.sessionPlanningSuggestion.findMany({
      where: { id: { in: [historical.id, before.id, after.id] } },
      orderBy: [{ date: "asc" }, { startMin: "asc" }],
      select: { date: true, startMin: true },
    });
    expect(suggestions).toEqual([
      { date: "2026-11-03", startMin: 900 },
      { date: "2026-11-04", startMin: 855 },
      { date: "2026-11-04", startMin: 945 },
    ]);
    expect((await current(id)).request.currentOfferId).toBe(offer.id);
  });

  it("retains canonical learner conflicts in another tutor's current hold", async () => {
    const other = {
      id: "planning-hold-tutor-user",
      tutorId: "planning-hold-tutor",
    };
    await db.tutor.create({
      data: {
        id: other.tutorId,
        englishName: "Synthetic hold tutor",
        status: "ACTIVE",
      },
    });
    await db.user.create({
      data: {
        id: other.id,
        tutorId: other.tutorId,
        email: "planning-hold-tutor@example.test",
        emailVerifiedAt: now,
        role: "TUTOR",
      },
    });
    const policy = await currentPolicy(db, "tutor-policy");
    await db.policyAcceptance.create({
      data: {
        userId: other.id,
        slug: "tutor-policy",
        revision: policy.revision,
        snapshot: policy.documents,
        signature: "Synthetic hold tutor",
      },
    });
    await db.tutee.create({
      data: {
        id: "planning-one-alias",
        englishName: "Synthetic retained alias",
        status: "ACTIVE",
      },
    });
    await db.studentProfileOwnership.create({
      data: { tuteeId: "planning-one-alias", userId: one.id },
    });
    await db.pairing.create({
      data: {
        id: "planning-alias-hold-pairing",
        tutorId: other.tutorId,
        termId: "planning-term",
        subject: "Science",
        dayOfWeek: 3,
        startMin: 1050,
        endMin: 1095,
        scheduleConfirmed: true,
        roomMode: "NONE",
        tutees: { create: { tuteeId: "planning-one-alias" } },
      },
    });
    await ensureSessionPlanningWindow(db, now);
    const otherSource = await db.sessionPlanCohort.findFirstOrThrow({
      where: { date: "2026-11-04", plan: { tutorId: other.tutorId } },
    });
    const held = await proposeSession(db, other, {
      cohortId: otherSource.id,
      expectedVersion: otherSource.version,
      clientKey: randomUUID(),
      scope: "ONE",
      kind: "RESCHEDULE",
      tuteeId: "planning-one-alias",
      ...time(),
    });
    await expect(suggestTarget(one, "2026-11-03", 900)).rejects.toMatchObject({
      code: "CONFLICT",
      message: "That time is held by another pending scheduling request.",
    });
    const unrelated = await suggestTarget(two, "2026-11-03", 900);
    expect(
      await db.sessionPlanningSuggestion.findUniqueOrThrow({
        where: { id: unrelated.id },
      }),
    ).toMatchObject({ tuteeId: "planning-two", date: "2026-11-03" });
    expect((await read(held.id)).status).toBe("PENDING");
  });

  it.each([
    {
      label: "cancelled regular",
      kind: "REGULAR",
      originalDate: "2026-11-09",
      cohortDate: "2026-11-09",
      status: "CANCELLED",
      suppresses: true,
    },
    {
      label: "moved regular",
      kind: "REGULAR",
      originalDate: "2026-11-09",
      cohortDate: "2026-11-10",
      status: "SCHEDULED",
      suppresses: true,
    },
    {
      label: "cancelled extra",
      kind: "EXTRA",
      originalDate: "2026-11-09",
      cohortDate: "2026-11-09",
      status: "CANCELLED",
      suppresses: false,
    },
    {
      label: "another original date",
      kind: "REGULAR",
      originalDate: "2026-11-02",
      cohortDate: "2026-11-09",
      status: "CANCELLED",
      suppresses: false,
    },
  ] as const)(
    "uses $label evidence only for the matching regular recurrence",
    async (scenario) => {
      await recurringCandidate("planning-materialized-candidate", scenario);
      if (scenario.suppresses) {
        const result = await suggestTarget();
        expect(
          await db.sessionPlanningSuggestion.findUniqueOrThrow({
            where: { id: result.id },
          }),
        ).toMatchObject({ date: "2026-11-09", startMin: 960 });
      } else {
        await expect(suggestTarget()).rejects.toMatchObject({
          code: "CONFLICT",
          message: "That time conflicts with a recurring assignment.",
        });
        expect(await db.sessionPlanningSuggestion.count()).toBe(0);
      }
    },
  );

  it("does not let one materialized assignment suppress an unmaterialized conflict in the same batch", async () => {
    await recurringCandidate("planning-materialized-candidate", {
      kind: "REGULAR",
      originalDate: "2026-11-09",
      cohortDate: "2026-11-09",
      status: "CANCELLED",
    });
    await recurringCandidate("planning-unmaterialized-candidate");
    await expect(suggestTarget()).rejects.toMatchObject({
      code: "CONFLICT",
      message: "That time conflicts with a recurring assignment.",
    });
    expect(await db.sessionPlanningSuggestion.count()).toBe(0);
  });
});

describe("planned agenda history", () => {
  async function ended(
    id: string,
    patch: { startsAt?: Date; status?: string; planId?: string } = {},
  ) {
    const original = await source();
    const startsAt = patch.startsAt ?? new Date("2026-10-20T07:00:00Z");
    return db.sessionPlanCohort.create({
      data: {
        id,
        planId: patch.planId ?? original.planId,
        date: startsAt.toISOString().slice(0, 10),
        startMin: 900,
        endMin: 945,
        startsAt,
        endsAt: new Date(startsAt.getTime() + 45 * 60_000),
        status: patch.status ?? "CANCELLED",
      },
    });
  }

  it("pages ended planned cohorts in stable descending order with an honest final cursor", async () => {
    const same = new Date("2026-10-20T07:00:00Z");
    await ended("history-a", { startsAt: same });
    await ended("history-b", { startsAt: same });
    await ended("history-older", {
      startsAt: new Date("2026-10-19T07:00:00Z"),
    });
    const first = await readSessionAgendaHistory(db, tutor, {
      role: "tutor",
      limit: 1,
    });
    expect(first.cohorts.map((row) => row.id)).toEqual(["history-b"]);
    expect(first.nextCursor).toEqual({ startsAt: same, id: "history-b" });
    const second = await readSessionAgendaHistory(db, tutor, {
      role: "tutor",
      limit: 1,
      cursor: first.nextCursor!,
    });
    expect(second.cohorts.map((row) => row.id)).toEqual(["history-a"]);
    const last = await readSessionAgendaHistory(db, tutor, {
      role: "tutor",
      limit: 1,
      cursor: second.nextCursor!,
    });
    expect(last.cohorts.map((row) => row.id)).toEqual(["history-older"]);
    expect(last.nextCursor).toBeNull();
    expect(first.cohorts.every((row) => !row.canRecordAttendance)).toBe(true);
    expect(first.cohorts.some((row) => row.date >= "2026-10-26")).toBe(false);
  });

  it("retains captured cancelled subjects and participants without reconstructing the live pairing", async () => {
    await ended("cancelled-source");
    await db.pairing.update({
      where: { id: "planning-pairing" },
      data: { subject: "Changed live subject" },
    });
    const result = await readSessionAgendaHistory(db, tutor, { role: "tutor" });
    expect(result.cohorts[0]).toMatchObject({
      id: "cancelled-source",
      subjects: ["Math"],
      status: "CANCELLED",
      canRecordAttendance: false,
    });
    expect(result.cohorts[0]!.tutees.map((person) => person.id).sort()).toEqual(
      ["planning-one", "planning-two"],
    );
    const personal = await readSessionAgendaHistory(db, one, { role: "tutee" });
    expect(personal.cohorts[0]!.tutees).toEqual([
      { id: "planning-one", name: "Synthetic One" },
    ]);
    expect(JSON.stringify(personal)).not.toContain("Synthetic Two");
  });

  it("reads history without publishing a new window, expiring requests or writing receipts", async () => {
    const request = await propose();
    const counts = async () => ({
      plans: await db.sessionPlan.count(),
      cohorts: await db.sessionPlanCohort.count(),
      notices: await db.sessionNotice.count(),
      receipts: await db.sessionPlanningReceipt.count(),
    });
    const before = await counts();
    await readSessionAgendaHistory(
      db,
      tutor,
      { role: "tutor" },
      new Date("2026-12-20T00:00:00Z"),
    );
    expect(await counts()).toEqual(before);
    expect((await read(request.id)).status).toBe("PENDING");
    expect(await db.session.count()).toBe(0);
  });

  it("preserves exact personal history independently of revoked live participation", async () => {
    const row = await ended("peer-only");
    await db.sessionPlanParticipant.update({
      where: {
        planId_tuteeId: { planId: row.planId, tuteeId: "planning-two" },
      },
      data: { cohortId: row.id },
    });
    expect(
      (await readSessionAgendaHistory(db, one, { role: "tutee" })).cohorts,
    ).toEqual([]);
    expect(
      (await readSessionAgendaHistory(db, two, { role: "tutee" })).cohorts.map(
        (item) => item.id,
      ),
    ).toEqual([row.id]);
    await db.user.update({
      where: { id: tutor.id },
      data: { tutorAccessRevoked: true },
    });
    const retained = await readSessionAgendaHistory(db, tutor, { role: "tutor" });
    expect(retained.cohorts.map((item) => item.id)).toEqual([row.id]);
    expect(retained.cohorts.every((item) => !item.canRecordAttendance)).toBe(true);
    await expect(readSessionAgenda(db, tutor, "tutor")).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(propose()).rejects.toMatchObject({ code: "FORBIDDEN" });
    // An unrelated account receives no tutor history merely by selecting that
    // history role; explicit retained ownership survives clearing the live link.
    expect((await readSessionAgendaHistory(db, one, { role: "tutor" })).cohorts).toEqual([]);
    await db.tutorProfileOwnership.create({ data: { tutorId: tutor.tutorId, userId: tutor.id } });
    await db.user.update({ where: { id: tutor.id }, data: { tutorId: null } });
    expect((await readSessionAgendaHistory(db, tutor, { role: "tutor" })).cohorts.map((item) => item.id)).toEqual([row.id]);
    await db.user.update({ where: { id: two.id }, data: { tuteeMember: false } });
    expect((await readSessionAgendaHistory(db, two, { role: "tutee" })).cohorts.map((item) => item.id)).toEqual([row.id]);
    await expect(readSessionAgenda(db, two, "tutee")).rejects.toMatchObject({ code: "FORBIDDEN" });
    await db.user.update({ where: { id: tutor.id }, data: { suspendedAt: now } });
    await expect(readSessionAgendaHistory(db, tutor, { role: "tutor" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("keeps current-window sessions visible beyond a full overdue attendance backlog", async () => {
    const original = await source();
    const old = new Date("2026-10-01T07:00:00Z");
    const plan = await db.sessionPlan.findUniqueOrThrow({
      where: { id: original.planId },
    });
    const batch = Array.from({ length: 301 }, (_, index) =>
      String(index).padStart(3, "0"),
    );
    await db.sessionPlan.createMany({
      data: batch.map((key) => ({
        id: `backlog-plan-${key}`,
        generationKey: `history-backlog-${key}`,
        tutorId: plan.tutorId,
        termId: plan.termId,
        originalDate: "2026-10-01",
        timeZone: plan.timeZone,
        sourceFingerprint: plan.sourceFingerprint,
        sourceScheduleFingerprint: plan.sourceScheduleFingerprint,
      })),
    });
    await db.sessionPlanAssignment.createMany({
      data: batch.map((key) => ({
        planId: `backlog-plan-${key}`,
        pairingId: "planning-pairing",
        subject: "Math",
        tuteeIds: ["planning-one", "planning-two"],
        primary: true,
      })),
    });
    await db.sessionPlanCohort.createMany({
      data: batch.map((key) => ({
        id: `backlog-${key}`,
        planId: `backlog-plan-${key}`,
        date: "2026-10-01",
        startMin: 900 + Number(key),
        endMin: 945 + Number(key),
        startsAt: new Date(old.getTime() + Number(key) * 60_000),
        endsAt: new Date(old.getTime() + (Number(key) + 45) * 60_000),
        status: "SCHEDULED",
      })),
    });
    await db.sessionPlanParticipant.createMany({
      data: batch.flatMap((key) =>
        ["planning-one", "planning-two"].map((tuteeId) => ({
          planId: `backlog-plan-${key}`,
          cohortId: `backlog-${key}`,
          tuteeId,
        })),
      ),
    });
    const agenda = await readSessionAgenda(db, tutor, "tutor");
    expect(agenda.attendanceBacklogHasMore).toBe(true);
    expect(agenda.cohorts.some((item) => item.id === "backlog-300")).toBe(true);
    expect(agenda.cohorts.some((item) => item.id === "backlog-000")).toBe(
      false,
    );
    expect(agenda.cohorts.some((item) => item.id === original.id)).toBe(true);
    expect(
      agenda.cohorts
        .filter((item) => item.id.startsWith("backlog-"))
        .every((item) => item.needsAttendance),
    ).toBe(true);
    expect(
      agenda.cohorts.filter((item) => item.id.startsWith("backlog-")),
    ).toHaveLength(300);
    expect(new Set(agenda.cohorts.map((item) => item.id)).size).toBe(
      agenda.cohorts.length,
    );
    const history = await readSessionAgendaHistory(db, tutor, {
      role: "tutor",
      limit: 50,
    });
    expect(history.cohorts).toHaveLength(50);
    expect(history.nextCursor).not.toBeNull();
    await db.session.create({
      data: {
        planningCohortId: "backlog-300",
        pairingId: "planning-pairing",
        tutorId: tutor.tutorId,
        date: old,
        startMin: 1200,
        endMin: 1245,
        durationMin: 45,
        shFactor: 1,
        shCount: 0.75,
        month: "2026-10",
        schoolYear: "26-27",
        quarter: "Q1",
      },
    });
    const refreshed = await readSessionAgenda(db, tutor, "tutor");
    expect(refreshed.attendanceBacklogHasMore).toBe(false);
    expect(refreshed.cohorts.some((item) => item.id === "backlog-000")).toBe(
      true,
    );
    expect(refreshed.cohorts.some((item) => item.id === "backlog-300")).toBe(
      false,
    );
  });

  it("includes agreed future extras beyond the publication window only when All is requested", async () => {
    const request = await propose("ONE", "EXTRA", "2026-11-20");
    await respond(request.id, one, "ACCEPT");
    const extra = await db.sessionPlanCohort.findFirstOrThrow({
      where: { date: "2026-11-20", plan: { kind: "EXTRA" } },
    });
    const history = await readSessionAgendaHistory(db, tutor, {
      role: "tutor",
    });
    expect(history.cohorts.some((item) => item.id === extra.id)).toBe(false);
    const all = await readSessionAgendaHistory(db, tutor, {
      role: "tutor",
      view: "all",
    });
    expect(all.cohorts.find((item) => item.id === extra.id)).toMatchObject({
      kind: "EXTRA",
      date: "2026-11-20",
      status: "SCHEDULED",
      canRecordAttendance: false,
    });
    const live = await readSessionAgenda(db, tutor, "tutor");
    expect(extra.date > live.windowEnd).toBe(true);
    const actionable = live.cohorts.find((item) => item.id === extra.id);
    expect(actionable).toMatchObject({ kind: "EXTRA", status: "SCHEDULED", version: extra.version });
    const cancellation = await proposeSessionCancellation(db, tutor, {
      cohortId: extra.id, expectedVersion: actionable!.version,
      clientKey: randomUUID(), scope: "ALL",
    });
    expect((await read(cancellation.id)).kind).toBe("CANCEL");
  });
});

it("retains pending request source cohorts beyond the displayed week and backlog bounds", async () => {
  const original = await source();
  const request = await propose();
  const agenda = await readSessionAgenda(
    db,
    tutor,
    "tutor",
    new Date("2026-10-12T00:00:00Z"),
  );
  expect(original.date > agenda.windowEnd).toBe(true);
  expect(agenda.requests.some((item) => item.id === request.id)).toBe(true);
  expect(agenda.cohorts.some((item) => item.id === original.id)).toBe(true);
});

describe("pairing group transitions and tutor scheduling refresh", () => {
  it("retires future individual sessions when pairings combine and publishes the combined session on the same slot", async () => {
    const individual = await source();
    const agreedExtra = await propose("ONE", "EXTRA", "2026-11-05");
    await respond(agreedExtra.id, one, "ACCEPT");
    const extraCohort = await db.sessionPlanCohort.findFirstOrThrow({
      where: { date: "2026-11-05", plan: { kind: "EXTRA" } },
    });
    const pending = await propose();
    const slot = await db.timeSlot.create({
      data: {
        id: "combine-mon-slot",
        label: "Monday 15:00",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 945,
        active: true,
      },
    });
    const extra = await db.pairing.create({
      data: {
        id: "planning-physics",
        tutorId: tutor.tutorId,
        termId: "planning-term",
        subject: "Physics",
        dayOfWeek: 2,
        startMin: 900,
        endMin: 945,
        scheduleConfirmed: false,
        roomMode: "NONE",
        tutees: {
          create: [{ tuteeId: "planning-one" }, { tuteeId: "planning-two" }],
        },
      },
    });

    const before = await readPairingGroups(db, tutor.tutorId);
    await savePairingGroups(db, tutor.tutorId, {
      snapshot: before.snapshot,
      groups: [{ pairingIds: ["planning-pairing", extra.id], slotId: slot.id }],
    });

    await ensureSessionPlanningWindow(db, now);
    await sweepSessionPlanning(db, now);
    const agenda = await readSessionAgenda(db, tutor, "tutor", now);
    expect(
      (await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: individual.id } }))
        .status,
    ).toBe("CANCELLED");
    expect((await read(pending.id)).status).toBe("STALE");
    // Already-agreed extra sessions stay valid across recurring group changes.
    expect(
      (await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: extraCohort.id } }))
        .status,
    ).toBe("SCHEDULED");

    const scheduledOnDate = agenda.cohorts.filter(
      (cohort) =>
        cohort.date === "2026-11-02" &&
        cohort.kind === "REGULAR" &&
        cohort.status === "SCHEDULED",
    );
    expect(scheduledOnDate).toHaveLength(1);
    expect(scheduledOnDate[0]?.subjects.sort()).toEqual(["Math", "Physics"]);
    expect(scheduledOnDate[0]?.pairingIds.sort()).toEqual([
      "planning-pairing",
      extra.id,
    ]);
    expect(scheduledOnDate[0]?.tutees.map((person) => person.id).sort()).toEqual([
      "planning-one",
      "planning-two",
    ]);
  });

  it("preserves attendance eligibility for already-ended individual sessions after combining pairings", async () => {
    const mondayCohort = await db.sessionPlanCohort.findFirstOrThrow({
      where: { date: "2026-10-26", plan: { tutorId: tutor.tutorId } },
    });
    const afterMondayEnded = new Date(mondayCohort.endsAt.getTime() + 60_000);
    vi.setSystemTime(afterMondayEnded);
    const slot = await db.timeSlot.create({
      data: {
        id: "combine-ended-slot",
        label: "Monday 15:00",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 945,
        active: true,
      },
    });
    const second = await db.pairing.create({
      data: {
        id: "planning-chem",
        tutorId: tutor.tutorId,
        termId: "planning-term",
        subject: "Chemistry",
        dayOfWeek: 3,
        startMin: 900,
        endMin: 945,
        scheduleConfirmed: false,
        roomMode: "NONE",
        tutees: {
          create: [{ tuteeId: "planning-one" }, { tuteeId: "planning-two" }],
        },
      },
    });
    const before = await readPairingGroups(db, tutor.tutorId);
    await savePairingGroups(db, tutor.tutorId, {
      snapshot: before.snapshot,
      groups: [{ pairingIds: ["planning-pairing", second.id], slotId: slot.id }],
    });
    await ensureSessionPlanningWindow(db, afterMondayEnded);

    // Already-ended session remains SCHEDULED and recordable; next week is combined.
    expect(
      (await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: mondayCohort.id } }))
        .status,
    ).toBe("SCHEDULED");
    const attendance = await db.$transaction((tx) =>
      sessionAttendanceContext(
        tx,
        tutor,
        mondayCohort.id,
        mondayCohort.version,
        afterMondayEnded,
      ),
    );
    expect(attendance.pairingIds).toEqual(["planning-pairing"]);
    const nextWeek = await db.sessionPlanCohort.findMany({
      where: {
        date: "2026-11-02",
        status: "SCHEDULED",
        plan: { kind: "REGULAR", tutorId: tutor.tutorId },
      },
      include: { plan: { include: { assignments: true } } },
    });
    expect(nextWeek).toHaveLength(1);
    expect(nextWeek[0]?.plan.assignments.map((a) => a.pairingId).sort()).toEqual([
      "planning-chem",
      "planning-pairing",
    ]);
  });

  it("republishes a fresh revision after combine -> split -> reschedule and handles group expansion", async () => {
    const slot = await db.timeSlot.create({
      data: {
        id: "combine-roundtrip-slot",
        label: "Monday 15:00",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 945,
        active: true,
      },
    });
    const second = await db.pairing.create({
      data: {
        id: "planning-bio",
        tutorId: tutor.tutorId,
        termId: "planning-term",
        subject: "Biology",
        dayOfWeek: 2,
        startMin: 900,
        endMin: 945,
        scheduleConfirmed: false,
        roomMode: "NONE",
        tutees: {
          create: [{ tuteeId: "planning-one" }, { tuteeId: "planning-two" }],
        },
      },
    });
    const third = await db.pairing.create({
      data: {
        id: "planning-history",
        tutorId: tutor.tutorId,
        termId: "planning-term",
        subject: "History",
        dayOfWeek: 3,
        startMin: 900,
        endMin: 945,
        scheduleConfirmed: false,
        roomMode: "NONE",
        tutees: {
          create: [{ tuteeId: "planning-one" }, { tuteeId: "planning-two" }],
        },
      },
    });

    // Combine 2 pairings -> publish -> expand to 3 pairings -> publish.
    const initial = await readPairingGroups(db, tutor.tutorId);
    const twoGroup = await savePairingGroups(db, tutor.tutorId, {
      snapshot: initial.snapshot,
      groups: [{ pairingIds: ["planning-pairing", second.id], slotId: slot.id }],
    });
    await ensureSessionPlanningWindow(db, now);
    const expanded = await savePairingGroups(db, tutor.tutorId, {
      snapshot: twoGroup.snapshot,
      groups: [
        {
          id: twoGroup.groups[0]!.id,
          pairingIds: ["planning-pairing", second.id, third.id],
          slotId: slot.id,
        },
      ],
    });
    await ensureSessionPlanningWindow(db, now);
    const expandedAgenda = await readSessionAgenda(db, tutor, "tutor", now);
    const threeSubjects = expandedAgenda.cohorts.filter(
      (cohort) =>
        cohort.date === "2026-11-02" &&
        cohort.kind === "REGULAR" &&
        cohort.status === "SCHEDULED",
    );
    expect(threeSubjects).toHaveLength(1);
    expect(threeSubjects[0]?.subjects.sort()).toEqual(["Biology", "History", "Math"]);

    // Split back to individual pairings and re-confirm planning-pairing on Monday.
    await savePairingGroups(db, tutor.tutorId, {
      snapshot: expanded.snapshot,
      groups: [],
    });
    await db.pairing.update({
      where: { id: "planning-pairing" },
      data: { scheduleConfirmed: true, timeSlotId: slot.id, dayOfWeek: 1, startMin: 900, endMin: 945 },
    });
    await ensureSessionPlanningWindow(db, now);
    const splitAgenda = await readSessionAgenda(db, tutor, "tutor", now);
    const solo = splitAgenda.cohorts.filter(
      (cohort) =>
        cohort.date === "2026-11-02" &&
        cohort.kind === "REGULAR" &&
        cohort.status === "SCHEDULED",
    );
    expect(solo).toHaveLength(1);
    expect(solo[0]?.subjects).toEqual(["Math"]);
    expect(solo[0]?.pairingIds).toEqual(["planning-pairing"]);
  });

  it("suppresses ordinary future commitments when unconfirmed while keeping agreed exceptions, then restores when re-confirmed", async () => {
    const { original } = await returnOneToOrdinaryCohort();
    await db.pairing.update({
      where: { id: "planning-pairing" },
      data: { scheduleConfirmed: false },
    });
    await ensureSessionPlanningWindow(db, now);
    const during = await db.sessionPlanParticipant.findMany({
      where: { cohortId: original.id },
    });
    expect(during.find((p) => p.tuteeId === "planning-one")).toMatchObject({
      status: "SCHEDULED",
    });
    expect(during.find((p) => p.tuteeId === "planning-two")).toMatchObject({
      status: "CANCELLED",
      calendarSuppressed: true,
    });
    await db.pairing.update({
      where: { id: "planning-pairing" },
      data: { scheduleConfirmed: true },
    });
    await ensureSessionPlanningWindow(db, now);
    const restored = await db.sessionPlanParticipant.findMany({
      where: { cohortId: original.id },
    });
    expect(restored.every((p) => p.status === "SCHEDULED")).toBe(true);
  });

  it("forces reconciliation via refreshTutorSessionPlanning for active tutors and denies unauthorized callers", async () => {
    const result = await refreshTutorSessionPlanning(db, tutor, now);
    expect(result).toEqual({
      refreshedAt: now,
      windowStart: "2026-10-26",
      windowEnd: "2026-11-08",
      preparedThrough: "2026-11-08",
    });
    expect(result).not.toHaveProperty("unavailable");
    await expect(
      refreshTutorSessionPlanning(db, { id: "planning-one-user", tutorId: null }, now),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await db.tutor.update({
      where: { id: tutor.tutorId },
      data: { status: "OPTED_OUT" },
    });
    await expect(
      refreshTutorSessionPlanning(db, tutor, now),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("applies the end-of-week cutoff for confirmed slot changes, keeps Dora-style agreed reschedules protected, and supports Use New Slot on unmoved kept sessions", async () => {
    const tutorCaller = createCaller({
      db,
      headers: new Headers(),
      session: {
        user: {
          id: tutor.id,
          name: "Planning Tutor",
        },
        role: "TUTOR",
        tutorId: tutor.tutorId,
        expires: "2099-01-01T00:00:00.000Z",
      },
    });

    // Create Room 7 and enable AUTO room allocation on planning-pairing so we also verify
    // datedUnavailableRooms ignores the pre-cutover Thu Oct 29 booking on planning-room-a.
    await db.room.create({
      data: { id: "planning-room-a", name: "Room 7" },
    });
    await db.pairing.update({
      where: { id: "planning-pairing" },
      data: { roomMode: "AUTO", roomId: "planning-room-a" },
    });

    const thuSlot = await db.timeSlot.create({
      data: { label: "Thu Block T", dayOfWeek: 4, startMin: 970, endMin: 1015, active: true },
    });
    const monSlot = await db.timeSlot.create({
      data: { label: "Mon Block A", dayOfWeek: 1, startMin: 900, endMin: 945, active: true },
    });

    // 1) Dora/Kiki scenario: Mon Oct 26 is explicitly rescheduled to Thu Oct 29 16:05–16:50.
    // Switching recurring Mon -> Thu Block T on Mon Oct 26 sets scheduleEffectiveFrom = 2026-11-02,
    // succeeds, retains planning-room-a, keeps Thu Oct 29 untouched (and ineligible for Use New Slot),
    // cancels Mon Nov 2, and publishes Thu Nov 5.
    const monOct26 = await db.sessionPlanCohort.findFirstOrThrow({
      where: { date: "2026-10-26", plan: { tutorId: tutor.tutorId } },
    });
    const rescheduleReq = await proposeSession(db, tutor, {
      cohortId: monOct26.id,
      expectedVersion: monOct26.version,
      clientKey: randomUUID(),
      scope: "ALL",
      kind: "RESCHEDULE",
      date: "2026-10-29",
      startMin: 965,
      roomId: "planning-room-a",
      online: false,
    });
    const offer = (await current(rescheduleReq.id)).offer;
    for (const learner of [one, two]) {
      const req = await read(rescheduleReq.id);
      await respondSession(db, learner, {
        requestId: req.id,
        expectedVersion: req.version,
        offerId: offer.id,
        decision: "ACCEPT",
        clientKey: randomUUID(),
      });
    }
    const movedPairing = await tutorCaller.tutor.setPairingSlot({
      pairingId: "planning-pairing",
      slotId: thuSlot.id,
    });
    expect(movedPairing.scheduleEffectiveFrom).toBe("2026-11-02");
    expect(movedPairing.roomId).toBe("planning-room-a");

    await ensureSessionPlanningWindow(db, now, { force: true });
    const afterDoraMove = await readSessionAgenda(db, tutor, "tutor", now, {
      includeRecurringSchedule: true,
    });
    const agreedThu = afterDoraMove.cohorts.find(
      (c) => c.id === monOct26.id && c.status === "SCHEDULED",
    );
    expect(agreedThu).toMatchObject({
      date: "2026-10-29",
      startMin: 965,
      rescheduled: true,
    });
    expect(agreedThu?.newScheduleMove).toBeUndefined();
    expect(
      afterDoraMove.cohorts.some(
        (c) => c.date === "2026-11-02" && c.status === "SCHEDULED",
      ),
    ).toBe(false);
    expect(
      afterDoraMove.cohorts.some(
        (c) =>
          c.date === "2026-11-05" &&
          c.startMin === 970 &&
          c.roomId === "planning-room-a" &&
          c.status === "SCHEDULED",
      ),
    ).toBe(true);
    await expect(
      applyNewSessionSchedule(
        db,
        tutor,
        {
          cohortId: monOct26.id,
          expectedVersion: agreedThu!.version,
          clientKey: randomUUID(),
        },
        now,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // 2) First-time confirmation (scheduleConfirmed = false) skips the cutoff.
    const unconfirmed = await db.pairing.create({
      data: {
        subject: "Chemistry",
        tutorId: tutor.tutorId,
        termId: "planning-term",
        dayOfWeek: 2,
        startMin: 900,
        endMin: 945,
        scheduleConfirmed: false,
        roomMode: "AUTO",
        tutees: { create: [{ tuteeId: "planning-one" }] },
      },
    });
    const wedSlot = await db.timeSlot.create({
      data: { label: "Wed Block C", dayOfWeek: 3, startMin: 1090, endMin: 1135, active: true },
    });
    const firstConfirmed = await tutorCaller.tutor.setPairingSlot({
      pairingId: unconfirmed.id,
      slotId: wedSlot.id,
    });
    expect(firstConfirmed.scheduleEffectiveFrom).toBeNull();

    // 3) Switching confirmed Wed -> Tue BEFORE agenda refresh materializes Wed Oct 28,
    // keeps it scheduled, exposes Use New Slot on tutor agenda, and applyNewSessionSchedule
    // moves Wed Oct 28 -> Tue Oct 27 cleanly (idempotent on clientKey).
    const tueSlot = await db.timeSlot.create({
      data: { label: "Tue Block B", dayOfWeek: 2, startMin: 1040, endMin: 1085, active: true },
    });
    const switchedToTue = await tutorCaller.tutor.setPairingSlot({
      pairingId: unconfirmed.id,
      slotId: tueSlot.id,
    });
    expect(switchedToTue.scheduleEffectiveFrom).toBe("2026-11-02");
    await ensureSessionPlanningWindow(db, now, { force: true });

    const agendaBeforeApply = await readSessionAgenda(db, tutor, "tutor", now, {
      includeRecurringSchedule: true,
    });
    const keptWed = agendaBeforeApply.cohorts.find(
      (c) =>
        c.primaryPairingId === unconfirmed.id &&
        c.date === "2026-10-28" &&
        c.status === "SCHEDULED",
    );
    expect(keptWed?.newScheduleMove).toMatchObject({
      date: "2026-10-27",
      startMin: 1040,
      endMin: 1085,
    });

    const participantsBeforeApply = await db.sessionPlanParticipant.findMany({
      where: { cohortId: keptWed!.id },
      orderBy: { tuteeId: "asc" },
    });
    expect(participantsBeforeApply.length).toBeGreaterThan(0);

    const applyKey = randomUUID();
    const applied = await applyNewSessionSchedule(
      db,
      tutor,
      { cohortId: keptWed!.id, expectedVersion: keptWed!.version, clientKey: applyKey },
      now,
    );
    expect(applied).toMatchObject({
      cohortId: keptWed!.id,
      date: "2026-10-27",
      startMin: 1040,
      endMin: 1085,
    });
    // In-place move must still advance every participant's version so tutee .ics SEQUENCE increases (#1029).
    const participantsAfterApply = await db.sessionPlanParticipant.findMany({
      where: { cohortId: keptWed!.id },
      orderBy: { tuteeId: "asc" },
    });
    expect(
      participantsAfterApply.map((row) => ({
        id: row.id,
        version: row.version,
      })),
    ).toEqual(
      participantsBeforeApply.map((row) => ({
        id: row.id,
        version: row.version + 1,
      })),
    );
    // Idempotent retry with same clientKey returns the exact receipt.
    expect(
      await applyNewSessionSchedule(
        db,
        tutor,
        { cohortId: keptWed!.id, expectedVersion: keptWed!.version, clientKey: applyKey },
        now,
      ),
    ).toEqual(applied);

    const agendaAfterApply = await readSessionAgenda(db, tutor, "tutor", now, {
      includeRecurringSchedule: true,
    });
    expect(
      agendaAfterApply.cohorts.find((c) => c.id === keptWed!.id)?.newScheduleMove,
    ).toBeUndefined();

    // 4) Short-week cutoff: closing Thu Oct 29 & Fri Oct 30 shifts cutoff to Wed Oct 28 22:00.
    // Editing at Wed Oct 28 22:00 GMT+8 sets scheduleEffectiveFrom = 2026-11-09.
    await saveSchoolCalendarHoliday(
      db,
      { from: "2026-10-29", to: "2026-10-30", note: "Break", expectedVersions: [] },
      admin.id,
    );
    vi.setSystemTime(new Date("2026-10-28T14:00:00Z"));
    const afterCutoff = await tutorCaller.tutor.setPairingSlot({
      pairingId: unconfirmed.id,
      slotId: monSlot.id,
    });
    expect(afterCutoff.scheduleEffectiveFrom).toBe("2026-11-09");
  });

  it("drops obsolete suggestions from the tutor agenda after a group split while preserving the server version check (#1504)", async () => {
    const original = await source();
    expect(original.version).toBe(1);

    // Learner B suggests November 4 while the two-person cohort is at version 1.
    const suggestion = await suggestSessionTime(db, two, {
      cohortId: original.id,
      expectedVersion: original.version,
      clientKey: randomUUID(),
      ...time("2026-11-04"),
    });
    const beforeSplitAgenda = await readSessionAgenda(db, tutor, "tutor", now);
    expect(beforeSplitAgenda.suggestions.map((s) => s.id)).toContain(
      suggestion.id,
    );

    // Move learner A alone to November 3 and have A accept; source cohort advances to version 2.
    const moveA = await proposeSession(db, tutor, {
      cohortId: original.id,
      expectedVersion: original.version,
      clientKey: randomUUID(),
      scope: "ONE",
      tuteeId: "planning-one",
      kind: "RESCHEDULE",
      ...time("2026-11-03"),
    });
    await respond(moveA.id, one, "ACCEPT");

    const updatedSource = await db.sessionPlanCohort.findUniqueOrThrow({
      where: { id: original.id },
    });
    expect(updatedSource.version).toBe(2);

    // Tutor agenda must exclude B's obsolete v1 suggestion.
    const afterSplitAgenda = await readSessionAgenda(db, tutor, "tutor", now);
    expect(afterSplitAgenda.suggestions.map((s) => s.id)).not.toContain(
      suggestion.id,
    );

    // Server version check must still reject direct attempts to reuse the obsolete suggestion.
    await expect(
      proposeSession(db, tutor, {
        cohortId: original.id,
        expectedVersion: updatedSource.version,
        clientKey: randomUUID(),
        scope: "ONE",
        tuteeId: "planning-two",
        kind: "RESCHEDULE",
        suggestionId: suggestion.id,
        ...time("2026-11-04"),
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "The suggestion changed or does not exactly match this proposal.",
    });
  });

  it("distinguishes stage-3 RESCHEDULE cancellations from rejected EXTRA requests in stored SessionNotices (#1505)", async () => {
    // 1) EXTRA: propose Nov 3, counter Nov 4, counter Nov 5, reject final offer -> Nov 2 regular session untouched.
    const extraReq = await propose("ONE", "EXTRA", "2026-11-03");
    await respond(extraReq.id, one, "REJECT", time("2026-11-04"));
    await respond(extraReq.id, tutor, "REJECT", time("2026-11-05"));
    await respond(extraReq.id, one, "REJECT");

    const extraCancelNotice = await db.sessionNotice.findFirstOrThrow({
      where: {
        requestId: extraReq.id,
        event: "cancelled",
        recipientUserId: one.id,
      },
    });
    for (const locale of ["en", "zh"] as const) {
      const rendered = sessionPlanningNoticeCopy(
        extraCancelNotice.event,
        extraCancelNotice.context,
        false,
        locale,
      );
      expect(rendered.subject).toBe(
        locale === "en" ? "Extra Session Not Scheduled" : "额外辅导未安排",
      );
      expect(rendered.text).toContain(
        locale === "en"
          ? "Proposed time: November 5, 2026, 3:00 PM–3:45 PM"
          : "提议时间：2026年11月5日 15:00–15:45",
      );
      expect(rendered.text).not.toContain(
        locale === "en" ? "Cancelled session time:" : "已取消辅导时间：",
      );
      expect(rendered.text).not.toContain(
        locale === "en" ? "Original start:" : "原开始时间：",
      );
    }

    // 2) Genuine agreed extra-session cancellation (kind: "CANCEL") stays a cancelled session.
    // Run before the stage-3 RESCHEDULE cancellation so planning-one is still SCHEDULED on source().
    const agreedExtra = await propose("ONE", "EXTRA", "2026-11-06");
    await respond(agreedExtra.id, one, "ACCEPT");
    const extraCohort = await db.sessionPlanCohort.findFirstOrThrow({
      where: { date: "2026-11-06", plan: { kind: "EXTRA" } },
    });
    const cancelExtraReq = await proposeSessionCancellation(db, tutor, {
      cohortId: extraCohort.id,
      expectedVersion: extraCohort.version,
      clientKey: randomUUID(),
      scope: "ONE",
      tuteeId: "planning-one",
    });
    await respond(cancelExtraReq.id, one, "ACCEPT");
    const agreedCancelNotice = await db.sessionNotice.findFirstOrThrow({
      where: {
        requestId: cancelExtraReq.id,
        event: "cancelled",
        recipientUserId: one.id,
      },
    });
    for (const locale of ["en", "zh"] as const) {
      const rendered = sessionPlanningNoticeCopy(
        agreedCancelNotice.event,
        agreedCancelNotice.context,
        false,
        locale,
      );
      expect(rendered.subject).toBe(
        locale === "en" ? "Session Cancelled" : "辅导已取消",
      );
      expect(rendered.text).toContain(
        locale === "en"
          ? "Cancelled session time: November 6, 2026, 3:00 PM–3:45 PM"
          : "已取消辅导时间：2026年11月6日 15:00–15:45",
      );
    }

    // 3) RESCHEDULE: propose Nov 3, counter Nov 4, counter Nov 5, reject final offer -> Nov 2 commitment cancelled.
    const reschedReq = await propose("ONE", "RESCHEDULE", "2026-11-03");
    await respond(reschedReq.id, one, "REJECT", time("2026-11-04"));
    await respond(reschedReq.id, tutor, "REJECT", time("2026-11-05"));
    await respond(reschedReq.id, one, "REJECT");

    const reschedCancelNotice = await db.sessionNotice.findFirstOrThrow({
      where: {
        requestId: reschedReq.id,
        event: "cancelled",
        recipientUserId: one.id,
      },
    });
    for (const locale of ["en", "zh"] as const) {
      const rendered = sessionPlanningNoticeCopy(
        reschedCancelNotice.event,
        reschedCancelNotice.context,
        false,
        locale,
      );
      expect(rendered.subject).toBe(
        locale === "en" ? "Session Cancelled" : "辅导已取消",
      );
      expect(rendered.text).toContain(
        locale === "en"
          ? "Cancelled session time: November 2, 2026, 3:00 PM–3:45 PM"
          : "已取消辅导时间：2026年11月2日 15:00–15:45",
      );
      expect(rendered.text).toContain(
        locale === "en"
          ? "Proposed time: November 5, 2026, 3:00 PM–3:45 PM"
          : "提议时间：2026年11月5日 15:00–15:45",
      );
      expect(rendered.text).not.toContain(
        locale === "en"
          ? "Cancelled session time: November 5"
          : "已取消辅导时间：2026年11月5日",
      );
    }
  });

  it("exposes canRequestSplit to the counterproposing tutee whose own response is ACCEPTED (#1514)", async () => {
    const groupReq = await propose("ALL", "RESCHEDULE", "2026-11-03");
    await respond(groupReq.id, one, "REJECT", time("2026-11-04"));

    const tuteeAgenda = await readSessionAgenda(db, one, "tutee", now);
    const reqView = tuteeAgenda.requests.find((r) => r.id === groupReq.id);
    expect(reqView).toMatchObject({
      status: "PENDING",
      scope: "ALL",
      kind: "RESCHEDULE",
      currentOffer: {
        canReject: false,
        canRequestSplit: true,
        myResponse: { state: "ACCEPTED" },
      },
    });

    await requestSeparateSession(db, one, {
      requestId: groupReq.id,
      expectedVersion: reqView!.version,
      clientKey: randomUUID(),
    });
    expect((await read(groupReq.id)).status).toBe("SPLIT_REQUESTED");
  });

  it("allows adding, countering, and confirming a pairing-backed extra session during a multi-week winter break while the quarter continues", async () => {
    // Extend the active quarter through winter break and mark Dec 19 – Jan 10 as closed school holidays.
    await db.term.update({
      where: { id: "planning-term" },
      data: {
        startDate: new Date("2026-10-01T00:00:00Z"),
        endDate: new Date("2027-01-31T00:00:00Z"),
      },
    });
    const breakDates = schoolCalendarRangeDates("2026-12-19", "2027-01-10");
    await saveSchoolCalendarHoliday(
      db,
      {
        from: "2026-12-19",
        to: "2027-01-10",
        note: "Winter break",
        expectedVersions: breakDates.map((date) => ({ date, version: 0 })),
      },
      admin.id,
    );

    // Christmas Day 2026 (10:30 Asia/Shanghai): every date in the two-week window is closed.
    const christmas = new Date("2026-12-25T02:30:00Z");
    vi.setSystemTime(christmas);
    await ensureSessionPlanningWindow(db, christmas, { force: true });

    const breakAgenda = await readSessionAgenda(db, tutor, "tutor", christmas, {
      includeRecurringSchedule: true,
    });
    // No regular cohorts exist in the winter-break window, yet the active pairing is available.
    expect(
      breakAgenda.cohorts.filter(
        (c) => c.status === "SCHEDULED" && c.startsAt > christmas,
      ),
    ).toEqual([]);
    expect(breakAgenda.extraPairingSources).toEqual([
      expect.objectContaining({
        primaryPairingId: "planning-pairing",
        subjects: ["Math"],
        defaultDate: "2026-12-25",
        defaultStartMin: 900,
      }),
    ]);

    // Preview and propose a scope="ONE" extra session for learner one on Dec 26 (online).
    const preview = await previewSessionLocation(db, tutor, {
      mode: "propose",
      pairingId: "planning-pairing",
      expectedTuteeIds: ["planning-one", "planning-two"],
      kind: "EXTRA",
      scope: "ONE",
      tuteeId: "planning-one",
      date: "2026-12-26",
      startMin: 900,
      online: true,
    });
    expect(preview).toMatchObject({ online: true, roomId: null });

    const extraReq = await proposeSession(db, tutor, {
      pairingId: "planning-pairing",
      expectedTuteeIds: ["planning-one", "planning-two"],
      kind: "EXTRA",
      scope: "ONE",
      tuteeId: "planning-one",
      date: "2026-12-26",
      startMin: 900,
      online: true,
      clientKey: randomUUID(),
    });

    // Uninvited co-tutee (two) must not see the request or its EXTRA_SOURCE anchor cohort.
    const peerAgenda = await readSessionAgenda(db, two, "tutee", christmas);
    expect(peerAgenda.requests).toEqual([]);
    expect(peerAgenda.cohorts.some((c) => c.kind === "EXTRA_SOURCE")).toBe(
      false,
    );

    // EXTRA_SOURCE anchors must not leak into History/All or ICS feeds.
    const tutorHistory = await readSessionAgendaHistory(
      db,
      tutor,
      { role: "tutor", view: "all" },
      christmas,
    );
    expect(tutorHistory.cohorts.some((c) => c.kind === "EXTRA_SOURCE")).toBe(
      false,
    );

    // Learner one counters to a LATER winter-break date (Dec 30 16:00); cutoff advances to Dec 30.
    await respond(extraReq.id, one, "REJECT", {
      date: "2026-12-30",
      startMin: 960,
      online: true,
    });
    const afterCounter = await read(extraReq.id);
    const counterOffer = afterCounter.offers.find(
      (o) => o.id === afterCounter.currentOfferId,
    )!;
    expect(counterOffer.date).toBe("2026-12-30");
    expect(counterOffer.cutoffAt.getTime()).toBe(
      counterOffer.startsAt.getTime(),
    );

    // Tutor accepts on Dec 27 (after the original Dec 26 proposal time!).
    const dec27 = new Date("2026-12-27T04:00:00Z");
    vi.setSystemTime(dec27);
    await sweepSessionPlanning(db, dec27);
    expect((await read(extraReq.id)).status).toBe("PENDING");
    await respond(extraReq.id, tutor, "ACCEPT");
    expect((await read(extraReq.id)).status).toBe("ACCEPTED");

    // Materialized EXTRA session is SCHEDULED on Dec 30 and appears in the tutor's agenda.
    const finalAgenda = await readSessionAgenda(db, tutor, "tutor", dec27, {
      includeRecurringSchedule: true,
    });
    const confirmedExtra = finalAgenda.cohorts.find(
      (c) => c.kind === "EXTRA" && c.date === "2026-12-30",
    );
    expect(confirmedExtra).toMatchObject({
      status: "SCHEDULED",
      startMin: 960,
      endMin: 1005,
      online: true,
      schoolClosed: true,
    });
  });

  it("defines a quarter end date apart from refreshes and restricts extra sessions to on or before that end date", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const dec25 = new Date("2026-12-25T02:00:00Z"); // 2026-12-25 10:00 Asia/Shanghai
    vi.setSystemTime(dec25);

    await db.term.update({
      where: { id: "planning-term" },
      data: {
        startDate: new Date("2026-09-01T00:00:00Z"),
        endDate: null,
      },
    });
    const headUser = await db.user.create({
      data: {
        id: "planning-head-end-date",
        email: "head-end-date@example.test",
        name: "Head Admin",
        role: "HEAD",
      },
    });

    // Mark Dec 21 - Jan 10 as Winter Break so regular sessions are paused.
    const breakDates = schoolCalendarRangeDates("2026-12-21", "2027-01-10");
    await saveSchoolCalendarHoliday(
      db,
      {
        from: "2026-12-21",
        to: "2027-01-10",
        note: "Winter Break",
        expectedVersions: breakDates.map((date) => ({ date, version: 0 })),
      },
      headUser.id,
    );

    // Save an independent scheduled refresh far in the future to confirm endDate
    // does not alter or cancel refreshes.
    const refreshRow = await db.scheduledProgramRefresh.create({
      data: {
        sourceTermId: "planning-term",
        sourceSchoolYear: "26-27",
        sourceQuarter: "Q1",
        destinationSchoolYear: "26-27",
        destinationQuarter: "Q2",
        semesterMode: false,
        executeAt: new Date("2027-01-25T08:00:00Z"),
        timeZone: "Asia/Shanghai",
        state: "SCHEDULED",
        expectedPreparation: {},
        authorizedById: headUser.id,
        authorityRevision: 1,
        authorizedByName: headUser.name ?? "Head Admin",
      },
    });

    // Setting endDate before startDate is rejected.
    await expect(
      savePeriodEndDate(
        db,
        {
          expectedTermId: "planning-term",
          expectedEndDate: null,
          endDate: "2026-08-31",
        },
        { id: headUser.id, name: headUser.name },
        dec25,
      ),
    ).rejects.toThrow(/on or after the period start date/i);

    // Define quarter end date = 2027-01-05 (apart from the Jan 25 scheduled refresh).
    const saved = await savePeriodEndDate(
      db,
      {
        expectedTermId: "planning-term",
        expectedEndDate: null,
        endDate: "2027-01-05",
      },
      { id: headUser.id, name: headUser.name },
      dec25,
    );
    expect(saved.endDate).toBe("2027-01-05");

    // Stale expectedEndDate triggers CONFLICT.
    await expect(
      savePeriodEndDate(
        db,
        {
          expectedTermId: "planning-term",
          expectedEndDate: null,
          endDate: "2027-01-06",
        },
        { id: headUser.id, name: headUser.name },
        dec25,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Scheduled refresh remains untouched and settings report both independently.
    const settings = await getPeriodEndDateSettings(db, "HEAD");
    expect(settings).toMatchObject({
      termId: "planning-term",
      endDate: "2027-01-05",
      scheduledRefreshDate: "2027-01-25",
    });
    const persistedRefresh = await db.scheduledProgramRefresh.findUnique({
      where: { id: refreshRow.id },
    });
    expect(persistedRefresh?.state).toBe("SCHEDULED");

    // On Dec 25: extra sessions are allowed through 2027-01-05 (inclusive) and rejected after.
    const dec25Agenda = await readSessionAgenda(db, tutor, "tutor", dec25, {
      includeRecurringSchedule: true,
    });
    expect(dec25Agenda.extraSessionWindow).toMatchObject({
      allowed: true,
      closedReason: null,
      endDate: "2027-01-05",
    });
    expect(dec25Agenda.extraPairingSources?.length).toBeGreaterThan(0);

    await expect(
      proposeSession(db, tutor, {
        pairingId: "planning-pairing",
        expectedTuteeIds: ["planning-one", "planning-two"],
        kind: "EXTRA",
        scope: "ALL",
        date: "2027-01-06",
        startMin: 900,
        online: true,
        clientKey: randomUUID(),
      }),
    ).rejects.toThrow(/within this program period/i);

    // Proposing an extra session ON 2027-01-05 succeeds.
    const onEndReq = await proposeSession(db, tutor, {
      pairingId: "planning-pairing",
      expectedTuteeIds: ["planning-one", "planning-two"],
      kind: "EXTRA",
      scope: "ALL",
      date: "2027-01-05",
      startMin: 900,
      online: true,
      clientKey: randomUUID(),
    });
    expect((await read(onEndReq.id)).status).toBe("PENDING");

    // Tightening quarter end date to 2027-01-03 immediately marks the Jan 5 pending request STALE.
    const tightened = await savePeriodEndDate(
      db,
      {
        expectedTermId: "planning-term",
        expectedEndDate: "2027-01-05",
        endDate: "2027-01-03",
      },
      { id: headUser.id, name: headUser.name },
      dec25,
    );
    expect(tightened.staleRequestsClosed).toBe(1);
    expect((await read(onEndReq.id)).status).toBe("STALE");

    // Once the clock moves past 2027-01-03 (while quarter is still active without refresh!),
    // readSessionAgenda closes Add Extra Session cleanly with reason "term_ended".
    const jan04 = new Date("2027-01-04T02:00:00Z");
    vi.setSystemTime(jan04);
    const afterEndAgenda = await readSessionAgenda(db, tutor, "tutor", jan04, {
      includeRecurringSchedule: true,
    });
    expect(afterEndAgenda.extraSessionWindow).toMatchObject({
      allowed: false,
      closedReason: "term_ended",
      endDate: "2027-01-03",
    });
    expect(afterEndAgenda.extraPairingSources).toEqual([]);
  });

  it("handles requestSeparateSession across an unswept peer deadline without rollback loops, ahead-of-version bypasses, or contradictory auto-accept mail", async () => {
    const { id } = await propose("ALL", "RESCHEDULE", "2026-11-03");
    // Learner one counters, placing tutee:planning-one in rejectionKeys with ACCEPTED response.
    await respond(id, one, "REJECT", time("2026-11-04"));
    const counter = await current(id);
    const tutorResp = counter.offer.responses.find(
      (row) => row.actorKey === `tutor:${tutor.tutorId}`,
    )!;
    const twoResp = counter.offer.responses.find(
      (row) => row.actorKey === "tutee:planning-two",
    )!;
    await db.$transaction((tx) => markSessionResponseDelivered(tx, tutorResp.id, now));
    const laterDelivery = new Date(now.getTime() + 3_600_000);
    vi.setSystemTime(laterDelivery);
    await db.$transaction((tx) =>
      markSessionResponseDelivered(tx, twoResp.id, laterDelivery),
    );

    // Advance past tutor's 24h deadline while learner two is still open, before sweep.
    const splitTime = new Date(now.getTime() + 86_400_001);
    vi.setSystemTime(splitTime);
    const pendingBefore = await current(id);

    // Submitting expectedVersion one ahead of persisted version must fail pre-settlement without mutating state.
    await expect(
      requestSeparateSession(db, one, {
        requestId: id,
        expectedVersion: pendingBefore.request.version + 1,
        clientKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const afterRejectedAhead = await current(id);
    expect(afterRejectedAhead.request.version).toBe(pendingBefore.request.version);
    expect(afterRejectedAhead.request.status).toBe("PENDING");
    expect(
      afterRejectedAhead.offer.responses.find((r) => r.id === tutorResp.id),
    ).toMatchObject({ state: "PENDING", acceptedBy: null });

    // Submitting the persisted version settles tutor's timeout and completes the split in one shot.
    const splitKey = randomUUID();
    await expect(
      requestSeparateSession(db, one, {
        requestId: id,
        expectedVersion: pendingBefore.request.version,
        clientKey: splitKey,
      }),
    ).resolves.toEqual({ id });

    const afterSplit = await current(id);
    expect(afterSplit.request.status).toBe("SPLIT_REQUESTED");
    expect(afterSplit.offer.responses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: tutorResp.id,
          state: "ACCEPTED",
          acceptedBy: "TIMEOUT",
          respondedAt: splitTime,
        }),
        expect.objectContaining({
          id: twoResp.id,
          state: "PENDING",
        }),
      ]),
    );
    // No contradictory response_autoaccepted notice is queued alongside split_requested.
    const notices = await db.sessionNotice.findMany({
      where: { requestId: id },
      select: { event: true },
    });
    expect(notices.map((n) => n.event)).toContain("split_requested");
    expect(notices.map((n) => n.event)).not.toContain("response_autoaccepted");

    // Idempotent replay succeeds with the original expectedVersion + clientKey.
    await expect(
      requestSeparateSession(db, one, {
        requestId: id,
        expectedVersion: pendingBefore.request.version,
        clientKey: splitKey,
      }),
    ).resolves.toEqual({ id });
  });

  it("suppresses contradictory response_autoaccepted notices during interactive ACCEPT, counteroffer, and CANCEL rejection while keeping sweep notices", async () => {
    // 1) Group counteroffer across an unswept peer timeout -> only countered, no response_autoaccepted.
    const counterReq = await propose("ALL", "RESCHEDULE", "2026-11-03");
    const counterInit = await current(counterReq.id);
    const oneR1 = counterInit.offer.responses.find(
      (row) => row.actorKey === "tutee:planning-one",
    )!;
    const twoR1 = counterInit.offer.responses.find(
      (row) => row.actorKey === "tutee:planning-two",
    )!;
    await db.$transaction((tx) => markSessionResponseDelivered(tx, oneR1.id, now));
    const later1 = new Date(now.getTime() + 3_600_000);
    vi.setSystemTime(later1);
    await db.$transaction((tx) => markSessionResponseDelivered(tx, twoR1.id, later1));
    const afterOne1 = new Date(now.getTime() + 86_400_001);
    vi.setSystemTime(afterOne1);
    await respondSession(db, two, {
      requestId: counterReq.id,
      offerId: counterInit.offer.id,
      expectedVersion: counterInit.request.version,
      clientKey: randomUUID(),
      decision: "REJECT",
      alternative: time("2026-11-04"),
    });
    const counterNotices = await db.sessionNotice.findMany({
      where: { requestId: counterReq.id },
      select: { event: true },
    });
    expect(counterNotices.map((n) => n.event)).toContain("countered");
    expect(counterNotices.map((n) => n.event)).not.toContain("response_autoaccepted");
    const oldCounterOffer = (await read(counterReq.id)).offers.find(
      (o) => o.id === counterInit.offer.id,
    )!;
    expect(
      oldCounterOffer.responses.find((r) => r.id === oneR1.id),
    ).toMatchObject({ state: "ACCEPTED", acceptedBy: "TIMEOUT" });

    // Confirm the counteroffer by tutor so we can test a fresh EXTRA + CANCEL rejection next.
    await respond(counterReq.id, one, "ACCEPT");
    await respond(counterReq.id, tutor, "ACCEPT");

    // 2) Group EXTRA confirmation across unswept peer timeout -> accepted, no response_autoaccepted.
    // Note: confirming counterReq moved the original cohort in-place from 2026-11-02 to 2026-11-04.
    vi.setSystemTime(now);
    const movedCohort = await db.sessionPlanCohort.findFirstOrThrow({
      where: { date: "2026-11-04", plan: { tutorId: tutor.tutorId } },
    });
    const extraReq = await proposeSession(db, tutor, {
      cohortId: movedCohort.id,
      expectedVersion: movedCohort.version,
      clientKey: randomUUID(),
      scope: "ALL",
      kind: "EXTRA",
      ...time("2026-11-05"),
    });
    const extraInit = await current(extraReq.id);
    const oneR2 = extraInit.offer.responses.find(
      (row) => row.actorKey === "tutee:planning-one",
    )!;
    const twoR2 = extraInit.offer.responses.find(
      (row) => row.actorKey === "tutee:planning-two",
    )!;
    await db.$transaction((tx) => markSessionResponseDelivered(tx, oneR2.id, now));
    const later2 = new Date(now.getTime() + 3_600_000);
    vi.setSystemTime(later2);
    await db.$transaction((tx) => markSessionResponseDelivered(tx, twoR2.id, later2));
    const afterOne2 = new Date(now.getTime() + 86_400_001);
    vi.setSystemTime(afterOne2);
    await respondSession(db, two, {
      requestId: extraReq.id,
      offerId: extraInit.offer.id,
      expectedVersion: extraInit.request.version,
      clientKey: randomUUID(),
      decision: "ACCEPT",
    });
    const extraNotices = await db.sessionNotice.findMany({
      where: { requestId: extraReq.id },
      select: { event: true },
    });
    expect(extraNotices.map((n) => n.event)).toContain("accepted");
    expect(extraNotices.map((n) => n.event)).not.toContain("response_autoaccepted");

    // 3) Group CANCEL rejection across unswept peer timeout -> cancellation_rejected, no response_autoaccepted.
    const extraCohort = await db.sessionPlanCohort.findFirstOrThrow({
      where: { date: "2026-11-05", status: "SCHEDULED", plan: { kind: "EXTRA" } },
    });
    const cancelReq = await proposeSessionCancellation(db, tutor, {
      cohortId: extraCohort.id,
      expectedVersion: extraCohort.version,
      clientKey: randomUUID(),
      scope: "ALL",
    });
    const cancelInit = await current(cancelReq.id);
    const oneR3 = cancelInit.offer.responses.find(
      (row) => row.actorKey === "tutee:planning-one",
    )!;
    const twoR3 = cancelInit.offer.responses.find(
      (row) => row.actorKey === "tutee:planning-two",
    )!;
    await db.$transaction((tx) => markSessionResponseDelivered(tx, oneR3.id, afterOne2));
    const later3 = new Date(afterOne2.getTime() + 3_600_000);
    vi.setSystemTime(later3);
    await db.$transaction((tx) => markSessionResponseDelivered(tx, twoR3.id, later3));
    const afterOne3 = new Date(afterOne2.getTime() + 86_400_001);
    vi.setSystemTime(afterOne3);
    await respondSession(db, two, {
      requestId: cancelReq.id,
      offerId: cancelInit.offer.id,
      expectedVersion: cancelInit.request.version,
      clientKey: randomUUID(),
      decision: "REJECT",
    });
    const cancelFinal = await current(cancelReq.id);
    expect(cancelFinal.request.status).toBe("REJECTED");
    expect(
      cancelFinal.offer.responses.find((r) => r.id === oneR3.id),
    ).toMatchObject({ state: "ACCEPTED", acceptedBy: "TIMEOUT" });
    const cancelNotices = await db.sessionNotice.findMany({
      where: { requestId: cancelReq.id },
      select: { event: true },
    });
    expect(cancelNotices.map((n) => n.event)).toContain("cancellation_rejected");
    expect(cancelNotices.map((n) => n.event)).not.toContain("response_autoaccepted");

    // 4) Standalone worker sweep still emits response_autoaccepted when another peer stays PENDING.
    const sweepReq = await proposeSessionCancellation(db, tutor, {
      cohortId: extraCohort.id,
      expectedVersion: extraCohort.version,
      clientKey: randomUUID(),
      scope: "ALL",
    });
    const sweepInit = await current(sweepReq.id);
    const oneR4 = sweepInit.offer.responses.find(
      (row) => row.actorKey === "tutee:planning-one",
    )!;
    const twoR4 = sweepInit.offer.responses.find(
      (row) => row.actorKey === "tutee:planning-two",
    )!;
    await db.$transaction((tx) => markSessionResponseDelivered(tx, oneR4.id, afterOne3));
    const later4 = new Date(afterOne3.getTime() + 3_600_000);
    vi.setSystemTime(later4);
    await db.$transaction((tx) => markSessionResponseDelivered(tx, twoR4.id, later4));
    const afterOne4 = new Date(afterOne3.getTime() + 86_400_001);
    vi.setSystemTime(afterOne4);
    await sweepSessionPlanning(db, afterOne4);
    const sweepNotices = await db.sessionNotice.findMany({
      where: { requestId: sweepReq.id },
      select: { event: true },
    });
    expect(sweepNotices.map((n) => n.event)).toContain("response_autoaccepted");
  });

  it("rejects self-reply and alternative preview for a timed-out peer before sweep", async () => {
    const { id } = await propose("ALL", "RESCHEDULE", "2026-11-03");
    const original = await current(id);
    const oneResp = original.offer.responses.find(
      (row) => row.actorKey === "tutee:planning-one",
    )!;
    const twoResp = original.offer.responses.find(
      (row) => row.actorKey === "tutee:planning-two",
    )!;
    await db.$transaction((tx) => markSessionResponseDelivered(tx, oneResp.id, now));
    const later = new Date(now.getTime() + 3_600_000);
    vi.setSystemTime(later);
    await db.$transaction((tx) => markSessionResponseDelivered(tx, twoResp.id, later));

    const afterOne = new Date(now.getTime() + 86_400_001);
    vi.setSystemTime(afterOne);

    const oneAgenda = await readSessionAgenda(db, one, "tutee", afterOne);
    const reqView = oneAgenda.requests.find((r) => r.id === id);
    expect(reqView?.currentOffer?.canReject).toBe(false);

    const originalCohort = await source();
    await expect(
      previewSessionLocation(db, one, {
        mode: "alternative",
        cohortId: originalCohort.id,
        expectedVersion: originalCohort.version,
        requestId: id,
        requestVersion: original.request.version,
        offerId: original.offer.id,
        scope: "ALL",
        kind: "RESCHEDULE",
        ...time("2026-11-04"),
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    await expect(
      respondSession(db, one, {
        requestId: id,
        offerId: original.offer.id,
        expectedVersion: original.request.version,
        clientKey: randomUUID(),
        decision: "ACCEPT",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    await expect(
      respondSession(db, one, {
        requestId: id,
        offerId: original.offer.id,
        expectedVersion: original.request.version,
        clientKey: randomUUID(),
        decision: "REJECT",
        alternative: time("2026-11-04"),
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("aligns shared-account multi-profile actor selection across agenda, preview, counteroffer, and split while preserving explicit-only pauses", async () => {
    // Move planning-two under account `one` so `one` owns both profiles on the group request.
    await db.user.update({ where: { id: two.id }, data: { studentId: null } });
    await db.studentProfileOwnership.create({
      data: { tuteeId: "planning-two", userId: one.id },
    });

    const { id } = await propose("ALL", "RESCHEDULE", "2026-11-03");
    // Step 1: planning-one uses its group rejection (authored counteroffer).
    await respond(id, one, "REJECT", time("2026-11-04"));
    // While planning-one is ACCEPTED (in rejectionKeys) and planning-two is PENDING (not in rejectionKeys),
    // the shared account can BOTH counteroffer as planning-two AND request split via planning-one.
    const afterOneCounterAgenda = await readSessionAgenda(db, one, "tutee", now);
    const afterOneView = afterOneCounterAgenda.requests.find((r) => r.id === id);
    expect(afterOneView?.currentOffer).toMatchObject({
      myResponse: { actorKey: "tutee:planning-two", state: "PENDING" },
      canReject: true,
      canRequestSplit: true,
    });

    // Step 2: Tutor counters back so BOTH planning-one (in rejectionKeys) and planning-two (unused rejection) are PENDING.
    await respond(id, tutor, "REJECT", time("2026-11-05"));
    const tutorCounter = await current(id);
    const oneResp = tutorCounter.offer.responses.find(
      (row) => row.actorKey === "tutee:planning-one",
    )!;
    const twoResp = tutorCounter.offer.responses.find(
      (row) => row.actorKey === "tutee:planning-two",
    )!;
    await db.$transaction((tx) => markSessionResponseDelivered(tx, oneResp.id, now));
    const later = new Date(now.getTime() + 3_600_000);
    vi.setSystemTime(later);
    await db.$transaction((tx) => markSessionResponseDelivered(tx, twoResp.id, later));

    // Advance past planning-one's non-explicit deadline while planning-two is still open, before sweep.
    const afterOne = new Date(now.getTime() + 86_400_001);
    vi.setSystemTime(afterOne);

    const sharedAgenda = await readSessionAgenda(db, one, "tutee", afterOne);
    const sharedView = sharedAgenda.requests.find((r) => r.id === id);
    expect(sharedView?.currentOffer).toMatchObject({
      myResponse: { actorKey: "tutee:planning-two", state: "PENDING" },
      canReject: true,
      canRequestSplit: true,
    });

    // Alternative preview selects planning-two and succeeds (instead of failing on planning-one's used rejection).
    const originalCohort = await source();
    const altPreview = await previewSessionLocation(db, one, {
      mode: "alternative",
      cohortId: originalCohort.id,
      expectedVersion: originalCohort.version,
      requestId: id,
      requestVersion: tutorCounter.request.version,
      offerId: tutorCounter.offer.id,
      scope: "ALL",
      kind: "RESCHEDULE",
      ...time("2026-11-06"),
    });
    expect(altPreview.online).toBe(false);

    // Explicit-only pause on offer date (before saving/reconciling the main counteroffer)
    // is verified on a separate request below so pause reconciliation does not clear oneResp's deadline.
    // Counteroffer settles planning-one (TIMEOUT) and accepts planning-two's counter without response_autoaccepted mail.
    await respondSession(db, one, {
      requestId: id,
      offerId: tutorCounter.offer.id,
      expectedVersion: tutorCounter.request.version,
      clientKey: randomUUID(),
      decision: "REJECT",
      alternative: time("2026-11-06"),
    });
    const afterTwoCounter = await read(id);
    expect(afterTwoCounter.rejectionKeys).toEqual(
      expect.arrayContaining(["tutee:planning-one", "tutee:planning-two"]),
    );
    const oldOffer = afterTwoCounter.offers.find(
      (o) => o.id === tutorCounter.offer.id,
    )!;
    expect(oldOffer.responses.find((r) => r.id === oneResp.id)).toMatchObject({
      state: "ACCEPTED",
      acceptedBy: "TIMEOUT",
    });
    expect(
      await db.sessionNotice.count({
        where: { requestId: id, event: "response_autoaccepted" },
      }),
    ).toBe(0);

    // Request split now succeeds for the shared account whose owned profile (planning-two) authored the counteroffer
    // (state ACCEPTED) while planning-one is PENDING (and tutor is PENDING).
    const beforeSplit = await current(id);
    await expect(
      requestSeparateSession(db, one, {
        requestId: id,
        expectedVersion: beforeSplit.request.version,
        clientKey: randomUUID(),
      }),
    ).resolves.toEqual({ id });
    expect((await read(id)).status).toBe("SPLIT_REQUESTED");

    // Verify explicit-only pause AND cutoff precedence on a fresh group offer for the shared account.
    vi.setSystemTime(now);
    const extraReq = await propose("ALL", "EXTRA", "2026-11-05");
    await respond(extraReq.id, one, "REJECT", time("2026-11-06"));
    await respond(extraReq.id, tutor, "REJECT", time("2026-11-07"));
    const extraOffer = await current(extraReq.id);
    const extraOneResp = extraOffer.offer.responses.find(
      (row) => row.actorKey === "tutee:planning-one",
    )!;
    const extraTwoResp = extraOffer.offer.responses.find(
      (row) => row.actorKey === "tutee:planning-two",
    )!;
    await db.$transaction((tx) => markSessionResponseDelivered(tx, extraOneResp.id, now));
    await db.$transaction((tx) =>
      markSessionResponseDelivered(tx, extraTwoResp.id, later),
    );
    // Insert a pause row directly (without reconciling deadlines yet) to test read-only explicit-only preservation.
    const pause = await db.programCalendarDay.create({
      data: {
        date: "2026-11-07",
        endDate: "2026-11-07",
        reason: "Exam pause",
        schedulingEffect: "PAUSE_REGULAR",
        active: true,
      },
    });
    vi.setSystemTime(afterOne);
    const pausedAgenda = await readSessionAgenda(db, one, "tutee", afterOne);
    expect(
      pausedAgenda.requests.find((r) => r.id === extraReq.id)?.currentOffer,
    ).toMatchObject({
      requiresExplicitAcceptance: true,
      myResponse: { actorKey: "tutee:planning-one", state: "PENDING" },
      canReject: false,
      canRequestSplit: true,
    });
    await db.programCalendarDay.delete({ where: { date: pause.date } });

    // Once ALL remaining PENDING responses are due-timeout (before cutoff, unswept),
    // readSessionAgenda hides canRequestSplit because settlement will auto-confirm the offer.
    const allTimedOut = new Date(later.getTime() + 86_400_001);
    vi.setSystemTime(allTimedOut);
    const allTimedOutAgenda = await readSessionAgenda(
      db,
      one,
      "tutee",
      allTimedOut,
    );
    expect(
      allTimedOutAgenda.requests.find((r) => r.id === extraReq.id)
        ?.currentOffer,
    ).toMatchObject({
      canReject: false,
      canRequestSplit: false,
    });

    // Once effectiveCutoffAt <= now (unswept), both canReject and canRequestSplit are false.
    const pastCutoff = new Date(extraOffer.offer.cutoffAt.getTime() + 1_000);
    vi.setSystemTime(pastCutoff);
    const expiredAgenda = await readSessionAgenda(db, one, "tutee", pastCutoff);
    expect(
      expiredAgenda.requests.find((r) => r.id === extraReq.id)?.currentOffer,
    ).toMatchObject({
      canReject: false,
      canRequestSplit: false,
    });
  });

  it("emits deferred response_autoaccepted alongside response_accepted when an interactive ACCEPT leaves a 3-learner group still pending", async () => {
    await db.tutee.create({
      data: { id: "planning-three", englishName: "Synthetic Three", status: "ACTIVE" },
    });
    await db.user.create({
      data: {
        id: "planning-three-user",
        email: "planning-three@example.test",
        studentId: "planning-three",
        tuteeMember: true,
        emailVerifiedAt: now,
      },
    });
    const tuteePolicy = await currentPolicy(db, "tutee-policy");
    await db.policyAcceptance.create({
      data: {
        userId: "planning-three-user",
        slug: "tutee-policy",
        revision: tuteePolicy.revision,
        snapshot: tuteePolicy.documents,
        signature: "Synthetic Three",
      },
    });
    const threePairing = await db.pairing.create({
      data: {
        subject: "Biology",
        tutorId: tutor.tutorId,
        termId: "planning-term",
        dayOfWeek: 4,
        startMin: 900,
        endMin: 945,
        scheduleConfirmed: true,
        roomMode: "AUTO",
        tutees: {
          create: [
            { tuteeId: "planning-one" },
            { tuteeId: "planning-two" },
            { tuteeId: "planning-three" },
          ],
        },
      },
    });
    await ensureSessionPlanningWindow(db, now, { force: true });
    const threeCohort = await db.sessionPlanCohort.findFirstOrThrow({
      where: {
        date: "2026-11-05",
        plan: { assignments: { some: { pairingId: threePairing.id } } },
      },
    });
    const req = await proposeSession(db, tutor, {
      cohortId: threeCohort.id,
      expectedVersion: threeCohort.version,
      clientKey: randomUUID(),
      scope: "ALL",
      kind: "RESCHEDULE",
      ...time("2026-11-06"),
    });
    const init = await current(req.id);
    const r1 = init.offer.responses.find((r) => r.actorKey === "tutee:planning-one")!;
    const r2 = init.offer.responses.find((r) => r.actorKey === "tutee:planning-two")!;
    const r3 = init.offer.responses.find((r) => r.actorKey === "tutee:planning-three")!;
    await db.$transaction((tx) => markSessionResponseDelivered(tx, r1.id, now));
    const later = new Date(now.getTime() + 3_600_000);
    vi.setSystemTime(later);
    await db.$transaction((tx) => markSessionResponseDelivered(tx, r2.id, later));
    await db.$transaction((tx) => markSessionResponseDelivered(tx, r3.id, later));

    const afterOne = new Date(now.getTime() + 86_400_001);
    vi.setSystemTime(afterOne);
    await respondSession(db, two, {
      requestId: req.id,
      offerId: init.offer.id,
      expectedVersion: init.request.version,
      clientKey: randomUUID(),
      decision: "ACCEPT",
    });
    const stillPending = await current(req.id);
    expect(stillPending.request.status).toBe("PENDING");
    expect(stillPending.offer.responses.find((r) => r.id === r1.id)).toMatchObject({
      state: "ACCEPTED",
      acceptedBy: "TIMEOUT",
    });
    expect(stillPending.offer.responses.find((r) => r.id === r2.id)).toMatchObject({
      state: "ACCEPTED",
      acceptedBy: "EXPLICIT",
    });
    expect(stillPending.offer.responses.find((r) => r.id === r3.id)).toMatchObject({
      state: "PENDING",
    });
    const notices = await db.sessionNotice.findMany({
      where: { requestId: req.id },
      select: { event: true },
    });
    expect(notices.map((n) => n.event)).toContain("response_autoaccepted");
    expect(notices.map((n) => n.event)).toContain("response_accepted");
  });

  it.each([
    {
      label: "paused ID lexically before scheduled ID (A < B)",
      pausedId: "planning-a-paused",
      scheduledId: "planning-b-scheduled",
    },
    {
      label: "scheduled ID lexically before paused ID (B < A)",
      pausedId: "planning-z-paused",
      scheduledId: "planning-a-scheduled",
    },
  ])(
    "binds shared-account suggestions to the exact authorized scheduled or paused learner ($label)",
    async ({ pausedId, scheduledId }) => {
      await db.tutee.createMany({
        data: [
          { id: pausedId, englishName: "Paused Learner", status: "ACTIVE" },
          { id: scheduledId, englishName: "Scheduled Learner", status: "ACTIVE" },
        ],
      });
      await db.studentProfileOwnership.createMany({
        data: [
          { tuteeId: pausedId, userId: one.id },
          { tuteeId: scheduledId, userId: one.id },
        ],
      });
      const mixedPairing = await db.pairing.create({
        data: {
          subject: "Physics",
          tutorId: tutor.tutorId,
          termId: "planning-term",
          dayOfWeek: 3,
          startMin: 900,
          endMin: 945,
          scheduleConfirmed: true,
          roomMode: "AUTO",
          tutees: {
            create: [{ tuteeId: pausedId }, { tuteeId: scheduledId }],
          },
        },
      });
      await ensureSessionPlanningWindow(db, now, { force: true });
      const mixedCohort = await db.sessionPlanCohort.findFirstOrThrow({
        where: {
          date: "2026-11-04",
          plan: { assignments: { some: { pairingId: mixedPairing.id } } },
        },
      });
      // Pause Nov 4 regular tutoring using fake clock (avoiding DB clock_timestamp() wall-clock drift),
      // then retain scheduledId as SCHEDULED while pausedId stays paused.
      await db.programCalendarDay.create({
        data: {
          date: "2026-11-04",
          endDate: "2026-11-04",
          reason: "Mixed pause day",
          schedulingEffect: "PAUSE_REGULAR",
          active: true,
        },
      });
      await ensureSessionPlanningWindow(db, now, { force: true });
      await db.sessionPlanParticipant.update({
        where: {
          planId_tuteeId: { planId: mixedCohort.planId, tuteeId: scheduledId },
        },
        data: { status: "SCHEDULED", tutoringPauseSuppressed: false },
      });
      await db.sessionPlanCohort.update({
        where: { id: mixedCohort.id },
        data: { status: "SCHEDULED", version: { increment: 1 } },
      });
      const latestCohort = await db.sessionPlanCohort.findUniqueOrThrow({
        where: { id: mixedCohort.id },
      });

      const tuteeAgenda = await readSessionAgenda(db, one, "tutee", now);
      const agendaCohort = tuteeAgenda.cohorts.find(
        (c) => c.id === latestCohort.id,
      );
      expect(agendaCohort).toMatchObject({
        tutoringPaused: false,
        canArrangeException: true,
        tutees: [{ id: scheduledId, name: "Scheduled Learner" }],
        pausedTutees: [{ id: pausedId, name: "Paused Learner" }],
      });

      const tuteeCaller = createCaller({
        db,
        headers: new Headers(),
        session: {
          user: {
            id: one.id,
            email: "planning-one@example.test",
            name: "Synthetic One",
          },
          role: "USER",
          tutorId: null,
          studentId: "planning-one",
          tuteeMember: true,
          historyAccessRevision: 0,
          expires: new Date(now.getTime() + 3_600_000).toISOString(),
        } as never,
      });

      // Normal suggestion (omitting tuteeId AND with explicit scheduledId) binds to scheduledId.
      await expect(
        previewSessionLocation(db, one, {
          mode: "suggest",
          cohortId: latestCohort.id,
          expectedVersion: latestCohort.version,
          scope: "ONE",
          kind: "RESCHEDULE",
          ...time("2026-11-05"),
        }),
      ).resolves.toMatchObject({ online: false });
      const scheduledSuggestion = await tuteeCaller.sessionPlanning.suggest({
        cohortId: latestCohort.id,
        expectedVersion: latestCohort.version,
        clientKey: randomUUID(),
        ...time("2026-11-05"),
      });
      const persistedScheduled =
        await db.sessionPlanningSuggestion.findUniqueOrThrow({
          where: { id: scheduledSuggestion.id },
        });
      expect(persistedScheduled.tuteeId).toBe(scheduledId);

      // Paused-only suggestion through tRPC schema preserves pausedOnly and binds to pausedId.
      await expect(
        previewSessionLocation(db, one, {
          mode: "suggest",
          cohortId: latestCohort.id,
          expectedVersion: latestCohort.version,
          scope: "ONE",
          kind: "RESCHEDULE",
          pausedOnly: true,
          tuteeId: pausedId,
          ...time("2026-11-06"),
        }),
      ).resolves.toMatchObject({ online: false });
      const pausedSuggestion = await tuteeCaller.sessionPlanning.suggest({
        cohortId: latestCohort.id,
        expectedVersion: latestCohort.version,
        clientKey: randomUUID(),
        pausedOnly: true,
        tuteeId: pausedId,
        ...time("2026-11-06"),
      });
      const persistedPaused =
        await db.sessionPlanningSuggestion.findUniqueOrThrow({
          where: { id: pausedSuggestion.id },
        });
      expect(persistedPaused.tuteeId).toBe(pausedId);

      // Mismatched roster flag + learner fails CONFLICT; foreign learner fails FORBIDDEN.
      await expect(
        tuteeCaller.sessionPlanning.suggest({
          cohortId: latestCohort.id,
          expectedVersion: latestCohort.version,
          clientKey: randomUUID(),
          pausedOnly: false,
          tuteeId: pausedId,
          ...time("2026-11-06"),
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(
        tuteeCaller.sessionPlanning.suggest({
          cohortId: latestCohort.id,
          expectedVersion: latestCohort.version,
          clientKey: randomUUID(),
          pausedOnly: true,
          tuteeId: scheduledId,
          ...time("2026-11-06"),
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(
        tuteeCaller.sessionPlanning.suggest({
          cohortId: latestCohort.id,
          expectedVersion: latestCohort.version,
          clientKey: randomUUID(),
          tuteeId: "planning-two",
          ...time("2026-11-06"),
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    },
  );
});
