import type { EmailDelivery } from "../../../generated/prisma";
import type { TransactionDb } from "~/server/transactions";
import {
  EMAIL_NOTIFICATIONS_SETTING_LOCK,
  PLANNED_ROOM_SCHEDULE_LOCK,
  PROGRAM_PERIOD_LOCK,
  SESSION_PLANNING_LOCK,
  USERNAME_NAMESPACE_LOCK,
} from "~/server/lock-keys";
import {
  isDeadlockError,
  isLockNotAvailableError,
  isSerializationError,
  walkErrorChain,
} from "~/server/pg-errors";
import { lockActivePlanningUsers } from "~/server/session-planning/source-locks";
import { readCurrentSessionReminderCohort } from "~/server/session-planning";
import { eventReminderSource } from "./event-reminders";

export class ReminderSourceBusy extends Error {
  constructor() {
    super("Reminder source is changing; defer transport admission.");
  }
}

/**
 * Acquire a shared non-blocking transaction advisory lock on a protocol key.
 * All domain writers acquire exclusive locks on these keys, so a shared try-lock
 * still fails fast (and defers 30s) on any active writer while allowing parallel
 * PROGRAM-lane workers to admit reminders concurrently without self-contention.
 */
export async function trySharedProtocol(tx: TransactionDb, key: string) {
  const [result] = await tx.$queryRaw<Array<{ locked: boolean }>>`
    SELECT pg_try_advisory_xact_lock_shared(hashtextextended(${key}, 0)) AS locked`;
  if (!result?.locked) throw new ReminderSourceBusy();
}

export type ReminderProgramFeatureLockGroup = "CREW" | "MEETINGS_INTERVIEWS";

/**
 * Lock static `ProgramFeatureKey` enum rows in deterministic order without
 * dynamic `ANY(...::text[])` casts so PostgreSQL enum typing stays exact.
 */
export async function lockProgramFeaturesForReminder(
  tx: TransactionDb,
  group: ReminderProgramFeatureLockGroup,
): Promise<void> {
  if (group === "CREW") {
    await tx.$queryRaw`SELECT key FROM "ProgramFeature" WHERE key = 'CREW' FOR SHARE NOWAIT`;
    return;
  }
  await tx.$queryRaw`SELECT key FROM "ProgramFeature" WHERE key IN ('MEETINGS','INTERVIEWS') ORDER BY key FOR SHARE NOWAIT`;
}

/**
 * Canonical shared lock prefix for read-only reminder admission
 * (`account_requirements`, `weekly_schedule`, and event reminders):
 *   program:period -> identity:username-namespace -> email-notifications-setting
 *   -> ProgramSettings -> ProgramFeature -> User (FOR SHARE NOWAIT)
 *   -> AccountEmail -> SchoolDeparture -> Tutor.
 */
export async function lockSharedReminderAccountPrefix(
  tx: TransactionDb,
  userId: string,
  featureGroup: ReminderProgramFeatureLockGroup,
): Promise<void> {
  await trySharedProtocol(tx, PROGRAM_PERIOD_LOCK);
  await trySharedProtocol(tx, USERNAME_NAMESPACE_LOCK);
  await trySharedProtocol(tx, EMAIL_NOTIFICATIONS_SETTING_LOCK);
  await tx.$queryRaw`SELECT id FROM "ProgramSettings" WHERE id='program' FOR SHARE NOWAIT`;
  await lockProgramFeaturesForReminder(tx, featureGroup);
  await tx.$queryRaw`SELECT id FROM "User" WHERE id=${userId} FOR SHARE NOWAIT`;
  await tx.$queryRaw`SELECT email FROM "AccountEmail" WHERE "userId"=${userId} ORDER BY email FOR SHARE NOWAIT`;
  await tx.$queryRaw`SELECT "userId" FROM "SchoolDeparture" WHERE "userId"=${userId} FOR SHARE NOWAIT`;
  const account = await tx.user.findUnique({
    where: { id: userId },
    select: { tutorId: true },
  });
  if (account?.tutorId) {
    await tx.$queryRaw`SELECT id FROM "Tutor" WHERE id=${account.tutorId} FOR SHARE NOWAIT`;
  }
}

export type LockedReminderSourceContext = {
  cohort?: Awaited<ReturnType<typeof readCurrentSessionReminderCohort>>;
};

/** Acquire shared non-blocking source fences before the outbox row, in the
 * same transaction as its final validator and SENDING stamp. All domain writers
 * take exclusive protocol locks and/or FOR UPDATE row locks, so shared try-locks
 * and FOR SHARE NOWAIT fail fast on any concurrent writer while allowing
 * parallel PROGRAM-lane workers (CHANNEL_CONCURRENCY = 3) to admit sibling
 * event reminders without self-contention. No lock survives into SMTP.
 */
export async function lockEventReminderSource(
  tx: TransactionDb,
  row: Pick<EmailDelivery, "userId" | "context">,
  lockedContext?: LockedReminderSourceContext,
): Promise<boolean> {
  const source = eventReminderSource(row.context);
  if (!source || !row.userId) return false;
  await lockSharedReminderAccountPrefix(tx, row.userId, "MEETINGS_INTERVIEWS");

  if (source.kind === "meeting") {
    const parents = await tx.$queryRaw<
      Array<{ id: string }>
    >`SELECT id FROM "TutorMeeting" WHERE id=${source.sourceId} FOR SHARE NOWAIT`;
    if (!parents.length) return false;
    await tx.$queryRaw`SELECT id FROM "MeetingAttendance" WHERE "meetingId"=${source.sourceId} ORDER BY id FOR SHARE NOWAIT`;
    return true;
  }
  if (source.kind === "interview") {
    const parents = await tx.$queryRaw<
      Array<{ id: string }>
    >`SELECT id FROM "TutorApplication" WHERE id=${source.sourceId} FOR SHARE NOWAIT`;
    if (!parents.length) return false;
    await tx.$queryRaw`SELECT "tutorId" FROM "InterviewAssignment" WHERE "applicationId"=${source.sourceId} ORDER BY "tutorId" FOR SHARE NOWAIT`;
    return true;
  }

  // Remaining kinds are tutoring_cohort / tutoring_group / tutoring.
  // Acquire active planning User SHARE NOWAIT locks BEFORE planned-room-schedule
  // and session-planning to preserve canonical User -> room -> session-planning order.
  await lockActivePlanningUsers(tx, [], { nowait: true });
  await trySharedProtocol(tx, PLANNED_ROOM_SCHEDULE_LOCK);
  await trySharedProtocol(tx, SESSION_PLANNING_LOCK);

  if (source.kind === "tutoring_cohort") {
    const parents = await tx.$queryRaw<
      Array<{ id: string; planId: string; roomId: string | null }>
    >`SELECT id, "planId", "roomId" FROM "SessionPlanCohort" WHERE id=${source.sourceId} FOR SHARE NOWAIT`;
    if (!parents[0]) return false;
    const plans = await tx.$queryRaw<
      Array<{ id: string; tutorId: string | null; termId: string }>
    >`SELECT id, "tutorId", "termId" FROM "SessionPlan" WHERE id=${parents[0].planId} FOR SHARE NOWAIT`;
    const plan = plans[0];
    if (!plan) return false;
    const participantRows = await tx.$queryRaw<Array<{ tuteeId: string }>>`
      SELECT "tuteeId" FROM "SessionPlanParticipant" WHERE "planId"=${plan.id} ORDER BY "tuteeId" FOR SHARE NOWAIT`;
    const assignmentRows = await tx.$queryRaw<Array<{ pairingId: string }>>`
      SELECT "pairingId" FROM "SessionPlanAssignment" WHERE "planId"=${plan.id} ORDER BY "pairingId" FOR SHARE NOWAIT`;
    const planTutorIds = plan.tutorId ? [plan.tutorId] : [];
    const planTuteeIds = [
      ...new Set(participantRows.map((row) => row.tuteeId)),
    ].sort();
    const planPairingIds = [
      ...new Set(assignmentRows.map((row) => row.pairingId)),
    ].sort();
    if (planTutorIds.length) {
      await tx.$queryRaw`SELECT id FROM "Tutor" WHERE id=ANY(${planTutorIds}::text[]) ORDER BY id FOR SHARE NOWAIT`;
    }
    if (planTuteeIds.length) {
      await tx.$queryRaw`SELECT id FROM "Tutee" WHERE id=ANY(${planTuteeIds}::text[]) ORDER BY id FOR SHARE NOWAIT`;
    }
    if (planPairingIds.length) {
      await tx.$queryRaw`SELECT id FROM "Pairing" WHERE id=ANY(${planPairingIds}::text[]) ORDER BY id FOR SHARE NOWAIT`;
      await tx.$queryRaw`SELECT "pairingId","tuteeId" FROM "PairingTutee" WHERE "pairingId"=ANY(${planPairingIds}::text[]) ORDER BY "pairingId","tuteeId" FOR SHARE NOWAIT`;
    }
    await tx.$queryRaw`SELECT id FROM "Term" WHERE id=${plan.termId} FOR SHARE NOWAIT`;
    if (parents[0].roomId)
      await tx.$queryRaw`SELECT id FROM "Room" WHERE id=${parents[0].roomId} FOR SHARE NOWAIT`;
    // Read in read-only mode AFTER acquiring all shared source-row fences so
    // the cached cohort snapshot cannot race a concurrent source mutation.
    const cohort = await readCurrentSessionReminderCohort(tx, source.sourceId, {
      readOnly: true,
      skipIsolationUpgrade: true,
      prelockedUsers: true,
    });
    if (!cohort) return false;
    if (lockedContext) lockedContext.cohort = cohort;
    return true;
  }

  if (source.kind === "tutoring_group") {
    const parents = await tx.$queryRaw<
      Array<{ id: string }>
    >`SELECT id FROM "PairingGroup" WHERE id=${source.sourceId} FOR SHARE NOWAIT`;
    if (!parents.length) return false;
  }
  const pairings = await tx.pairing.findMany({
    where:
      source.kind === "tutoring_group"
        ? { groupId: source.sourceId }
        : { id: source.sourceId, groupId: null },
    select: {
      id: true,
      tutorId: true,
      termId: true,
      roomId: true,
      tutees: { select: { tuteeId: true } },
    },
    orderBy: { id: "asc" },
  });
  if (!pairings.length) return false;
  const tutorIds = [...new Set(pairings.map((pairing) => pairing.tutorId))].sort();
  const tuteeIds = [
    ...new Set(
      pairings.flatMap((pairing) =>
        pairing.tutees.map((person) => person.tuteeId),
      ),
    ),
  ].sort();
  const pairingIds = pairings.map((pairing) => pairing.id);
  if (tutorIds.length) {
    await tx.$queryRaw`SELECT id FROM "Tutor" WHERE id=ANY(${tutorIds}::text[]) ORDER BY id FOR SHARE NOWAIT`;
  }
  if (tuteeIds.length) {
    await tx.$queryRaw`SELECT id FROM "Tutee" WHERE id=ANY(${tuteeIds}::text[]) ORDER BY id FOR SHARE NOWAIT`;
  }
  // A deletion can win between discovery and the ordered source locks. Absence
  // is not a lock: do not let a later same-ID replacement authorize this attempt.
  const locked = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM "Pairing" WHERE id=ANY(${pairingIds}::text[]) ORDER BY id FOR SHARE NOWAIT`;
  if (locked.length !== pairingIds.length) return false;
  await tx.$queryRaw`SELECT "pairingId","tuteeId" FROM "PairingTutee" WHERE "pairingId"=ANY(${pairingIds}::text[]) ORDER BY "pairingId","tuteeId" FOR SHARE NOWAIT`;
  const termIds = [
    ...new Set(pairings.map((pairing) => pairing.termId)),
  ].sort();
  const roomIds = [
    ...new Set(
      pairings.flatMap((pairing) => (pairing.roomId ? [pairing.roomId] : [])),
    ),
  ].sort();
  await tx.$queryRaw`SELECT id FROM "Term" WHERE id=ANY(${termIds}::text[]) ORDER BY id FOR SHARE NOWAIT`;
  if (roomIds.length) {
    await tx.$queryRaw`SELECT id FROM "Room" WHERE id=ANY(${roomIds}::text[]) ORDER BY id FOR SHARE NOWAIT`;
  }
  return true;
}

/** Prisma adapters wrap PostgreSQL lock errors at different depths. Only known
 * pre-transport contention can defer a receipt; all other database errors escape.
 */
export function isReminderSourceBusy(error: unknown): boolean {
  return (
    walkErrorChain(error, (node) => node instanceof ReminderSourceBusy) ||
    isSerializationError(error) ||
    isDeadlockError(error) ||
    isLockNotAvailableError(error)
  );
}
