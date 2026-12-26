import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import type { Prisma } from "../../../generated/prisma";
import type { PlanningTime } from "~/lib/session-planning";
import { lockActivePlanningUsers } from "./source-locks";
import type { SessionRefreshSchedule } from "./refresh-boundary";
import { type createProgramDateTimeParser } from "~/lib/program-time";
import { type createSchoolCalendarSnapshot } from "~/lib/school-calendar";
import type { TutoringPauseRange } from "~/lib/tutoring-policy";
import { type TransactionDb, lockEntity } from "~/server/transactions";
import { lockPlannedRoomSchedule } from "~/server/room-bookings";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { requireParticipantSourceParticipation } from "~/server/participant-source-restrictions";
import { requireSchoolParticipation } from "~/server/school-departure-guards";
import type { PlanAssignmentSubjectSource, PlanContinuationMemberSource } from "~/lib/tutee-excuse";
import { recordDomainAudit } from "~/server/audit/evidence";
import { lockPolicy, requirePolicy } from "~/server/policy-acceptance";
import type { PolicySlug } from "~/lib/policy-evidence";
import { executionPlanTutorId, executionParticipantId } from "~/server/participant-execution";


export const planInclude = {
  assignments: true,
  continuationMembers: true,
  participants: { include: { tutee: true } },
  tutor: { include: { user: true } },
  term: true,
} satisfies Prisma.SessionPlanInclude;

type RawPlan = Prisma.SessionPlanGetPayload<{ include: typeof planInclude }>;

export type Plan = Omit<RawPlan, "tutor"> & {
  tutor: Omit<RawPlan["tutor"], "user"> & {
    user: Omit<NonNullable<RawPlan["tutor"]["user"]>, "passwordHash"> | null;
  };
};

export type RecipientPlan = Pick<Plan, "tutorId"> & {
  id?: string;
  tutor: { user: Plan["tutor"]["user"] };
};

export type NoticePlan = RecipientPlan &
  Pick<Plan, "timeZone"> & {
    assignments: readonly PlanAssignmentSubjectSource[];
    continuationMembers?: readonly PlanContinuationMemberSource[];
    participants: readonly { cohortId: string | null; tuteeId: string }[];
  };

export type ValidationPlan = Pick<
  Plan,
  "id" | "tutorId" | "termId" | "originalDate" | "timeZone" | "term"
> & { assignments: readonly { pairingId: string }[] };

export const sourcePairingInclude = {
  tutees: {
    where: { tutee: { status: { not: "INACTIVE" } } },
    select: { tuteeId: true },
  },
} satisfies Prisma.PairingInclude;

export const requestInclude = {
  offers: { include: { responses: true } },
  plan: { include: planInclude },
} satisfies Prisma.SessionPlanningRequestInclude;

type RawRequest = Prisma.SessionPlanningRequestGetPayload<{
  include: typeof requestInclude;
}>;

export type Request = Omit<RawRequest, "plan"> & { plan: Plan };

export type Cohort = Prisma.SessionPlanCohortGetPayload<Record<string, never>>;

export type PlanningComputation = {
  calendar: ReturnType<typeof createSchoolCalendarSnapshot>;
  parseDateTime: ReturnType<typeof createProgramDateTimeParser>;
  tutoringPauses?: readonly TutoringPauseRange[];
  refreshSchedules?: ReadonlyMap<string, SessionRefreshSchedule>;
};

export type Actor = { id: string; tutorId?: string | null };

export type Versioned = { expectedVersion: number; clientKey: string };

export type Proposed = PlanningTime & {
  clientKey: string;
  cohortId?: string;
  expectedVersion?: number;
  pairingId?: string;
  expectedTuteeIds?: string[];
  scope: "ONE" | "ALL";
  tuteeId?: string;
  kind: "RESCHEDULE" | "EXTRA";
  suggestionId?: string;
  pausedOnly?: boolean;
};

export const ids = (value: Prisma.JsonValue): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];

export const fingerprint = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");


/** Expected live roster for one pairing on a published plan, combining original
 * publication tutees, supplemental continuation members, and later continuation
 * joins while excluding any member explicitly released on this plan. */
export function expectedAssignmentRoster(input: {
  pairingId: string;
  originalTuteeIds: readonly string[];
  continuationMembers: readonly {
    pairingId: string;
    tuteeId: string;
    releasedAt: Date | null;
  }[];
  laterContinuations: readonly {
    targetPairingId: string | null;
    tuteeId: string;
  }[];
  addition?: { pairingId: string; tuteeId: string };
}): string[] {
  const released = new Set(
    input.continuationMembers
      .filter(
        (member) =>
          member.pairingId === input.pairingId && member.releasedAt !== null,
      )
      .map((member) => member.tuteeId),
  );
  return [
    ...new Set([
      ...input.originalTuteeIds.filter((id) => !released.has(id)),
      ...input.continuationMembers
        .filter(
          (member) =>
            member.pairingId === input.pairingId &&
            !released.has(member.tuteeId),
        )
        .map((member) => member.tuteeId),
      ...input.laterContinuations
        .filter(
          (member) =>
            member.targetPairingId === input.pairingId &&
            !released.has(member.tuteeId),
        )
        .map((member) => member.tuteeId),
      ...(input.addition?.pairingId === input.pairingId &&
      !released.has(input.addition.tuteeId)
        ? [input.addition.tuteeId]
        : []),
    ]),
  ].sort();
}


export const INVALIDATED_SCHEDULE_FINGERPRINT = "invalidated";


// Generation keys change with the roster and group. Attendance belongs to
// the original pairing/date, including when a split learner met separately.
// Read once per publication pass under the planning lock.
export async function readRecordedOccurrences(
  tx: TransactionDb,
  pairingIds: string[],
  start: string,
  end: string,
) {
  const records = await tx.sessionPlanCohort.findMany({
    where: {
      status: "RECORDED",
      plan: {
        kind: "REGULAR",
        originalDate: { gte: start, lte: end },
        assignments: { some: { pairingId: { in: pairingIds } } },
      },
    },
    select: {
      startsAt: true,
      plan: { select: { originalDate: true, assignments: { select: { pairingId: true } } } },
      participants: { where: { status: "SCHEDULED" }, select: { tuteeId: true } },
    },
  });
  const byPairing = new Map<string, typeof records>();
  for (const record of records) {
    for (const { pairingId } of record.plan.assignments) {
      const prior = byPairing.get(pairingId) ?? [];
      prior.push(record);
      byPairing.set(pairingId, prior);
    }
  }
  return (
    pairings: { id: string; tutees: { tuteeId: string }[] }[],
    date: string,
    startsAt: Date,
  ) => {
    const completed = new Set<string>();
    for (const pairing of pairings) {
      for (const record of byPairing.get(pairing.id) ?? []) {
        if (record.plan.originalDate !== date) continue;
        if (record.startsAt.getTime() === startsAt.getTime()) return [];
        for (const person of record.participants) completed.add(person.tuteeId);
      }
    }
    // Preserve the complete assignment snapshot for later source checks.
    // Only the still-unserved learners receive a new dated commitment.
    return [...new Set(pairings.flatMap((row) => row.tutees.map((item) => item.tuteeId)))]
      .filter((id) => !completed.has(id));
  };
}

export function fail(
  message: string,
  code: "CONFLICT" | "FORBIDDEN" | "BAD_REQUEST" | "NOT_FOUND" = "BAD_REQUEST",
): never {
  throw new TRPCError({ code, message });
}


/** Shared by the transport completion fence, deadline worker and attendance bridge. */
export async function lockSessionPlanning(tx: TransactionDb) {
  await lockPlannedRoomSchedule(tx);
  await lockEntity(tx, "session-planning");
}


/** Public planning prerequisites: period → username namespace → active planning Users. */
export async function lockPlanningPrerequisites(
  tx: TransactionDb,
  actorIds: readonly string[] = [],
) {
  await lockEntity(tx, "program:period");
  await lockUsernameNamespace(tx);
  await lockActivePlanningUsers(tx, actorIds);
}


/** Public planning writes follow period → username namespace → active planning Users →
 * optional policy fences (sorted asc) → room → session-planning, matching canonical lock
 * order before any planned-room-schedule / session-planning advisory lock
 * (eliminating AB-BA deadlocks with User row locks and policy publication). */
export async function lockPlanningEntry(
  tx: TransactionDb,
  actorIds: readonly string[] = [],
  options?: { policies?: readonly PolicySlug[] },
) {
  await lockPlanningPrerequisites(tx, actorIds);
  if (options?.policies?.length) {
    for (const slug of [...new Set(options.policies)].sort()) {
      await lockPolicy(tx, slug);
    }
  }
  await lockSessionPlanning(tx);
}


export async function actorAccount(tx: TransactionDb, actor: Actor, _readOnly = false) {
  // Actor User row lock is acquired before lockSessionPlanning via lockPlanningEntry
  // (or caller-owned pre-locks for sessionAttendanceContext).
  const account = await tx.user.findUnique({ where: { id: actor.id } });
  if (
    !account ||
    account.role === "VIEWER" ||
    account.suspendedAt ||
    account.mergedIntoId ||
    account.recoveryVoidedAt
  )
    fail("This account cannot change sessions.", "FORBIDDEN");
  await requireSchoolParticipation(tx, actor.id);
  return account;
}


export async function requireTutor(
  tx: TransactionDb,
  actor: Actor,
  tutorId: string,
  planId?: string,
  readOnly = false,
) {
  tutorId = planId ? await executionPlanTutorId(tx, planId, tutorId) : await executionParticipantId(tx, "TUTOR", tutorId);
  const account = await actorAccount(tx, actor, readOnly);
  const tutor = await tx.tutor.findUnique({ where: { id: tutorId } });
  if (
    account.tutorId !== tutorId ||
    account.tutorAccessRevoked ||
    tutor?.status !== "ACTIVE"
  )
    fail("Only this active tutor can file the formal request.", "FORBIDDEN");
  await requireParticipantSourceParticipation(tx, "TUTOR", tutorId);
  await requirePolicy(tx, actor.id, "tutor-policy");
}


export async function studentOwner(
  tx: TransactionDb,
  tuteeId: string,
  options?: { checkPolicy?: boolean; policyMessage?: string },
) {
  tuteeId = await executionParticipantId(tx, "TUTEE", tuteeId);
  const ownership = await tx.studentProfileOwnership.findUnique({
    where: { tuteeId },
  });
  const account = ownership
    ? await tx.user.findUnique({ where: { id: ownership.userId } })
    : await tx.user.findFirst({ where: { studentId: tuteeId } });
  const profile = await tx.tutee.findUnique({
    where: { id: tuteeId },
    select: { status: true },
  });
  if (
    !account?.email ||
    account.role === "VIEWER" ||
    !account.tuteeMember ||
    account.suspendedAt ||
    account.mergedIntoId ||
    account.recoveryVoidedAt ||
    profile?.status !== "ACTIVE"
  )
    fail(
      "A participant needs an active linked account and mailbox before formal scheduling.",
    );
  await requireParticipantSourceParticipation(tx, "TUTEE", tuteeId);
  await requireSchoolParticipation(tx, account.id);
  if (options?.checkPolicy !== false) {
    await requirePolicy(tx, account.id, "tutee-policy", {
      message: options?.policyMessage,
    });
  }
  return account;
}


export async function precheckPlanningReceipt(
  tx: TransactionDb,
  actorId: string,
  clientKey: string,
  input: unknown,
) {
  const previous = await tx.sessionPlanningReceipt.findUnique({
    where: { actorId_clientKey: { actorId, clientKey } },
    select: { payloadHash: true },
  });
  if (!previous) return false;
  if (previous.payloadHash !== fingerprint(input))
    fail(
      "This request key was already used with different choices.",
      "CONFLICT",
    );
  return true;
}


export async function receipt<T extends { id: string }>(
  tx: TransactionDb,
  actor: Actor,
  clientKey: string,
  input: unknown,
  work: () => Promise<T>,
): Promise<T> {
  const hash = fingerprint(input);
  const previous = await tx.sessionPlanningReceipt.findUnique({
    where: { actorId_clientKey: { actorId: actor.id, clientKey } },
  });
  if (previous) {
    if (previous.payloadHash !== hash)
      fail(
        "This request key was already used with different choices.",
        "CONFLICT",
      );
    return previous.result as T;
  }
  const result = await work();
  await tx.sessionPlanningReceipt.create({
    data: { actorId: actor.id, clientKey, payloadHash: hash, result },
  });
  return result;
}


export async function audit(
  tx: TransactionDb,
  id: string,
  action: string,
  system = false,
) {
  await recordDomainAudit(tx, {
    operation: `sessionPlanning.${action}`,
    entity: "SessionPlanningRequest",
    entityId: id,
    action: `Session planning: ${action}`,
    system,
  });
}


export const extraPairingInclude = {
  group: { select: { primaryPairingId: true } },
  term: true,
  tutees: {
    where: { tutee: { status: { not: "INACTIVE" } } },
    include: { tutee: { select: { id: true, englishName: true } } },
    orderBy: { tuteeId: "asc" as const },
  },
} satisfies Prisma.PairingInclude;


// Preview and submission must use the same audience as the tutor's action.
// A fully paused source has only an exception roster, including for older
// callers that omit pausedOnly. A mixed source always defaults to scheduled.
export function proposalRoster(cohort: Cohort & { plan: Plan }, pausedOnly = false) {
  const paused = pausedOnly || cohort.status === "CANCELLED";
  return cohort.plan.participants
    .filter(
      (row) =>
        row.cohortId === cohort.id &&
        (paused ? row.tutoringPauseSuppressed : row.status === "SCHEDULED"),
    )
    // Keep the captured audience stable for split children and audit writes.
    .map((row) => row.tuteeId)
    .sort();
}


export async function operationalStudentSources(tx: TransactionDb, plan: Pick<Plan, "participants">, currentIds: readonly string[]) {
  const mappings = await tx.sessionParticipantExecution.findMany({ where: { participantId: { in: plan.participants.map((row) => row.id) } } });
  return plan.participants.filter((row) => currentIds.includes(mappings.find((mapping) => mapping.participantId === row.id)?.tuteeId ?? row.tuteeId)).map((row) => row.tuteeId);
}
