import { TRPCError } from "@trpc/server";
import type { PolicySlug } from "~/lib/policy-evidence";
import { lockPolicy, requirePolicy } from "~/server/policy-acceptance";
import { requireSchoolParticipation } from "~/server/school-departure-guards";
import { ownedStudentIds } from "~/server/student-ownership";
import { executionParticipantId } from "~/server/participant-execution";
import { resolveAndLockTuteeProfiles } from "~/server/corrections/tutee-lock-plan";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { lockCorrectionAssignments } from "~/server/corrections/lock-state";
import {
  lockLegacySignupReview,
  lockStudentRequestReview,
} from "~/server/request-review";
import { lockEntity, type TransactionDb } from "~/server/transactions";

export type Actor = { id: string; tutorId?: string | null };

const STALE_SESSION_CONFLICT_MESSAGE =
  "The session changed. Reload before continuing.";
const EXCUSE_NOT_FOUND_MESSAGE = "Excuse request not found.";
const SCHEDULED_SESSION_NOT_FOUND_MESSAGE = "Scheduled session not found.";

export function staleSessionConflict(): never {
  throw new TRPCError({
    code: "CONFLICT",
    message: STALE_SESSION_CONFLICT_MESSAGE,
  });
}

export function excuseNotFound(): never {
  throw new TRPCError({
    code: "NOT_FOUND",
    message: EXCUSE_NOT_FOUND_MESSAGE,
  });
}

export function scheduledSessionNotFound(): never {
  throw new TRPCError({
    code: "NOT_FOUND",
    message: SCHEDULED_SESSION_NOT_FOUND_MESSAGE,
  });
}

export async function resolveParticipantExecutionTuteeId(
  tx: TransactionDb,
  participant: { id: string; tuteeId: string },
): Promise<string> {
  const pinned = await tx.sessionParticipantExecution.findUnique({
    where: { participantId: participant.id },
    select: { tuteeId: true },
  });
  return executionParticipantId(
    tx,
    "TUTEE",
    pinned?.tuteeId ?? participant.tuteeId,
  );
}

export async function assertLiveActorAccount(
  tx: TransactionDb,
  actorId: string,
) {
  const account = await tx.user.findUnique({ where: { id: actorId } });
  if (
    !account ||
    account.role === "VIEWER" ||
    account.suspendedAt ||
    account.mergedIntoId ||
    account.recoveryVoidedAt
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "This account cannot update session absences.",
    });
  }
  await requireSchoolParticipation(tx, actorId);
  return account;
}

/**
 * Discover active-term pairing co-tutees for a set of tutee IDs so every `student-survey:*`
 * and `tutee:*` lock is acquired in ascending order before `syncPunishmentRemoval` /
 * `tuteeCheckpointAdapter.lock` inspects shared active pairings.
 */
async function activePairingCoTuteeIds(
  tx: TransactionDb,
  tuteeIds: readonly string[],
): Promise<string[]> {
  if (tuteeIds.length === 0 || typeof tx.pairingTutee?.findMany !== "function") {
    return [];
  }
  const ownMemberships = await tx.pairingTutee.findMany({
    where: {
      tuteeId: { in: [...new Set(tuteeIds)] },
      pairing: { term: { active: true } },
    },
    select: { pairingId: true },
  });
  const pairingIds = [...new Set(ownMemberships.map((m) => m.pairingId))];
  if (pairingIds.length === 0) return [];
  const coMembers = await tx.pairingTutee.findMany({
    where: { pairingId: { in: pairingIds } },
    select: { tuteeId: true },
  });
  return [...new Set(coMembers.map((m) => m.tuteeId))].sort();
}

/**
 * Canonical lock order for excuse mutations that may auto-issue or auto-invalidate
 * disciplinary cards and trigger `syncPunishmentRemoval(..., { prelockedProfiles: true })`:
 * program:period -> username-namespace -> resolve candidates (including pinned executions) ->
 * account-profile:* -> User FOR UPDATE/SHARE -> policy -> course-catalogue ->
 * planned-room-schedule -> session-planning -> two-phase sorted student-survey:* ->
 * sorted tutee:* / Tutee FOR UPDATE (incl. active-pairing co-tutees).
 */
export async function lockExcuseMutationEntry(
  tx: TransactionDb,
  actorId: string,
  resolveCandidateTuteeIds: () => Promise<readonly string[]>,
  policySlug: PolicySlug,
) {
  await lockEntity(tx, "program:period");
  await lockUsernameNamespace(tx);
  const candidateTuteeIds = await resolveCandidateTuteeIds();
  const profilePlan = await resolveAndLockTuteeProfiles(
    tx,
    actorId,
    candidateTuteeIds,
  );
  await lockPolicy(tx, policySlug);
  await lockCorrectionAssignments(tx);
  const coTuteeIds = await activePairingCoTuteeIds(tx, profilePlan.tuteeIds);
  const scopeTuteeIds = [
    ...new Set([...profilePlan.tuteeIds, ...coTuteeIds]),
  ].sort();

  // Phase 1: lock all student-survey:* rows in strictly ascending (email, id, tuteeId) order
  // so multi-tutee scopes never interleave survey and tutee locks or invert email order.
  const surveys: Array<{ tuteeId: string; id: string; email: string }> = [];
  if (typeof tx.studentSurvey?.findUnique === "function") {
    const seenSurveyIds = new Set<string>();
    for (const tuteeId of scopeTuteeIds) {
      const survey = await tx.studentSurvey.findUnique({
        where: { tuteeId },
        select: { id: true, email: true },
      });
      if (survey && !seenSurveyIds.has(survey.id)) {
        seenSurveyIds.add(survey.id);
        surveys.push({ tuteeId, id: survey.id, email: survey.email });
      }
    }
  }
  surveys.sort((left, right) => {
    if (left.email !== right.email) return left.email < right.email ? -1 : 1;
    if (left.id !== right.id) return left.id < right.id ? -1 : 1;
    return left.tuteeId < right.tuteeId
      ? -1
      : left.tuteeId > right.tuteeId
        ? 1
        : 0;
  });
  for (const survey of surveys) {
    await lockStudentRequestReview(tx, survey);
  }

  // Phase 2: lock all tutee:* advisory locks + Tutee FOR UPDATE in ascending tuteeId order.
  for (const tuteeId of scopeTuteeIds) {
    await lockLegacySignupReview(tx, tuteeId);
  }
  return profilePlan;
}

export async function assertEligibleTuteeActor(
  tx: TransactionDb,
  actorId: string,
  nonTuteeMessage: string,
) {
  const account = await assertLiveActorAccount(tx, actorId);
  if (!account.tuteeMember) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: nonTuteeMessage,
    });
  }
  await requirePolicy(tx, actorId, "tutee-policy");
  return account;
}

export async function findOwnedScheduledParticipant<
  TParticipant extends { id: string; tuteeId: string; status: string },
>(
  tx: TransactionDb,
  actorId: string,
  participants: readonly TParticipant[],
): Promise<{ participant: TParticipant; execTuteeId: string } | null> {
  const owned = new Set(await ownedStudentIds(tx, actorId));
  for (const participant of participants) {
    if (participant.status !== "SCHEDULED") continue;
    const resolvedId = await resolveParticipantExecutionTuteeId(
      tx,
      participant,
    );
    if (owned.has(participant.tuteeId) || owned.has(resolvedId)) {
      return { participant, execTuteeId: resolvedId };
    }
  }
  return null;
}

/** Collect owned tutee IDs plus any scheduled/pinned participant IDs on `cohortId`,
 * failing closed with uniform NOT_FOUND if the cohort does not exist or has no
 * live scheduled participant owned by `actorId`. */
export async function resolveCohortTuteeCandidates(
  tx: TransactionDb,
  actorId: string,
  cohortId: string,
): Promise<string[]> {
  const owned = await ownedStudentIds(tx, actorId);
  const ownedSet = new Set<string>(owned);
  const candidates = new Set<string>(owned);
  const cohort = await tx.sessionPlanCohort.findUnique({
    where: { id: cohortId },
    select: {
      id: true,
      participants: {
        select: { id: true, tuteeId: true, status: true },
      },
    },
  });
  if (!cohort) scheduledSessionNotFound();
  let matched = false;
  for (const participant of cohort.participants) {
    if (participant.status !== "SCHEDULED") continue;
    const execId = await resolveParticipantExecutionTuteeId(tx, participant);
    if (ownedSet.has(participant.tuteeId) || ownedSet.has(execId)) {
      matched = true;
      candidates.add(participant.tuteeId);
      candidates.add(execId);
    }
  }
  if (!matched) scheduledSessionNotFound();
  return [...candidates].sort();
}
