import { accountHistoryIds } from "../account-history";
import { createHash, randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import type { Prisma } from "../../../generated/prisma";
import {
  assignmentRoster,
  compareOwnedOfferResponses,
  DEFAULT_EXTRA_START_MIN,
  eligibleExtraPairingDefaultDate,
  EXTRA_SOURCE_GENERATION_PREFIX,
  EXTRA_SOURCE_PLAN_KIND,
  extraSessionWindowStatus,
  isExtraSourcePlan,
  isPendingResponseDueTimeout,
  plannedWindow,
  isOddSessionTime,
  SESSION_REFRESH_BOUNDARY_ERROR,
  PARTICIPANT_TUTEE_POLICY_REQUIRED_ERROR,
  planningWeeks,
  addPlanningDays,
  responseDeadline,
  oneNegotiationAction,
  resolvePlanningCalendarDay,
  selectOwnedSuggestionTutee,
  type AttendanceSubmissionWarning,
  type PlanningTime,
} from "~/lib/session-planning";
import { termDateKey } from "~/lib/period-end-date";
export { assignmentRoster } from "~/lib/session-planning";
export type { AttendanceSubmissionWarning } from "~/lib/session-planning";
import {
  participantKeys,
  participantsOverlap,
  createParticipantOverlapChecker,
} from "./participants";
import { notificationTuteeRecipients } from "./notification-recipients";
import { insertSessionNotices } from "./notice-inserts";
import { sessionNoticePriority } from "./notice-priority";
import { readContinuationPairingIds } from "./publication-continuations";
import { lockActivePlanningUsers, lockPlanningSources } from "./source-locks";
import { readOverlappingCohorts, readOverlappingHolds } from "./conflict-reads";
import {
  baselineCalendarWeekday,
  evaluateOrdinaryCohorts,
  timetableWeekdayMatchesPlan,
} from "./room-occupancy";
import {
  effectiveOfferCutoffAt,
  isPendingOfferHoldLive,
  readSessionRefreshSchedules,
  readSessionRequestSources,
  sessionExceedsRefresh,
  sessionRefreshSuppressed,
  type SessionRefreshSchedule,
} from "./refresh-boundary";
export {
  readSessionRefreshSchedules,
  sessionRefreshSuppressed,
} from "./refresh-boundary";
import {
  readPublicationValidationSnapshot,
  type PublicationValidationSnapshot,
} from "./publication-validation";
import {
  capturePublicationNotice,
  queuePublicationNotices,
  type PublicationNotice,
} from "./publication-notices";
import { sessionNoticeContext } from "~/server/session-planning-notice-copy";
import { pairingEntries } from "~/lib/pairing-groups";
import {
  createProgramDateTimeParser,
  programDateKey,
  storedCalendarDateKey,
} from "~/lib/program-time";
import { createSchoolCalendarSnapshot } from "~/lib/school-calendar";
import {
  isRegularTutoringPaused,
  tutoringPauseSemanticRanges,
  type TutoringPauseRange,
} from "~/lib/tutoring-policy";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import { lockPlannedRoomSchedule } from "~/server/room-bookings";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { ownedStudentIds } from "~/server/student-ownership";
import { requireParticipantSourceParticipation } from "~/server/participant-source-restrictions";
import { requireSchoolParticipation } from "~/server/school-departure";
import { getProgramTimeZone } from "~/server/program/time-zone-reader";
import {
  getProgramAgendaSettings,
  getProgramTimingSettings,
} from "~/server/program/timing-settings-reader";
import {
  DEFAULT_PROGRAM_TIMING_SETTINGS,
  HOUR_MS,
  PROGRAM_TIMING_BOUNDS,
  sessionResponseWindowMs,
} from "~/lib/program-timing";
import {
  areAllCohortTuteesExcused,
  filterPlanSubjectsForTutees,
  type PlanAssignmentSubjectSource,
  type PlanContinuationMemberSource,
  type TuteeExcuseStatus,
} from "~/lib/tutee-excuse";
import { readRegularTutoringPausedAt } from "~/server/program/calendar-policy-history";
import { recordDomainAudit } from "~/server/audit/evidence";
import {
  findAccountPolicy,
  lockPolicy,
  requirePolicy,
} from "~/server/policy-acceptance";
import type { PolicySlug } from "~/lib/policy-evidence";
import { DEFAULT_TIME_ZONE } from "~/i18n/config";
import {
  SCHEDULING_MAINTENANCE_VERSION,
  readSchedulingMaintenance,
  acknowledgeSchedulingPublication,
  prepareSchedulingInvalidationBatch,
  completeSchedulingInvalidation,
  retrySchedulingInvalidation,
  finishSchedulingInvalidationBatch,
  inSchedulingMaintenanceTransaction,
} from "./maintenance";
import { executionParticipantId, executionPairingId, executionPlanTutorId, executionResponseActor, executionResponseOwnerIds, executionAssignments, executionSourceIdsBatch, pairingEvidenceIds, supersededPairingIds, transferredPlanIsCurrent } from "~/server/participant-execution";

const planInclude = {
  assignments: true,
  continuationMembers: true,
  participants: { include: { tutee: true } },
  tutor: { include: { user: true } },
  term: true,
} satisfies Prisma.SessionPlanInclude;
type RawPlan = Prisma.SessionPlanGetPayload<{ include: typeof planInclude }>;
type Plan = Omit<RawPlan, "tutor"> & {
  tutor: Omit<RawPlan["tutor"], "user"> & {
    user: Omit<NonNullable<RawPlan["tutor"]["user"]>, "passwordHash"> | null;
  };
};
type RecipientPlan = Pick<Plan, "tutorId"> & {
  id?: string;
  tutor: { user: Plan["tutor"]["user"] };
};
type NoticePlan = RecipientPlan &
  Pick<Plan, "timeZone"> & {
    assignments: readonly PlanAssignmentSubjectSource[];
    continuationMembers?: readonly PlanContinuationMemberSource[];
    participants: readonly { cohortId: string | null; tuteeId: string }[];
  };
type ValidationPlan = Pick<
  Plan,
  "id" | "tutorId" | "termId" | "originalDate" | "timeZone" | "term"
> & { assignments: readonly { pairingId: string }[] };
const sourcePairingInclude = {
  tutees: {
    where: { tutee: { status: { not: "INACTIVE" } } },
    select: { tuteeId: true },
  },
} satisfies Prisma.PairingInclude;
const requestInclude = {
  offers: { include: { responses: true } },
  plan: { include: planInclude },
} satisfies Prisma.SessionPlanningRequestInclude;
type RawRequest = Prisma.SessionPlanningRequestGetPayload<{
  include: typeof requestInclude;
}>;
type Request = Omit<RawRequest, "plan"> & { plan: Plan };
type Cohort = Prisma.SessionPlanCohortGetPayload<Record<string, never>>;
type PlanningComputation = {
  calendar: ReturnType<typeof createSchoolCalendarSnapshot>;
  parseDateTime: ReturnType<typeof createProgramDateTimeParser>;
  tutoringPauses?: readonly TutoringPauseRange[];
  refreshSchedules?: ReadonlyMap<string, SessionRefreshSchedule>;
};
type Actor = { id: string; tutorId?: string | null };
type Versioned = { expectedVersion: number; clientKey: string };
type Proposed = PlanningTime & {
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
const ids = (value: Prisma.JsonValue): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
const fingerprint = (value: unknown) =>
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

const INVALIDATED_SCHEDULE_FINGERPRINT = "invalidated";

function regularPublicationRevision(generationKey: string, baseKey: string) {
  if (generationKey === baseKey) return 0;
  if (!generationKey.startsWith(`${baseKey}:r`)) return null;
  const suffix = generationKey.slice(baseKey.length + 2);
  return /^[1-9]\d*$/.test(suffix) ? Number(suffix) : null;
}

// Generation keys change with the roster and group. Attendance belongs to
// the original pairing/date, including when a split learner met separately.
// Read once per publication pass under the planning lock.
async function readRecordedOccurrences(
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

function continuationPublication(
  plan: Pick<Plan, "generationKey" | "originalDate">,
) {
  const marker = `:${plan.originalDate}:continuation`;
  const index = plan.generationKey.lastIndexOf(marker);
  if (index < 0) return null;
  const suffix = plan.generationKey.slice(index + marker.length);
  if (suffix && !/^:\d+$/.test(suffix)) return null;
  return {
    sourceDate: plan.generationKey.slice(0, index + marker.length),
    revision: suffix ? Number(suffix.slice(1)) : 0,
  };
}

function latestContinuationPublications<
  T extends Pick<Plan, "generationKey" | "originalDate">,
>(plans: T[]) {
  const latest = new Map<string, T>();
  for (const plan of plans) {
    const identity = continuationPublication(plan);
    if (!identity) continue;
    const previous = latest.get(identity.sourceDate);
    if (
      !previous ||
      continuationPublication(previous)!.revision < identity.revision
    )
      latest.set(identity.sourceDate, plan);
  }
  return latest;
}
function fail(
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
async function lockPlanningPrerequisites(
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

async function actorAccount(tx: TransactionDb, actor: Actor, _readOnly = false) {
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

async function requireTutor(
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

async function studentOwner(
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

async function precheckPlanningReceipt(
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

async function receipt<T extends { id: string }>(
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

async function audit(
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

async function findCohort(tx: TransactionDb, id: string) {
  return tx.sessionPlanCohort.findUnique({
    where: { id },
    include: { plan: { include: planInclude } },
  });
}

async function loadCohort(tx: TransactionDb, id: string) {
  const cohort = await findCohort(tx, id);
  if (!cohort) fail("This dated session no longer exists.", "NOT_FOUND");
  return cohort;
}

async function loadOwnedTutorCohort(
  tx: TransactionDb,
  actor: Actor,
  cohortId: string,
  readOnly = false,
) {
  await actorAccount(tx, actor, readOnly);
  const cohort = await findCohort(tx, cohortId);
  if (!cohort)
    fail("Only this active tutor can file the formal request.", "FORBIDDEN");
  await requireTutor(tx, actor, cohort.plan.tutorId, cohort.plan.id, readOnly);
  return cohort;
}

const extraPairingInclude = {
  group: { select: { primaryPairingId: true } },
  term: true,
  tutees: {
    where: { tutee: { status: { not: "INACTIVE" } } },
    include: { tutee: { select: { id: true, englishName: true } } },
    orderBy: { tuteeId: "asc" as const },
  },
} satisfies Prisma.PairingInclude;

async function loadOwnedTutorExtraPairing(
  tx: TransactionDb,
  actor: Actor,
  pairingId: string,
  expectedTuteeIds?: readonly string[],
  readOnly = false,
) {
  await actorAccount(tx, actor, readOnly);
  const target = await tx.pairing.findUnique({
    where: { id: pairingId },
    select: {
      id: true,
      tutorId: true,
      termId: true,
      term: { select: { active: true } },
    },
  });
  if (!target?.term.active)
    fail("Only this active tutor can file the formal request.", "FORBIDDEN");
  const targetSuperseded =
    typeof tx.pairingExecutionSuccessor?.findMany === "function"
      ? await supersededPairingIds(tx, [target.id])
      : [];
  if (targetSuperseded.includes(target.id))
    fail("Only this active tutor can file the formal request.", "FORBIDDEN");
  await requireTutor(tx, actor, target.tutorId, undefined, readOnly);
  const readActiveTutorPairings = async () => {
    const raw = await tx.pairing.findMany({
      where: {
        tutorId: target.tutorId,
        termId: target.termId,
        term: { active: true },
        tutor: { status: "ACTIVE" },
      },
      include: extraPairingInclude,
      orderBy: { id: "asc" },
    });
    const superseded =
      raw.length && typeof tx.pairingExecutionSuccessor?.findMany === "function"
        ? new Set(
            await supersededPairingIds(
              tx,
              raw.map((row) => row.id),
            ),
          )
        : new Set<string>();
    return raw.filter((row) => !superseded.has(row.id));
  };
  let rows = await readActiveTutorPairings();
  if (!readOnly) {
    const candidateIds = rows.map((row) => row.id);
    const candidateTuteeIds = [
      ...new Set(
        rows.flatMap((row) => row.tutees.map((member) => member.tuteeId)),
      ),
    ];
    await lockPlanningSources(
      tx,
      [
        {
          tutorId: target.tutorId,
          tuteeIds: candidateTuteeIds,
          pairingIds: candidateIds,
        },
      ],
      { skipUserLock: true },
    );
    rows = await readActiveTutorPairings();
  }
  const entry = pairingEntries(rows).find((item) =>
    item.pairings.some((row) => row.id === pairingId),
  );
  if (!entry)
    fail("Only this active tutor can file the formal request.", "FORBIDDEN");
  if (entry.groupStatus === "needsRepair")
    fail(
      "This combined group needs repair before scheduling an extra session.",
      "CONFLICT",
    );
  const tuteeById = new Map<string, { id: string; name: string }>();
  for (const row of entry.pairings) {
    for (const member of row.tutees) {
      if (!tuteeById.has(member.tuteeId)) {
        tuteeById.set(member.tuteeId, {
          id: member.tuteeId,
          name: member.tutee.englishName,
        });
      }
    }
  }
  const roster = [...tuteeById.keys()].sort();
  if (!roster.length)
    fail("Select a current learner in this pairing.", "CONFLICT");
  if (expectedTuteeIds) {
    const normalizedExpected = [...new Set(expectedTuteeIds)].sort();
    if (
      normalizedExpected.length !== roster.length ||
      normalizedExpected.some((id, index) => id !== roster[index])
    ) {
      fail("The assignment or roster changed. Reload the session.", "CONFLICT");
    }
  }
  return {
    entry,
    primary: entry.primary,
    roster,
    tutees: roster.map((id) => tuteeById.get(id)!),
  };
}

async function loadOwnedSuggestionCohort(
  tx: TransactionDb,
  actor: Actor,
  cohortId: string,
  options: {
    tuteeId?: string;
    readOnly?: boolean;
  } = {},
) {
  await actorAccount(tx, actor, options.readOnly ?? false);
  const cohort = await findCohort(tx, cohortId);
  if (!cohort)
    fail("Only this session's tutee can suggest a change.", "FORBIDDEN");
  const owned = await operationalStudentSources(
    tx,
    cohort.plan,
    await ownedStudentIds(tx, actor.id),
  );
  const scheduledOwned = cohort.plan.participants
    .filter(
      (row) =>
        row.cohortId === cohort.id &&
        row.status === "SCHEDULED" &&
        owned.includes(row.tuteeId),
    )
    .map((row) => row.tuteeId)
    .sort();
  const pausedOwned = cohort.plan.participants
    .filter(
      (row) =>
        row.cohortId === cohort.id &&
        row.tutoringPauseSuppressed &&
        owned.includes(row.tuteeId),
    )
    .map((row) => row.tuteeId)
    .sort();
  const anyOwned = [...new Set([...scheduledOwned, ...pausedOwned])].sort();
  if (!anyOwned.length)
    fail("Only this session's tutee can suggest a change.", "FORBIDDEN");
  let requestedCandidateIds: string[] | undefined;
  if (options.tuteeId !== undefined) {
    const requestedSources = options.tuteeId
      ? await operationalStudentSources(tx, cohort.plan, [options.tuteeId])
      : [];
    requestedCandidateIds = anyOwned.filter(
      (id) => id === options.tuteeId || requestedSources.includes(id),
    );
    if (!requestedCandidateIds.length)
      fail("Only this session's tutee can suggest a change.", "FORBIDDEN");
  }
  return { cohort, scheduledOwned, pausedOwned, requestedCandidateIds };
}

async function resolveOwnedSuggestionTutee(
  tx: TransactionDb,
  actor: Actor,
  ownedSuggestion: Awaited<ReturnType<typeof loadOwnedSuggestionCohort>>,
  pausedOnly = false,
) {
  const policyPaused =
    ownedSuggestion.pausedOwned.length > 0 &&
    isRegularTutoringPaused(
      ownedSuggestion.cohort.date,
      await pauseRanges(tx),
    );
  const tuteeId = selectOwnedSuggestionTutee({
    scheduledOwnedIds: ownedSuggestion.scheduledOwned,
    pausedOwnedIds: ownedSuggestion.pausedOwned,
    policyPaused,
    pausedOnly,
    requestedCandidateIds: ownedSuggestion.requestedCandidateIds,
  });
  if (!tuteeId)
    fail("The session changed. Reload before continuing.", "CONFLICT");
  const mappedParticipant = ownedSuggestion.cohort.plan.participants.find(
    (row) =>
      row.cohortId === ownedSuggestion.cohort.id && row.tuteeId === tuteeId,
  );
  const participantExecution =
    mappedParticipant &&
    typeof tx.sessionParticipantExecution?.findUnique === "function"
      ? await tx.sessionParticipantExecution.findUnique({
          where: { participantId: mappedParticipant.id },
        })
      : null;
  const effectiveTuteeId = participantExecution?.tuteeId ?? tuteeId;
  if ((await studentOwner(tx, effectiveTuteeId)).id !== actor.id)
    fail("This profile's owner changed.", "FORBIDDEN");
  return tuteeId;
}

/** Optional reminders read published commitments through the same source and
 * ownership fences as scheduling. This never publishes, consents or records attendance. */
export async function readCurrentSessionReminderCohort(
  db: DomainDb,
  id: string,
  options?: {
    readOnly?: boolean;
    prelockedUsers?: boolean;
    skipIsolationUpgrade?: boolean;
  },
) {
  const readOnly = options?.readOnly === true;
  return inTransaction(
    db,
    async (tx) => {
      if (!options?.readOnly && !options?.prelockedUsers)
        await lockPlanningEntry(tx);
      const cohort = await tx.sessionPlanCohort.findUnique({
        where: { id },
        include: { plan: { include: planInclude } },
      });
      if (
        cohort?.status !== "SCHEDULED" ||
        cohort.sourceInvalidated ||
        cohort.refreshSuppressed ||
        sessionRefreshSuppressed(cohort, (await readSessionRefreshSchedules(tx)).get(cohort.plan.termId), new Date()) ||
        !(await sourceIsCurrent(tx, cohort.plan, false, undefined, readOnly))
      )
        return null;
      const calendarDay = resolvePlanningTimetableDay(cohort.date, await tx.schoolCalendarDay.findMany());
      const scheduled = cohort.plan.participants.filter((person) => person.cohortId === cohort.id && person.status === "SCHEDULED");
      if (isRegularTutoringPaused(cohort.date, await pauseRanges(tx))) {
        const retained = await retainedPauseParticipants(tx, cohort.plan, cohort);
        if (!scheduled.length || scheduled.some((person) => !retained.has(person.tuteeId))) return null;
      }
      if (!calendarDay.isSchoolDay) {
        const affirmative = await affirmativePauseParticipants(tx, cohort.plan, cohort);
        if (!scheduled.length || scheduled.some((person) => !affirmative.has(person.tuteeId))) return null;
      }
      // Delivery uses the reviewed executor while original assignment identifiers
      // continue to identify publication and legacy reminder receipts.
      const execution = await tx.sessionPlanExecution.findUnique({ where: { planId: cohort.planId } });
      const evidence = { tutorId: cohort.plan.tutorId, tuteeIds: cohort.plan.participants.map((row) => row.tuteeId) };
      if (!execution) return { ...cohort, evidence };
      const mappings = await tx.sessionParticipantExecution.findMany({ where: { participantId: { in: cohort.plan.participants.map((row) => row.id) } } });
      const studentIds = new Map(cohort.plan.participants.map((row) => [row.tuteeId, mappings.find((mapping) => mapping.participantId === row.id)?.tuteeId ?? row.tuteeId]));
      const [tutor, students] = await Promise.all([
        tx.tutor.findUniqueOrThrow({ where: { id: execution.tutorId }, include: { user: true } }),
        tx.tutee.findMany({ where: { id: { in: [...studentIds.values()] } } }),
      ]);
      return { ...cohort, evidence, plan: { ...cohort.plan, tutorId: tutor.id, tutor,
        participants: cohort.plan.participants.map((row) => ({ ...row, tuteeId: studentIds.get(row.tuteeId)!, tutee: students.find((student) => student.id === studentIds.get(row.tuteeId)) ?? row.tutee })),
        assignments: cohort.plan.assignments.map((row) => ({ ...row, tuteeIds: ids(row.tuteeIds).map((id) => studentIds.get(id) ?? id) })),
        continuationMembers: cohort.plan.continuationMembers.map((row) => ({ ...row, tuteeId: studentIds.get(row.tuteeId) ?? row.tuteeId })),
      } };
    },
    readOnly && !options?.skipIsolationUpgrade
      ? { isolationLevel: "RepeatableRead" }
      : undefined,
  );
}

/** One source snapshot per invalidation pass, read only after every source fence.
 * Planning, period and source locks remain held until the caller commits; cohort
 * state is deliberately not reused here. Isolated mutation checks stay fresh.
 */
async function loadSourceEvidence(tx: TransactionDb, plans: Plan[]) {
  await lockPlanningSources(
    tx,
    plans.map((plan) => ({
      tutorId: plan.tutorId,
      tuteeIds: plan.participants.map((person) => person.tuteeId),
      pairingIds: plan.assignments.map((row) => row.pairingId),
    })),
    { skipUserLock: true },
  );
  const freshPlans: Plan[] = [];
  for (let offset = 0; offset < plans.length; offset += 500) {
    freshPlans.push(
      ...(await tx.sessionPlan.findMany({
        where: {
          id: { in: plans.slice(offset, offset + 500).map((plan) => plan.id) },
        },
        include: planInclude,
      })),
    );
  }
  const pairingIds = [
    ...new Set(
      freshPlans.flatMap((plan) =>
        plan.assignments.map((row) => row.pairingId),
      ),
    ),
  ];
  const accountIds = [
    ...new Set(
      freshPlans.flatMap((plan) =>
        plan.tutor.user ? [plan.tutor.user.id] : [],
      ),
    ),
  ];
  const departed = new Set<string>();
  for (let offset = 0; offset < accountIds.length; offset += 500) {
    for (const row of await tx.schoolDeparture.findMany({
      where: { userId: { in: accountIds.slice(offset, offset + 500) } },
      select: { userId: true, reason: true },
    }))
      if (row.reason) departed.add(row.userId);
  }
  const pairings: Prisma.PairingGetPayload<{
    include: typeof sourcePairingInclude;
  }>[] = [];
  const continuations: {
    targetPairingId: string | null;
    tuteeId: string;
    assignedAt: Date | null;
  }[] = [];
  const oldest = freshPlans.length
    ? new Date(
        freshPlans.reduce(
          (minimum, plan) => Math.min(minimum, plan.createdAt.getTime()),
          Infinity,
        ),
      )
    : null;
  for (let offset = 0; offset < pairingIds.length; offset += 500) {
    const batch = pairingIds.slice(offset, offset + 500);
    pairings.push(
      ...(await tx.pairing.findMany({
        where: { id: { in: batch } },
        include: sourcePairingInclude,
        orderBy: { id: "asc" },
      })),
    );
    if (oldest)
      continuations.push(
        ...(await tx.studentContinuationAssignment.findMany({
          where: {
            targetPairingId: { in: batch },
            status: "ASSIGNED",
            assignedAt: { gt: oldest },
          },
          select: { targetPairingId: true, tuteeId: true, assignedAt: true },
        })),
      );
  }
  const groupIds = [
    ...new Set(
      pairings.flatMap((row) => (row.groupId ? [row.groupId] : [])),
    ),
  ];
  const groupMembers = new Map<string, Set<string>>();
  if (groupIds.length) {
    const superseded = await supersededPairingIds(tx);
    for (let offset = 0; offset < groupIds.length; offset += 500) {
      const members = await tx.pairing.findMany({
        where: {
          id: { notIn: superseded },
          groupId: { in: groupIds.slice(offset, offset + 500) },
        },
        select: { id: true, groupId: true },
      });
      for (const member of members) {
        if (!member.groupId) continue;
        let set = groupMembers.get(member.groupId);
        if (!set) {
          set = new Set();
          groupMembers.set(member.groupId, set);
        }
        set.add(member.id);
      }
    }
  }
  return {
    plans: new Map(freshPlans.map((plan) => [plan.id, plan])),
    executions: new Map((await tx.sessionPlanExecution.findMany({ where: { planId: { in: freshPlans.map((plan) => plan.id) } } })).map((row) => [row.planId, row])),
    departed,
    pairings,
    groupMembers,
    continuations,
  };
}
type SourceEvidence = Awaited<ReturnType<typeof loadSourceEvidence>>;

/** Compare assignment evidence, not mutable personal names or inbox addresses. */
async function sourceIsCurrent(
  tx: TransactionDb,
  plan: Plan,
  allowEndedTerm = false,
  evidence?: SourceEvidence,
  readOnly = false,
) {
  if (evidence) {
    const fresh = evidence.plans.get(plan.id);
    if (!fresh) return false;
    plan = fresh;
  }
  // A reviewed execution successor has its own exact roster/ownership check.
  // Batch absence is authoritative within this fenced snapshot: no per-plan query.
  const transferred = await transferredPlanIsCurrent(tx, plan, allowEndedTerm, undefined, evidence ? evidence.executions.get(plan.id) ?? null : undefined, readOnly);
  if (transferred !== null) return transferred;
  if (!evidence && !readOnly) {
    const tuteeIds = plan.participants.map((person) => person.tuteeId).sort();
    const pairingIds = plan.assignments.map((row) => row.pairingId).sort();
    // Active planning participants' User rows are locked before lockSessionPlanning
    // via lockPlanningEntry / lockActivePlanningUsers.
    await tx.$queryRaw`SELECT id FROM "Tutor" WHERE id=${plan.tutorId} FOR SHARE`;
    await tx.$queryRaw`SELECT id FROM "Tutee" WHERE id=ANY(${tuteeIds}::text[]) ORDER BY id FOR SHARE`;
    // Parent UPDATE locks also fence insertion of new roster joins through their FK;
    // join-row SHARE locks fence removals. Re-read after waiting for either writer.
    await tx.$queryRaw`SELECT id FROM "Pairing" WHERE id=ANY(${pairingIds}::text[]) ORDER BY id FOR UPDATE`;
    await tx.$queryRaw`SELECT "pairingId","tuteeId" FROM "PairingTutee" WHERE "pairingId"=ANY(${pairingIds}::text[]) ORDER BY "pairingId","tuteeId" FOR SHARE`;
    plan = await tx.sessionPlan.findUniqueOrThrow({
      where: { id: plan.id },
      include: planInclude,
    });
  }
  if (
    (!plan.term.active && !allowEndedTerm) ||
    plan.tutor.status !== "ACTIVE" ||
    !plan.tutor.user ||
    plan.tutor.user.role === "VIEWER" ||
    plan.tutor.user.suspendedAt ||
    plan.tutor.user.tutorAccessRevoked ||
    plan.tutor.user.mergedIntoId ||
    plan.tutor.user.recoveryVoidedAt
  )
    return false;
  if (
    evidence
      ? evidence.departed.has(plan.tutor.user.id)
      : Boolean(
          (
            await tx.schoolDeparture.findUnique({
              where: { userId: plan.tutor.user.id },
            })
          )?.reason,
        )
  )
    return false;
  // Ended, published lessons retain their captured roster instead of using today's enrollment.
  if (!plan.term.active && allowEndedTerm) return true;
  return assignmentSourceMatches(tx, plan, undefined, evidence, allowEndedTerm, readOnly);
}

/**
 * Check whether a single SessionPlan's source pairing/tutor/roster is still current.
 * When `readOnly` is true, performs zero row locks (safe inside RepeatableRead reads
 * and after `tutee:*` locks under a `session-planning` fence).
 */
export async function isSessionPlanSourceCurrent(
  tx: TransactionDb,
  planId: string,
  options?: { allowEndedTerm?: boolean; readOnly?: boolean },
): Promise<boolean> {
  if (typeof tx.sessionPlan?.findUnique !== "function") return true;
  const plan = await tx.sessionPlan.findUnique({
    where: { id: planId },
    include: planInclude,
  });
  if (!plan) return false;
  return sourceIsCurrent(
    tx,
    plan,
    options?.allowEndedTerm ?? false,
    undefined,
    options?.readOnly ?? false,
  );
}

/**
 * Filter a batch of SessionPlan IDs to those whose source pairing/tutor/roster
 * is still current. When `readOnly` is true, performs zero row locks.
 */
export async function filterCurrentSessionPlanIds(
  tx: TransactionDb,
  planIds: readonly string[],
  options?: { allowEndedTerm?: boolean; readOnly?: boolean },
): Promise<Set<string>> {
  const uniqueIds = [...new Set(planIds)];
  if (uniqueIds.length === 0) return new Set();
  if (typeof tx.sessionPlan?.findMany !== "function") {
    return new Set(uniqueIds);
  }
  const allowEndedTerm = options?.allowEndedTerm ?? false;
  const readOnly = options?.readOnly ?? false;
  const plans: Plan[] = [];
  for (let offset = 0; offset < uniqueIds.length; offset += 500) {
    plans.push(
      ...(await tx.sessionPlan.findMany({
        where: { id: { in: uniqueIds.slice(offset, offset + 500) } },
        include: planInclude,
      })),
    );
  }
  const current = new Set<string>();
  const evidence = readOnly ? undefined : await loadSourceEvidence(tx, plans);
  for (const plan of plans) {
    if (await sourceIsCurrent(tx, plan, allowEndedTerm, evidence, readOnly)) {
      current.add(plan.id);
    }
  }
  return current;
}

/** Dynamically bridge to tutee-excuse lifecycle reconciliation without introducing
 * a top-level circular import cycle between session-planning/index and tutee-excuse. */
async function reconcileCohortExcuses(
  tx: TransactionDb,
  params: {
    cohortId: string;
    tuteeIds?: readonly string[];
    includeRejected?: boolean;
    preserveExcuseCardsForTuteeIds?: readonly string[];
    reason: string;
    now: Date;
    notifiedRemovalReviewTuteeIds?: Set<string>;
  },
) {
  if (typeof tx.sessionTuteeExcuse?.findMany !== "function") return;
  const { reconcileCohortExcusesOnLifecycleChange } = await import(
    "./tutee-excuse"
  );
  await reconcileCohortExcusesOnLifecycleChange(tx, params);
}

/** Consent deltas preserve a publication; an unrelated roster edit starts a new
 * publication revision. Account availability does not itself mint revisions. */
async function assignmentSourceMatches(
  tx: TransactionDb,
  plan: Plan,
  addition?: { pairingId: string; tuteeId: string },
  evidence?: SourceEvidence,
  allowEndedTerm = false,
  readOnly = false,
) {
  const transferred = await transferredPlanIsCurrent(tx, plan, allowEndedTerm, addition, evidence ? evidence.executions.get(plan.id) ?? null : undefined, readOnly);
  if (transferred !== null) return transferred;
  const pairingIds = plan.assignments.map((row) => row.pairingId);
  const rows = evidence
    ? evidence.pairings.filter((row) => pairingIds.includes(row.id))
    : await tx.pairing.findMany({
        where: { id: { in: plan.assignments.map((row) => row.pairingId) } },
        include: sourcePairingInclude,
        orderBy: { id: "asc" },
      });
  if (rows.length !== plan.assignments.length) return false;
  // Live recurring plans and pairing-backed extra anchors must match their
  // current teaching unit: combining an individual pairing, splitting a group,
  // or changing group membership retires future plans/pending requests for the
  // superseded shape while leaving ended/agreed extra sessions intact.
  if (!allowEndedTerm && (plan.kind === "REGULAR" || isExtraSourcePlan(plan))) {
    if (rows.length === 1) {
      if (rows[0]!.groupId !== null) return false;
    } else if (rows.length > 1) {
      const groupId = rows[0]!.groupId;
      if (!groupId || !rows.every((row) => row.groupId === groupId)) return false;
      const liveMembers = evidence
        ? evidence.groupMembers.get(groupId)
        : new Set(
            (
              await tx.pairing.findMany({
                where: {
                  id: { notIn: await supersededPairingIds(tx) },
                  groupId,
                },
                select: { id: true },
              })
            ).map((member) => member.id),
          );
      if (
        liveMembers?.size !== rows.length ||
        !rows.every((row) => liveMembers.has(row.id))
      )
        return false;
    }
  }
  const laterContinuations = evidence
    ? evidence.continuations.filter(
        (row) =>
          row.targetPairingId !== null &&
          pairingIds.includes(row.targetPairingId) &&
          row.assignedAt !== null &&
          row.assignedAt > plan.createdAt,
      )
    : await tx.studentContinuationAssignment.findMany({
        where: {
          targetPairingId: { in: pairingIds },
          status: "ASSIGNED",
          assignedAt: { gt: plan.createdAt },
        },
        select: { targetPairingId: true, tuteeId: true },
      });
  return rows.every((row) => {
    const before = plan.assignments.find(
      (item) => item.pairingId === row.id,
    )!;
    const expected = expectedAssignmentRoster({
      pairingId: row.id,
      originalTuteeIds: ids(before.tuteeIds),
      continuationMembers: plan.continuationMembers,
      laterContinuations,
      addition,
    });
    return (
      row.tutorId === plan.tutorId &&
      row.termId === plan.termId &&
      row.subject === before.subject &&
      JSON.stringify(row.tutees.map((item) => item.tuteeId).sort()) ===
        JSON.stringify(expected)
    );
  });
}

async function ensureWritable(
  tx: TransactionDb,
  cohort: Awaited<ReturnType<typeof loadCohort>>,
  version: number,
  now: Date,
  readOnly = false,
  allowExtraAnchor = false,
) {
  if (cohort.version !== version)
    fail("The session changed. Reload before continuing.", "CONFLICT");
  if (cohort.refreshSuppressed || sessionRefreshSuppressed(cohort,
    (await readSessionRefreshSchedules(tx)).get(cohort.plan.termId), now))
    fail(SESSION_REFRESH_BOUNDARY_ERROR, "CONFLICT");
  const pausedSource = cohort.plan.participants.some((person) =>
    person.cohortId === cohort.id && person.tutoringPauseSuppressed) &&
    isRegularTutoringPaused(cohort.date, await pauseRanges(tx));
  const extraAnchorSource =
    allowExtraAnchor &&
    isExtraSourcePlan(cohort.plan) &&
    !cohort.sourceInvalidated;
  if (
    cohort.status === "RECORDED" ||
    (cohort.status !== "SCHEDULED" && !pausedSource && !extraAnchorSource) ||
    cohort.startsAt <= now
  )
    fail(
      "This session has started or is no longer available for scheduling.",
      "CONFLICT",
    );
  if (!(await sourceIsCurrent(tx, cohort.plan, false, undefined, readOnly)))
    fail("The assignment or roster changed. Reload the session.", "CONFLICT");
}

async function recipients(
  tx: TransactionDb,
  plan: RecipientPlan,
  participantIds: string[],
  strict = true,
  options?: { checkPolicy?: boolean; policyMessage?: string },
) {
  const executorId = plan.id ? await executionPlanTutorId(tx, plan.id, plan.tutorId) : await executionParticipantId(tx, "TUTOR", plan.tutorId);
  const tutor = executorId === plan.tutorId ? plan.tutor.user : (await tx.tutor.findUnique({ where: { id: executorId }, include: { user: true } }))?.user;
  if (!tutor?.email && strict)
    fail("The tutor needs a linked account and mailbox.");
  const result: {
    actorKey: string;
    user: NonNullable<typeof tutor>;
  }[] = tutor?.email
    ? [
        {
          actorKey: `tutor:${plan.tutorId}`,
          user: tutor,
        },
      ]
    : [];
  if (!strict) {
    const canonical = new Map(await Promise.all(participantIds.map(async (sourceId) => [sourceId, await executionParticipantId(tx, "TUTEE", sourceId)] as const)));
    const owners = await notificationTuteeRecipients(tx, [...canonical.values()]);
    for (const sourceId of participantIds) {
      const user = owners.find((row) => row.tuteeId === canonical.get(sourceId))?.user;
      if (user) result.push({ actorKey: `tutee:${sourceId}`, user });
    }
    return result;
  }
  for (const tuteeId of participantIds) {
    const user = await studentOwner(tx, tuteeId, options);
    result.push({
      actorKey: `tutee:${tuteeId}`,
      user,
    });
  }
  return result;
}

/**
 * Scope a `SessionNotice` `subjectLabel` to the recipient:
 * - Tutee recipients (`tutee:<id>`) receive strictly that tutee's own active
 *   (non-released) assignments in the `SessionPlan` (fail-closed, never sibling subjects).
 * - Tutor recipients receive the combined active (non-released) subjects across
 *   the affected cohort/request participants.
 */
export function resolveSessionNoticeSubjectLabel(
  plan: {
    assignments: readonly PlanAssignmentSubjectSource[];
    continuationMembers?: readonly PlanContinuationMemberSource[];
  },
  actorKey: string,
  affectedTuteeIds: readonly string[],
  asOf?: Date,
): string {
  const continuationMembers = plan.continuationMembers ?? [];
  const targetTuteeIds = actorKey.startsWith("tutee:")
    ? [actorKey.slice(6)]
    : affectedTuteeIds;
  return filterPlanSubjectsForTutees(
    plan.assignments,
    targetTuteeIds,
    continuationMembers,
    asOf,
  )
    .join(" / ")
    .slice(0, 200);
}

const RESPONSE_WINDOW_NOTICE_EVENTS = new Set([
  "proposed",
  "countered",
  "cancellation_proposed",
  "autoaccepted",
  "response_autoaccepted",
  "cancellation_response_autoaccepted",
]);

const AUTOACCEPTED_NOTICE_EVENTS = new Set([
  "autoaccepted",
  "response_autoaccepted",
  "cancellation_response_autoaccepted",
]);

function isValidResponseWindowHours(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= PROGRAM_TIMING_BOUNDS.sessionResponseWindowHours.min &&
    value <= PROGRAM_TIMING_BOUNDS.sessionResponseWindowHours.max
  );
}

async function resolveNoticeResponseWindowHours(
  tx: TransactionDb,
  event: string,
  offer: Request["offers"][number] | undefined,
): Promise<number | undefined> {
  if (!RESPONSE_WINDOW_NOTICE_EVENTS.has(event)) return undefined;
  const liveHours = (await getProgramTimingSettings(tx)).sessionResponseWindowHours;
  // Omit the key when the governing window is the default 24h and matches live
  // ProgramTimingSettings so default-settings notices preserve exact baseline
  // SessionNotice.context shape (while still recording non-default windows and
  // any 24h auto-accept whose live setting has since changed).
  const persistWindowHours = (hours: number) =>
    hours === DEFAULT_PROGRAM_TIMING_SETTINGS.sessionResponseWindowHours &&
    hours === liveHours
      ? undefined
      : hours;
  if (AUTOACCEPTED_NOTICE_EVENTS.has(event) && offer) {
    // Prefer the exact response window admitted on this offer's delivered proposal/counteroffer.
    const admittedOfferNotice = await tx.sessionNotice.findFirst({
      where: {
        offerId: offer.id,
        attemptStartedAt: { not: null },
        event: { in: ["proposed", "countered", "cancellation_proposed"] },
      },
      orderBy: { attemptStartedAt: "asc" },
      select: { context: true },
    });
    const admittedHours = sessionNoticeContext(
      admittedOfferNotice?.context,
    ).responseWindowHours;
    if (admittedHours !== undefined) {
      return persistWindowHours(admittedHours);
    }

    // Fallback for legacy offers without a stored window: recover unclamped TIMEOUT span.
    const timedOut = offer.responses.find(
      (row) =>
        row.acceptedBy === "TIMEOUT" &&
        row.deliveredAt !== null &&
        row.deadline !== null &&
        row.deadline.getTime() < offer.cutoffAt.getTime(),
    );
    if (timedOut?.deliveredAt && timedOut.deadline) {
      const diffMs =
        timedOut.deadline.getTime() - timedOut.deliveredAt.getTime();
      if (diffMs > 0 && diffMs % HOUR_MS === 0) {
        const derivedHours = diffMs / HOUR_MS;
        if (isValidResponseWindowHours(derivedHours)) {
          return persistWindowHours(derivedHours);
        }
      }
    }
  }
  return persistWindowHours(liveHours);
}

async function notice(
  tx: TransactionDb,
  request: Request,
  event: string,
  offerId?: string,
  subjectPlanOverride?: Pick<NoticePlan, "assignments" | "continuationMembers">,
) {
  const offer = request.offers.find(
    (row) => row.id === (offerId ?? request.currentOfferId),
  );
  const isRescheduleCancellation =
    event === "cancelled" && request.kind === "RESCHEDULE";
  const isExtraCancellation =
    event === "cancelled" && request.kind === "EXTRA";
  const initial = await tx.sessionNotice.findFirst({
    where: { requestId: request.id, event: "proposed" },
    orderBy: { createdAt: "asc" },
    select: { context: true },
  });
  const context = initial?.context;
  const initialOriginal =
    context &&
    typeof context === "object" &&
    !Array.isArray(context) &&
    typeof context.originalStartsAt === "string"
      ? context.originalStartsAt
      : null;
  // For a stage-3 RESCHEDULE cancellation, the actual cancelled appointment is
  // the source cohort, not the final rejected offer.
  const sourceCohort =
    isRescheduleCancellation || (!initialOriginal && !isExtraCancellation)
      ? await tx.sessionPlanCohort.findUnique({
          where: { id: request.cohortId },
          select: { startsAt: true, endsAt: true, roomId: true, online: true },
        })
      : null;
  const original = isExtraCancellation
    ? null
    : (initialOriginal ?? sourceCohort?.startsAt.toISOString() ?? null);
  const effectiveRoomId = isRescheduleCancellation
    ? (sourceCohort?.roomId ?? null)
    : (offer?.roomId ?? null);
  const effectiveOnline = isRescheduleCancellation
    ? (sourceCohort?.online ?? false)
    : (offer?.online ?? false);
  const room = effectiveRoomId
    ? await tx.room.findUnique({
        where: { id: effectiveRoomId },
        select: { name: true },
      })
    : null;
  const requiresExplicitAcceptance = !!offer && await offerRequiresExplicitAgreement(tx, offer);
  const responseWindowHours = await resolveNoticeResponseWindowHours(
    tx,
    event,
    offer,
  );
  const affectedTuteeIds = ids(request.participantIds);
  for (const recipient of await recipients(
    tx,
    request.plan,
    affectedTuteeIds,
    false,
  )) {
    const response = offer?.responses.find(
      (row) => row.actorKey === recipient.actorKey && row.state === "PENDING",
    );
    const actionable =
      ["proposed", "countered"].includes(event) &&
      request.status === "PENDING" &&
      Boolean(response) &&
      request.currentOfferId === offer?.id;
    await tx.sessionNotice.upsert({
      where: {
        dedupeKey: `${request.id}:${request.version}:${event}:${recipient.actorKey}`,
      },
      update: {},
      create: {
        dedupeKey: `${request.id}:${request.version}:${event}:${recipient.actorKey}`,
        requestId: request.id,
        offerId: offer?.id,
        responseId: actionable ? response?.id : null,
        recipientUserId: recipient.user.id,
        recipientEmail: recipient.user.email,
        event,
        priority: sessionNoticePriority(event, { isActionable: actionable }),
        context: {
          isActionable: actionable,
          recipientRole: recipient.actorKey.startsWith("tutor:")
            ? "tutor"
            : "tutee",
          ...(requiresExplicitAcceptance ? { requiresExplicitAcceptance: true } : {}),
          ...(responseWindowHours !== undefined ? { responseWindowHours } : {}),
          startsAt: isRescheduleCancellation
            ? (sourceCohort?.startsAt.toISOString() ?? original)
            : (offer?.startsAt.toISOString() ?? null),
          endsAt: isRescheduleCancellation
            ? (sourceCohort?.endsAt.toISOString() ?? null)
            : (offer?.endsAt.toISOString() ?? null),
          originalStartsAt: original,
          ...(isRescheduleCancellation && offer
            ? {
                proposedStartsAt: offer.startsAt.toISOString(),
                proposedEndsAt: offer.endsAt.toISOString(),
              }
            : {}),
          subjectLabel: resolveSessionNoticeSubjectLabel(
            subjectPlanOverride ?? request.plan,
            recipient.actorKey,
            affectedTuteeIds,
            isRescheduleCancellation
              ? (sourceCohort?.startsAt ?? offer?.startsAt)
              : offer?.startsAt,
          ),
          roomLabel: room?.name.slice(0, 120) ?? null,
          online: effectiveOnline,
          timeZone: request.plan.timeZone,
          stage: ["A", "B", "C"][request.stage - 1] ?? "GROUP",
          scope: request.scope,
          kind: request.kind,
          ...(event === "deadline_missed"
            ? { outcomeReason: "MISSED_AUTOMATIC_RESPONSE_WINDOW" }
            : {}),
        },
      },
    });
  }
}

async function findRequest(tx: TransactionDb, id: string) {
  return tx.sessionPlanningRequest.findUnique({
    where: { id },
    include: requestInclude,
  });
}

async function reloadRequest(tx: TransactionDb, id: string) {
  const request = await findRequest(tx, id);
  if (!request) fail("Scheduling request not found.", "NOT_FOUND");
  return request;
}

async function loadOwnedTutorRequest(
  tx: TransactionDb,
  actor: Actor,
  requestId: string,
  readOnly = false,
) {
  await actorAccount(tx, actor, readOnly);
  const request = await findRequest(tx, requestId);
  if (!request)
    fail("Only this active tutor can file the formal request.", "FORBIDDEN");
  await requireTutor(tx, actor, request.plan.tutorId, request.plan.id, readOnly);
  return request;
}

async function loadParticipantRequest(
  tx: TransactionDb,
  actor: Actor,
  requestId: string,
  readOnly = false,
  options?: {
    now?: Date;
    requiresExplicitAcceptance?: boolean;
    cutoffReached?: boolean;
  },
) {
  await actorAccount(tx, actor, readOnly);
  const request = await findRequest(tx, requestId);
  if (!request)
    fail("This request does not belong to your session.", "FORBIDDEN");
  const key = await respondingActor(tx, actor, request, readOnly, options);
  return { request, key };
}

async function resolveExecutionPairingIds(
  tx: TransactionDb,
  sourcePairingIds: readonly string[],
): Promise<Map<string, string>> {
  const uniqueSources = [...new Set(sourcePairingIds)];
  const resolved = new Map<string, string>();
  if (!uniqueSources.length) return resolved;
  const successorBySource = new Map<string, string>();
  let frontier = uniqueSources;
  const queried = new Set<string>();
  while (frontier.length) {
    const batch = frontier.filter((id) => !queried.has(id));
    if (!batch.length) break;
    for (const id of batch) queried.add(id);
    const rows = await tx.pairingExecutionSuccessor.findMany({
      where: { sourcePairingId: { in: batch } },
      select: { sourcePairingId: true, targetPairingId: true },
    });
    const next: string[] = [];
    for (const row of rows) {
      successorBySource.set(row.sourcePairingId, row.targetPairingId);
      if (!queried.has(row.targetPairingId)) next.push(row.targetPairingId);
    }
    frontier = next;
  }
  for (const sourceId of uniqueSources) {
    const seen = new Set<string>();
    let current = sourceId;
    for (;;) {
      if (seen.has(current))
        fail("Assignment execution needs review.", "CONFLICT");
      seen.add(current);
      const next = successorBySource.get(current);
      if (!next) {
        resolved.set(sourceId, current);
        break;
      }
      current = next;
    }
  }
  return resolved;
}

type ValidationConflictSnapshot = {
  window: ReturnType<typeof plannedWindow>;
  reusablePlanId: string | undefined;
  sourceId: string;
  currentParentRequestId: string | null;
  currentRequestKind: string | null;
  cohorts: {
    id: string;
    planId: string;
    startsAt: Date;
    endsAt: Date;
    roomId: string | null;
    online: boolean;
  }[];
  holds: {
    parentRequestId: string | null;
    kind: string;
    offerStartsAt: Date;
    offerEndsAt: Date;
    offerRoomId: string | null;
    offerOnline: boolean;
  }[];
  recurringRoomIds: Set<string>;
};

function candidateRoomHasConflict(
  snapshot: ValidationConflictSnapshot,
  candidateRoomId: string,
): boolean {
  for (const cohort of snapshot.cohorts) {
    if (
      cohort.planId === snapshot.reusablePlanId &&
      cohort.id !== snapshot.sourceId &&
      cohort.startsAt.getTime() === snapshot.window.startsAt.getTime() &&
      cohort.endsAt.getTime() === snapshot.window.endsAt.getTime() &&
      cohort.roomId === candidateRoomId &&
      cohort.online === snapshot.window.online
    )
      continue;
    if (cohort.roomId === candidateRoomId) return true;
  }
  for (const hold of snapshot.holds) {
    if (
      snapshot.currentParentRequestId &&
      snapshot.currentParentRequestId === hold.parentRequestId &&
      snapshot.currentRequestKind === hold.kind &&
      hold.offerStartsAt.getTime() === snapshot.window.startsAt.getTime() &&
      hold.offerEndsAt.getTime() === snapshot.window.endsAt.getTime() &&
      hold.offerRoomId === candidateRoomId &&
      hold.offerOnline === snapshot.window.online
    )
      continue;
    if (hold.offerRoomId === candidateRoomId) return true;
  }
  return snapshot.recurringRoomIds.has(candidateRoomId);
}

async function validateTarget(
  tx: TransactionDb,
  plan: ValidationPlan,
  time: PlanningTime,
  participantIds: string[],
  source: Cohort,
  scope: string,
  excludeRequestId?: string,
  now = new Date(),
  computation?: PlanningComputation,
  sharingSource = false,
  publication?: PublicationValidationSnapshot,
  previewKind?: "RESCHEDULE" | "EXTRA",
  checkRoomOccupancy = false,
  captureSnapshot?: { current?: ValidationConflictSnapshot },
  previewParentRequestId?: string,
) {
  let window: ReturnType<typeof plannedWindow>;
  try {
    window = plannedWindow(time, plan.timeZone, computation?.parseDateTime);
  } catch {
    return fail("Choose a valid 45-minute time in the program timezone.");
  }
  if (window.startsAt <= now)
    fail("The proposed lesson must start in the future.");
  const refreshSchedules = computation?.refreshSchedules ?? await readSessionRefreshSchedules(tx);
  if (sessionExceedsRefresh(window, refreshSchedules.get(plan.termId)))
    fail(SESSION_REFRESH_BOUNDARY_ERROR, "CONFLICT");
  if (
    (plan.term.startDate &&
      time.date < storedCalendarDateKey(plan.term.startDate)) ||
    (plan.term.endDate &&
      time.date > storedCalendarDateKey(plan.term.endDate))
  )
    fail("Choose a date within this program period.");
  if (
    window.roomId &&
    !(publication
      ? publication.roomExists
      : await tx.room.findUnique({ where: { id: window.roomId } }))
  ) {
    // Room assignments are non-binding: a removed room falls back to an unassigned space
    // rather than blocking scheduling, while room-preference previews skip missing rooms.
    if (checkRoomOccupancy) fail("That room no longer exists.", "CONFLICT");
    window = { ...window, roomId: null };
  }
  const currentRequest = excludeRequestId
    ? await tx.sessionPlanningRequest.findUnique({
        where: { id: excludeRequestId },
      })
    : null;
  const effectiveKind = currentRequest?.kind ?? previewKind;
  const effectiveParentRequestId =
    currentRequest?.parentRequestId ?? previewParentRequestId ?? null;
  // Only children of one explicit split-extra request share an extra root. An
  // ordinary sibling cohort is never spare capacity for a new extra lesson.
  const sharedExtra =
    effectiveKind === "EXTRA" && effectiveParentRequestId
      ? await tx.sessionPlan.findUnique({
          where: { generationKey: `extra:${effectiveParentRequestId}` },
          select: { id: true },
        })
      : null;
  const reusablePlanId =
    effectiveKind === "EXTRA" ? sharedExtra?.id : plan.id;
  // Only initial publication supplies a snapshot: its new cohort UUID has not
  // been inserted, so it cannot already own participants or a pending request.
  // Pairing-backed extra previews also pass an empty synthetic source ID.
  const sourceRoster =
    publication || !source.id
      ? []
      : await tx.sessionPlanParticipant.findMany({
          where: { cohortId: source.id, status: "SCHEDULED" },
          select: { tuteeId: true },
        });
  const mayReleaseSource =
    effectiveKind !== "EXTRA" &&
    // ALL captures its request's original audience. A later continuation can
    // leave someone at the source, so only actual roster coverage vacates it.
    // Initial publication validates a synthetic source without participants.
    (sourceRoster.length
      ? sourceRoster.every((person) => participantIds.includes(person.tuteeId))
      : scope === "ALL");
  // Enrollment/default reconciliation can share the unchanged physical lesson
  // without acquiring a request's authority to vacate its existing roster.
  const mayShareSource =
    sharingSource &&
    source.startsAt.getTime() === window.startsAt.getTime() &&
    source.endsAt.getTime() === window.endsAt.getTime() &&
    source.roomId === window.roomId &&
    source.online === window.online;
  const cohorts =
    publication?.cohorts ??
    (await readOverlappingCohorts(tx, window.startsAt, window.endsAt));
  const holds =
    publication?.holds ??
    (await readOverlappingHolds(
      tx,
      window.startsAt,
      window.endsAt,
      excludeRequestId,
      now,
    ));
  // Retain the authoritative calendar read here; publication's earlier snapshot
  // is only reused for enumeration and reconciliation calculations.
  const timetable =
    publication?.timetable ??
    resolvePlanningTimetableDay(
      time.date,
      await tx.schoolCalendarDay.findMany(),
    );
  const weekday = new Date(`${time.date}T00:00:00Z`).getUTCDay() || 7;
  const recurring = isRegularTutoringPaused(time.date, computation?.tutoringPauses ?? await pauseRanges(tx)) ? [] :
    publication?.recurring ??
    (!timetable.isSchoolDay
      ? []
      : await tx.pairing.findMany({
          where: {
            id: { notIn: await supersededPairingIds(tx) },
            termId: plan.termId,
            scheduleConfirmed: true,
            OR: [
              { scheduleEffectiveFrom: null },
              { scheduleEffectiveFrom: { lte: time.date } },
            ],
            dayOfWeek: timetable.effectiveTimetableWeekday ?? weekday,
            startMin: { lt: window.endMin },
          },
          include: { tutees: { select: { tuteeId: true } } },
        }));
  const execution =
    publication || !plan.id
      ? null
      : await tx.sessionPlanExecution.findUnique({ where: { planId: plan.id } });
  const originalPeople = execution ? await tx.sessionPlanParticipant.findMany({ where: { planId: plan.id, tuteeId: { in: participantIds } }, select: { id: true, tuteeId: true } }) : [];
  const peopleExecution = execution ? await tx.sessionParticipantExecution.findMany({ where: { participantId: { in: originalPeople.map((row) => row.id) } } }) : [];
  const actorTutorId = execution?.tutorId ?? plan.tutorId;
  const actorStudentIds = participantIds.map((id) => peopleExecution.find((mapping) => originalPeople.some((person) => person.id === mapping.participantId && person.tuteeId === id))?.tuteeId ?? id);
  const actorPairingIds = execution ? executionAssignments.parse(execution.assignments).map((row) => row.targetPairingId) : plan.assignments.map((row) => row.pairingId);
  const keys =
    publication?.keys ??
    (await participantKeys(
      tx,
      [
        ...new Set([
          actorTutorId,
          ...cohorts.map((row) => row.plan.tutorId),
          ...holds.map((row) => row.plan.tutorId),
          ...recurring.map((row) => row.tutorId),
        ]),
      ],
      [
        ...new Set([
          ...actorStudentIds,
          ...cohorts.flatMap((row) =>
            row.participants.map((person) => person.tuteeId),
          ),
          ...holds.flatMap((row) => ids(row.participantIds)),
          ...recurring.flatMap((row) =>
            row.tutees.map((person) => person.tuteeId),
          ),
        ]),
      ],
    ));
  // Reuse this operation's current execution party, not its immutable original
  // evidence actors, when comparing all freshly read commitments.
  const participantsOverlap = createParticipantOverlapChecker(
    keys,
    actorTutorId,
    actorStudentIds,
  );
  for (const cohort of cohorts) {
    if (
      !cohort.participants.length ||
      (cohort.id === source.id && (mayReleaseSource || mayShareSource))
    )
      continue;
    if (
      cohort.planId === reusablePlanId &&
      cohort.id !== source.id &&
      cohort.startsAt.getTime() === window.startsAt.getTime() &&
      cohort.endsAt.getTime() === window.endsAt.getTime() &&
      cohort.roomId === window.roomId &&
      cohort.online === window.online
    )
      continue;
    if (
      (checkRoomOccupancy && window.roomId && cohort.roomId === window.roomId) ||
      participantsOverlap(
        cohort.plan.tutorId,
        cohort.participants.map((row) => row.tuteeId),
      )
    )
      fail(
        "That time conflicts with another tutor, learner or room commitment.",
        "CONFLICT",
      );
  }
  // An original booking remains real when only part of its cohort may move.
  if (
    !mayReleaseSource &&
    !mayShareSource &&
    source.status === "SCHEDULED" &&
    sourceRoster.length > 0 &&
    source.startsAt < window.endsAt &&
    source.endsAt > window.startsAt
  )
    fail(
      "The tutor still needs the original session window. Choose a nonoverlapping time.",
      "CONFLICT",
    );
  for (const hold of holds) {
    const offer = hold.offers.find((row) => row.id === hold.currentOfferId);
    if (
      effectiveParentRequestId &&
      effectiveParentRequestId === hold.parentRequestId &&
      effectiveKind === hold.kind &&
      offer?.startsAt.getTime() === window.startsAt.getTime() &&
      offer.endsAt.getTime() === window.endsAt.getTime() &&
      offer.roomId === window.roomId &&
      offer.online === window.online
    )
      continue;
    if (
      offer?.startsAt &&
      offer.startsAt < window.endsAt &&
      offer.endsAt > window.startsAt &&
      ((checkRoomOccupancy && window.roomId && offer.roomId === window.roomId) ||
        participantsOverlap(
          hold.plan.tutorId,
          ids(hold.participantIds),
        ))
    )
      fail(
        "That time is held by another pending scheduling request.",
        "CONFLICT",
      );
  }
  // Recurring room bans and allowed-slot restrictions govern weekly pairing
  // scheduling only; one-off dated sessions and reschedules treat room assignments as non-binding.
  const recurringCandidates = recurring.filter((pairing) => {
    if (pairing.startMin + 45 <= window.startMin) return false;
    const own =
      actorPairingIds.includes(pairing.id) &&
      time.date === plan.originalDate;
    return !(own && (mayReleaseSource || mayShareSource));
  });
  // Keep all regular exceptions, including cancellations/moves, but exclude
  // source-invalidated plans awaiting :r1 regeneration so live recurring slots
  // still participate in conflict detection. Bound SQL parameters without one
  // round trip per recurring candidate; the scheduling fence is still held.
  const materialized = publication?.materialized ?? new Set<string>();
  for (
    let offset = 0;
    !publication && offset < recurringCandidates.length;
    offset += 500
  ) {
    const assignments = await tx.sessionPlanAssignment.findMany({
      where: {
        pairingId: {
          in: await pairingEvidenceIds(tx, recurringCandidates.slice(offset, offset + 500).map((row) => row.id)),
        },
        plan: {
          originalDate: time.date,
          kind: "REGULAR",
          sourceScheduleFingerprint: { not: INVALIDATED_SCHEDULE_FINGERPRINT },
        },
      },
      select: { pairingId: true },
    });
    const resolvedAssignments = await resolveExecutionPairingIds(
      tx,
      assignments.map((assignment) => assignment.pairingId),
    );
    for (const assignment of assignments) {
      const targetId = resolvedAssignments.get(assignment.pairingId);
      if (targetId) materialized.add(targetId);
    }
  }
  // Unmaterialized recurrence must participate too; a dated exception replaces its own default.
  const recurringRoomIds = new Set<string>();
  for (const pairing of recurringCandidates) {
    if (materialized.has(pairing.id)) continue;
    if (pairing.roomId) recurringRoomIds.add(pairing.roomId);
    if (
      (checkRoomOccupancy && window.roomId && pairing.roomId === window.roomId) ||
      participantsOverlap(
        pairing.tutorId,
        pairing.tutees.map((row) => row.tuteeId),
      )
    )
      fail("That time conflicts with a recurring assignment.", "CONFLICT");
  }
  if (captureSnapshot) {
    captureSnapshot.current = {
      window,
      reusablePlanId,
      sourceId: source.id,
      currentParentRequestId: effectiveParentRequestId,
      currentRequestKind: effectiveKind ?? null,
      cohorts: cohorts
        .filter(
          (cohort) =>
            cohort.participants.length > 0 &&
            !(cohort.id === source.id && (mayReleaseSource || mayShareSource)),
        )
        .map((cohort) => ({
          id: cohort.id,
          planId: cohort.planId,
          startsAt: cohort.startsAt,
          endsAt: cohort.endsAt,
          roomId: cohort.roomId,
          online: cohort.online,
        })),
      holds: holds.flatMap((hold) => {
        const offer = hold.offers.find((row) => row.id === hold.currentOfferId);
        if (!offer?.startsAt || !(offer.startsAt < window.endsAt && offer.endsAt > window.startsAt))
          return [];
        return [{
          parentRequestId: hold.parentRequestId,
          kind: hold.kind,
          offerStartsAt: offer.startsAt,
          offerEndsAt: offer.endsAt,
          offerRoomId: offer.roomId,
          offerOnline: offer.online,
        }];
      }),
      recurringRoomIds,
    };
  }
  return window;
}

async function notifyPlanChange(
  tx: TransactionDb,
  plan: NoticePlan,
  cohort: Cohort,
  event: string,
  originalStartsAt = cohort.startsAt,
  affectedTuteeIds?: readonly string[],
  tutoringPause?: { pauseStartDate: string; pauseEndDate: string },
) {
  const targetTuteeIds = plan.participants
    .filter(
      (person) =>
        person.cohortId === cohort.id &&
        (!affectedTuteeIds || affectedTuteeIds.includes(person.tuteeId)),
    )
    .map((person) => person.tuteeId);
  const audience = await recipients(tx, plan, targetTuteeIds, false);
  const room = cohort.roomId
    ? await tx.room.findUnique({
        where: { id: cohort.roomId },
        select: { name: true },
      })
    : null;
  await insertSessionNotices(
    tx,
    audience.map((person) => ({
      dedupeKey: `cohort:${cohort.id}:${cohort.version}:${event}:${person.actorKey}`,
      recipientUserId: person.user.id,
      recipientEmail: person.user.email,
      event,
      priority: sessionNoticePriority(event, { isActionable: false }),
      context: {
        isActionable: false,
        recipientRole: person.actorKey.startsWith("tutor:") ? "tutor" : "tutee",
        startsAt: cohort.startsAt.toISOString(),
        endsAt: cohort.endsAt.toISOString(),
        timeZone: plan.timeZone,
        originalStartsAt: originalStartsAt.toISOString(),
        subjectLabel: resolveSessionNoticeSubjectLabel(
          plan,
          person.actorKey,
          targetTuteeIds,
          cohort.startsAt,
        ),
        roomLabel: room?.name.slice(0, 120) ?? null,
        online: cohort.online,
        ...(tutoringPause ? {
          outcomeReason: "TUTORING_PAUSE",
          ...tutoringPause,
        } : {}),
      },
    })),
  );
}

const affirmativeAcceptance = new Set(["AUTHOR", "MATCHED", "EXPLICIT"]);

/** Room assignments are non-binding: a room deleted between offer creation and
 * acceptance/split falls back to roomId = null without invalidating explicit consent. */
async function nonBindingRoomMatches(
  tx: TransactionDb,
  offer: { roomId: string | null; online: boolean },
  target: { roomId: string | null; online: boolean },
): Promise<boolean> {
  if (offer.online !== target.online) return false;
  if (offer.roomId === target.roomId) return true;
  if (
    offer.online ||
    target.roomId !== null ||
    offer.roomId === null ||
    typeof tx.room?.findUnique !== "function"
  ) {
    return false;
  }
  return !(await tx.room.findUnique({
    where: { id: offer.roomId },
    select: { id: true },
  }));
}

async function affirmativeResponseProvenance(
  tx: TransactionDb,
  request: Request,
  offer: Request["offers"][number],
  response: Request["offers"][number]["responses"][number],
  depth = 0,
): Promise<boolean> {
  if (response.state !== "ACCEPTED" || !affirmativeAcceptance.has(response.acceptedBy ?? "") || depth > 8) return false;
  if (response.acceptedBy !== "MATCHED" || !request.parentRequestId) return true;
  // Older splits labelled carried TIMEOUT consent MATCHED. Verify the exact
  // parent offer instead of trusting that lossy historical label.
  const parent = await reloadRequest(tx, request.parentRequestId);
  const prior = parent.offers.find((row) => row.id === parent.currentOfferId);
  if (prior?.date !== offer.date || prior.startMin !== offer.startMin || prior.endMin !== offer.endMin ||
      prior.startsAt.getTime() !== offer.startsAt.getTime() || prior.endsAt.getTime() !== offer.endsAt.getTime()) return false;
  if (!(await nonBindingRoomMatches(tx, prior, offer))) return false;
  const evidence = prior.responses.find((row) => row.actorKey === response.actorKey);
  return !!evidence && affirmativeResponseProvenance(tx, parent, prior, evidence, depth + 1);
}

/** Only an exact accepted offer by the current tutor and learner authorizes a
 * paused-date exception. Flags and historical timeout acceptance are not consent. */
async function affirmativePauseParticipants(tx: TransactionDb, plan: Plan, cohort: Cohort) {
  const extraRoot = plan.kind === "EXTRA" && plan.generationKey.startsWith("extra:")
    ? plan.generationKey.slice(6) : null;
  const requests = await tx.sessionPlanningRequest.findMany({
    where: {
      status: "ACCEPTED",
      kind: { not: "CANCEL" },
      OR: [{ planId: plan.id }, ...(extraRoot ? [{ id: extraRoot }, { parentRequestId: extraRoot }] : [])],
    },
    include: requestInclude,
  });
  const result = new Set<string>();
  for (const request of requests) {
    const offer = request.offers.find((row) => row.id === request.currentOfferId);
    if (offer?.date !== cohort.date || offer.startMin !== cohort.startMin ||
        offer.endMin !== cohort.endMin ||
        offer.startsAt.getTime() !== cohort.startsAt.getTime() || offer.endsAt.getTime() !== cohort.endsAt.getTime()) continue;
    if (!(await nonBindingRoomMatches(tx, offer, cohort))) continue;
    const owners = await executionResponseOwnerIds(tx, offer.responses.map((row) => row.id));
    const affirmative = new Set<string>();
    for (const response of offer.responses)
      if (await affirmativeResponseProvenance(tx, request, offer, response)) affirmative.add(response.id);
    for (const tuteeId of ids(request.participantIds)) {
      if (!plan.participants.some((person) => person.tuteeId === tuteeId && person.cohortId === cohort.id)) continue;
      try {
        // Already-agreed pause exceptions keep their historical agreement even if a
        // later tutee-policy revision is published before the lesson runs.
        const audience = await recipients(tx, request.plan, [tuteeId], true, {
          checkPolicy: false,
        });
        if (audience.length >= 2 && audience.every((actor) => offer.responses.some((response) =>
          response.actorKey === actor.actorKey &&
          (owners.get(response.id) ?? response.actorUserId) === actor.user.id &&
          affirmative.has(response.id)))) result.add(tuteeId);
      } catch {
        // Missing/currently ineligible owners require a fresh agreement.
      }
    }
  }
  return result;
}

/** A pause stops automatic recurrence, not already-confirmed extra commitments.
 * Retention does not grant consent to new offers or revive cancelled participants. */
async function retainedPauseParticipants(tx: TransactionDb, plan: Plan, cohort: Cohort) {
  const retained = await affirmativePauseParticipants(tx, plan, cohort);
  if (plan.kind === "EXTRA" && cohort.status === "SCHEDULED") {
    for (const person of plan.participants) {
      if (person.cohortId === cohort.id && person.status === "SCHEDULED")
        retained.add(person.tuteeId);
    }
  }
  return retained;
}

async function pauseRanges(tx: TransactionDb) {
  return tx.programCalendarDay.findMany({ where: { active: true, schedulingEffect: "PAUSE_REGULAR" } });
}

/** Refresh suppression is independent of cancellation, calendar policy and
 * negotiated consent. Keep those sources intact and restore only a safe future
 * booking, using the same event identities and increasing calendar revisions. */
async function reconcileSessionRefreshBoundaries(
  tx: TransactionDb,
  schedules: ReadonlyMap<string, SessionRefreshSchedule>,
  now: Date,
) {
  const rows = await tx.sessionPlanCohort.findMany({
    where: {
      status: { not: "RECORDED" },
      sessions: { none: {} },
      OR: [
        ...[...schedules.values()].filter((row) => row.state === "SCHEDULED").map((row) => ({
          plan: { termId: row.sourceTermId },
          endsAt: { gt: row.executeAt },
          OR: [{ startsAt: { gt: now } }, { startsAt: { gt: row.updatedAt } }],
        })),
        { refreshSuppressed: true, startsAt: { gt: now } },
      ],
    },
    include: { plan: { include: planInclude } },
    orderBy: [{ startsAt: "asc" }, { id: "asc" }],
  });
  const notifiedRemovalReviewTuteeIds = new Set<string>();
  for (const cohort of rows) {
    const suppressed = sessionRefreshSuppressed(cohort, schedules.get(cohort.plan.termId), now);
    if (suppressed === cohort.refreshSuppressed) continue;
    if (!suppressed && cohort.status === "SCHEDULED") {
      const roster = cohort.plan.participants.filter((person) => person.cohortId === cohort.id && person.status === "SCHEDULED");
      if (roster.length) {
        try {
          if (!(await sourceIsCurrent(tx, cohort.plan))) continue;
          await validateTarget(tx, cohort.plan, cohort, roster.map((person) => person.tuteeId), cohort, "ALL", undefined, now);
        } catch {
          // A room/participant conflict after cancellation must not resurrect an
          // overlapping commitment. A later source change retries restoration.
          continue;
        }
      }
    }
    const changed = await tx.sessionPlanCohort.update({
      where: { id: cohort.id },
      data: { refreshSuppressed: suppressed, version: { increment: 1 } },
    });
    await tx.sessionPlanParticipant.updateMany({
      where: { cohortId: cohort.id },
      data: { version: { increment: 1 } },
    });
    if (suppressed) {
      await reconcileCohortExcuses(tx, {
        cohortId: cohort.id,
        reason: "Session suppressed by scheduled term refresh.",
        now,
        notifiedRemovalReviewTuteeIds,
      });
    }
    if (cohort.status === "SCHEDULED")
      await notifyPlanChange(tx, cohort.plan, changed, suppressed ? "cancelled" : "schedule_updated");
  }
}

function tutoringPauseNoticeRange(date: string, ranges: readonly TutoringPauseRange[]) {
  // Every matching interval contains this date, so its union is contiguous.
  const applicable = ranges.filter((range) => range.active !== false &&
    range.schedulingEffect === "PAUSE_REGULAR" && range.date <= date && range.endDate >= date);
  if (!applicable.length) return undefined;
  return {
    pauseStartDate: applicable.map((range) => range.date).sort()[0]!,
    pauseEndDate: applicable.map((range) => range.endDate).sort().at(-1)!,
  };
}

async function offerRequiresExplicitAgreement(tx: TransactionDb, offer: { id: string; date: string }) {
  if (isRegularTutoringPaused(offer.date, await pauseRanges(tx))) return true;
  // Once transport may have delivered explicit-only terms, every completion
  // and decision for that exact offer must honor them, even after policy reset.
  return !!(await tx.sessionNotice.count({ where: { offerId: offer.id, attemptStartedAt: { not: null },
    context: { path: ["requiresExplicitAcceptance"], equals: true },
  } }));
}

/** Policy changes reconcile every future publication, including moved/extra
 * cohorts outside the visible two-week window. Separate tombstones preserve
 * user cancellations and school-calendar suppression across overlapping resets. */
async function reconcileTutoringPauses(tx: TransactionDb, ranges: readonly TutoringPauseRange[], now: Date) {
  const rows = await tx.sessionPlanCohort.findMany({
    where: { startsAt: { gt: now }, status: { in: ["SCHEDULED", "CANCELLED"] }, sessions: { none: {} },
      OR: [...ranges.map((range) => ({ date: { gte: range.date, lte: range.endDate } })),
        { participants: { some: { tutoringPauseSuppressed: true } } }],
    },
    include: { plan: { include: planInclude } },
    orderBy: [{ startsAt: "asc" }, { id: "asc" }],
  });
  if (!rows.length && !ranges.length) return;
  const calendar = createSchoolCalendarSnapshot(await tx.schoolCalendarDay.findMany());
  const notifiedRemovalReviewTuteeIds = new Set<string>();
  for (const cohort of rows) {
    const plan = cohort.plan;
    const people = plan.participants.filter((person) => person.cohortId === cohort.id &&
      (person.status === "SCHEDULED" || person.tutoringPauseSuppressed || person.calendarSuppressed));
    if (!people.length || !(await sourceIsCurrent(tx, plan))) continue;
    const paused = isRegularTutoringPaused(cohort.date, ranges);
    const retained = paused ? await retainedPauseParticipants(tx, plan, cohort) : new Set<string>();
    const suppress = people.filter((person) => paused && !retained.has(person.tuteeId) && !person.tutoringPauseSuppressed);
    const restore = people.filter((person) => person.tutoringPauseSuppressed && (!paused || retained.has(person.tuteeId)));
    if (!suppress.length && !restore.length) continue;
    const changedIds: string[] = [];
    const restoredIds: string[] = [];
    if (suppress.length) {
      await tx.sessionPlanParticipant.updateMany({
        where: { id: { in: suppress.map((person) => person.id) } },
        data: { status: "CANCELLED", tutoringPauseSuppressed: true, version: { increment: 1 } },
      });
      changedIds.push(...suppress.map((person) => person.tuteeId));
    }
    for (const person of restore) {
      if (!paused && plan.kind === "REGULAR" && !person.scheduleOverride &&
          cohort.date === plan.originalDate && !cohort.rescheduled) {
        // The weekly clock may have changed during the pause. Hand ordinary
        // restoration to its owner, which safely splits/coalesces current clocks
        // around retained exceptions and retries conflicts on later dirty events.
        await tx.sessionPlanParticipant.update({ where: { id: person.id }, data: {
          tutoringPauseSuppressed: false, calendarSuppressed: true, status: "CANCELLED", version: { increment: 1 },
        } });
        continue;
      }
      const day = calendar.resolve(cohort.date);
      const primary = plan.assignments.find((assignment) => assignment.primary) ?? plan.assignments[0];
      const pairing = primary ? await tx.pairing.findUnique({ where: { id: await executionPairingId(tx, primary.pairingId) }, select: { dayOfWeek: true, scheduleConfirmed: true, scheduleEffectiveFrom: true } }) : null;
      const preCutover = Boolean(
        pairing?.scheduleEffectiveFrom &&
          plan.originalDate < pairing.scheduleEffectiveFrom &&
          cohort.date < pairing.scheduleEffectiveFrom,
      );
      const calendarBlocked = plan.kind === "REGULAR" && !person.scheduleOverride
        ? !pairing?.scheduleConfirmed ||
          !day.isSchoolDay ||
          !cohortTimetableWeekdayMatchesPlan(
            day.effectiveTimetableWeekday,
            cohort.date,
            plan.originalDate,
            pairing.dayOfWeek,
            preCutover,
          )
        : person.calendarSuppressed;
      let available = !calendarBlocked;
      if (available) {
        try {
          await validateTarget(tx, plan, cohort, [person.tuteeId], cohort, "ALL", undefined, now, undefined, true);
        } catch { available = false; }
      }
      // A conflict stays a reversible pause tombstone and retries when dirtied.
      if (!available && !calendarBlocked) continue;
      await tx.sessionPlanParticipant.update({
        where: { id: person.id },
        data: { status: available ? "SCHEDULED" : "CANCELLED", tutoringPauseSuppressed: false,
          calendarSuppressed: calendarBlocked, version: { increment: 1 } },
      });
      changedIds.push(person.tuteeId);
      restoredIds.push(person.tuteeId);
    }
    if (!changedIds.length) continue;
    const remaining = await tx.sessionPlanParticipant.count({ where: { cohortId: cohort.id, status: "SCHEDULED" } });
    const changed = await tx.sessionPlanCohort.update({
      where: { id: cohort.id }, data: { status: remaining ? "SCHEDULED" : "CANCELLED", version: { increment: 1 } },
    });
    if (suppress.length) {
      await reconcileCohortExcuses(tx, {
        cohortId: cohort.id,
        tuteeIds: suppress.map((person) => person.tuteeId),
        reason: "Session cancelled due to tutoring pause.",
        now,
        notifiedRemovalReviewTuteeIds,
      });
    }
    const currentPlan = await tx.sessionPlan.findUniqueOrThrow({ where: { id: plan.id }, include: planInclude });
    const newlyCancelled = suppress.filter((person) => person.status === "SCHEDULED");
    if (newlyCancelled.length) {
      // A school-closed participant may acquire an independent pause marker,
      // but only an active commitment actually cancelled by this pause gets mail.
      await notifyPlanChange(tx, currentPlan, changed, "cancelled", cohort.startsAt,
        newlyCancelled.map((person) => person.tuteeId), tutoringPauseNoticeRange(cohort.date, ranges));
    }
    if (restoredIds.length)
      await notifyPlanChange(tx, currentPlan, changed, remaining ? "schedule_updated" : "cancelled", cohort.startsAt, restoredIds);
    await audit(tx, plan.id, "tutoringPauseUpdated", true);
  }
  // A newly added pause invalidates silence-based acceptance even when some
  // recipients previously timed out on the still-pending exact offer.
  const pending = await tx.sessionPlanningRequest.findMany({ where: { status: { in: ["PENDING", "SPLIT_REQUESTED"] } }, include: requestInclude });
  for (const request of pending) await settleRequest(tx, request, now);
}

export async function previewProgramCalendarImpact(
  db: DomainDb,
  input: { date: string; endDate: string; schedulingEffect?: string; remove?: boolean },
  now = new Date(),
) {
  return inTransaction(db, async (tx) => {
    const existing = await tx.programCalendarDay.findMany();
    const current = existing.find((row) => row.date === input.date);
    const next = existing.filter((row) => row.date !== input.date);
    if (!input.remove) next.push({ ...current, date: input.date, endDate: input.endDate,
      schedulingEffect: input.schedulingEffect ?? current?.schedulingEffect ?? "PAUSE_REGULAR", active: true } as typeof existing[number]);
    const start = current && current.date < input.date ? current.date : input.date;
    const end = current && current.endDate > input.endDate ? current.endDate : input.endDate;
    const cohorts = await tx.sessionPlanCohort.findMany({
      where: { date: { gte: start, lte: end }, startsAt: { gt: now }, sessions: { none: {} }, status: { in: ["SCHEDULED", "CANCELLED"] } },
      include: { plan: { include: planInclude } },
    });
    const counts = { scope: "publishedFutureParticipants" as const, pauseCount: 0, retainedExceptionCount: 0, confirmationCount: 0, restorationCount: 0 };
    const computation: PlanningComputation = {
      calendar: createSchoolCalendarSnapshot(await tx.schoolCalendarDay.findMany()),
      parseDateTime: createProgramDateTimeParser(), tutoringPauses: next,
    };
    for (const cohort of cohorts) {
      if (!(await sourceIsCurrent(tx, cohort.plan, false, undefined, true))) continue;
      const retained = await retainedPauseParticipants(tx, cohort.plan, cohort);
      for (const person of cohort.plan.participants.filter((row) => row.cohortId === cohort.id && (row.status === "SCHEDULED" || row.tutoringPauseSuppressed || row.calendarSuppressed))) {
        if (isRegularTutoringPaused(cohort.date, next)) {
          if (retained.has(person.tuteeId)) counts.retainedExceptionCount++;
          else if (person.scheduleOverride || cohort.plan.kind === "EXTRA" || cohort.rescheduled) counts.confirmationCount++;
          else counts.pauseCount++;
        } else if (person.tutoringPauseSuppressed) {
          const day = computation.calendar.resolve(cohort.date);
          const primary = cohort.plan.assignments.find((assignment) => assignment.primary) ?? cohort.plan.assignments[0];
          const pairing = primary ? await tx.pairing.findUnique({ where: { id: await executionPairingId(tx, primary.pairingId) }, select: { scheduleConfirmed: true, dayOfWeek: true, startMin: true, roomId: true, scheduleEffectiveFrom: true } }) : null;
          const ordinary = cohort.plan.kind === "REGULAR" && !person.scheduleOverride;
          const preCutover = Boolean(
            pairing?.scheduleEffectiveFrom &&
              cohort.plan.originalDate < pairing.scheduleEffectiveFrom &&
              cohort.date < pairing.scheduleEffectiveFrom,
          );
          const blocked = ordinary
            ? !pairing?.scheduleConfirmed ||
              !day.isSchoolDay ||
              !cohortTimetableWeekdayMatchesPlan(
                day.effectiveTimetableWeekday,
                cohort.date,
                cohort.plan.originalDate,
                pairing.dayOfWeek,
                preCutover,
              )
            : person.calendarSuppressed;
          if (!blocked) try {
            const target = ordinary && pairing
              ? plannedWindow(
                  {
                    date: preCutover ? cohort.date : cohort.plan.originalDate,
                    startMin: preCutover ? cohort.startMin : pairing.startMin,
                    roomId: preCutover ? cohort.roomId : pairing.roomId,
                    online: false,
                  },
                  cohort.plan.timeZone,
                  computation.parseDateTime,
                )
              : cohort;
            await validateTarget(tx, cohort.plan, target, [person.tuteeId], cohort, "ALL", undefined, now, computation, true);
            counts.restorationCount++;
          } catch { /* Conflicted restoration is not promised by the preview. */ }
        }
      }
    }
    return counts;
  }, { isolationLevel: "RepeatableRead" });
}

async function reconcileOrdinaryPlans(
  tx: TransactionDb,
  prefix: string,
  schedule: {
    term: Pick<Plan["term"], "startDate" | "endDate">;
    dayOfWeek: number;
    startMin: number;
    roomId: string | null;
    scheduleEffectiveFrom?: string | null;
  } | null,
  timeZone: string,
  computation: PlanningComputation,
  now: Date,
) {
  await lockSessionPlanning(tx);
  const { calendar, parseDateTime } = computation;
  const semanticPauses = tutoringPauseSemanticRanges(computation.tutoringPauses ?? []);
  const scheduleHash = fingerprint([
    ...(schedule
      ? [
          schedule.dayOfWeek,
          schedule.startMin,
          schedule.roomId,
          ...(schedule.scheduleEffectiveFrom ? [schedule.scheduleEffectiveFrom] : []),
        ]
      : ["unconfirmed"]),
    timeZone,
    calendar.semanticDays(),
    // Keep the ordinary five-element publication identity byte-for-byte stable.
    ...(semanticPauses.length ? [semanticPauses] : []),
  ]);
  // A previous publisher could have scheduled the day before a western
  // term's start under an otherwise current schedule fingerprint.
  const termStart = schedule?.term.startDate && storedCalendarDateKey(schedule.term.startDate);
  const termEnd = schedule?.term.endDate && storedCalendarDateKey(schedule.term.endDate);
  const candidateWhere: Prisma.SessionPlanWhereInput = {
    generationKey: { startsWith: prefix },
    kind: "REGULAR",
    sourceScheduleFingerprint: { not: INVALIDATED_SCHEDULE_FINGERPRINT },
    OR: [
      { sourceScheduleFingerprint: { not: scheduleHash } },
      ...(termStart ? [{ originalDate: { lt: termStart } }] : []),
      ...(termEnd ? [{ originalDate: { gt: termEnd } }] : []),
      { cohorts: { some: { sourceInvalidated: true } } },
      { participants: { some: { calendarSuppressed: true } } },
    ],
  };
  // Capture candidates under the planning fence before hydrating relations: an
  // empty include still issues relation queries. Source authority is re-read
  // below after its own locks, just as for the original reconciliation query.
  const candidates = await tx.sessionPlan.findMany({
    where: candidateWhere,
    select: { id: true },
  });
  if (!candidates.length) return scheduleHash;
  const plans: Plan[] = [];
  for (let offset = 0; offset < candidates.length; offset += 500)
    plans.push(
      ...(await tx.sessionPlan.findMany({
        where: {
          ...candidateWhere,
          id: {
            in: candidates.slice(offset, offset + 500).map((row) => row.id),
          },
        },
        include: planInclude,
      })),
    );
  const notifiedRemovalReviewTuteeIds = new Set<string>();
  for (const plan of plans) {
    if (!(await sourceIsCurrent(tx, plan))) {
      await invalidateSessionPlansForPairings(
        tx,
        plan.assignments.map((row) => row.pairingId),
        now,
        { prelockedUsers: true },
      );
      continue;
    }
    const hasPending = Boolean(
      await tx.sessionPlanningRequest.count({
        where: {
          planId: plan.id,
          status: { in: ["PENDING", "SPLIT_REQUESTED"] },
        },
      }),
    );
    let deferred = false;
    const cohorts = await tx.sessionPlanCohort.findMany({
      where: {
        planId: plan.id,
        OR: [{ date: plan.originalDate }, { rescheduled: false }],
        startsAt: { gt: now },
        status: { in: ["SCHEDULED", "CANCELLED"] },
        sessions: { none: {} },
      },
    });
    for (const original of cohorts) {
      const people = await tx.sessionPlanParticipant.findMany({
        where: { cohortId: original.id },
      });
      const ordinary = people.filter(
        (person) =>
          !person.scheduleOverride && !person.tutoringPauseSuppressed &&
          (person.status === "SCHEDULED" || person.calendarSuppressed),
      );
      const protectedPeople = people.filter(
        (person) => person.scheduleOverride && !person.tutoringPauseSuppressed && person.status === "SCHEDULED",
      );
      // Older automatic tombstones kept participant status SCHEDULED. Accepted
      // request evidence backfills each learner's override; revive only that
      // future agreement, never a user/lifecycle cancellation or past lesson.
      if (
        original.sourceInvalidated &&
        original.status === "CANCELLED" &&
        protectedPeople.length
      ) {
        try {
          await validateTarget(
            tx,
            plan,
            original,
            protectedPeople.map((person) => person.tuteeId),
            original,
            "ALL",
            undefined,
            now,
            computation,
          );
          // Legacy repair is deliberately conservative: an existing exact
          // sibling needs explicit coalescing, never a second physical event.
          if (
            await tx.sessionPlanCohort.findFirst({
              where: {
                planId: plan.id,
                id: { not: original.id },
                status: "SCHEDULED",
                startsAt: original.startsAt,
                endsAt: original.endsAt,
                roomId: original.roomId,
                online: original.online,
              },
              select: { id: true },
            })
          )
            fail(
              "An existing physical lesson requires review before restoring this commitment.",
              "CONFLICT",
            );
        } catch {
          // Keep the unavailable tombstone visible and retry after conflicts are
          // resolved; neither historical consent nor a reset overrides new work.
          deferred = true;
          continue;
        }
        await tx.sessionPlanParticipant.updateMany({
          where: { id: { in: protectedPeople.map((person) => person.id) } },
          data: { calendarSuppressed: false, version: { increment: 1 } },
        });
        const restored = await tx.sessionPlanCohort.update({
          where: { id: original.id },
          data: {
            status: "SCHEDULED",
            sourceInvalidated: false,
            version: { increment: 1 },
          },
        });
        const currentPlan = await tx.sessionPlan.findUniqueOrThrow({
          where: { id: plan.id },
          include: planInclude,
        });
        await notifyPlanChange(
          tx,
          currentPlan,
          restored,
          "schedule_updated",
          original.startsAt,
          protectedPeople.map((person) => person.tuteeId),
        );
      }
      if (!ordinary.length) continue;
      const ordinaryIds = ordinary.map((person) => person.id);
      const ordinaryTuteeIds = ordinary.map((person) => person.tuteeId);
      const effectiveDate = original.date;
      const day = calendar.resolve(effectiveDate);
      // Sessions scheduled before a pairing's scheduleEffectiveFrom remain on
      // their kept slot/room, unless the school day closes, a timetable-swap
      // override changes the day away from the original weekday, or tutoring pauses.
      const preCutover = Boolean(
        schedule?.scheduleEffectiveFrom &&
        plan.originalDate < schedule.scheduleEffectiveFrom &&
        effectiveDate < schedule.scheduleEffectiveFrom,
      );
      const applies =
        schedule !== null &&
        (!termStart || effectiveDate >= termStart) &&
        (!termEnd || effectiveDate <= termEnd) &&
        day.isSchoolDay &&
        cohortTimetableWeekdayMatchesPlan(
          day.effectiveTimetableWeekday,
          effectiveDate,
          plan.originalDate,
          schedule.dayOfWeek,
          preCutover,
        ) &&
        !isRegularTutoringPaused(effectiveDate, computation.tutoringPauses ?? []);
      if (
        hasPending &&
        applies &&
        !ordinary.some((person) => person.calendarSuppressed)
      ) {
        deferred = true;
        continue;
      }
      let window: ReturnType<typeof plannedWindow> | null = null;
      if (applies && schedule) {
        try {
          const target = plannedWindow(
            {
              date: effectiveDate,
              startMin: preCutover ? original.startMin : schedule.startMin,
              roomId: preCutover ? original.roomId : schedule.roomId,
              online: false,
            },
            plan.timeZone,
            parseDateTime,
          );
          const samePhysicalWindow =
            original.startsAt.getTime() === target.startsAt.getTime() &&
            original.endsAt.getTime() === target.endsAt.getTime() &&
            original.roomId === target.roomId &&
            original.online === target.online;
          window = await validateTarget(
            tx,
            plan,
            target,
            ordinaryTuteeIds,
            original,
            protectedPeople.length && !samePhysicalWindow ? "ONE" : "ALL",
            undefined,
            now,
            computation,
            samePhysicalWindow,
          );
        } catch {
          /* Surface unavailable plans rather than double-book a dated exception. */
        }
      }
      const timeChanged = Boolean(
        window &&
        (original.date !== window.date ||
          original.startsAt.getTime() !== window.startsAt.getTime() ||
          original.endsAt.getTime() !== window.endsAt.getTime() ||
          original.startMin !== window.startMin ||
          original.endMin !== window.endMin),
      );
      const clockChanged = Boolean(
        window &&
        (timeChanged ||
          original.roomId !== window.roomId ||
          original.online !== window.online),
      );
      const changed = !window
        ? ordinary.some(
            (person) =>
              person.status !== "CANCELLED" || !person.calendarSuppressed,
          )
        : original.status !== "SCHEDULED" ||
          clockChanged ||
          ordinary.some(
            (person) =>
              person.status !== "SCHEDULED" || person.calendarSuppressed,
          );
      if (!changed) continue;
      let cohort: Cohort;
      const shared =
        window
          ? await tx.sessionPlanCohort.findFirst({
              where: {
                planId: plan.id,
                date: window.date,
                startMin: window.startMin,
                endMin: window.endMin,
                roomId: window.roomId,
                online: window.online,
                status: "SCHEDULED",
                id: { not: original.id },
              },
            })
          : null;
      if (window && (shared || (clockChanged && protectedPeople.length))) {
        // A shared clock does not transfer one learner's explicit agreement to peers.
        // Restoration can rejoin an exact agreed sibling without changing the
        // weekly clock. Keep that lesson's UID and retire the emptied source.
        cohort = shared
          ? await tx.sessionPlanCohort.update({
              where: { id: shared.id },
              data: { version: { increment: 1 } },
            })
          : await tx.sessionPlanCohort.create({
              data: { planId: plan.id, ...window },
            });
        await tx.sessionPlanParticipant.updateMany({
          where: { id: { in: ordinaryIds } },
          data: {
            cohortId: cohort.id,
            status: "SCHEDULED",
            calendarSuppressed: false,
            version: { increment: 1 },
          },
        });
        await tx.sessionPlanCohort.update({
          where: { id: original.id },
          data: {
            status: protectedPeople.length ? "SCHEDULED" : "CANCELLED",
            sourceInvalidated: false,
            version: { increment: 1 },
          },
        });
        await reconcileCohortExcuses(tx, {
          cohortId: original.id,
          tuteeIds: ordinaryTuteeIds,
          reason: timeChanged
            ? "Session rescheduled to a different date or time."
            : "Session moved to another cohort.",
          now,
          notifiedRemovalReviewTuteeIds,
        });
        if (shared) {
          await reconcileCohortExcuses(tx, {
            cohortId: shared.id,
            tuteeIds: ordinaryTuteeIds,
            includeRejected: true,
            reason: timeChanged
              ? "Session rescheduled to a shared cohort."
              : "Session moved to a shared cohort.",
            now,
            notifiedRemovalReviewTuteeIds,
          });
        }
      } else {
        cohort = await tx.sessionPlanCohort.update({
          where: { id: original.id },
          data: {
            ...(window ?? {}),
            status:
              window || protectedPeople.length ? "SCHEDULED" : "CANCELLED",
            sourceInvalidated: !window && !protectedPeople.length,
            version: { increment: 1 },
          },
        });
        await tx.sessionPlanParticipant.updateMany({
          where: { id: { in: ordinaryIds } },
          data: {
            status: window ? "SCHEDULED" : "CANCELLED",
            calendarSuppressed: !window,
            version: { increment: 1 },
          },
        });
        if (!window) {
          await reconcileCohortExcuses(tx, {
            cohortId: original.id,
            tuteeIds: ordinaryTuteeIds,
            reason: "Session cancelled due to schedule or calendar update.",
            now,
            notifiedRemovalReviewTuteeIds,
          });
        } else if (timeChanged) {
          await reconcileCohortExcuses(tx, {
            cohortId: original.id,
            tuteeIds: ordinaryTuteeIds,
            includeRejected: true,
            reason: "Session rescheduled to a different date or time.",
            now,
            notifiedRemovalReviewTuteeIds,
          });
        }
      }
      const currentPlan = await tx.sessionPlan.findUniqueOrThrow({
        where: { id: plan.id },
        include: planInclude,
      });
      await notifyPlanChange(
        tx,
        currentPlan,
        cohort,
        window ? "schedule_updated" : "cancelled",
        original.startsAt,
        ordinaryTuteeIds,
      );
      await audit(tx, plan.id, "weeklyPlanUpdated", true);
    }
    if (!deferred)
      await tx.sessionPlan.update({
        where: { id: plan.id },
        data: { sourceScheduleFingerprint: scheduleHash },
      });
  }
  return scheduleHash;
}

/** Check whether a cohort's effective timetable weekday still matches its plan.
 * Unmoved pre-cutover cohorts keep `originalDate`'s baseline weekday; pre-cutover
 * cohorts moved onto the pairing's new recurring slot (`cohortDate !== originalDate`)
 * match either their own date's baseline weekday or the pairing's `scheduleDayOfWeek`. */
export function cohortTimetableWeekdayMatchesPlan(
  effectiveTimetableWeekday: number | null,
  cohortDate: string,
  originalDate: string,
  scheduleDayOfWeek: number | null | undefined,
  preCutover: boolean,
): boolean {
  if (preCutover && cohortDate !== originalDate) {
    if (effectiveTimetableWeekday === null) return false;
    return (
      effectiveTimetableWeekday === baselineCalendarWeekday(cohortDate) ||
      (scheduleDayOfWeek != null &&
        effectiveTimetableWeekday === scheduleDayOfWeek)
    );
  }
  return timetableWeekdayMatchesPlan(
    effectiveTimetableWeekday,
    originalDate,
    scheduleDayOfWeek,
    preCutover,
  );
}

/** Automatic publication only materializes sessions that have not started yet,
 * matching `validateTarget`'s future-start invariant so already-started or
 * in-progress windows (`startsAt <= now < endsAt`) are never fabricated or
 * turned into permanent CANCELLED tombstones. */
export function isAutoPublicationWindowEligible(
  window: { startsAt: Date; endsAt: Date },
  now: Date,
): boolean {
  return window.startsAt.getTime() > now.getTime();
}

/** Idempotent publication only inserts new dates; no weekly refresh rewrites an exception. */
export async function ensureSessionPlanningWindow(
  db: DomainDb,
  now = new Date(),
  options: { force?: boolean; prelockedUsers?: boolean; skipLocksWhenClean?: boolean } = {},
) {
  if (options.skipLocksWhenClean && !options.force && !options.prelockedUsers) {
    const [probe] = await db.$queryRaw<{
      valid: boolean;
      id: string | null;
      publicationVersion: number | null;
      windowStart: string | null;
      prepareEnd: string | null;
      timeZone: string | null;
      unavailable: number | null;
      normalized: number | null;
      programTimeZone: string | null;
      hasDirty: boolean;
    }[]>`
      SELECT
        public.scheduling_verify_maintenance_triggers() AS valid,
        s.id,
        s."publicationVersion",
        s."windowStart",
        s."prepareEnd",
        s."timeZone",
        s.unavailable,
        s.normalized,
        ps."timeZone" AS "programTimeZone",
        EXISTS (
          SELECT 1 FROM public."SchedulingDirtyEvent" e
          WHERE e."publicationPending"
        ) AS "hasDirty"
      FROM (SELECT 1) seed
      LEFT JOIN public."SchedulingMaintenanceState" s ON s.id = 'program'
      LEFT JOIN public."ProgramSettings" ps ON ps.id = 'program'`;
    if (probe?.valid && probe.id !== null && !probe.hasDirty) {
      const timeZone = probe.programTimeZone ?? DEFAULT_TIME_ZONE;
      const weeks = planningWeeks(now, timeZone);
      if (
        probe.publicationVersion === SCHEDULING_MAINTENANCE_VERSION &&
        probe.windowStart === weeks.start &&
        probe.prepareEnd === weeks.prepareEnd &&
        probe.timeZone === timeZone
      ) {
        return {
          ...weeks,
          timeZone,
          unavailable: probe.unavailable ?? 0,
          normalized: probe.normalized ?? 0,
        };
      }
    }
  }
  return inSchedulingMaintenanceTransaction(db, async (tx) => {
    if (!options.prelockedUsers) {
      await lockPlanningPrerequisites(tx);
    }
    return runSessionPlanningWindow(tx, now, options.force === true);
  });
}

/** Active tutors can explicitly reconcile dated sessions from current pairings
 * without exposing program-wide publisher counters. */
export async function refreshTutorSessionPlanning(
  db: DomainDb,
  actor: Actor,
  now = new Date(),
) {
  if (!actor.tutorId)
    fail("An active tutor account is required.", "FORBIDDEN");
  return inSchedulingMaintenanceTransaction(db, async (tx) => {
    await lockPlanningPrerequisites(tx, [actor.id]);
    await lockPolicy(tx, "tutor-policy");
    await requireTutor(tx, actor, actor.tutorId!);
    const publication = await runSessionPlanningWindow(tx, now, true);
    return {
      refreshedAt: now,
      windowStart: publication.start,
      windowEnd: publication.end,
      preparedThrough: publication.prepareEnd,
    };
  });
}

async function runSessionPlanningWindow(
  tx: TransactionDb,
  now: Date,
  force: boolean,
) {
  await lockSessionPlanning(tx);
  const timeZone = await getProgramTimeZone(tx);
  const weeks = planningWeeks(now, timeZone);
  const maintenance = await readSchedulingMaintenance(tx, {
    ...weeks,
    timeZone,
  });
  if (maintenance.current && !force)
    return {
      ...weeks,
      timeZone,
      unavailable: maintenance.unavailable,
      normalized: maintenance.normalized,
    };
  const affected = await tx.sessionPlanAssignment.findMany({
    where: {
      plan: {
        OR: [
          {
            cohorts: {
              some: {
                startsAt: { gt: now },
                status: { not: "RECORDED" },
                sessions: { none: {} },
                OR: [
                  { status: "SCHEDULED" },
                  { participants: { some: { OR: [{ calendarSuppressed: true }, { tutoringPauseSuppressed: true }] } } },
                ],
              },
            },
          },
          {
            requests: {
              some: { status: { in: ["PENDING", "SPLIT_REQUESTED"] } },
            },
          },
        ],
      },
    },
    select: { pairingId: true },
    distinct: ["pairingId"],
  });
  if (affected.length)
    await invalidateSessionPlansForPairings(
      tx,
      affected.map((row) => row.pairingId),
      now,
      { prelockedUsers: true },
    );
  const rows = await tx.pairing.findMany({
    where: {
      id: { notIn: await supersededPairingIds(tx) },
      term: { active: true },
      tutor: { status: "ACTIVE" },
    },
    include: {
      group: { select: { primaryPairingId: true } },
      term: true,
      tutees: {
        where: { tutee: { status: { not: "INACTIVE" } } },
        select: { tuteeId: true },
      },
    },
    orderBy: { id: "asc" },
  });
  let unavailable = 0;
  let warmUnavailable = 0;
  let normalized = 0;
  const overrides = await tx.schoolCalendarDay.findMany();
  // Reuse immutable calculations within publication. Keep live conflict and
  // authority reads outside these caches, including the validation calendar.
  const computation: PlanningComputation = {
    calendar: createSchoolCalendarSnapshot(overrides),
    parseDateTime: createProgramDateTimeParser(),
    tutoringPauses: await pauseRanges(tx),
    refreshSchedules: await readSessionRefreshSchedules(tx),
  };
  await reconcileTutoringPauses(tx, computation.tutoringPauses ?? [], now);
  await reconcileSessionRefreshBoundaries(tx, computation.refreshSchedules!, now);
  const publicationNotices: PublicationNotice[] = [];
  const evidencePairingIds = await pairingEvidenceIds(tx, rows.map((row) => row.id));
  const publicationRoster = await readRecordedOccurrences(
    tx, evidencePairingIds, weeks.start, weeks.prepareEnd,
  );
  const continuationPairingIds = await readContinuationPairingIds(tx, evidencePairingIds);
  const successorRows = await tx.pairingExecutionSuccessor.findMany({ where: { sourcePairingId: { in: evidencePairingIds } } });
  for (;;) {
    const before = continuationPairingIds.size;
    for (const successor of successorRows) if (continuationPairingIds.has(successor.sourcePairingId)) continuationPairingIds.add(successor.targetPairingId);
    if (before === continuationPairingIds.size) break;
  }
  for (const entry of pairingEntries(rows)) {
    const primary = entry.primary;
    const prefix = `regular:${primary.termId}:${entry.id}:`;
    const awaitingSchedule =
      entry.groupStatus === "awaiting" ||
      (!entry.groupId && !primary.scheduleConfirmed);
    if (awaitingSchedule) {
      // Unconfirmed schedules suppress ordinary future lessons while preserving
      // explicitly agreed exceptions, without treating awaiting work as broken.
      await reconcileOrdinaryPlans(tx, prefix, null, timeZone, computation, now);
      continue;
    }
    if (entry.groupStatus === "needsRepair") {
      await reconcileOrdinaryPlans(tx, prefix, null, timeZone, computation, now);
      unavailable++;
      warmUnavailable++;
      continue;
    }
    const currentPairingIds = entry.pairings.map((row) => row.id);
    const predecessors = (await pairingEvidenceIds(tx, currentPairingIds)).filter((id) => !currentPairingIds.includes(id));
    const inheritedDates = new Set(predecessors.length ? (await tx.sessionPlan.findMany({ where: { assignments: { some: { pairingId: { in: predecessors } } }, originalDate: { gte: weeks.start, lte: weeks.prepareEnd } }, select: { originalDate: true } })).map((row) => row.originalDate) : []);
    if (!primary.tutees.length || primary.startMin > 1395) {
      unavailable++;
      warmUnavailable++;
      continue;
    }
    if (primary.endMin - primary.startMin !== 45) normalized++;
    const scheduleHash = await reconcileOrdinaryPlans(
      tx,
      prefix,
      primary,
      timeZone,
      computation,
      now,
    );
    const rosterHash = fingerprint(
      entry.pairings.map((row) => [
        row.id,
        row.subject,
        row.tutees.map((item) => item.tuteeId).sort(),
      ]),
    );
    const candidates: { date: string; generationKey: string }[] = [];
    let termStart: string | undefined;
    let termEnd: string | undefined;
    const continuing = entry.pairings.every((pairing) =>
      continuationPairingIds.has(pairing.id),
    );
    const publications = continuing
      ? latestContinuationPublications(
          await tx.sessionPlan.findMany({
            where: { generationKey: { startsWith: prefix }, kind: "REGULAR" },
            include: planInclude,
          }),
        )
      : null;
    const regularPlans = continuing
      ? []
      : await tx.sessionPlan.findMany({
          where: {
            generationKey: { startsWith: prefix },
            originalDate: { gte: weeks.start, lte: weeks.prepareEnd },
            kind: "REGULAR",
          },
          select: { generationKey: true, sourceScheduleFingerprint: true },
        });
    for (
      let date = weeks.start;
      date <= weeks.prepareEnd;
      date = addPlanningDays(date, 1)
    ) {
      // Do not publish new regular sessions before the recurring slot's effective Monday.
      if (primary.scheduleEffectiveFrom && date < primary.scheduleEffectiveFrom)
        continue;
      // The original publication/event identity survives execution transfer,
      // including cancelled or moved commitments. Only later dates publish anew.
      if (inheritedDates.has(date)) continue;
      const day = computation.calendar.resolve(date);
      const pausedClosedSource = !day.isSchoolDay &&
        isRegularTutoringPaused(date, computation.tutoringPauses ?? []) &&
        (new Date(`${date}T00:00:00Z`).getUTCDay() || 7) === primary.dayOfWeek;
      if (
        !pausedClosedSource && (!day.isSchoolDay ||
        day.effectiveTimetableWeekday !== primary.dayOfWeek)
      )
        continue;
      if (
        (primary.term.startDate &&
          date <
            (termStart ??= storedCalendarDateKey(primary.term.startDate))) ||
        (primary.term.endDate &&
          date > (termEnd ??= storedCalendarDateKey(primary.term.endDate)))
      )
        continue;
      if (continuing) {
        // Only explicit consent deltas retain the current publication. Manual
        // roster or grouping edits replace cancelled future plans with a new revision.
        const continuationKey = `${prefix}${date}:continuation`;
        const previous = publications?.get(continuationKey);
        if (
          previous &&
          previous.sourceScheduleFingerprint !== INVALIDATED_SCHEDULE_FINGERPRINT &&
          (await assignmentSourceMatches(tx, previous))
        )
          continue;
        const generationKey = `${continuationKey}:${previous ? continuationPublication(previous)!.revision + 1 : 0}`;
        candidates.push({ date, generationKey });
      } else {
        const baseKey = `${prefix}${date}:${rosterHash}`;
        let latestRevision = -1;
        let latestInvalidated = false;
        for (const existingPlan of regularPlans) {
          const revision = regularPublicationRevision(
            existingPlan.generationKey,
            baseKey,
          );
          if (revision !== null && revision > latestRevision) {
            latestRevision = revision;
            latestInvalidated =
              existingPlan.sourceScheduleFingerprint ===
              INVALIDATED_SCHEDULE_FINGERPRINT;
          }
        }
        // Active, moved, paused and participant-cancelled plans suppress
        // regeneration; only source-invalidated shapes mint a fresh revision.
        if (latestRevision >= 0 && !latestInvalidated) continue;
        const generationKey =
          latestRevision >= 0 ? `${baseKey}:r${latestRevision + 1}` : baseKey;
        candidates.push({ date, generationKey });
      }
    }
    // At most 21 keys per entry. Cancelled/moved plans also suppress regeneration.
    const existing = new Set(
      candidates.length
        ? (
            await tx.sessionPlan.findMany({
              where: {
                generationKey: {
                  in: candidates.map((row) => row.generationKey),
                },
              },
              select: { generationKey: true },
            })
          ).map((row) => row.generationKey)
        : [],
    );
    for (const { date, generationKey } of candidates) {
      if (existing.has(generationKey)) continue;
      let window: ReturnType<typeof plannedWindow>;
      try {
        window = plannedWindow(
          {
            date,
            startMin: primary.startMin,
            roomId: primary.roomId,
            online: false,
          },
          timeZone,
          computation.parseDateTime,
        );
      } catch {
        unavailable++;
        warmUnavailable++;
        continue;
      }
      // Launch/catch-up never fabricates already-started or past appointments,
      // avoiding permanent CANCELLED tombstones when validateTarget requires startsAt > now.
      if (!isAutoPublicationWindowEligible(window, now)) continue;
      // A reviewed future refresh bounds automatic commitments without turning
      // an expected period boundary into a publication failure/tombstone.
      if (sessionExceedsRefresh(window, computation.refreshSchedules?.get(primary.termId))) continue;
      const planId = randomUUID(),
        cohortId = randomUUID();
      const roster = publicationRoster(entry.pairings, date, window.startsAt);
      if (!roster.length) continue;
      // Both inserts keep database defaults and recovery triggers. No returned
      // plan row is needed: validation uses these immutable publication facts.
      await tx.sessionPlan.createMany({
        data: {
          id: planId,
          generationKey,
          tutorId: primary.tutorId,
          termId: primary.termId,
          originalDate: date,
          timeZone,
          sourceScheduleFingerprint: scheduleHash,
          sourceFingerprint: rosterHash,
        },
      });
      await tx.sessionPlanAssignment.createMany({
        data: entry.pairings.map((row, index) => ({
          planId,
          pairingId: row.id,
          subject: row.subject,
          tuteeIds: row.tutees.map((item) => item.tuteeId),
          primary: index === 0,
        })),
      });
      existing.add(generationKey);
      const tutoringPaused = isRegularTutoringPaused(date, computation.tutoringPauses ?? []);
      const schoolSuppressed = !computation.calendar.resolve(date).isSchoolDay;
      let available = !tutoringPaused;
      // Validation needs only immutable publication facts; don't hydrate the
      // complete plan/roster/account graph twice for each newly inserted date.
      const plan: ValidationPlan = {
        id: planId,
        tutorId: primary.tutorId,
        termId: primary.termId,
        originalDate: date,
        timeZone,
        term: primary.term,
        assignments: entry.pairings.map((row) => ({ pairingId: row.id })),
      };
      const candidate = {
        id: cohortId,
        planId,
        ...window,
        rescheduled: false,
        sourceInvalidated: false,
        refreshSuppressed: false,
        status: "SCHEDULED",
        version: 1,
        createdAt: now,
        updatedAt: now,
      };
      if (!tutoringPaused) {
        try {
          // Read a fresh coherent context after this plan's assignment and all
          // preceding reservations. Never preinsert later candidate assignments:
          // their existence would hide unmaterialized recurring commitments.
          const publication = await readPublicationValidationSnapshot(tx, {
            tutorId: plan.tutorId,
            termId: plan.termId,
            originalDate: plan.originalDate,
            participantIds: roster,
            // A narrowing hint only: the statement rereads the calendar and
            // falls back to an unfiltered snapshot if the hint is no longer true.
            weekdayHint:
              computation.calendar.resolve(date).effectiveTimetableWeekday ?? 0,
            now,
            ...window,
          });
          await validateTarget(
            tx,
            plan,
            window,
            roster,
            candidate,
            "ALL",
            undefined,
            now,
            computation,
            false,
            publication,
          );
        } catch (error) {
          if (!(error instanceof TRPCError)) throw error;
          available = false;
          unavailable++;
        }
      }
      const published = await tx.sessionPlanCohort.create({
        data: {
          id: cohortId,
          planId,
          ...window,
          status: available ? "SCHEDULED" : "CANCELLED",
          sourceInvalidated: !available && (!tutoringPaused || schoolSuppressed),
        },
      });
      await tx.sessionPlanParticipant.createMany({
        data: roster.map((tuteeId) => ({
          planId,
          tuteeId,
          cohortId,
          status: available ? "SCHEDULED" : "CANCELLED",
          calendarSuppressed: (!available && !tutoringPaused) || schoolSuppressed,
          tutoringPauseSuppressed: tutoringPaused,
        })),
      });
      publicationNotices.push(
        capturePublicationNotice({
          tutorId: primary.tutorId,
          timeZone,
          subjects: entry.pairings.map((row) => row.subject),
          assignments: entry.pairings.map((row) => ({
            pairingId: row.id,
            subject: row.subject,
            tuteeIds: row.tutees.map((item) => item.tuteeId),
          })),
          tuteeIds: roster,
          cohort: published,
          event: available ? "schedule_updated" : "cancelled",
          ...(tutoringPaused && !schoolSuppressed ? {
            tutoringPause: tutoringPauseNoticeRange(date, computation.tutoringPauses ?? []),
          } : {}),
        }),
      );
    }
  }
  // Only non-actionable new-publication notices are deferred. Resolve current
  // contact destinations once at finalization; delivery rechecks admission.
  // Any failure still rolls back the complete publication transaction.
  await queuePublicationNotices(tx, publicationNotices);
  // Preserve the old next-call counters: a newly published cancellation is
  // counted on this call only; invalid unmaterialized groups/clocks recur.
  // Only pre-pass IDs are acknowledged. Our own dated writes remain dirty for
  // one further pass; concurrently committed or late-ID events cannot be lost.
  await acknowledgeSchedulingPublication(tx, {
    eventIds: maintenance.eventIds,
    stateRevision: maintenance.stateRevision,
    ...weeks,
    timeZone,
    unavailable: warmUnavailable,
    normalized,
  });
  return { ...weeks, timeZone, unavailable, normalized };
}

async function sourceStatusAllowsRequest(
  tx: TransactionDb,
  source: Awaited<ReturnType<typeof loadCohort>>,
  requestKind: string,
  participantIds?: readonly string[],
): Promise<boolean> {
  if (source.status === "SCHEDULED") return true;
  if (source.status === "RECORDED" || requestKind === "CANCEL") return false;
  const scopedParticipants = source.plan.participants.filter(
    (person) =>
      person.cohortId === source.id &&
      (!participantIds || participantIds.includes(person.tuteeId)),
  );
  // Every requested learner must still belong to this cancelled source cohort
  // (e.g. a learner moved off via applyNewSessionSchedule must not inherit a
  // remaining suppressed co-tutee's holiday/pause eligibility).
  if (
    participantIds &&
    (!participantIds.length ||
      !participantIds.every((id) =>
        scopedParticipants.some((person) => person.tuteeId === id),
      ))
  ) {
    return false;
  }
  if (
    requestKind === "EXTRA" &&
    isExtraSourcePlan(source.plan) &&
    !source.sourceInvalidated &&
    !source.refreshSuppressed &&
    scopedParticipants.length > 0
  ) {
    return true;
  }
  const sourceCalendar = resolvePlanningTimetableDay(
    source.date,
    await tx.schoolCalendarDay.findMany(),
  );
  const primaryAssignment =
    source.plan.assignments.find((row) => row.primary) ??
    source.plan.assignments[0];
  const sourcePairing = primaryAssignment
    ? await tx.pairing.findUnique({
        where: {
          id: await executionPairingId(tx, primaryAssignment.pairingId),
        },
        select: { dayOfWeek: true, scheduleEffectiveFrom: true },
      })
    : null;
  const sourcePreCutover = Boolean(
    sourcePairing?.scheduleEffectiveFrom &&
      source.plan.originalDate < sourcePairing.scheduleEffectiveFrom &&
      source.date < sourcePairing.scheduleEffectiveFrom,
  );
  const calendarSuppressed =
    (source.sourceInvalidated ||
      (participantIds
        ? scopedParticipants.every((person) => person.calendarSuppressed)
        : scopedParticipants.some((person) => person.calendarSuppressed))) &&
    source.plan.kind === "REGULAR" &&
    !source.rescheduled &&
    (!sourceCalendar.isSchoolDay ||
      !cohortTimetableWeekdayMatchesPlan(
        sourceCalendar.effectiveTimetableWeekday,
        source.date,
        source.plan.originalDate,
        sourcePairing?.dayOfWeek,
        sourcePreCutover,
      ));
  if (calendarSuppressed) return true;
  const tutoringPauseSuppressed =
    (participantIds
      ? scopedParticipants.every((person) => person.tutoringPauseSuppressed)
      : scopedParticipants.some((person) => person.tutoringPauseSuppressed)) &&
    isRegularTutoringPaused(source.date, await pauseRanges(tx));
  return tutoringPauseSuppressed;
}

/** Reconcile other pending requests referencing a cohort whose start moved earlier
 * in-place or whose status transitioned to CANCELLED, clamping stale offer cutoffs
 * and response deadlines or closing requests whose source/cutoff is no longer live. */
async function reconcileCohortPendingRequests(
  tx: TransactionDb,
  cohortId: string,
  now: Date,
  excludeRequestId?: string,
) {
  const pending = await tx.sessionPlanningRequest.findMany({
    where: {
      cohortId,
      status: { in: ["PENDING", "SPLIT_REQUESTED"] },
      ...(excludeRequestId ? { id: { not: excludeRequestId } } : {}),
    },
    include: requestInclude,
  });
  if (!pending.length) return;
  const cohort = await loadCohort(tx, cohortId);
  for (const req of pending) {
    if (
      !(await sourceStatusAllowsRequest(
        tx,
        cohort,
        req.kind,
        ids(req.participantIds),
      ))
    ) {
      await closeRequest(tx, req, "STALE", "stale", now);
      continue;
    }
    if (req.status === "SPLIT_REQUESTED") {
      if (cohort.startsAt <= now) {
        await closeRequest(tx, req, "EXPIRED", "expired", now);
      }
      continue;
    }
    const offer = req.offers.find((row) => row.id === req.currentOfferId);
    if (!offer) continue;
    const clampedCutoff = effectiveOfferCutoffAt(
      offer.cutoffAt,
      offer.startsAt,
      cohort.startsAt,
    );
    if (clampedCutoff.getTime() < offer.cutoffAt.getTime()) {
      await tx.sessionPlanningOffer.update({
        where: { id: offer.id },
        data: { cutoffAt: clampedCutoff },
      });
      await tx.sessionPlanningResponse.updateMany({
        where: {
          offerId: offer.id,
          state: "PENDING",
          deadline: { gte: clampedCutoff },
        },
        data: { deadline: null },
      });
    }
    if (clampedCutoff <= now) {
      const pausedTarget = await offerRequiresExplicitAgreement(tx, offer);
      const missedAutomaticWindow =
        !pausedTarget &&
        offer.responses.some(
          (response) =>
            response.state === "PENDING" &&
            response.deliveredAt &&
            response.deadline &&
            response.deadline < clampedCutoff,
        );
      await closeRequest(
        tx,
        req,
        "EXPIRED",
        missedAutomaticWindow ? "deadline_missed" : "expired",
        now,
      );
    }
  }
}

async function makeOffer(
  tx: TransactionDb,
  requestId: string,
  authorKey: string,
  time: PlanningTime,
  now: Date,
  matchedKey?: string,
) {
  const request = await reloadRequest(tx, requestId);
  const source = await loadCohort(tx, request.cohortId);
  const people = ids(request.participantIds);
  if (
    source.startsAt <= now ||
    !(await sourceStatusAllowsRequest(tx, source, request.kind, people))
  ) {
    fail(
      "The original session has started or is no longer available for scheduling.",
      "CONFLICT",
    );
  }
  // A cancellation refers to the existing commitment; it neither searches for
  // another room nor reserves a new interval while participants decide.
  const window =
    request.kind === "CANCEL"
      ? {
          date: source.date,
          startMin: source.startMin,
          endMin: source.endMin,
          startsAt: source.startsAt,
          endsAt: source.endsAt,
          roomId: source.roomId,
          online: source.online,
        }
      : await validateTarget(
          tx,
          request.plan,
          time,
          people,
          source,
          request.scope,
          requestId,
          now,
        );
  let effectiveSourceStartsAt = source.startsAt;
  // Pairing-backed extra proposals use a synthetic anchor cohort whose clock
  // tracks the latest proposed/countered extra window so counteroffers or split
  // child offers on a later date are never prematurely cut off by an earlier offer.
  if (
    request.kind === "EXTRA" &&
    isExtraSourcePlan(source.plan) &&
    window.startsAt.getTime() > source.startsAt.getTime()
  ) {
    await tx.sessionPlanCohort.update({
      where: { id: source.id },
      data: {
        date: window.date,
        startMin: window.startMin,
        endMin: window.endMin,
        startsAt: window.startsAt,
        endsAt: window.endsAt,
      },
    });
    effectiveSourceStartsAt = window.startsAt;
  }
  const cutoffAt = new Date(
    Math.min(effectiveSourceStartsAt.getTime(), window.startsAt.getTime()),
  );
  if (cutoffAt <= now) {
    fail("This proposal's cutoff has already passed.", "CONFLICT");
  }
  const sequence = request.offers.length + 1;
  const offerId = randomUUID();
  // The caller's own policy was already checked by requireTutor or respondingActor;
  // any remaining tutee-policy failure belongs to a participating tutee.
  const audience = await recipients(tx, request.plan, people, true, {
    policyMessage: PARTICIPANT_TUTEE_POLICY_REQUIRED_ERROR,
  });
  await tx.sessionPlanningOffer.create({
    data: {
      id: offerId,
      requestId,
      sequence,
      authorKey,
      ...window,
      cutoffAt,
      responses: {
        create: audience.map((recipient) => ({
          actorKey: recipient.actorKey,
          actorUserId: recipient.user.id,
          state:
            recipient.actorKey === authorKey ||
            recipient.actorKey === matchedKey
              ? "ACCEPTED"
              : "PENDING",
          acceptedBy:
            recipient.actorKey === authorKey
              ? "AUTHOR"
              : recipient.actorKey === matchedKey
                ? "MATCHED"
                : null,
          respondedAt:
            recipient.actorKey === authorKey ||
            recipient.actorKey === matchedKey
              ? now
              : null,
        })),
      },
    },
  });
  await tx.sessionPlanningRequest.update({
    where: { id: requestId },
    data: { currentOfferId: offerId, version: { increment: 1 } },
  });
  const current = await reloadRequest(tx, requestId);
  await notice(tx, current, sequence === 1 ? "proposed" : "countered");
  return current;
}

async function closeRequest(
  tx: TransactionDb,
  request: Request,
  status: string,
  event: string,
  now: Date,
  subjectPlanOverride?: Pick<NoticePlan, "assignments" | "continuationMembers">,
) {
  await tx.sessionPlanningRequest.update({
    where: { id: request.id },
    data: { status, version: { increment: 1 } },
  });
  await notice(
    tx,
    await reloadRequest(tx, request.id),
    event,
    undefined,
    subjectPlanOverride,
  );
  await audit(tx, request.id, event, true);
  void now;
}

async function finishAgreement(
  tx: TransactionDb,
  request: Request,
  now: Date,
  automatic = false,
) {
  const offer = request.offers.find((row) => row.id === request.currentOfferId);
  if (!offer) return;
  if (offer.responses.some((row) => row.state !== "ACCEPTED")) return;
  const pausedTarget = await offerRequiresExplicitAgreement(tx, offer);
  if (pausedTarget) {
    for (const response of offer.responses)
      if (!(await affirmativeResponseProvenance(tx, request, offer, response))) return;
    const audience = await recipients(
      tx,
      request.plan,
      ids(request.participantIds),
      true,
      {
        checkPolicy: !automatic,
        policyMessage: PARTICIPANT_TUTEE_POLICY_REQUIRED_ERROR,
      },
    );
    const owners = await executionResponseOwnerIds(tx, offer.responses.map((row) => row.id));
    if (!audience.every((actor) => offer.responses.some((response) => response.actorKey === actor.actorKey &&
      (owners.get(response.id) ?? response.actorUserId) === actor.user.id))) {
      await closeRequest(tx, request, "STALE", "stale", now);
      return;
    }
  }
  const source = await loadCohort(tx, request.cohortId);
  if (source.refreshSuppressed || sessionRefreshSuppressed(source,
    (await readSessionRefreshSchedules(tx)).get(source.plan.termId), now)) {
    await closeRequest(tx, request, "STALE", "stale", now);
    return;
  }
  const people = ids(request.participantIds);
  if (
    !(await sourceIsCurrent(tx, request.plan)) ||
    !(await sourceStatusAllowsRequest(tx, source, request.kind, people)) ||
    source.startsAt <= now ||
    offer.startsAt <= now ||
    offer.cutoffAt <= now
  ) {
    await closeRequest(tx, request, "STALE", "stale", now);
    return;
  }
  if (request.kind === "CANCEL") {
    // Agreement cancels only the captured extra-session audience. A changed
    // dated commitment requires a new review, never a cancellation of its successor.
    if (
      source.plan.kind !== "EXTRA" ||
      source.status !== "SCHEDULED" ||
      source.date !== offer.date ||
      source.startMin !== offer.startMin ||
      source.endMin !== offer.endMin ||
      source.roomId !== offer.roomId ||
      source.online !== offer.online ||
      source.startsAt.getTime() !== offer.startsAt.getTime() ||
      source.endsAt.getTime() !== offer.endsAt.getTime() ||
      people.some(
        (id) =>
          !source.plan.participants.some(
            (person) =>
              person.tuteeId === id &&
              person.cohortId === source.id &&
              person.status === "SCHEDULED",
          ),
      ) ||
      (await tx.session.count({ where: { planningCohortId: source.id } }))
    ) {
      await closeRequest(tx, request, "STALE", "stale", now);
      return;
    }
    await tx.sessionPlanParticipant.updateMany({
      where: {
        planId: source.planId,
        cohortId: source.id,
        tuteeId: { in: people },
      },
      data: {
        status: "CANCELLED",
        calendarSuppressed: false,
        tutoringPauseSuppressed: false,
        version: { increment: 1 },
      },
    });
    const remaining = await tx.sessionPlanParticipant.count({
      where: { cohortId: source.id, status: "SCHEDULED" },
    });
    await tx.sessionPlanCohort.update({
      where: { id: source.id },
      data: {
        status: remaining ? "SCHEDULED" : "CANCELLED",
        version: { increment: 1 },
      },
    });
    await reconcileCohortExcuses(tx, {
      cohortId: source.id,
      tuteeIds: people,
      reason: "Extra session cancelled by agreement.",
      now,
    });
    if (!remaining) {
      await reconcileCohortPendingRequests(tx, source.id, now, request.id);
    }
    await closeRequest(tx, request, "ACCEPTED", "cancelled", now);
    return;
  }
  let resolvedRoomId = offer.roomId;
  try {
    const validated = await validateTarget(
      tx,
      request.plan,
      offer,
      people,
      source,
      request.scope,
      request.id,
      now,
    );
    resolvedRoomId = validated.roomId;
  } catch (error) {
    if (!(error instanceof TRPCError)) throw error;
    await closeRequest(tx, request, "STALE", "stale", now);
    return;
  }
  let targetPlanId = request.planId;
  let extraActivePairingIds: Set<string> | null = null;
  if (request.kind === "EXTRA") {
    const generationKey = `extra:${request.parentRequestId ?? request.id}`;
    const extraAssignments = request.plan.assignments
      .map((row) => ({
        pairingId: row.pairingId,
        subject: row.subject,
        tuteeIds: assignmentRoster(request.plan, row),
        primary: row.primary,
      }))
      .filter((row) => row.tuteeIds.length > 0);
    if (!extraAssignments.length) {
      await closeRequest(tx, request, "STALE", "stale", now);
      return;
    }
    if (!extraAssignments.some((row) => row.primary)) {
      extraAssignments.sort((a, b) => a.pairingId.localeCompare(b.pairingId));
      extraAssignments[0]!.primary = true;
    }
    extraActivePairingIds = new Set(
      extraAssignments.map((row) => row.pairingId),
    );
    const extra = await tx.sessionPlan.upsert({
      where: { generationKey },
      update: {},
      create: {
        generationKey,
        tutorId: request.plan.tutorId,
        termId: request.plan.termId,
        originalDate: offer.date,
        timeZone: request.plan.timeZone,
        kind: "EXTRA",
        sourceFingerprint: request.plan.sourceFingerprint,
        continuationMembers: {
          create: request.plan.continuationMembers
            .filter((member) => extraActivePairingIds!.has(member.pairingId))
            .map((member) => ({
              pairingId: member.pairingId,
              tuteeId: member.tuteeId,
              assignmentId: member.assignmentId,
              sourceSurveyId: member.sourceSurveyId,
              sourceTuteeId: member.sourceTuteeId,
              joinedAt: member.joinedAt,
              releasedAt: member.releasedAt,
            })),
        },
        assignments: {
          create: extraAssignments,
        },
      },
    });
    targetPlanId = extra.id;
  }
  const sourceRoster = request.plan.participants.filter(
    (person) =>
      person.cohortId === source.id &&
      (person.status === "SCHEDULED" || person.calendarSuppressed || person.tutoringPauseSuppressed),
  );
  const movesWholeCohort =
    request.kind !== "EXTRA" &&
    sourceRoster.length > 0 &&
    sourceRoster.every((person) => people.includes(person.tuteeId));
  const shared =
    request.kind !== "EXTRA" || request.parentRequestId
      ? await tx.sessionPlanCohort.findFirst({
          where: {
            planId: targetPlanId,
            date: offer.date,
            startMin: offer.startMin,
            endMin: offer.endMin,
            roomId: resolvedRoomId,
            online: offer.online,
            status: "SCHEDULED",
            id: { not: source.id },
          },
        })
      : null;
  const clocks = {
    date: offer.date,
    startMin: offer.startMin,
    endMin: offer.endMin,
    startsAt: offer.startsAt,
    endsAt: offer.endsAt,
    roomId: resolvedRoomId,
    online: offer.online,
  };
  const cohort =
    movesWholeCohort && !shared
      ? await tx.sessionPlanCohort.update({
          where: { id: source.id },
          data: {
            ...clocks,
            rescheduled: true,
            status: "SCHEDULED",
            sourceInvalidated: false,
            version: { increment: 1 },
          },
        })
      : (shared ??
        (await tx.sessionPlanCohort.create({
          data: {
            planId: targetPlanId,
            ...clocks,
            rescheduled: request.kind === "RESCHEDULE",
          },
        })));
  if (shared)
    await tx.sessionPlanCohort.update({
      where: { id: shared.id },
      data: { version: { increment: 1 } },
    });
  for (const tuteeId of people) {
    if (request.kind === "EXTRA")
      await tx.sessionPlanParticipant.create({
        data: { planId: targetPlanId, tuteeId, cohortId: cohort.id, scheduleOverride: true },
      });
    else
      await tx.sessionPlanParticipant.update({
        where: { planId_tuteeId: { planId: request.planId, tuteeId } },
        data: {
          cohortId: cohort.id,
          status: "SCHEDULED",
          scheduleOverride: true,
          calendarSuppressed: false,
          tutoringPauseSuppressed: false,
          version: { increment: 1 },
        },
      });
  }
  if (targetPlanId !== request.planId) {
    const execution = await tx.sessionPlanExecution.findUnique({ where: { planId: request.planId } });
    if (execution) {
      const copiedAssignments = extraActivePairingIds
        ? executionAssignments
            .parse(execution.assignments)
            .filter((row) => extraActivePairingIds.has(row.sourcePairingId))
        : (execution.assignments as Prisma.InputJsonValue);
      await tx.sessionPlanExecution.upsert({
        where: { planId: targetPlanId },
        create: {
          planId: targetPlanId,
          tutorId: execution.tutorId,
          assignments: copiedAssignments,
          receiptId: execution.receiptId,
        },
        update: {},
      });
      const originalMembers = await tx.sessionParticipantExecution.findMany({ where: { participantId: { in: request.plan.participants.map((row) => row.id) } } });
      const childMembers = await tx.sessionPlanParticipant.findMany({ where: { planId: targetPlanId } });
      for (const child of childMembers) {
        const original = request.plan.participants.find((row) => row.tuteeId === child.tuteeId);
        const authority = originalMembers.find((row) => row.participantId === original?.id);
        if (authority) await tx.sessionParticipantExecution.upsert({ where: { participantId: child.id }, create: { participantId: child.id, tuteeId: authority.tuteeId, sourceSurveyIds: authority.sourceSurveyIds, receiptId: execution.receiptId }, update: {} });
      }
    }
  }
  if (request.kind !== "EXTRA" && cohort.id !== source.id) {
    const remaining = await tx.sessionPlanParticipant.count({
      where: { cohortId: source.id, status: "SCHEDULED" },
    });
    const nextSourceStatus =
      remaining && !source.sourceInvalidated ? "SCHEDULED" : "CANCELLED";
    await tx.sessionPlanCohort.update({
      where: { id: source.id },
      data: {
        status: nextSourceStatus,
        version: { increment: 1 },
      },
    });
    const notifiedRemovalReviewTuteeIds = new Set<string>();
    await reconcileCohortExcuses(tx, {
      cohortId: source.id,
      tuteeIds: people,
      reason: "Session rescheduled to a new date or time.",
      now,
      notifiedRemovalReviewTuteeIds,
    });
    if (shared) {
      await reconcileCohortExcuses(tx, {
        cohortId: shared.id,
        tuteeIds: people,
        includeRejected: true,
        reason: "Session rescheduled to a shared cohort.",
        now,
        notifiedRemovalReviewTuteeIds,
      });
    }
    if (nextSourceStatus === "CANCELLED") {
      await reconcileCohortPendingRequests(tx, source.id, now, request.id);
    }
  } else if (request.kind !== "EXTRA" && cohort.id === source.id) {
    await reconcileCohortExcuses(tx, {
      cohortId: source.id,
      includeRejected: true,
      reason: "Session rescheduled to a new date or time.",
      now,
    });
    if (cohort.startsAt.getTime() < source.startsAt.getTime()) {
      await reconcileCohortPendingRequests(tx, source.id, now, request.id);
    }
  }
  await closeRequest(
    tx,
    request,
    "ACCEPTED",
    automatic && !pausedTarget ? "autoaccepted" : "accepted",
    now,
  );
}

/** Provider acceptance records delivery. A response starts a silence clock only
 * when neither live policy nor any already-admitted guidance required consent. */
export async function markSessionResponseDelivered(
  tx: TransactionDb,
  responseId: string,
  acceptedAt: Date,
  admittedExplicitOnly = false,
  admittedResponseWindowHours?: number,
) {
  await lockSessionPlanning(tx);
  const response = await tx.sessionPlanningResponse.findUnique({
    where: { id: responseId },
    include: { offer: { include: { request: { include: { plan: { select: { termId: true } } } } } } },
  });
  if (
    response?.state !== "PENDING" ||
    response.offer.request.status !== "PENDING" ||
    response.offer.request.currentOfferId !== response.offerId
  )
    return false;
  const source = await loadCohort(tx, response.offer.request.cohortId);
  const now = new Date();
  const refresh = (await readSessionRefreshSchedules(tx)).get(response.offer.request.plan.termId);
  if (
    source.refreshSuppressed ||
    sessionRefreshSuppressed(source, refresh, now) ||
    sessionExceedsRefresh(response.offer, refresh) ||
    !(await sourceStatusAllowsRequest(
      tx,
      source,
      response.offer.request.kind,
      ids(response.offer.request.participantIds),
    ))
  )
    return false;
  const effectiveCutoffAt = effectiveOfferCutoffAt(
    response.offer.cutoffAt,
    response.offer.startsAt,
    source.startsAt,
  );
  if (effectiveCutoffAt <= now) return false;
  const explicitOnly = admittedExplicitOnly || await offerRequiresExplicitAgreement(tx, response.offer);
  if (response.deliveredAt) {
    // A delayed normal completion must not outvote a stricter receipt admitted
    // concurrently, including a provider attempt whose acknowledgement was lost.
    if (explicitOnly && response.deadline)
      await tx.sessionPlanningResponse.update({ where: { id: response.id }, data: { deadline: null } });
    return false;
  }
  const windowHours = isValidResponseWindowHours(admittedResponseWindowHours)
    ? admittedResponseWindowHours
    : (await getProgramTimingSettings(tx)).sessionResponseWindowHours;
  await tx.sessionPlanningResponse.update({
    where: { id: response.id },
    data: {
      deliveredAt: acceptedAt,
      deadline: explicitOnly
        ? null
        : responseDeadline(
            acceptedAt,
            effectiveCutoffAt,
            sessionResponseWindowMs(windowHours),
          ),
    },
  });
  return true;
}

type SettleRequestResult = {
  timeoutVersion?: number;
  deferredPendingNoticeEvent?: "proposed" | "response_autoaccepted";
};

async function settleRequest(
  tx: TransactionDb,
  request: Request,
  now: Date,
  options?: { deferPendingNotice?: boolean },
): Promise<SettleRequestResult> {
  if (request.status !== "PENDING" && request.status !== "SPLIT_REQUESTED") return {};
  const refresh = (await readSessionRefreshSchedules(tx)).get(request.plan.termId);
  const source = await loadCohort(tx, request.cohortId);
  if (source.refreshSuppressed || sessionRefreshSuppressed(source, refresh, now)) {
    await closeRequest(tx, request, "STALE", "stale", now);
    return {};
  }
  const target = request.offers.find((row) => row.id === request.currentOfferId);
  if (target && sessionExceedsRefresh(target, refresh)) {
    await closeRequest(tx, request, "STALE", "stale", now);
    return {};
  }
  if (request.status === "SPLIT_REQUESTED") {
    if (source.startsAt <= now)
      await closeRequest(tx, request, "EXPIRED", "expired", now);
    else if (
      !(await sourceIsCurrent(tx, request.plan)) ||
      !(await sourceStatusAllowsRequest(
        tx,
        source,
        request.kind,
        ids(request.participantIds),
      ))
    )
      await closeRequest(tx, request, "STALE", "stale", now);
    return {};
  }
  if (request.status !== "PENDING") return {};
  const offer = request.offers.find((row) => row.id === request.currentOfferId);
  if (!offer) return {};
  const pausedTarget = await offerRequiresExplicitAgreement(tx, offer);
  if (
    !(await sourceIsCurrent(tx, request.plan)) ||
    !(await sourceStatusAllowsRequest(
      tx,
      source,
      request.kind,
      ids(request.participantIds),
    ))
  ) {
    await closeRequest(tx, request, "STALE", "stale", now);
    return {};
  }
  let audience: Awaited<ReturnType<typeof recipients>>;
  try {
    // Background sweeps must not mark pending requests STALE solely because a new
    // policy revision was published; interactive responses still enforce current consent.
    audience = await recipients(tx, request.plan, ids(request.participantIds), true, {
      checkPolicy: false,
    });
  } catch {
    await closeRequest(tx, request, "STALE", "stale", now);
    return {};
  }
  const responseOwners = await executionResponseOwnerIds(tx, offer.responses.map((row) => row.id));
  if (
    offer.responses.some(
      (response) =>
        !audience.some(
          (person) =>
            person.actorKey === response.actorKey &&
            person.user.id === (responseOwners.get(response.id) ?? response.actorUserId),
        ),
    )
  ) {
    await closeRequest(tx, request, "STALE", "stale", now);
    return {};
  }
  // Cutoff wins over late mail and late worker execution: short notice never invents consent.
  // Also guard against a stale offer.cutoffAt after an earlier in-place cohort move.
  const effectiveCutoffAt = effectiveOfferCutoffAt(
    offer.cutoffAt,
    offer.startsAt,
    source.startsAt,
  );
  if (effectiveCutoffAt <= now) {
    const missedAutomaticWindow = !pausedTarget && offer.responses.some(
      (response) =>
        response.state === "PENDING" &&
        response.deliveredAt &&
        response.deadline &&
        response.deadline < effectiveCutoffAt,
    );
    await closeRequest(
      tx,
      request,
      "EXPIRED",
      missedAutomaticWindow ? "deadline_missed" : "expired",
      now,
    );
    return {};
  }
  const unconfirmed = [];
  if (pausedTarget) for (const response of offer.responses)
    if (response.state === "ACCEPTED" && !(await affirmativeResponseProvenance(tx, request, offer, response))) unconfirmed.push(response.id);
  const changed = pausedTarget
    ? await tx.sessionPlanningResponse.updateMany({
        where: { offerId: offer.id, id: { in: unconfirmed }, state: "ACCEPTED" },
        data: { state: "PENDING", acceptedBy: null, respondedAt: null, deadline: null },
      })
    : await tx.sessionPlanningResponse.updateMany({
    where: {
      offerId: offer.id,
      state: "PENDING",
      deliveredAt: { not: null },
      deadline: { lte: now },
    },
    data: { state: "ACCEPTED", acceptedBy: "TIMEOUT", respondedAt: now },
  });
  // Time spent under an explicit-only pause cannot become silence consent when
  // the pause is later removed. Preserve delivery evidence, never restart clocks.
  const cleared = pausedTarget ? await tx.sessionPlanningResponse.updateMany({
    where: { offerId: offer.id, state: "PENDING", deadline: { not: null } },
    data: { deadline: null },
  }) : { count: 0 };
  let timeoutVersion: number | undefined;
  if (changed.count || cleared.count) {
    const updated = await tx.sessionPlanningRequest.update({
      where: { id: request.id },
      data: { version: { increment: 1 } },
    });
    if (!pausedTarget) timeoutVersion = updated.version;
  }
  const current = await reloadRequest(tx, request.id);
  await finishAgreement(tx, current, now, true);
  const latest = await reloadRequest(tx, request.id);
  const pendingNoticeEvent =
    (changed.count || cleared.count) && latest.status === "PENDING"
      ? pausedTarget
        ? ("proposed" as const)
        : ("response_autoaccepted" as const)
      : undefined;
  if (pendingNoticeEvent && !options?.deferPendingNotice)
    await notice(tx, latest, pendingNoticeEvent);
  return {
    timeoutVersion,
    deferredPendingNoticeEvent: options?.deferPendingNotice
      ? pendingNoticeEvent
      : undefined,
  };
}

export async function sweepSessionPlanning(
  db: DomainDb,
  now = new Date(),
  options: { onlyDueOrDirty?: boolean } = {},
) {
  return runSessionPlanningSweep(db, now, options);
}

async function settleSweepCandidates(
  db: DomainDb,
  candidates: readonly { id: string }[],
  now: Date,
  maintainRequestMetadata: boolean,
) {
  for (const candidate of candidates) {
    try {
      await inSchedulingMaintenanceTransaction(db, async (tx) => {
        await lockPlanningEntry(tx);
        const request = await reloadRequest(tx, candidate.id);
        await settleRequest(tx, request, now);
        await tx.sessionPlanningRequest.updateMany({
          where: {
            id: candidate.id,
            status: { in: ["PENDING", "SPLIT_REQUESTED"] },
          },
          data: {
            updatedAt: new Date(
              Math.max(now.getTime(), request.updatedAt.getTime() + 1),
            ),
          },
        });
        // Dirty metadata tracks completed checks; it never chooses visitors or
        // skips current-source settlement, fairness touches or recovery evidence.
        if (maintainRequestMetadata)
          await completeSchedulingInvalidation(tx, candidate.id);
      });
    } catch {
      console.error(
        "[session-planning] One request could not settle; remaining deadlines continue.",
      );
      await inSchedulingMaintenanceTransaction(db, async (tx) => {
        await lockPlanningEntry(tx);
        const current = await tx.sessionPlanningRequest.findUnique({
          where: { id: candidate.id },
          select: { updatedAt: true, status: true },
        });
        if (current) {
          await tx.sessionPlanningRequest.updateMany({
            where: {
              id: candidate.id,
              status: { in: ["PENDING", "SPLIT_REQUESTED"] },
            },
            data: {
              updatedAt: new Date(
                Math.max(now.getTime(), current.updatedAt.getTime() + 1),
              ),
            },
          });
          if (["PENDING", "SPLIT_REQUESTED"].includes(current.status))
            await retrySchedulingInvalidation(tx, candidate.id);
          else await completeSchedulingInvalidation(tx, candidate.id);
        } else await completeSchedulingInvalidation(tx, candidate.id);
      });
    }
  }
}

async function runSessionPlanningSweep(
  db: DomainDb,
  now: Date,
  options: { onlyDueOrDirty?: boolean } = {},
) {
  if (options.onlyDueOrDirty) {
    const [probe] = await db.$queryRaw<{
      metadataClean: boolean;
      hasDueRequest: boolean;
    }[]>`
      SELECT
        (
          public.scheduling_verify_maintenance_triggers()
          AND EXISTS (
            SELECT 1 FROM public."SchedulingMaintenanceState" s
            WHERE s.id = 'program'
              AND s."settlementVersion" = ${SCHEDULING_MAINTENANCE_VERSION}
              AND NOT s."settlementBatchActive"
          )
          AND NOT EXISTS (
            SELECT 1 FROM public."SchedulingDirtyEvent" e
            WHERE e."settlementPending"
          )
        ) AS "metadataClean",
        EXISTS (
          SELECT 1
          FROM "SessionPlanningRequest" r
          LEFT JOIN "SessionPlanningOffer" o ON o.id = r."currentOfferId"
          LEFT JOIN "SessionPlanCohort" c ON c.id = r."cohortId"
          LEFT JOIN "SessionPlan" p ON p.id = c."planId"
          WHERE r.status IN ('PENDING', 'SPLIT_REQUESTED')
            AND (
              (r.status = 'PENDING' AND (
                o."cutoffAt" <= ${now}
                OR o."startsAt" <= ${now}
                OR c."startsAt" <= ${now}
                OR (
                  c.status <> 'SCHEDULED'
                  AND NOT (
                    r.kind <> 'CANCEL'
                    AND (
                      EXISTS (
                        SELECT 1 FROM "SessionPlanParticipant" sp
                        WHERE sp."cohortId" = c.id
                          AND sp."tutoringPauseSuppressed"
                      )
                      OR (
                        r.kind = 'EXTRA'
                        AND p."generationKey" LIKE 'extra-source:%'
                        AND NOT c."sourceInvalidated"
                      )
                      OR (
                        NOT c.rescheduled
                        AND p.kind = 'REGULAR'
                        AND (
                          c."sourceInvalidated"
                          OR EXISTS (
                            SELECT 1 FROM "SessionPlanParticipant" sp
                            WHERE sp."cohortId" = c.id
                              AND sp."calendarSuppressed"
                          )
                        )
                      )
                    )
                  )
                )
                OR EXISTS (
                  SELECT 1 FROM "SessionPlanningResponse" s
                  WHERE s."offerId" = o.id
                    AND s.state = 'PENDING'
                    AND s."deliveredAt" IS NOT NULL
                    AND s.deadline <= ${now}
                )
              ))
              OR (r.status = 'SPLIT_REQUESTED' AND (
                c."startsAt" <= ${now}
                OR (
                  c.status <> 'SCHEDULED'
                  AND NOT (
                    r.kind <> 'CANCEL'
                    AND (
                      EXISTS (
                        SELECT 1 FROM "SessionPlanParticipant" sp
                        WHERE sp."cohortId" = c.id
                          AND sp."tutoringPauseSuppressed"
                      )
                      OR (
                        r.kind = 'EXTRA'
                        AND p."generationKey" LIKE 'extra-source:%'
                        AND NOT c."sourceInvalidated"
                      )
                      OR (
                        NOT c.rescheduled
                        AND p.kind = 'REGULAR'
                        AND (
                          c."sourceInvalidated"
                          OR EXISTS (
                            SELECT 1 FROM "SessionPlanParticipant" sp
                            WHERE sp."cohortId" = c.id
                              AND sp."calendarSuppressed"
                          )
                        )
                      )
                    )
                  )
                )
              ))
            )
        ) AS "hasDueRequest"`;
    if (probe?.metadataClean) {
      if (!probe.hasDueRequest) return 0;
      const dueCandidates = await db.$queryRaw<{ id: string }[]>`
        SELECT r.id FROM "SessionPlanningRequest" r
        LEFT JOIN "SessionPlanningOffer" o ON o.id=r."currentOfferId"
        LEFT JOIN "SessionPlanCohort" c ON c.id=r."cohortId"
        LEFT JOIN "SessionPlan" p ON p.id=c."planId"
        WHERE r.status IN ('PENDING','SPLIT_REQUESTED')
          AND (
            (r.status='PENDING' AND (
              o."cutoffAt"<=${now}
              OR o."startsAt"<=${now}
              OR c."startsAt"<=${now}
              OR (
                c.status<>'SCHEDULED'
                AND NOT (
                  r.kind<>'CANCEL'
                  AND (
                    EXISTS (
                      SELECT 1 FROM "SessionPlanParticipant" sp
                      WHERE sp."cohortId"=c.id
                        AND sp."tutoringPauseSuppressed"
                    )
                    OR (
                      r.kind='EXTRA'
                      AND p."generationKey" LIKE 'extra-source:%'
                      AND NOT c."sourceInvalidated"
                    )
                    OR (
                      NOT c.rescheduled
                      AND p.kind='REGULAR'
                      AND (
                        c."sourceInvalidated"
                        OR EXISTS (
                          SELECT 1 FROM "SessionPlanParticipant" sp
                          WHERE sp."cohortId"=c.id
                            AND sp."calendarSuppressed"
                        )
                      )
                    )
                  )
                )
              )
              OR EXISTS (SELECT 1 FROM "SessionPlanningResponse" s WHERE s."offerId"=o.id AND s.state='PENDING' AND s."deliveredAt" IS NOT NULL AND s.deadline<=${now})
            ))
            OR (r.status='SPLIT_REQUESTED' AND (
              c."startsAt"<=${now}
              OR (
                c.status<>'SCHEDULED'
                AND NOT (
                  r.kind<>'CANCEL'
                  AND (
                    EXISTS (
                      SELECT 1 FROM "SessionPlanParticipant" sp
                      WHERE sp."cohortId"=c.id
                        AND sp."tutoringPauseSuppressed"
                    )
                    OR (
                      r.kind='EXTRA'
                      AND p."generationKey" LIKE 'extra-source:%'
                      AND NOT c."sourceInvalidated"
                    )
                    OR (
                      NOT c.rescheduled
                      AND p.kind='REGULAR'
                      AND (
                        c."sourceInvalidated"
                        OR EXISTS (
                          SELECT 1 FROM "SessionPlanParticipant" sp
                          WHERE sp."cohortId"=c.id
                            AND sp."calendarSuppressed"
                        )
                      )
                    )
                  )
                )
              )
            ))
          )
        ORDER BY r."updatedAt",r.id LIMIT 200`;
      await settleSweepCandidates(db, dueCandidates, now, false);
      return dueCandidates.length;
    }
  }
  const maintainRequestMetadata = await inSchedulingMaintenanceTransaction(db, async (tx) => {
    await lockPlanningEntry(tx);
    return prepareSchedulingInvalidationBatch(tx);
  });
  // Due work wins over undelivered future offers. Each request has its own atomic
  // decision so one broken lifecycle row cannot roll back the whole deadline sweep.
  const candidates = await db.$queryRaw<{ id: string }[]>`
    SELECT r.id FROM "SessionPlanningRequest" r
    LEFT JOIN "SessionPlanningOffer" o ON o.id=r."currentOfferId"
    LEFT JOIN "SessionPlanCohort" c ON c.id=r."cohortId"
    LEFT JOIN "SessionPlan" p ON p.id=c."planId"
    WHERE r.status IN ('PENDING','SPLIT_REQUESTED')
    ORDER BY CASE WHEN
      (r.status='PENDING' AND (
        o."cutoffAt"<=${now}
        OR o."startsAt"<=${now}
        OR c."startsAt"<=${now}
        OR (
          c.status<>'SCHEDULED'
          AND NOT (
            r.kind<>'CANCEL'
            AND (
              EXISTS (
                SELECT 1 FROM "SessionPlanParticipant" sp
                WHERE sp."cohortId"=c.id
                  AND sp."tutoringPauseSuppressed"
              )
              OR (
                r.kind='EXTRA'
                AND p."generationKey" LIKE 'extra-source:%'
                AND NOT c."sourceInvalidated"
              )
              OR (
                NOT c.rescheduled
                AND p.kind='REGULAR'
                AND (
                  c."sourceInvalidated"
                  OR EXISTS (
                    SELECT 1 FROM "SessionPlanParticipant" sp
                    WHERE sp."cohortId"=c.id
                      AND sp."calendarSuppressed"
                  )
                )
              )
            )
          )
        )
        OR EXISTS (SELECT 1 FROM "SessionPlanningResponse" s WHERE s."offerId"=o.id AND s.state='PENDING' AND s."deliveredAt" IS NOT NULL AND s.deadline<=${now})
      ))
      OR (r.status='SPLIT_REQUESTED' AND (
        c."startsAt"<=${now}
        OR (
          c.status<>'SCHEDULED'
          AND NOT (
            r.kind<>'CANCEL'
            AND (
              EXISTS (
                SELECT 1 FROM "SessionPlanParticipant" sp
                WHERE sp."cohortId"=c.id
                  AND sp."tutoringPauseSuppressed"
              )
              OR (
                r.kind='EXTRA'
                AND p."generationKey" LIKE 'extra-source:%'
                AND NOT c."sourceInvalidated"
              )
              OR (
                NOT c.rescheduled
                AND p.kind='REGULAR'
                AND (
                  c."sourceInvalidated"
                  OR EXISTS (
                    SELECT 1 FROM "SessionPlanParticipant" sp
                    WHERE sp."cohortId"=c.id
                      AND sp."calendarSuppressed"
                  )
                )
              )
            )
          )
        )
      )) THEN 0 ELSE 1 END,
      r."updatedAt",r.id LIMIT 200`;
  await settleSweepCandidates(db, candidates, now, maintainRequestMetadata);
  if (candidates.length && maintainRequestMetadata)
    await inSchedulingMaintenanceTransaction(db, async (tx) => {
      await lockPlanningEntry(tx);
      await finishSchedulingInvalidationBatch(tx);
    });
  return candidates.length;
}

export type SessionLocationPreview = PlanningTime & {
  mode: "propose" | "suggest" | "alternative";
  cohortId?: string;
  expectedVersion?: number;
  pairingId?: string;
  expectedTuteeIds?: string[];
  scope: "ONE" | "ALL";
  tuteeId?: string;
  kind: "RESCHEDULE" | "EXTRA";
  requestId?: string;
  requestVersion?: number;
  offerId?: string;
  pausedOnly?: boolean;
};

// Preview and submission must use the same audience as the tutor's action.
// A fully paused source has only an exception roster, including for older
// callers that omit pausedOnly. A mixed source always defaults to scheduled.
function proposalRoster(cohort: Cohort & { plan: Plan }, pausedOnly = false) {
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

/** Preview reserves nothing. The editor submits this exact room through the
 * existing locked validator; a race must fail, never silently replace consent. */
export async function previewSessionLocation(
  db: DomainDb,
  actor: Actor,
  input: SessionLocationPreview,
) {
  return inTransaction(
    db,
    async (tx) => {
      await actorAccount(tx, actor, true);
      const now = new Date();
      let scope = input.scope;
      let kind = input.kind;
      let requestId: string | undefined;
      let people: string[];
      let validationPlan: ValidationPlan;
      let validationSource: Cohort;
      let preferredRoomId: string | null;
      if (input.pairingId) {
        if (input.mode !== "propose" || input.kind !== "EXTRA") {
          return fail(
            "Pairing-backed previews apply only to extra session proposals.",
          );
        }
        const ownedPairing = await loadOwnedTutorExtraPairing(
          tx,
          actor,
          input.pairingId,
          input.expectedTuteeIds,
          true,
        );
        const requestedId =
          input.tuteeId && ownedPairing.roster.includes(input.tuteeId)
            ? input.tuteeId
            : undefined;
        people =
          scope === "ALL"
            ? ownedPairing.roster
            : requestedId
              ? [requestedId]
              : [];
        if (!people.length)
          return fail("Select a current learner in this pairing.");
        const timeZone = await getProgramTimeZone(tx);
        validationPlan = {
          id: "",
          tutorId: ownedPairing.primary.tutorId,
          termId: ownedPairing.primary.termId,
          originalDate: input.date,
          timeZone,
          term: ownedPairing.primary.term,
          assignments: ownedPairing.entry.pairings.map((row) => ({
            pairingId: row.id,
          })),
        };
        validationSource = {
          id: "",
          planId: "",
          date: input.date,
          startMin: input.startMin,
          endMin: input.startMin + 45,
          startsAt: now,
          endsAt: now,
          roomId: null,
          online: true,
          rescheduled: false,
          sourceInvalidated: false,
          refreshSuppressed: false,
          status: "CANCELLED",
          version: 1,
          createdAt: now,
          updatedAt: now,
        };
        preferredRoomId = input.roomId ?? ownedPairing.primary.roomId;
      } else {
        if (!input.cohortId || input.expectedVersion === undefined) {
          return fail("Select a dated session or active pairing.");
        }
        let cohort: Awaited<ReturnType<typeof loadCohort>>;
        let ownedSuggestion:
          | Awaited<ReturnType<typeof loadOwnedSuggestionCohort>>
          | undefined;
        if (input.mode === "alternative") {
          if (!input.requestId)
            return fail("Select the current scheduling request.");
          // Authorize request ownership before inspecting cohortId so unrelated callers
          // receive a uniform FORBIDDEN for nonexistent vs foreign request/cohort IDs,
          // and authorized callers with mismatched cohortId never probe foreign cohorts.
          const { request, key } = await loadParticipantRequest(
            tx,
            actor,
            input.requestId,
            true,
            { now },
          );
          if (request.cohortId !== input.cohortId)
            return fail(
              "This offer is no longer available for a counteroffer.",
              "CONFLICT",
            );
          const foundCohort = await findCohort(tx, request.cohortId);
          if (!foundCohort)
            return fail("This request does not belong to your session.", "FORBIDDEN");
          cohort = foundCohort;
          const offer = request.offers.find(
            (row) => row.id === request.currentOfferId,
          );
          const responseOwners = offer
            ? await executionResponseOwnerIds(
                tx,
                offer.responses.map((row) => row.id),
              )
            : new Map<string, string>();
          const effectiveCutoffAt = offer
            ? effectiveOfferCutoffAt(
                offer.cutoffAt,
                offer.startsAt,
                cohort.startsAt,
              )
            : null;
          const cutoffReached = Boolean(
            effectiveCutoffAt && effectiveCutoffAt.getTime() <= now.getTime(),
          );
          const selectedResponse = offer?.responses.find(
            (row) =>
              row.actorKey === key &&
              (responseOwners.get(row.id) ?? row.actorUserId) === actor.id &&
              row.state === "PENDING",
          );
          const requiresExplicitAcceptance =
            offer && !cutoffReached
              ? await offerRequiresExplicitAgreement(tx, offer)
              : false;
          if (
            request.status !== "PENDING" ||
            request.version !== input.requestVersion ||
            offer?.id !== input.offerId ||
            !offer ||
            cutoffReached ||
            !selectedResponse ||
            isPendingResponseDueTimeout(selectedResponse, {
              now,
              requiresExplicitAcceptance,
              cutoffReached,
            }) ||
            (request.scope === "ONE" && request.stage >= 3) ||
            (request.scope === "ALL" && ids(request.rejectionKeys).includes(key))
          )
            return fail(
              "This offer is no longer available for a counteroffer.",
              "CONFLICT",
            );
          people = ids(request.participantIds);
          scope = request.scope === "ONE" ? "ONE" : "ALL";
          kind = request.kind === "EXTRA" ? "EXTRA" : "RESCHEDULE";
          requestId = request.id;
        } else if (input.mode === "suggest") {
          ownedSuggestion = await loadOwnedSuggestionCohort(
            tx,
            actor,
            input.cohortId,
            {
              tuteeId: input.tuteeId,
              readOnly: true,
            },
          );
          cohort = ownedSuggestion.cohort;
          people = [];
          scope = "ONE";
          kind = "RESCHEDULE";
        } else {
          cohort = await loadOwnedTutorCohort(tx, actor, input.cohortId, true);
          const roster = proposalRoster(cohort, input.pausedOnly);
          const requestedSources = input.tuteeId
            ? await operationalStudentSources(tx, cohort.plan, [input.tuteeId])
            : [];
          const requestedId =
            input.tuteeId && roster.includes(input.tuteeId)
              ? input.tuteeId
              : requestedSources.find((id) => roster.includes(id));
          people =
            scope === "ALL" ? roster : requestedId ? [requestedId] : [];
          if (!people.length)
            return fail("Select a current learner in this dated session.");
          // Multiple EXTRA requests may be queued concurrently; time-overlap holds
          // are enforced below by validateTarget. Only non-EXTRA requests block duplicates.
          if (kind !== "EXTRA") {
            const pending = await tx.sessionPlanningRequest.findMany({
              where: {
                planId: cohort.planId,
                kind: { not: "EXTRA" },
                status: { in: ["PENDING", "SPLIT_REQUESTED"] },
              },
            });
            if (
              pending.some((row) =>
                ids(row.participantIds).some((id) => people.includes(id)),
              )
            )
              return fail(
                "A scheduling request is already open for these learners.",
                "CONFLICT",
              );
          }
        }
        await ensureWritable(
          tx,
          cohort,
          input.expectedVersion,
          now,
          true,
          input.mode === "alternative" && kind === "EXTRA",
        );
        if (ownedSuggestion) {
          people = [
            await resolveOwnedSuggestionTutee(
              tx,
              actor,
              ownedSuggestion,
              Boolean(input.pausedOnly),
            ),
          ];
        }
        validationPlan = cohort.plan;
        validationSource = cohort;
        preferredRoomId = input.roomId ?? cohort.roomId;
      }
      const snapshotRef: { current?: ValidationConflictSnapshot } = {};
      const oddTime = isOddSessionTime(input.startMin);
      // Validate time, term, refresh boundary and participant overlaps once in
      // RepeatableRead and capture the exact overlapping conflict sets so
      // candidate rooms are scanned in memory in O(1) DB queries.
      await validateTarget(
        tx,
        validationPlan,
        { ...input, roomId: null },
        people,
        validationSource,
        scope,
        requestId,
        now,
        undefined,
        false,
        undefined,
        kind,
        false,
        snapshotRef,
      );
      if (input.online) {
        return {
          roomId: null,
          roomName: null,
          online: true,
          roomUnavailable: false,
          oddTime,
        };
      }
      const rooms = await tx.room.findMany({
        orderBy: [{ programOrder: "asc" }, { name: "asc" }, { id: "asc" }],
        select: { id: true, name: true },
      });
      // Retaining a usable source/suggestion room avoids needless location changes.
      const preferred = preferredRoomId;
      const candidates = [
        ...rooms.filter((room) => room.id === preferred),
        ...rooms.filter((room) => room.id !== preferred),
      ];
      const conflictSnapshot = snapshotRef.current!;
      for (const room of candidates) {
        if (!candidateRoomHasConflict(conflictSnapshot, room.id)) {
          return {
            roomId: room.id,
            roomName: room.name,
            online: false,
            roomUnavailable: false,
            oddTime,
          };
        }
      }
      // Room assignments are non-binding: allow proceeding without an assigned
      // classroom and prompt the tutor/tutee to arrange another space if needed.
      return {
        roomId: null,
        roomName: null,
        online: false,
        roomUnavailable: true,
        oddTime,
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

export async function suggestSessionTime(
  db: DomainDb,
  actor: Actor,
  input: PlanningTime &
    Versioned & { cohortId: string; pausedOnly?: boolean; tuteeId?: string },
) {
  return inTransaction(db, async (tx) => {
    // Pre-lock authorization gate (zero locks held): verify caller eligibility and
    // participant ownership before acquiring global planning locks or running ensureWritable,
    // while still allowing idempotent receipt replays for previously accepted clientKeys.
    await actorAccount(tx, actor, true);
    if (
      !(await precheckPlanningReceipt(tx, actor.id, input.clientKey, [
        "suggest",
        input,
      ]))
    ) {
      await loadOwnedSuggestionCohort(tx, actor, input.cohortId, {
        tuteeId: input.tuteeId,
        readOnly: true,
      });
    }
    await lockPlanningEntry(tx, [actor.id], { policies: ["tutee-policy"] });
    await actorAccount(tx, actor);
    return receipt(tx, actor, input.clientKey, ["suggest", input], async () => {
      // Re-verify participant ownership strictly BEFORE ensureWritable so version,
      // status, or refresh-suppression state never leaks to unauthorized callers.
      const now = new Date();
      const ownedSuggestion = await loadOwnedSuggestionCohort(
        tx,
        actor,
        input.cohortId,
        { tuteeId: input.tuteeId },
      );
      await ensureWritable(tx, ownedSuggestion.cohort, input.expectedVersion, now);
      const tuteeId = await resolveOwnedSuggestionTutee(
        tx,
        actor,
        ownedSuggestion,
        Boolean(input.pausedOnly),
      );
      const cohort = ownedSuggestion.cohort;
      const window = await validateTarget(
        tx,
        cohort.plan,
        input,
        [tuteeId],
        cohort,
        "ONE",
      );
      const suggestion = await tx.sessionPlanningSuggestion.create({
        data: {
          planId: cohort.planId,
          cohortId: cohort.id,
          tuteeId,
          actorUserId: actor.id,
          sourceVersion: cohort.version,
          date: input.date,
          startMin: input.startMin,
          roomId: input.online ? null : window.roomId,
          online: input.online,
        },
      });
      const audience = await recipients(tx, cohort.plan, [tuteeId]);
      const cohortActiveTuteeIds = cohort.plan.participants
        .filter(
          (row) =>
            row.cohortId === cohort.id &&
            (row.status === "SCHEDULED" ||
              row.tutoringPauseSuppressed ||
              row.calendarSuppressed),
        )
        .map((row) => row.tuteeId);
      const tutorSubjectTuteeIds = cohortActiveTuteeIds.length
        ? cohortActiveTuteeIds
        : [tuteeId];
      const room = window.roomId
        ? await tx.room.findUnique({
            where: { id: window.roomId },
            select: { name: true },
          })
        : null;
      for (const person of audience)
        await tx.sessionNotice.create({
          data: {
            dedupeKey: `suggestion:${suggestion.id}:${person.actorKey}`,
            recipientUserId: person.user.id,
            recipientEmail: person.user.email,
            event: "suggestion",
            priority: sessionNoticePriority("suggestion", {
              isActionable: false,
            }),
            context: {
              isActionable: false,
              recipientRole: person.actorKey.startsWith("tutor:")
                ? "tutor"
                : "tutee",
              startsAt: window.startsAt.toISOString(),
              endsAt: window.endsAt.toISOString(),
              timeZone: cohort.plan.timeZone,
              originalStartsAt: cohort.startsAt.toISOString(),
              subjectLabel: resolveSessionNoticeSubjectLabel(
                cohort.plan,
                person.actorKey,
                tutorSubjectTuteeIds,
              ),
              roomLabel: room?.name.slice(0, 120) ?? null,
              online: input.online,
            },
          },
        });
      await audit(tx, suggestion.id, "suggestion");
      return { id: suggestion.id };
    });
  });
}

export async function proposeSessionCancellation(
  db: DomainDb,
  actor: Actor,
  input: Versioned & {
    cohortId: string;
    scope: "ONE" | "ALL";
    tuteeId?: string;
  },
) {
  return inTransaction(db, async (tx) => {
    await actorAccount(tx, actor, true);
    if (
      !(await precheckPlanningReceipt(tx, actor.id, input.clientKey, [
        "proposeCancellation",
        input,
      ]))
    ) {
      await loadOwnedTutorCohort(tx, actor, input.cohortId, true);
    }
    await lockPlanningEntry(tx, [actor.id], {
      policies: ["tutee-policy", "tutor-policy"],
    });
    await actorAccount(tx, actor);
    return receipt(
      tx,
      actor,
      input.clientKey,
      ["proposeCancellation", input],
      async () => {
        const now = new Date();
        const cohort = await loadOwnedTutorCohort(tx, actor, input.cohortId);
        await ensureWritable(tx, cohort, input.expectedVersion, now);
        if (
          cohort.plan.kind !== "EXTRA" ||
          cohort.status !== "SCHEDULED" ||
          (await tx.session.count({ where: { planningCohortId: cohort.id } }))
        )
          return fail(
            "Only an unstarted extra session can be proposed for cancellation.",
            "CONFLICT",
          );
        const roster = cohort.plan.participants
          .filter(
            (row) => row.cohortId === cohort.id && row.status === "SCHEDULED",
          )
          .map((row) => row.tuteeId)
          .sort();
        const mapped = input.tuteeId
          ? await operationalStudentSources(tx, cohort.plan, [input.tuteeId])
          : [];
        const selected =
          input.tuteeId && roster.includes(input.tuteeId)
            ? input.tuteeId
            : mapped.find((id) => roster.includes(id));
        const people =
          input.scope === "ALL" ? roster : selected ? [selected] : [];
        if (!people.length)
          return fail("Select a current learner in this dated session.");
        const pending = await tx.sessionPlanningRequest.findMany({
          where: {
            planId: cohort.planId,
            kind: { not: "EXTRA" },
            status: { in: ["PENDING", "SPLIT_REQUESTED"] },
          },
        });
        if (
          pending.some((row) =>
            ids(row.participantIds).some((id) => people.includes(id)),
          )
        )
          return fail(
            "A scheduling request is already open for these learners.",
            "CONFLICT",
          );
        const request = await tx.sessionPlanningRequest.create({
          data: {
            planId: cohort.planId,
            cohortId: cohort.id,
            kind: "CANCEL",
            scope: input.scope,
            participantIds: people,
          },
        });
        await makeOffer(
          tx,
          request.id,
          `tutor:${cohort.plan.tutorId}`,
          cohort,
          now,
        );
        await audit(tx, request.id, "cancellationProposed");
        return { id: request.id };
      },
    );
  });
}

export async function proposeSession(
  db: DomainDb,
  actor: Actor,
  input: Proposed,
) {
  return inTransaction(db, async (tx) => {
    await actorAccount(tx, actor, true);
    if (
      !(await precheckPlanningReceipt(tx, actor.id, input.clientKey, [
        "propose",
        input,
      ]))
    ) {
      if (input.pairingId) {
        if (input.kind !== "EXTRA" || input.suggestionId || input.pausedOnly) {
          return fail("Pairing-backed proposals apply only to extra sessions.");
        }
        await loadOwnedTutorExtraPairing(
          tx,
          actor,
          input.pairingId,
          input.expectedTuteeIds,
          true,
        );
      } else {
        if (!input.cohortId || input.expectedVersion === undefined) {
          return fail("Select a dated session or active pairing.");
        }
        await loadOwnedTutorCohort(tx, actor, input.cohortId, true);
      }
    }
    await lockPlanningEntry(tx, [actor.id], {
      policies: ["tutee-policy", "tutor-policy"],
    });
    await actorAccount(tx, actor);
    return receipt(tx, actor, input.clientKey, ["propose", input], async () => {
      const now = new Date();
      if (input.pairingId) {
        if (input.kind !== "EXTRA" || input.suggestionId || input.pausedOnly) {
          return fail("Pairing-backed proposals apply only to extra sessions.");
        }
        const ownedPairing = await loadOwnedTutorExtraPairing(
          tx,
          actor,
          input.pairingId,
          input.expectedTuteeIds,
          false,
        );
        const requestedId =
          input.tuteeId && ownedPairing.roster.includes(input.tuteeId)
            ? input.tuteeId
            : undefined;
        const people =
          input.scope === "ALL"
            ? ownedPairing.roster
            : requestedId
              ? [requestedId]
              : [];
        if (!people.length)
          return fail("Select a current learner in this pairing.");
        const timeZone = await getProgramTimeZone(tx);
        let anchorWindow: ReturnType<typeof plannedWindow>;
        try {
          anchorWindow = plannedWindow(
            { date: input.date, startMin: input.startMin, roomId: null, online: true },
            timeZone,
          );
        } catch {
          return fail("Choose a valid 45-minute time in the program timezone.");
        }
        if (anchorWindow.startsAt <= now) {
          return fail("The proposed lesson must start in the future.");
        }
        const requestId = randomUUID();
        const planId = randomUUID();
        const cohortId = randomUUID();
        const rosterHash = fingerprint(
          ownedPairing.entry.pairings.map((row) => [
            row.id,
            row.subject,
            row.tutees.map((item) => item.tuteeId).sort(),
          ]),
        );
        // Anchor the extra-session negotiation to a non-scheduled extra-source plan
        // (persisted with kind="EXTRA" to satisfy SessionPlan_kind_check) capturing
        // the live pairing/group snapshot. Once agreed, finishAgreement materializes
        // a standard SCHEDULED EXTRA SessionPlan & SessionPlanCohort.
        await tx.sessionPlan.create({
          data: {
            id: planId,
            generationKey: `${EXTRA_SOURCE_GENERATION_PREFIX}${requestId}`,
            tutorId: ownedPairing.primary.tutorId,
            termId: ownedPairing.primary.termId,
            originalDate: anchorWindow.date,
            timeZone,
            kind: "EXTRA",
            sourceFingerprint: rosterHash,
            assignments: {
              create: ownedPairing.entry.pairings.map((row, index) => ({
                pairingId: row.id,
                subject: row.subject,
                tuteeIds: row.tutees.map((item) => item.tuteeId).sort(),
                primary: index === 0,
              })),
            },
            cohorts: {
              create: {
                id: cohortId,
                date: anchorWindow.date,
                startMin: anchorWindow.startMin,
                endMin: anchorWindow.endMin,
                startsAt: anchorWindow.startsAt,
                endsAt: anchorWindow.endsAt,
                roomId: null,
                online: true,
                status: "CANCELLED",
              },
            },
            participants: {
              // Scope EXTRA_SOURCE participant rows strictly to the requested
              // learners so uninvited peers in a scope="ONE" proposal never gain
              // plan visibility or receive the anchor cohort in their agenda.
              create: people.map((tuteeId) => ({
                tuteeId,
                cohortId,
                status: "CANCELLED",
                calendarSuppressed: false,
                tutoringPauseSuppressed: false,
              })),
            },
          },
        });
        const request = await tx.sessionPlanningRequest.create({
          data: {
            id: requestId,
            planId,
            cohortId,
            kind: "EXTRA",
            scope: input.scope,
            participantIds: people,
          },
        });
        const current = await makeOffer(
          tx,
          request.id,
          `tutor:${ownedPairing.primary.tutorId}`,
          input,
          now,
        );
        await finishAgreement(tx, current, now);
        await audit(tx, request.id, "proposed");
        return { id: request.id };
      }
      if (!input.cohortId || input.expectedVersion === undefined) {
        return fail("Select a dated session or active pairing.");
      }
      const cohort = await loadOwnedTutorCohort(tx, actor, input.cohortId);
      await ensureWritable(tx, cohort, input.expectedVersion, now);
      const roster = proposalRoster(cohort, input.pausedOnly);
      const requestedSources = input.tuteeId ? await operationalStudentSources(tx, cohort.plan, [input.tuteeId]) : [];
      const requestedId = input.tuteeId && roster.includes(input.tuteeId) ? input.tuteeId : requestedSources.find((id) => roster.includes(id));
      const people =
        input.scope === "ALL"
          ? roster
          : requestedId
            ? [requestedId]
            : [];
      if (!people.length)
        return fail("Select a current learner in this dated session.");
      // Multiple EXTRA requests may be queued concurrently; makeOffer/validateTarget
      // enforces that none of their time windows overlap for the tutor or learners.
      if (input.kind !== "EXTRA") {
        const pending = await tx.sessionPlanningRequest.findMany({
          where: {
            planId: cohort.planId,
            kind: { not: "EXTRA" },
            status: { in: ["PENDING", "SPLIT_REQUESTED"] },
          },
        });
        if (
          pending.some((row) =>
            ids(row.participantIds).some((id) => people.includes(id)),
          )
        )
          return fail(
            "A scheduling request is already open for these learners.",
            "CONFLICT",
          );
      }
      const request = await tx.sessionPlanningRequest.create({
        data: {
          planId: cohort.planId,
          cohortId: cohort.id,
          kind: input.kind,
          scope: input.scope,
          participantIds: people,
        },
      });
      let matchedKey: string | undefined;
      if (input.suggestionId) {
        if (input.kind !== "RESCHEDULE")
          return fail(
            "A reschedule suggestion cannot authorize an extra lesson.",
            "CONFLICT",
          );
        const suggestion = await tx.sessionPlanningSuggestion.findUnique({
          where: { id: input.suggestionId },
        });
        if (suggestion?.cohortId !== cohort.id)
          return fail("The suggestion no longer exists.", "CONFLICT");
        if (
          suggestion.usedAt ||
          suggestion.sourceVersion !== cohort.version ||
          !people.includes(suggestion.tuteeId) ||
          suggestion.date !== input.date ||
          suggestion.startMin !== input.startMin ||
          suggestion.online !== input.online ||
          suggestion.roomId !==
            (input.online ? null : (input.roomId ?? null)) ||
          (
            await studentOwner(tx, suggestion.tuteeId, {
              policyMessage: PARTICIPANT_TUTEE_POLICY_REQUIRED_ERROR,
            })
          ).id !== suggestion.actorUserId
        )
          return fail(
            "The suggestion changed or does not exactly match this proposal.",
            "CONFLICT",
          );
        matchedKey = `tutee:${suggestion.tuteeId}`;
        await tx.sessionPlanningSuggestion.update({
          where: { id: suggestion.id },
          data: { usedAt: now },
        });
      }
      const current = await makeOffer(
        tx,
        request.id,
        `tutor:${cohort.plan.tutorId}`,
        input,
        now,
        matchedKey,
      );
      await finishAgreement(tx, current, now);
      await audit(tx, request.id, "proposed");
      return { id: request.id };
    });
  });
}

async function respondingActor(
  tx: TransactionDb,
  actor: Actor,
  request: Request,
  readOnly = false,
  options?: {
    now?: Date;
    requiresExplicitAcceptance?: boolean;
    cutoffReached?: boolean;
  },
) {
  const account = await actorAccount(tx, actor, readOnly);
  const currentOffer = request.offers.find((row) => row.id === request.currentOfferId);
  const verifyExecutionResponse = async (
    response: NonNullable<typeof currentOffer>["responses"][number],
    execution: { userId: string; actorKey: string },
  ) => {
    if (execution.actorKey.startsWith("tutor:"))
      await requireTutor(tx, actor, request.plan.tutorId, request.plan.id, readOnly);
    else if ((await studentOwner(tx, execution.actorKey.slice(6))).id !== actor.id)
      return fail("This profile's owner changed.", "FORBIDDEN");
    return response.actorKey;
  };
  const pendingResponses: Array<{
    response: NonNullable<typeof currentOffer>["responses"][number];
    execution: { userId: string; actorKey: string };
  }> = [];
  const resolvedResponses: Array<{
    response: NonNullable<typeof currentOffer>["responses"][number];
    execution: { userId: string; actorKey: string };
  }> = [];
  for (const response of currentOffer?.responses ?? []) {
    const execution = await executionResponseActor(tx, response);
    if (execution.userId !== actor.id) continue;
    if (response.state === "PENDING") {
      pendingResponses.push({ response, execution });
    } else {
      resolvedResponses.push({ response, execution });
    }
  }
  if (pendingResponses.length > 0) {
    let selectionOptions:
      | {
          now: Date;
          requiresExplicitAcceptance: boolean;
          cutoffReached: boolean;
        }
      | undefined;
    if (
      options?.now &&
      currentOffer &&
      pendingResponses.length > 1 &&
      pendingResponses.some(
        ({ response }) =>
          response.deliveredAt !== null &&
          response.deadline !== null &&
          response.deadline.getTime() <= options.now!.getTime(),
      )
    ) {
      let cutoffReached = options.cutoffReached;
      if (cutoffReached === undefined) {
        if (
          currentOffer.cutoffAt.getTime() <= options.now.getTime() ||
          currentOffer.startsAt.getTime() <= options.now.getTime()
        ) {
          cutoffReached = true;
        } else {
          const source = await tx.sessionPlanCohort.findUnique({
            where: { id: request.cohortId },
            select: { startsAt: true },
          });
          const effectiveCutoffAt = effectiveOfferCutoffAt(
            currentOffer.cutoffAt,
            currentOffer.startsAt,
            source?.startsAt ?? currentOffer.startsAt,
          );
          cutoffReached = effectiveCutoffAt.getTime() <= options.now.getTime();
        }
      }
      const requiresExplicitAcceptance =
        options.requiresExplicitAcceptance ??
        (cutoffReached
          ? false
          : await offerRequiresExplicitAgreement(tx, currentOffer));
      selectionOptions = {
        now: options.now,
        requiresExplicitAcceptance,
        cutoffReached,
      };
    }
    pendingResponses.sort((a, b) =>
      compareOwnedOfferResponses(a.response, b.response, selectionOptions),
    );
    const chosen = pendingResponses[0]!;
    return verifyExecutionResponse(chosen.response, chosen.execution);
  }
  resolvedResponses.sort((a, b) =>
    compareOwnedOfferResponses(a.response, b.response),
  );
  if (account.tutorId === await executionPlanTutorId(tx, request.plan.id, request.plan.tutorId)) {
    await requireTutor(tx, actor, request.plan.tutorId, request.plan.id, readOnly);
    return `tutor:${request.plan.tutorId}`;
  }
  // Support non-PENDING responses (e.g. a transferred/consolidated tutee who
  // authored the current group counteroffer and is now calling requestSeparateSession),
  // matching readSessionAgenda's myResponse / canRequestSplit resolution.
  const participantIds = ids(request.participantIds);
  let sawStaleNonPendingOwner = false;
  for (const { response, execution } of resolvedResponses) {
    if (
      !response.actorKey.startsWith("tutee:") ||
      !participantIds.includes(response.actorKey.slice("tutee:".length))
    )
      continue;
    const originalId = response.actorKey.slice("tutee:".length);
    let effectiveTuteeId = execution.actorKey.slice("tutee:".length);
    if (execution.actorKey === response.actorKey) {
      const mapped = request.plan.participants.find(
        (row) => row.tuteeId === originalId,
      );
      const participantExecution = mapped
        ? await tx.sessionParticipantExecution.findUnique({
            where: { participantId: mapped.id },
          })
        : null;
      if (participantExecution) effectiveTuteeId = participantExecution.tuteeId;
    }
    try {
      if ((await studentOwner(tx, effectiveTuteeId)).id === actor.id) {
        return response.actorKey;
      }
      sawStaleNonPendingOwner = true;
    } catch (error) {
      if (error instanceof TRPCError) {
        sawStaleNonPendingOwner = true;
        continue;
      }
      throw error;
    }
  }
  const owned = await ownedStudentIds(tx, actor.id);
  // Prefer operationalStudentSources first (exact match to readSessionAgenda's
  // ownedSources, excluding any participant transferred away via
  // SessionParticipantExecution so it cannot shadow another owned participant).
  const operationalOwned = await operationalStudentSources(
    tx,
    request.plan,
    owned,
  );
  let tuteeId = participantIds.find((id) => operationalOwned.includes(id));
  if (
    !tuteeId &&
    owned.length &&
    typeof (tx as unknown as { participantConsolidation?: { findMany?: unknown } })
      .participantConsolidation?.findMany === "function"
  ) {
    const byTarget = await executionSourceIdsBatch(tx, "TUTEE", owned);
    const consolidatedOwned = new Set([...byTarget.values()].flat());
    const participantExecutions = await tx.sessionParticipantExecution.findMany({
      where: {
        participantId: { in: request.plan.participants.map((row) => row.id) },
      },
    });
    const pinnedByParticipantId = new Map(
      participantExecutions.map((row) => [row.participantId, row.tuteeId]),
    );
    tuteeId = participantIds.find((id) => {
      if (!consolidatedOwned.has(id)) return false;
      const member = request.plan.participants.find((row) => row.tuteeId === id);
      const pinned = member ? pinnedByParticipantId.get(member.id) : undefined;
      return !pinned || owned.includes(pinned);
    });
  }
  if (!tuteeId)
    return fail(
      sawStaleNonPendingOwner
        ? "This profile's owner changed."
        : "This request does not belong to your session.",
      "FORBIDDEN",
    );
  const mappedParticipant = request.plan.participants.find(
    (row) => row.tuteeId === tuteeId,
  );
  const participantExecution = mappedParticipant
    ? await tx.sessionParticipantExecution.findUnique({
        where: { participantId: mappedParticipant.id },
      })
    : null;
  const effectiveTuteeId = participantExecution?.tuteeId ?? tuteeId;
  if ((await studentOwner(tx, effectiveTuteeId)).id !== actor.id)
    return fail("This profile's owner changed.", "FORBIDDEN");
  return `tutee:${tuteeId}`;
}

async function resolveSplitEligibleActor(
  tx: TransactionDb,
  actor: Actor,
  request: Request,
): Promise<string | null> {
  const rejectionKeys = ids(request.rejectionKeys);
  if (!rejectionKeys.length) return null;
  const currentOffer = request.offers.find(
    (row) => row.id === request.currentOfferId,
  );
  const participantIds = ids(request.participantIds);
  const candidates = [...(currentOffer?.responses ?? [])]
    .filter((response) => rejectionKeys.includes(response.actorKey))
    .sort((a, b) =>
      a.actorKey < b.actorKey ? -1 : a.actorKey > b.actorKey ? 1 : 0,
    );
  let sawStaleOwner = false;
  let lastOwnershipError: TRPCError | null = null;
  for (const response of candidates) {
    const execution = await executionResponseActor(tx, response);
    if (execution.userId !== actor.id) continue;
    if (execution.actorKey.startsWith("tutor:")) {
      try {
        await requireTutor(tx, actor, request.plan.tutorId, request.plan.id);
        return response.actorKey;
      } catch (error) {
        if (error instanceof TRPCError) {
          lastOwnershipError = error;
          continue;
        }
        throw error;
      }
    }
    if (!response.actorKey.startsWith("tutee:")) continue;
    const originalId = response.actorKey.slice("tutee:".length);
    if (!participantIds.includes(originalId)) continue;
    let effectiveTuteeId = execution.actorKey.startsWith("tutee:")
      ? execution.actorKey.slice("tutee:".length)
      : originalId;
    if (execution.actorKey === response.actorKey) {
      const mapped = request.plan.participants.find(
        (row) => row.tuteeId === originalId,
      );
      const participantExecution = mapped
        ? await tx.sessionParticipantExecution.findUnique({
            where: { participantId: mapped.id },
          })
        : null;
      if (participantExecution) effectiveTuteeId = participantExecution.tuteeId;
    }
    try {
      if ((await studentOwner(tx, effectiveTuteeId)).id === actor.id) {
        return response.actorKey;
      }
      sawStaleOwner = true;
    } catch (error) {
      if (error instanceof TRPCError) {
        lastOwnershipError = error;
        continue;
      }
      throw error;
    }
  }
  if (lastOwnershipError) throw lastOwnershipError;
  if (sawStaleOwner) fail("This profile's owner changed.", "FORBIDDEN");
  return null;
}

export async function respondSession(
  db: DomainDb,
  actor: Actor,
  input: Versioned & {
    requestId: string;
    offerId: string;
    decision: "ACCEPT" | "REJECT";
    alternative?: PlanningTime;
  },
) {
  return inTransaction(db, async (tx) => {
    const precheckNow = new Date();
    await actorAccount(tx, actor, true);
    if (
      !(await precheckPlanningReceipt(tx, actor.id, input.clientKey, [
        "respond",
        input,
      ]))
    ) {
      await loadParticipantRequest(tx, actor, input.requestId, true, {
        now: precheckNow,
      });
    }
    await lockPlanningEntry(tx, [actor.id], {
      policies: ["tutee-policy", "tutor-policy"],
    });
    await actorAccount(tx, actor);
    return receipt(tx, actor, input.clientKey, ["respond", input], async () => {
      const now = new Date();
      const { key: initialKey, request: beforeSettlement } =
        await loadParticipantRequest(tx, actor, input.requestId, false, { now });
      const conflictMessage = "This offer is no longer current. Reload its outcome.";
      if (
        beforeSettlement.status !== "PENDING" ||
        beforeSettlement.version !== input.expectedVersion ||
        beforeSettlement.currentOfferId !== input.offerId
      )
        return fail(conflictMessage, "CONFLICT");

      // A timeout recorded under this lock can advance the checked version
      // while the same offer remains open for the responding participant.
      // Defer any intermediate pending notice until this decision's final
      // request state is known so we never enqueue contradictory emails.
      const settlement = await settleRequest(tx, beforeSettlement, now, {
        deferPendingNotice: true,
      });
      const request = await reloadRequest(tx, beforeSettlement.id);
      if (
        request.status !== "PENDING" ||
        request.version !== (settlement.timeoutVersion ?? input.expectedVersion) ||
        request.currentOfferId !== input.offerId
      )
        return fail(conflictMessage, "CONFLICT");
      // An account can own multiple response keys. Recheck the pending key
      // after a timeout, including its execution ownership and policy.
      const key =
        settlement.timeoutVersion === undefined
          ? initialKey
          : await respondingActor(tx, actor, request, false, { now });
      const offer = request.offers.find((row) => row.id === input.offerId)!;
      const responseOwners = await executionResponseOwnerIds(tx, offer.responses.map((row) => row.id));
      const response = offer.responses.find(
        (row) => row.actorKey === key && (responseOwners.get(row.id) ?? row.actorUserId) === actor.id,
      );
      if (response?.state !== "PENDING")
        return fail(
          "Your response is already recorded or is not required.",
          "CONFLICT",
        );
      // Only transferred responses have execution evidence to advance. Issuing
      // an empty update for an ordinary response creates a spurious audit entry.
      if (responseOwners.has(response.id)) {
        await tx.sessionResponseExecution.updateMany({
          where: { responseId: response.id },
          data: { respondedByUserId: actor.id, revision: { increment: 1 } },
        });
      }
      if (input.decision === "ACCEPT") {
        await tx.sessionPlanningResponse.update({
          where: { id: response.id },
          data: { state: "ACCEPTED", acceptedBy: "EXPLICIT", respondedAt: now },
        });
        await tx.sessionPlanningRequest.update({
          where: { id: request.id },
          data: { version: { increment: 1 } },
        });
        await finishAgreement(tx, await reloadRequest(tx, request.id), now);
        const latest = await reloadRequest(tx, request.id);
        if (latest.status === "PENDING") {
          if (
            settlement.deferredPendingNoticeEvent &&
            latest.currentOfferId === input.offerId
          ) {
            await notice(tx, request, settlement.deferredPendingNoticeEvent);
          }
          await notice(tx, latest, "response_accepted");
        }
      } else if (request.kind === "CANCEL") {
        if (input.alternative)
          return fail("A cancellation response does not propose another time.");
        await tx.sessionPlanningResponse.update({
          where: { id: response.id },
          data: { state: "REJECTED", respondedAt: now },
        });
        await closeRequest(
          tx,
          request,
          "REJECTED",
          "cancellation_rejected",
          now,
        );
      } else {
        const action =
          request.scope === "ONE"
            ? oneNegotiationAction(request.stage, input.decision)
            : "COUNTER";
        const used = ids(request.rejectionKeys);
        if (request.scope === "ALL" && used.includes(key))
          return fail(
            "Your group rejection is already used. Ask for separate rescheduling.",
            "CONFLICT",
          );
        if (action !== "CANCEL" && !input.alternative)
          return fail("Supply an alternative available time.");
        await tx.sessionPlanningResponse.update({
          where: { id: response.id },
          data: { state: "REJECTED", respondedAt: now },
        });
        if (action === "CANCEL") {
          if (request.kind !== "EXTRA")
            await tx.sessionPlanParticipant.updateMany({
              where: {
                planId: request.planId,
                tuteeId: { in: ids(request.participantIds) },
              },
              data: {
                status: "CANCELLED",
                calendarSuppressed: false,
                tutoringPauseSuppressed: false,
                version: { increment: 1 },
              },
            });
          if (request.kind !== "EXTRA") {
            const remaining = await tx.sessionPlanParticipant.count({
              where: { cohortId: request.cohortId, status: "SCHEDULED" },
            });
            const source = await tx.sessionPlanCohort.findUniqueOrThrow({
              where: { id: request.cohortId },
            });
            const nextSourceStatus =
              remaining && !source.sourceInvalidated ? "SCHEDULED" : "CANCELLED";
            await tx.sessionPlanCohort.update({
              where: { id: request.cohortId },
              data: {
                status: nextSourceStatus,
                version: { increment: 1 },
              },
            });
            await reconcileCohortExcuses(tx, {
              cohortId: request.cohortId,
              tuteeIds: ids(request.participantIds),
              reason: "Session cancelled after reschedule negotiation.",
              now,
            });
            if (nextSourceStatus === "CANCELLED") {
              await reconcileCohortPendingRequests(tx, request.cohortId, now, request.id);
            }
          }
          await closeRequest(tx, request, "CANCELLED", "cancelled", now);
        } else {
          await tx.sessionPlanningRequest.update({
            where: { id: request.id },
            data: {
              stage:
                request.scope === "ONE" ? request.stage + 1 : request.stage,
              rejectionKeys: [...used, key],
            },
          });
          await makeOffer(tx, request.id, key, input.alternative!, now);
        }
      }
      await audit(tx, request.id, "responded");
      return { id: request.id };
    });
  });
}

export async function requestSeparateSession(
  db: DomainDb,
  actor: Actor,
  input: Versioned & { requestId: string },
) {
  return inTransaction(db, async (tx) => {
    const precheckNow = new Date();
    await actorAccount(tx, actor, true);
    if (
      !(await precheckPlanningReceipt(tx, actor.id, input.clientKey, [
        "split",
        input,
      ]))
    ) {
      await loadParticipantRequest(tx, actor, input.requestId, true, {
        now: precheckNow,
      });
    }
    await lockPlanningEntry(tx, [actor.id], {
      policies: ["tutee-policy", "tutor-policy"],
    });
    await actorAccount(tx, actor);
    return receipt(tx, actor, input.clientKey, ["split", input], async () => {
      const now = new Date();
      const { request: beforeSettlement } = await loadParticipantRequest(
        tx,
        actor,
        input.requestId,
        false,
        { now },
      );
      const conflictMessage =
        "Separate rescheduling is not available for this request.";
      if (
        beforeSettlement.kind === "CANCEL" ||
        beforeSettlement.scope !== "ALL" ||
        beforeSettlement.status !== "PENDING" ||
        beforeSettlement.version !== input.expectedVersion
      )
        return fail(conflictMessage, "CONFLICT");
      const settlement = await settleRequest(tx, beforeSettlement, now, {
        deferPendingNotice: true,
      });
      const request = await reloadRequest(tx, beforeSettlement.id);
      if (
        request.kind === "CANCEL" ||
        request.scope !== "ALL" ||
        request.status !== "PENDING" ||
        request.version !== (settlement.timeoutVersion ?? input.expectedVersion)
      )
        return fail(conflictMessage, "CONFLICT");
      const splitKey = await resolveSplitEligibleActor(tx, actor, request);
      if (!splitKey) return fail(conflictMessage, "CONFLICT");
      // Changing parent state immediately removes its hold and disables every old deadline.
      await closeRequest(
        tx,
        request,
        "SPLIT_REQUESTED",
        "split_requested",
        now,
      );
      return { id: request.id };
    });
  });
}

export async function formalizeSeparateSessions(
  db: DomainDb,
  actor: Actor,
  input: Versioned & {
    requestId: string;
    childOffers?: Record<string, PlanningTime>;
    cancel?: boolean;
  },
) {
  return inTransaction(db, async (tx) => {
    await actorAccount(tx, actor, true);
    if (
      !(await precheckPlanningReceipt(tx, actor.id, input.clientKey, [
        "formalizeSplit",
        input,
      ]))
    ) {
      await loadOwnedTutorRequest(tx, actor, input.requestId, true);
    }
    await lockPlanningEntry(tx, [actor.id], {
      policies: ["tutee-policy", "tutor-policy"],
    });
    await actorAccount(tx, actor);
    return receipt(
      tx,
      actor,
      input.clientKey,
      ["formalizeSplit", input],
      async () => {
        const now = new Date();
        let parent = await loadOwnedTutorRequest(tx, actor, input.requestId);
        await settleRequest(tx, parent, now);
        parent = await reloadRequest(tx, parent.id);
        if (
          parent.kind === "CANCEL" ||
          parent.status !== "SPLIT_REQUESTED" ||
          parent.version !== input.expectedVersion
        )
          return fail("The split request changed. Reload first.", "CONFLICT");
        if (
          input.cancel &&
          input.childOffers &&
          Object.keys(input.childOffers).length > 0
        )
          return fail(
            "Cannot supply individual child offers while cancelling a split request.",
          );
        const offer = parent.offers.find(
          (row) => row.id === parent.currentOfferId,
        );
        if (!offer)
          return fail(
            "The split request has no active offer. Reload first.",
            "CONFLICT",
          );
        const source = await loadCohort(tx, parent.cohortId);
        const refresh = (await readSessionRefreshSchedules(tx)).get(
          parent.plan.termId,
        );
        if (
          source.refreshSuppressed ||
          sessionRefreshSuppressed(source, refresh, now) ||
          sessionExceedsRefresh(offer, refresh)
        )
          return fail(SESSION_REFRESH_BOUNDARY_ERROR, "CONFLICT");
        const participants = ids(parent.participantIds);
        if (
          source.startsAt <= now ||
          !(await sourceIsCurrent(tx, parent.plan)) ||
          !(await sourceStatusAllowsRequest(
            tx,
            source,
            parent.kind,
            participants,
          ))
        )
          return fail(
            "The original session has started or its roster changed. Reload the split outcome.",
            "CONFLICT",
          );
        if (input.cancel) {
          const expired = offer.startsAt <= now;
          await closeRequest(
            tx,
            parent,
            expired ? "EXPIRED" : "STALE",
            expired ? "expired" : "stale",
            now,
          );
          return {
            id: parent.id,
            childIds: [] as string[],
            skippedParticipantIds: participants,
          };
        }
        const resolvedChildOffers = new Map<string, PlanningTime>();
        for (const [key, customTime] of Object.entries(input.childOffers ?? {})) {
          let targetTuteeId: string | undefined;
          if (participants.includes(key)) {
            targetTuteeId = key;
          } else {
            const matched = (
              await operationalStudentSources(tx, parent.plan, [key])
            ).filter((id) => participants.includes(id));
            if (matched.length === 1) targetTuteeId = matched[0];
          }
          if (!targetTuteeId)
            return fail(
              "Custom split offer references a participant not in this split request.",
            );
          if (resolvedChildOffers.has(targetTuteeId))
            return fail(
              "Duplicate custom split offer for the same participant.",
            );
          resolvedChildOffers.set(targetTuteeId, customTime);
        }
        const responseOwners = await executionResponseOwnerIds(
          tx,
          offer.responses.map((row) => row.id),
        );
        const childIds: string[] = [];
        const skippedParticipantIds: string[] = [];
        const parentKind =
          parent.kind === "EXTRA" ? "EXTRA" : "RESCHEDULE";
        for (const tuteeId of participants) {
          const customOffer = resolvedChildOffers.get(tuteeId);
          if (!customOffer) {
            if (offer.startsAt <= now) {
              skippedParticipantIds.push(tuteeId);
              continue;
            }
            const currentSource = await loadCohort(tx, parent.cohortId);
            try {
              await validateTarget(
                tx,
                parent.plan,
                offer,
                [tuteeId],
                currentSource,
                "ONE",
                undefined,
                now,
                undefined,
                false,
                undefined,
                parentKind,
                false,
                undefined,
                parent.id,
              );
            } catch (error) {
              if (error instanceof TRPCError) {
                skippedParticipantIds.push(tuteeId);
                continue;
              }
              throw error;
            }
          }
          const child = await tx.sessionPlanningRequest.create({
            data: {
              planId: parent.planId,
              cohortId: parent.cohortId,
              kind: parent.kind,
              scope: "ONE",
              participantIds: [tuteeId],
              parentRequestId: parent.id,
            },
          });
          const mappedParticipant = parent.plan.participants.find(
            (row) => row.tuteeId === tuteeId,
          );
          const participantExecution = mappedParticipant
            ? await tx.sessionParticipantExecution.findUnique({
                where: { participantId: mappedParticipant.id },
              })
            : null;
          const owner = await studentOwner(
            tx,
            participantExecution?.tuteeId ?? tuteeId,
            { policyMessage: PARTICIPANT_TUTEE_POLICY_REQUIRED_ERROR },
          );
          const targetOffer = customOffer ?? offer;
          const matchesParentOffer =
            !customOffer ||
            (customOffer.date === offer.date &&
              customOffer.startMin === offer.startMin &&
              Boolean(customOffer.online) === offer.online &&
              (customOffer.online ? null : (customOffer.roomId ?? null)) ===
                (offer.online ? null : (offer.roomId ?? null)));
          const mutual =
            matchesParentOffer &&
            offer.startsAt > now &&
            offer.responses.some(
              (row) =>
                row.actorKey === `tutor:${parent.plan.tutorId}` &&
                (responseOwners.get(row.id) ?? row.actorUserId) === actor.id &&
                row.state === "ACCEPTED" &&
                affirmativeAcceptance.has(row.acceptedBy ?? ""),
            ) &&
            offer.responses.some(
              (row) =>
                row.actorKey === `tutee:${tuteeId}` &&
                (responseOwners.get(row.id) ?? row.actorUserId) === owner.id &&
                row.state === "ACCEPTED" &&
                affirmativeAcceptance.has(row.acceptedBy ?? ""),
            );
          const current = await makeOffer(
            tx,
            child.id,
            `tutor:${parent.plan.tutorId}`,
            targetOffer,
            now,
            mutual ? `tutee:${tuteeId}` : undefined,
          );
          await finishAgreement(tx, current, now);
          childIds.push(child.id);
        }
        if (childIds.length > 0) {
          await closeRequest(tx, parent, "SPLIT", "split", now);
        } else {
          // None of the carried parent offers could be reused individually
          // (e.g. parent ALL offer overlapped source, lost its unheld slot, or
          // started before source). Close the parent cleanly so participants
          // can propose fresh individual times without deadlock.
          const expired = offer.startsAt <= now;
          await closeRequest(
            tx,
            parent,
            expired ? "EXPIRED" : "STALE",
            expired ? "expired" : "stale",
            now,
          );
        }
        return {
          id: parent.id,
          childIds,
          ...(skippedParticipantIds.length ? { skippedParticipantIds } : {}),
        };
      },
    );
  });
}

async function operationalStudentSources(tx: TransactionDb, plan: Pick<Plan, "participants">, currentIds: readonly string[]) {
  const mappings = await tx.sessionParticipantExecution.findMany({ where: { participantId: { in: plan.participants.map((row) => row.id) } } });
  return plan.participants.filter((row) => currentIds.includes(mappings.find((mapping) => mapping.participantId === row.id)?.tuteeId ?? row.tuteeId)).map((row) => row.tuteeId);
}

async function agendaActorContext(
  tx: TransactionDb,
  actor: Actor,
  role: "tutor" | "tutee",
  history = false,
) {
  // Historical evidence follows exact private ownership, independently of a
  // current participation capability or a transferred execution identity.
  const account = history ? await tx.user.findUnique({ where: { id: actor.id } }) : await actorAccount(tx, actor, true);
  if (!account || account.mergedIntoId || account.recoveryVoidedAt || account.suspendedAt)
    return fail("History access is unavailable.", "FORBIDDEN");
  let owned = await ownedStudentIds(tx, actor.id);
  const currentStudentIds = history ? owned : (await tx.tutee.findMany({ where: { id: { in: owned }, status: "ACTIVE" }, select: { id: true } })).map((row) => row.id);
  if (
    !history &&
    role === "tutee" &&
    (!account.tuteeMember ||
      (account.tutorId &&
        !(await findAccountPolicy(tx, account.id, "tutee-policy"))))
  )
    return fail(
      "Accept the tutee policy before entering the tutee area.",
      "FORBIDDEN",
    );
  const tutor = account.tutorId
    ? await tx.tutor.findUnique({ where: { id: account.tutorId } })
    : null;
  if (!history && role === "tutor" && (!tutor || account.tutorAccessRevoked))
    return fail("Tutor access is required.", "FORBIDDEN");
  let visibility: Prisma.SessionPlanWhereInput;
  if (history) {
    const readerIds = await accountHistoryIds(tx, actor.id);
    const tutors = role === "tutor" ? await tx.tutor.findMany({ where: { OR: [{ user: { id: { in: readerIds } } }, { retainedOwner: { userId: { in: readerIds } } }] }, select: { id: true } }) : [];
    visibility = role === "tutor" ? { tutorId: { in: tutors.map((row) => row.id) } } : { participants: { some: { tuteeId: { in: owned } } } };
  }
  else if (role === "tutor") {
    const native = await tx.sessionPlan.findMany({ where: { tutorId: tutor!.id }, select: { id: true } });
    const mappings = await tx.sessionPlanExecution.findMany({ where: { OR: [{ planId: { in: native.map((row) => row.id) } }, { tutorId: tutor!.id }] } });
    visibility = { OR: [{ tutorId: tutor!.id, id: { notIn: mappings.map((row) => row.planId) } }, { id: { in: mappings.filter((row) => row.tutorId === tutor!.id).map((row) => row.planId) } }] };
  } else {
    const native = await tx.sessionPlanParticipant.findMany({ where: { tuteeId: { in: currentStudentIds } }, select: { id: true, tuteeId: true } });
    const mappings = await tx.sessionParticipantExecution.findMany({ where: { OR: [{ participantId: { in: native.map((row) => row.id) } }, { tuteeId: { in: currentStudentIds } }] } });
    const allowedIds = [...native.filter((row) => !mappings.some((mapping) => mapping.participantId === row.id)).map((row) => row.id), ...mappings.filter((row) => currentStudentIds.includes(row.tuteeId)).map((row) => row.participantId)];
    owned = (await tx.sessionPlanParticipant.findMany({ where: { id: { in: allowedIds } }, select: { tuteeId: true } })).map((row) => row.tuteeId);
    visibility = { participants: { some: { id: { in: allowedIds } } } };
  }
  return { owned, currentStudentIds, account, tutor, visibility };
}

const agendaCohortInclude = {
  plan: { include: planInclude },
  participants: { include: { tutee: true } },
  sessions: { select: { id: true, createdAt: true } },
} satisfies Prisma.SessionPlanCohortInclude;
type AgendaTuteeExcuse = Prisma.SessionTuteeExcuseGetPayload<Record<string, never>>;
type RawAgendaCohortRow = Prisma.SessionPlanCohortGetPayload<{
  include: typeof agendaCohortInclude;
}>;
type AgendaCohortRow = Omit<RawAgendaCohortRow, "plan"> & {
  plan: Plan;
  tuteeExcuses?: AgendaTuteeExcuse[];
};

async function loadCohortExcuses(
  tx: TransactionDb,
  cohortIds: string[],
): Promise<Map<string, AgendaTuteeExcuse[]>> {
  const byCohort = new Map<string, AgendaTuteeExcuse[]>();
  if (
    !cohortIds.length ||
    typeof tx.sessionTuteeExcuse?.findMany !== "function"
  ) {
    return byCohort;
  }
  const rows = await tx.sessionTuteeExcuse.findMany({
    where: { cohortId: { in: cohortIds } },
  });
  for (const row of rows) {
    const list = byCohort.get(row.cohortId);
    if (list) list.push(row);
    else byCohort.set(row.cohortId, [row]);
  }
  return byCohort;
}
type RecurringSchedule = Pick<
  Prisma.PairingGetPayload<Record<string, never>>,
  "dayOfWeek" | "startMin" | "endMin" | "scheduleConfirmed"
>;
type PairingScheduleDetail = RecurringSchedule & {
  roomId: string | null;
  scheduleEffectiveFrom: string | null;
};
type NewScheduleMove = {
  date: string;
  startMin: number;
  endMin: number;
  startsAt: Date;
  roomId: string | null;
  roomName: string | null;
};

/**
 * Compute whether a kept pre-cutover regular cohort is eligible to move onto its
 * pairing's new recurring slot within the same school week. Explicitly agreed
 * reschedules are never eligible so one-off tutee agreements stay protected.
 */
function resolveNewScheduleMove(
  row: Pick<
    AgendaCohortRow,
    "date" | "startMin" | "endMin" | "startsAt" | "roomId" | "status" | "rescheduled"
  > & {
    plan: Pick<Plan, "kind" | "termId" | "originalDate" | "timeZone" | "term">;
    participants: readonly { status: string; scheduleOverride: boolean }[];
  },
  pairing: PairingScheduleDetail | undefined,
  calendar: ReturnType<typeof createSchoolCalendarSnapshot>,
  tutoringPauses: readonly TutoringPauseRange[],
  refreshSchedules: ReadonlyMap<string, SessionRefreshSchedule>,
  roomNameById: ReadonlyMap<string, string>,
  now: Date,
  parseDateTime: ReturnType<typeof createProgramDateTimeParser> = createProgramDateTimeParser(),
): (NewScheduleMove & { endsAt: Date }) | null {
  if (
    !pairing ||
    !pairing.scheduleConfirmed ||
    !pairing.scheduleEffectiveFrom ||
    row.plan.kind !== "REGULAR" ||
    row.status !== "SCHEDULED" ||
    row.rescheduled ||
    row.startsAt <= now ||
    row.date >= pairing.scheduleEffectiveFrom ||
    row.plan.originalDate >= pairing.scheduleEffectiveFrom
  )
    return null;
  const scheduledPeople = row.participants.filter((p) => p.status === "SCHEDULED");
  if (!scheduledPeople.length || scheduledPeople.some((p) => p.scheduleOverride))
    return null;
  const origWeekday = new Date(`${row.plan.originalDate}T00:00:00Z`).getUTCDay() || 7;
  const weekMonday = addPlanningDays(row.plan.originalDate, 1 - origWeekday);
  let targetDate: string | null = null;
  for (let offset = 0; offset <= 6; offset++) {
    const candidate = addPlanningDays(weekMonday, offset);
    const day = calendar.resolve(candidate);
    if (
      day.isSchoolDay &&
      day.effectiveTimetableWeekday === pairing.dayOfWeek &&
      !isRegularTutoringPaused(candidate, tutoringPauses)
    ) {
      targetDate = candidate;
      break;
    }
  }
  if (!targetDate) return null;
  if (
    (row.plan.term.startDate &&
      targetDate < storedCalendarDateKey(row.plan.term.startDate)) ||
    (row.plan.term.endDate &&
      targetDate > storedCalendarDateKey(row.plan.term.endDate))
  )
    return null;
  let targetWindow: ReturnType<typeof plannedWindow>;
  try {
    targetWindow = plannedWindow(
      {
        date: targetDate,
        startMin: pairing.startMin,
        roomId: pairing.roomId,
        online: false,
      },
      row.plan.timeZone,
      parseDateTime,
    );
  } catch {
    return null;
  }
  if (
    targetWindow.startsAt <= now ||
    sessionExceedsRefresh(targetWindow, refreshSchedules.get(row.plan.termId))
  )
    return null;
  if (
    row.date === targetWindow.date &&
    row.startMin === targetWindow.startMin &&
    row.endMin === targetWindow.endMin
  )
    return null;
  return {
    date: targetWindow.date,
    startMin: targetWindow.startMin,
    endMin: targetWindow.endMin,
    startsAt: targetWindow.startsAt,
    endsAt: targetWindow.endsAt,
    roomId: targetWindow.roomId,
    roomName: targetWindow.roomId ? (roomNameById.get(targetWindow.roomId) ?? null) : null,
  };
}

type LiveAgendaEligibility =
  | {
      role: "tutor";
      tutorId: string;
    }
  | {
      role: "tutee";
      currentStudentIds: string[];
      currentStudentIdSet: ReadonlySet<string>;
    };

type LiveFutureAgendaVisibility =
  | {
      role: "tutor";
      visibility: Prisma.SessionPlanWhereInput;
    }
  | {
      role: "tutee";
      allowedParticipantIds: string[];
      visibility: Prisma.SessionPlanWhereInput;
    };

/**
 * Resolve live operational participation eligibility without throwing or scanning
 * session plans/participants. Returns `null` when the caller is inactive, revoked,
 * departed, unconsented, or a VIEWER — allowing `readSessionAgendaHistory` to serve
 * retained historical records while withholding unfinished/future cohorts and
 * redacting third-party excuse text.
 */
async function tryLiveAgendaEligibility(
  tx: TransactionDb,
  actor: Actor,
  role: "tutor" | "tutee",
  preloaded: Pick<
    Awaited<ReturnType<typeof agendaActorContext>>,
    "account" | "owned" | "tutor"
  >,
): Promise<LiveAgendaEligibility | null> {
  const { account, owned, tutor } = preloaded;
  if (
    !account ||
    account.role === "VIEWER" ||
    account.suspendedAt ||
    account.mergedIntoId ||
    account.recoveryVoidedAt
  ) {
    return null;
  }
  const departure = await tx.schoolDeparture.findUnique({
    where: { userId: actor.id },
    select: { reason: true },
  });
  if (departure?.reason) return null;

  if (role === "tutor") {
    if (!account.tutorId || account.tutorAccessRevoked) return null;
    if (tutor?.status !== "ACTIVE") return null;
    return { role: "tutor", tutorId: tutor.id };
  }

  if (
    !account.tuteeMember ||
    (account.tutorId &&
      !(await findAccountPolicy(tx, account.id, "tutee-policy")))
  ) {
    return null;
  }
  const currentStudentIds = owned.length
    ? (
        await tx.tutee.findMany({
          where: { id: { in: owned }, status: "ACTIVE" },
          select: { id: true },
        })
      ).map((row) => row.id)
    : [];
  if (!currentStudentIds.length) return null;
  return {
    role: "tutee",
    currentStudentIds,
    currentStudentIdSet: new Set(currentStudentIds),
  };
}

/**
 * Resolve live execution visibility restricted strictly to unfinished/future
 * non-extra-source cohorts (`endsAt > now`). Only called for `view === "all"`
 * when `tryLiveAgendaEligibility` confirms the caller is currently eligible.
 */
async function resolveLiveFutureAgendaVisibility(
  tx: TransactionDb,
  eligibility: LiveAgendaEligibility,
  now: Date,
): Promise<LiveFutureAgendaVisibility | null> {
  if (eligibility.role === "tutor") {
    const native = await tx.sessionPlan.findMany({
      where: {
        tutorId: eligibility.tutorId,
        generationKey: {
          not: { startsWith: EXTRA_SOURCE_GENERATION_PREFIX },
        },
        cohorts: { some: { endsAt: { gt: now } } },
      },
      select: { id: true },
    });
    const nativeIds = native.map((row) => row.id);
    // SessionPlanExecution has no Prisma @relation to SessionPlan, so filter
    // incoming execution transfers directly in PostgreSQL against non-extra-source
    // plans that still have an unfinished/future cohort (`endsAt > now`).
    const [outgoing, incoming] = await Promise.all([
      nativeIds.length
        ? tx.sessionPlanExecution.findMany({
            where: { planId: { in: nativeIds } },
            select: { planId: true, tutorId: true },
          })
        : Promise.resolve([]),
      tx.$queryRaw<{ planId: string }[]>`
        SELECT e."planId"
        FROM "SessionPlanExecution" e
        INNER JOIN "SessionPlan" p ON p.id = e."planId"
        WHERE e."tutorId" = ${eligibility.tutorId}
          AND NOT starts_with(p."generationKey", ${EXTRA_SOURCE_GENERATION_PREFIX})
          AND EXISTS (
            SELECT 1
            FROM "SessionPlanCohort" c
            WHERE c."planId" = p.id
              AND c."endsAt" > ${now}
          )
      `,
    ]);
    const outgoingByPlanId = new Map(
      outgoing.map((row) => [row.planId, row.tutorId]),
    );
    const allowedPlanIdSet = new Set<string>();
    for (const id of nativeIds) {
      const executorId = outgoingByPlanId.get(id);
      if (!executorId || executorId === eligibility.tutorId) {
        allowedPlanIdSet.add(id);
      }
    }
    for (const row of incoming) {
      allowedPlanIdSet.add(row.planId);
    }
    if (!allowedPlanIdSet.size) return null;
    return {
      role: "tutor",
      visibility: { id: { in: [...allowedPlanIdSet] } },
    };
  }

  const native = await tx.sessionPlanParticipant.findMany({
    where: {
      tuteeId: { in: eligibility.currentStudentIds },
      cohort: {
        endsAt: { gt: now },
        plan: {
          generationKey: {
            not: { startsWith: EXTRA_SOURCE_GENERATION_PREFIX },
          },
        },
      },
    },
    select: { id: true },
  });
  const nativeIds = native.map((row) => row.id);
  // SessionParticipantExecution has no Prisma @relation to SessionPlanParticipant,
  // so constrain incoming execution transfers in PostgreSQL to unfinished/future
  // non-extra-source cohorts (`endsAt > now`) rather than loading historical rows.
  const [outgoing, incoming] = await Promise.all([
    nativeIds.length
      ? tx.sessionParticipantExecution.findMany({
          where: { participantId: { in: nativeIds } },
          select: { participantId: true, tuteeId: true },
        })
      : Promise.resolve([]),
    tx.$queryRaw<{ participantId: string }[]>`
      SELECT e."participantId"
      FROM "SessionParticipantExecution" e
      INNER JOIN "SessionPlanParticipant" sp ON sp.id = e."participantId"
      INNER JOIN "SessionPlanCohort" c ON c.id = sp."cohortId"
      INNER JOIN "SessionPlan" p ON p.id = c."planId"
      WHERE e."tuteeId" = ANY(${eligibility.currentStudentIds}::text[])
        AND c."endsAt" > ${now}
        AND NOT starts_with(p."generationKey", ${EXTRA_SOURCE_GENERATION_PREFIX})
    `,
  ]);
  const outgoingByParticipantId = new Map(
    outgoing.map((mapping) => [mapping.participantId, mapping.tuteeId]),
  );
  const allowedParticipantIdSet = new Set<string>();
  for (const id of nativeIds) {
    const executorTuteeId = outgoingByParticipantId.get(id);
    if (!executorTuteeId || eligibility.currentStudentIdSet.has(executorTuteeId)) {
      allowedParticipantIdSet.add(id);
    }
  }
  for (const row of incoming) {
    allowedParticipantIdSet.add(row.participantId);
  }
  if (!allowedParticipantIdSet.size) return null;
  const allowedParticipantIds = [...allowedParticipantIdSet];
  return {
    role: "tutee",
    allowedParticipantIds,
    visibility: { participants: { some: { id: { in: allowedParticipantIds } } } },
  };
}

/** History reads captured planning evidence, never live Pairings or actual attendance.
 * A fully moved/cancelled source can have no remaining cohort joins; its immutable
 * published assignment roster still identifies the planned source participants. */
function projectAgendaCohort(
  row: AgendaCohortRow,
  role: "tutor" | "tutee",
  { owned, tutor }: Awaited<ReturnType<typeof agendaActorContext>>,
  roomNameById: ReadonlyMap<string, string>,
  calendarSnapshot: ReturnType<typeof createSchoolCalendarSnapshot>,
  now: Date,
  history = false,
  tutoringPauses: readonly TutoringPauseRange[] = [],
  recurringSchedule?: RecurringSchedule | null,
  newScheduleMove?: NewScheduleMove | null,
  redactThirdPartyExcuseText?: (tuteeId: string) => boolean,
) {
  if (!history && row.refreshSuppressed) return [];
  const roster = row.participants.filter(
    (person) => person.status === "SCHEDULED",
  );
  const pauseReasons = row.participants.filter((person) => person.tutoringPauseSuppressed &&
    (role === "tutor" || owned.includes(person.tuteeId)));
  const policyPaused = isRegularTutoringPaused(row.date, tutoringPauses);
  const paused = policyPaused ? pauseReasons : [];
  const restorationBlocked = !history && !policyPaused && pauseReasons.length > 0;
  const ordinaryUnavailable = !history && !policyPaused && row.participants.some((person) =>
    person.calendarSuppressed && person.status === "CANCELLED" && (role === "tutor" || owned.includes(person.tuteeId)));
  const isExtraSource = isExtraSourcePlan(row.plan);
  const activePersonal = roster.filter((person) => role === "tutor" || owned.includes(person.tuteeId));
  const eligible = isExtraSource
    ? row.participants.filter((person) => role === "tutor" || owned.includes(person.tuteeId))
    : activePersonal.length
      ? activePersonal
      : paused;
  const tutoringPaused = !isExtraSource && paused.length > 0 && !activePersonal.length;
  const earliestRecordedAt = row.sessions.reduce<Date | null>(
    (earliest, session) => {
      const createdAt = (session as { createdAt?: Date }).createdAt;
      if (!createdAt) return earliest;
      return !earliest || createdAt.getTime() < earliest.getTime()
        ? createdAt
        : earliest;
    },
    null,
  );
  const rosterAsOf =
    earliestRecordedAt && earliestRecordedAt.getTime() < row.startsAt.getTime()
      ? earliestRecordedAt
      : row.startsAt;
  const capturedIds = new Set(
    row.plan.assignments.flatMap((assignment) =>
      assignmentRoster(row.plan, assignment, rosterAsOf),
    ),
  );
  const captured = row.plan.participants.filter((person) =>
    capturedIds.has(person.tuteeId),
  );
  const displayRoster =
    history && !row.participants.length ? captured : row.participants;
  if (
    role === "tutee" &&
    !displayRoster.some((person) => owned.includes(person.tuteeId))
  )
    return [];
  const personal =
    role === "tutee"
      ? displayRoster.filter((person) => owned.includes(person.tuteeId))
      : history
        ? displayRoster
        : eligible;
  const personalIds = new Set(personal.map((person) => person.tuteeId));
  const activePersonalAssignments = row.plan.assignments.filter((assignment) =>
    assignmentRoster(row.plan, assignment, rosterAsOf).some((id) =>
      personalIds.has(id),
    ),
  );
  const assignments =
    activePersonalAssignments.length > 0 || !history
      ? activePersonalAssignments
      : row.plan.assignments.filter((assignment) => {
          const historicalIds = new Set([
            ...ids(assignment.tuteeIds),
            ...row.plan.continuationMembers
              .filter((member) => member.pairingId === assignment.pairingId)
              .map((member) => member.tuteeId),
          ]);
          return [...historicalIds].some((id) => personalIds.has(id));
        });
  const sorted = [...assignments].sort(
    (a, b) =>
      Number(b.primary) - Number(a.primary) ||
      a.pairingId.localeCompare(b.pairingId),
  );
  const excuseByTuteeId = new Map(
    (row.tuteeExcuses ?? []).map((excuse) => [excuse.tuteeId, excuse]),
  );
  const excuseStatusByTuteeId = new Map<string, TuteeExcuseStatus>(
    (row.tuteeExcuses ?? []).map((excuse) => [
      excuse.tuteeId,
      excuse.status,
    ]),
  );
  const activeRosterTuteeIds = roster.map((person) => person.tuteeId);
  const allTuteesExcused = areAllCohortTuteesExcused(
    activeRosterTuteeIds,
    excuseStatusByTuteeId,
  );
  const pendingExcuseCount =
    row.status === "SCHEDULED" && !row.sessions.length && !row.refreshSuppressed
      ? activeRosterTuteeIds.filter(
          (id) => excuseStatusByTuteeId.get(id) === "PENDING_TUTOR",
        ).length
      : 0;
  const projectExcuse = (tuteeId: string) => {
    const excuse = excuseByTuteeId.get(tuteeId);
    if (!excuse || excuse.status === "CANCELLED") return null;
    const redact = redactThirdPartyExcuseText?.(tuteeId) ?? false;
    return {
      id: excuse.id,
      version: excuse.version,
      status: excuse.status,
      isLate: excuse.isLate,
      reason: redact ? "" : excuse.reason,
      submittedAt: excuse.submittedAt,
      reviewedAt: excuse.reviewedAt,
      reviewNote: redact ? null : excuse.reviewNote,
    };
  };
  const myOwnedPerson =
    role === "tutee"
      ? (history ? displayRoster : eligible).find((person) =>
          owned.includes(person.tuteeId),
        )
      : undefined;
  const myExcuse = myOwnedPerson ? projectExcuse(myOwnedPerson.tuteeId) : null;
  const tutorExcuseSummary: {
    allTuteesExcused?: boolean;
    pendingExcuseCount?: number;
  } =
    role === "tutor"
      ? {
          ...(allTuteesExcused ? { allTuteesExcused: true } : {}),
          ...(pendingExcuseCount > 0 ? { pendingExcuseCount } : {}),
        }
      : {};
  const tuteeExcuseSummary: {
    myExcuse?: NonNullable<ReturnType<typeof projectExcuse>> | null;
  } = role === "tutee" && myExcuse ? { myExcuse } : {};
  return [
    {
      id: row.id,
      planId: row.planId,
      version: row.version,
      date: row.date,
      ...(row.plan.timeZone ? { timeZone: row.plan.timeZone } : {}),
      startMin: row.startMin,
      endMin: row.endMin,
      startsAt: row.startsAt,
      endsAt: row.endsAt,
      roomId: row.roomId,
      roomName: row.roomId ? (roomNameById.get(row.roomId) ?? null) : null,
      online: row.online,
      kind: isExtraSource ? EXTRA_SOURCE_PLAN_KIND : row.plan.kind,
      rescheduled:
        role === "tutee"
          ? personal.some((person) => person.scheduleOverride)
          : row.rescheduled || roster.some((person) => person.scheduleOverride),
      schoolClosed: !calendarSnapshot.resolve(row.date).isSchoolDay,
      unavailable: isExtraSource
        ? row.sourceInvalidated
        : restorationBlocked || (!activePersonal.length && ordinaryUnavailable) || (row.sourceInvalidated && !paused.length),
      ...(!isExtraSource && paused.length ? {
        tutoringPaused,
        canArrangeException: !history && !row.refreshSuppressed && !row.sessions.length && row.startsAt > now,
        pausedTutees: paused.map((person) => ({ id: person.tuteeId, name: person.tutee.englishName })),
      } : {}),
      status:
        row.refreshSuppressed ? "CANCELLED" : role === "tutee" &&
        personal.every((person) => person.status === "CANCELLED")
          ? "CANCELLED"
          : row.sessions.length
            ? "RECORDED"
            : history
              ? row.status
              : !roster.length
                ? "CANCELLED"
                : row.status,
      subjects: [...new Set(assignments.map((item) => item.subject))],
      pairingIds: sorted.map((item) => item.pairingId),
      primaryPairingId: sorted[0]?.pairingId ?? null,
      ...(recurringSchedule === undefined ? {} : { recurringSchedule }),
      ...(newScheduleMove ? { newScheduleMove } : {}),
      tutorId: row.plan.tutorId,
      tutorName: row.plan.tutor.englishName,
      ...tutorExcuseSummary,
      ...tuteeExcuseSummary,
      tutees: (role === "tutor"
        ? history
          ? displayRoster
          : eligible
        : (history ? displayRoster : eligible).filter((person) =>
            owned.includes(person.tuteeId),
          )
      ).map(
        (
          person,
        ): {
          id: string;
          name: string;
          excuse?: ReturnType<typeof projectExcuse>;
        } => {
          const excuse = projectExcuse(person.tuteeId);
          return excuse
            ? { id: person.tuteeId, name: person.tutee.englishName, excuse }
            : { id: person.tuteeId, name: person.tutee.englishName };
        },
      ),
      needsAttendance:
        !row.refreshSuppressed &&
        !row.sessions.length &&
        roster.length > 0 &&
        row.status === "SCHEDULED" &&
        row.endsAt <= now &&
        !allTuteesExcused,
      // Attendance opens as soon as the planned session's school day begins (blocked on prior days)
      // and is restricted to scheduled, unrecorded sessions.
      canRecordAttendance:
        !row.refreshSuppressed &&
        !history &&
        role === "tutor" &&
        tutor?.status === "ACTIVE" &&
        !row.sessions.length &&
        roster.length > 0 &&
        sorted.length > 0 &&
        row.status === "SCHEDULED" &&
        row.date <= programDateKey(now, row.plan.timeZone),
    },
  ];
}

export type SessionAgendaHistoryInput = {
  role: "tutor" | "tutee";
  view?: "history" | "all";
  cursor?: { startsAt: Date; id: string };
  limit?: number;
};

/** Planned commitments, ended or recorded by default. This read never publishes
 * plans, settles responses or rebuilds historical attendance from mutable recurring Pairings. */
export async function readSessionAgendaHistory(
  db: DomainDb,
  actor: Actor,
  input: SessionAgendaHistoryInput,
  now = new Date(),
) {
  return inTransaction(
    db,
    async (tx) => {
      const context = await agendaActorContext(tx, actor, input.role, true);
      const liveEligibility = await tryLiveAgendaEligibility(
        tx,
        actor,
        input.role,
        context,
      );
      const liveFuture =
        input.view === "all" && liveEligibility
          ? await resolveLiveFutureAgendaVisibility(tx, liveEligibility, now)
          : null;
      const limit = Math.min(50, Math.max(1, input.limit ?? 50));
      const nonExtraSourceFilter: Prisma.SessionPlanCohortWhereInput = {
        plan: {
          generationKey: {
            not: { startsWith: EXTRA_SOURCE_GENERATION_PREFIX },
          },
        },
      };
      // Include same-day attendance recorded before the planned end time so
      // early submissions move immediately into History instead of vanishing.
      // Exclude refresh-suppressed cohorts and (for tutees) cohorts where the
      // learner's own participation was cancelled, so future CANCELLED cards
      // never leak into History before endsAt.
      const earlyRecorded: Prisma.SessionPlanCohortWhereInput = {
        refreshSuppressed: false,
        OR: [{ status: "RECORDED" }, { sessions: { some: {} } }],
        ...(input.role === "tutee"
          ? {
              participants: {
                some: {
                  tuteeId: { in: context.owned },
                  status: { not: "CANCELLED" },
                },
              },
            }
          : {}),
      };
      const tuteeHistoryFilter: Prisma.SessionPlanCohortWhereInput | null =
        input.role === "tutee"
          ? {
              OR: [
                {
                  participants: {
                    some: { tuteeId: { in: context.owned } },
                  },
                },
                {
                  participants: { none: {} },
                  plan: {
                    OR: [
                      {
                        assignments: {
                          some: {
                            OR: context.owned.map((id) => ({
                              tuteeIds: { array_contains: [id] },
                            })),
                          },
                        },
                      },
                      {
                        continuationMembers: {
                          some: { tuteeId: { in: context.owned } },
                        },
                      },
                    ],
                  },
                },
              ],
            }
          : null;
      const historyBranchWhere: Prisma.SessionPlanCohortWhereInput = {
        plan: context.visibility,
        AND: [
          { OR: [{ endsAt: { lte: now } }, earlyRecorded] },
          ...(tuteeHistoryFilter ? [tuteeHistoryFilter] : []),
        ],
      };
      // For `view: "all"`, compose (a) retained historical records + (b) unfinished/future
      // cohorts strictly gated by live participation eligibility and execution ownership
      // BEFORE applying `(startsAt, id)` cursor pagination.
      const liveFutureBranchWhere: Prisma.SessionPlanCohortWhereInput | null =
        liveFuture
          ? {
              plan: liveFuture.visibility,
              AND: [
                { endsAt: { gt: now } },
                ...(liveFuture.role === "tutee"
                  ? [
                      {
                        participants: {
                          some: {
                            id: { in: liveFuture.allowedParticipantIds },
                          },
                        },
                      },
                    ]
                  : []),
              ],
            }
          : null;
      const branchWhere: Prisma.SessionPlanCohortWhereInput =
        liveFutureBranchWhere
          ? { OR: [historyBranchWhere, liveFutureBranchWhere] }
          : historyBranchWhere;
      const where: Prisma.SessionPlanCohortWhereInput = {
        AND: [
          nonExtraSourceFilter,
          branchWhere,
          ...(input.cursor
            ? [
                {
                  OR: [
                    { startsAt: { lt: input.cursor.startsAt } },
                    {
                      startsAt: input.cursor.startsAt,
                      id: { lt: input.cursor.id },
                    },
                  ],
                },
              ]
            : []),
        ],
      };
      const rows = await tx.sessionPlanCohort.findMany({
        where,
        include: agendaCohortInclude,
        orderBy: [{ startsAt: "desc" }, { id: "desc" }],
        take: limit + 1,
      });
      const page = rows.slice(0, limit);
      const pagePlanIds = [...new Set(page.map((row) => row.planId))];
      const pageParticipantIds =
        input.role === "tutee"
          ? [...new Set(page.flatMap((row) => row.participants.map((p) => p.id)))]
          : [];
      const [
        rooms,
        calendar,
        refreshSchedules,
        excusesByCohort,
        planExecutions,
        participantExecutions,
      ] = await Promise.all([
        tx.room.findMany({ select: { id: true, name: true } }),
        tx.schoolCalendarDay.findMany(),
        readSessionRefreshSchedules(tx),
        loadCohortExcuses(
          tx,
          page.map((row) => row.id),
        ),
        input.role === "tutor" && pagePlanIds.length
          ? tx.sessionPlanExecution.findMany({
              where: { planId: { in: pagePlanIds } },
              select: { planId: true, tutorId: true },
            })
          : Promise.resolve([]),
        input.role === "tutee" && pageParticipantIds.length
          ? tx.sessionParticipantExecution.findMany({
              where: { participantId: { in: pageParticipantIds } },
              select: { participantId: true, tuteeId: true },
            })
          : Promise.resolve([]),
      ]);
      const planExecByPlanId = new Map(
        planExecutions.map((row) => [row.planId, row.tutorId]),
      );
      const participantExecById = new Map(
        participantExecutions.map((row) => [row.participantId, row.tuteeId]),
      );
      const roomNameById = new Map(rooms.map((room) => [room.id, room.name]));
      const calendarSnapshot = createSchoolCalendarSnapshot(calendar);
      const last = page.at(-1);
      return {
        cohorts: page.flatMap((row) => {
          let rowContext = context;
          let redactExcuseText: (tuteeId: string) => boolean;
          if (input.role === "tutor") {
            const liveTutorId =
              planExecByPlanId.get(row.planId) ?? row.plan.tutorId;
            const isLiveExecutor =
              liveEligibility?.role === "tutor" &&
              liveEligibility.tutorId === liveTutorId;
            redactExcuseText = () => !isLiveExecutor;
          } else {
            const liveExecutedSourceTuteeIds = new Set<string>();
            if (liveEligibility?.role === "tutee") {
              for (const person of row.participants) {
                const liveTuteeId =
                  participantExecById.get(person.id) ?? person.tuteeId;
                if (liveEligibility.currentStudentIdSet.has(liveTuteeId)) {
                  liveExecutedSourceTuteeIds.add(person.tuteeId);
                }
              }
            }
            if (
              input.view === "all" &&
              row.endsAt > now &&
              liveExecutedSourceTuteeIds.size > 0
            ) {
              rowContext = {
                ...context,
                owned: [
                  ...new Set([...context.owned, ...liveExecutedSourceTuteeIds]),
                ],
              };
            }
            redactExcuseText = (tuteeId: string) =>
              !liveExecutedSourceTuteeIds.has(tuteeId);
          }
          return projectAgendaCohort(
            {
              ...row,
              tuteeExcuses: excusesByCohort.get(row.id) ?? [],
              refreshSuppressed:
                row.refreshSuppressed ||
                (!row.sessions.length &&
                  sessionRefreshSuppressed(
                    row,
                    refreshSchedules.get(row.plan.termId),
                    now,
                  )),
            },
            input.role,
            rowContext,
            roomNameById,
            calendarSnapshot,
            now,
            true,
            undefined,
            undefined,
            undefined,
            redactExcuseText,
          );
        }),
        // The cursor belongs to the last source row, not a mutable count or offset.
        nextCursor:
          rows.length > limit && last
            ? { startsAt: last.startsAt, id: last.id }
            : null,
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

/** Pure eligibility predicate matching `proposeSession`'s suggestion version and
 * source-cohort writability checks so obsolete suggestions are excluded before pagination. */
export function isFormalizableSuggestion(
  suggestion: {
    usedAt: Date | null;
    cohortId: string;
    tuteeId: string;
    actorUserId: string;
    sourceVersion: number;
  },
  source:
    | {
        id: string;
        date: string;
        startsAt: Date;
        endsAt: Date;
        status: string;
        version: number;
        sourceInvalidated: boolean;
        refreshSuppressed: boolean;
        sessions: readonly unknown[];
        plan: {
          termId: string;
          participants: readonly {
            cohortId: string | null;
            tuteeId: string;
            status: string;
            tutoringPauseSuppressed: boolean;
          }[];
        };
      }
    | undefined,
  options: {
    now: Date;
    refreshSchedule?: SessionRefreshSchedule | null;
    tutoringPauses: readonly {
      date: string;
      endDate: string;
      schedulingEffect?: string;
      active?: boolean;
    }[];
    ownerUserId?: string | null;
  },
): boolean {
  if (suggestion.usedAt !== null) return false;
  if (source?.id !== suggestion.cohortId) return false;
  if (suggestion.sourceVersion !== source.version) return false;
  if (
    source.refreshSuppressed ||
    sessionRefreshSuppressed(
      source,
      options.refreshSchedule ?? undefined,
      options.now,
    )
  ) {
    return false;
  }
  if (source.startsAt <= options.now) return false;
  if (source.status === "RECORDED" || source.sessions.length > 0) return false;
  const pausedSource =
    source.plan.participants.some(
      (person) =>
        person.cohortId === source.id && person.tutoringPauseSuppressed,
    ) && isRegularTutoringPaused(source.date, options.tutoringPauses);
  if (source.status !== "SCHEDULED" && !pausedSource) return false;
  if (source.sourceInvalidated && !pausedSource) return false;
  const participantEligible = source.plan.participants.some(
    (person) =>
      person.cohortId === source.id &&
      person.tuteeId === suggestion.tuteeId &&
      (person.status === "SCHEDULED" ||
        (pausedSource && person.tutoringPauseSuppressed)),
  );
  if (!participantEligible) return false;
  if (
    options.ownerUserId !== undefined &&
    options.ownerUserId !== suggestion.actorUserId
  ) {
    return false;
  }
  return true;
}

export async function readSessionAgenda(
  db: DomainDb,
  actor: Actor,
  role: "tutor" | "tutee",
  now = new Date(),
  options: {
    includeRecurringSchedule?: boolean;
    compactNotices?: boolean;
    activeCalendarOnly?: boolean;
  } = {},
) {
  return inTransaction(
    db,
    async (tx) => {
      const context = await agendaActorContext(tx, actor, role);
      const { owned, account, tutor, visibility } = context;
      const agendaSettings = await getProgramAgendaSettings(tx);
      const timeZone = agendaSettings.timeZone;
      const publication = {
        ...planningWeeks(now, timeZone),
        timeZone,
        normalized: 0,
      };
    const [requests, tutoringPauses, refreshSchedules] = await Promise.all([
      tx.sessionPlanningRequest.findMany({
        where: {
          plan: visibility,
          status: { in: ["PENDING", "SPLIT_REQUESTED"] },
        },
        include: requestInclude,
        orderBy: { createdAt: "desc" },
        take: 100,
      }),
      pauseRanges(tx),
      readSessionRefreshSchedules(tx),
    ]);
    // Exclude obsolete suggestions (e.g. cohort version bumped by a group split,
    // cancelled/started/recorded cohort, or departed learner) before applying
    // the 100-item agenda cap so stale rows never crowd out formalizable suggestions.
    const suggestionPageLimit = 100;
    const maxSuggestionScanBatches = 50;
    const suggestionCohortsById = new Map<string, AgendaCohortRow>();
    const missingSuggestionCohortIds = new Set<string>();
    const suggestions: Awaited<
      ReturnType<typeof tx.sessionPlanningSuggestion.findMany>
    > = [];
    let suggestionCursor: { createdAt: Date; id: string } | null = null;
    for (
      let batchIndex = 0;
      batchIndex < maxSuggestionScanBatches &&
      suggestions.length < suggestionPageLimit;
      batchIndex++
    ) {
      const suggestionWhere: Prisma.SessionPlanningSuggestionWhereInput = {
        usedAt: null,
        plan: visibility,
        ...(role === "tutee" ? { tuteeId: { in: owned } } : {}),
        ...(suggestionCursor
          ? {
              OR: [
                { createdAt: { lt: suggestionCursor.createdAt } },
                {
                  createdAt: suggestionCursor.createdAt,
                  id: { lt: suggestionCursor.id },
                },
              ],
            }
          : {}),
      };
      const batch = await tx.sessionPlanningSuggestion.findMany({
        where: suggestionWhere,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: suggestionPageLimit,
      });
      if (!batch.length) break;
      const uncachedCohortIds = [
        ...new Set(
          batch
            .map((suggestion) => suggestion.cohortId)
            .filter(
              (id) =>
                !suggestionCohortsById.has(id) &&
                !missingSuggestionCohortIds.has(id),
            ),
        ),
      ];
      if (uncachedCohortIds.length) {
        const loadedCohorts = await tx.sessionPlanCohort.findMany({
          where: { plan: visibility, id: { in: uncachedCohortIds } },
          include: agendaCohortInclude,
        });
        const loadedIds = new Set<string>();
        for (const row of loadedCohorts) {
          suggestionCohortsById.set(row.id, row);
          loadedIds.add(row.id);
        }
        for (const id of uncachedCohortIds) {
          if (!loadedIds.has(id)) missingSuggestionCohortIds.add(id);
        }
      }
      for (const suggestion of batch) {
        if (suggestions.length >= suggestionPageLimit) break;
        const source = suggestionCohortsById.get(suggestion.cohortId);
        if (
          isFormalizableSuggestion(suggestion, source, {
            now,
            refreshSchedule: source
              ? refreshSchedules.get(source.plan.termId)
              : undefined,
            tutoringPauses,
          })
        ) {
          suggestions.push(suggestion);
        }
      }
      if (batch.length < suggestionPageLimit) break;
      const last = batch.at(-1)!;
      suggestionCursor = { createdAt: last.createdAt, id: last.id };
    }
    const cachedSourceCohorts = [
      ...new Set([
        ...suggestions.map((suggestion) => suggestion.cohortId),
        ...requests.map((request) => request.cohortId),
      ]),
    ].flatMap((id) => {
      const row = suggestionCohortsById.get(id);
      return row ? [row] : [];
    });
    const sourceIds = [
      ...new Set(
        requests
          .map((request) => request.cohortId)
          .filter((id) => !suggestionCohortsById.has(id)),
      ),
    ];
    // Bound publication and overdue work independently: old attendance backlog
    // cannot consume every slot and hide this week's actionable sessions. Sources
    // of loaded requests/suggestions remain available regardless of those limits.
    const [windowRows, backlogRows, sourceRows, futureExtraRows] = await Promise.all([
      tx.sessionPlanCohort.findMany({
        where: {
          plan: {
            AND: [
              visibility,
              {
                generationKey: {
                  not: { startsWith: EXTRA_SOURCE_GENERATION_PREFIX },
                },
              },
            ],
          },
          refreshSuppressed: false,
          date: { gte: publication.start, lte: publication.end },
        },
        include: agendaCohortInclude,
        orderBy: [{ startsAt: "asc" }, { id: "asc" }],
        take: 300,
      }),
      tx.sessionPlanCohort.findMany({
        where: {
          plan: {
            AND: [
              visibility,
              {
                generationKey: {
                  not: { startsWith: EXTRA_SOURCE_GENERATION_PREFIX },
                },
              },
            ],
          },
          refreshSuppressed: false,
          endsAt: { lte: now },
          status: "SCHEDULED",
          sessions: { none: {} },
        },
        include: agendaCohortInclude,
        orderBy: [{ startsAt: "desc" }, { id: "desc" }],
        take: 301,
      }),
      sourceIds.length
        ? tx.sessionPlanCohort.findMany({
            where: { plan: visibility, id: { in: sourceIds } },
            include: agendaCohortInclude,
            orderBy: [{ startsAt: "asc" }, { id: "asc" }],
          })
        : [],
      // All can manage agreed extras beyond the publication window. Keep this
      // live authority separate from read-only historical regular sessions.
      tx.sessionPlanCohort.findMany({
        where: {
          plan: { AND: [visibility, { kind: "EXTRA" }] },
          refreshSuppressed: false,
          date: { gt: publication.end },
          startsAt: { gt: now },
          status: "SCHEDULED",
          sessions: { none: {} },
        },
        include: agendaCohortInclude,
        orderBy: [{ startsAt: "asc" }, { id: "asc" }],
        take: 300,
      }),
    ]);
    const rows = [
      ...new Map(
        [
          ...windowRows,
          ...backlogRows.slice(0, 300),
          ...sourceRows,
          ...cachedSourceCohorts,
          ...futureExtraRows,
        ].map((row) => [row.id, row]),
      ).values(),
    ].sort(
      (left, right) =>
        left.startsAt.getTime() - right.startsAt.getTime() ||
        left.id.localeCompare(right.id),
    );
    const [roomRows, calendar, excusesByCohort] = await Promise.all([
      tx.room.findMany({
        orderBy: { name: "asc" },
        select: { id: true, name: true },
      }),
      tx.schoolCalendarDay.findMany(),
      loadCohortExcuses(
        tx,
        rows.map((row) => row.id),
      ),
    ]);
    const roomNameById = new Map(roomRows.map((room) => [room.id, room.name]));
    const calendarSnapshot = createSchoolCalendarSnapshot(calendar);
    const rowById = new Map(rows.map((row) => [row.id, row]));
    const plansWithPendingMoveBlocker = new Set<string>();
    for (const req of requests) {
      if (
        req.kind !== "EXTRA" &&
        (req.status === "PENDING" || req.status === "SPLIT_REQUESTED")
      ) {
        plansWithPendingMoveBlocker.add(req.planId);
      }
    }
    const tuteeNameById = new Map<string, string>();
    for (const item of rows) {
      for (const person of item.plan.participants) {
        if (!tuteeNameById.has(person.tuteeId)) {
          tuteeNameById.set(person.tuteeId, person.tutee.englishName);
        }
      }
    }
    // Read execution only for the bounded agenda results. Published actors and
    // roster keys remain the evidence used to match consent and personal access.
    const liveRows = rows.filter((row) => !row.sessions.length);
    const planIds = [...new Set(liveRows.map((row) => row.planId))];
    const relevantPlans = role === "tutee"
      ? [...rows.map((row) => row.plan), ...requests.map((request) => request.plan)]
      : liveRows.map((row) => row.plan);
    const participantIds = [...new Set(relevantPlans.flatMap((plan) => plan.participants.map((person) => person.id)))];
    const currentResponses = requests.flatMap((request) =>
      request.offers.find((offer) => offer.id === request.currentOfferId)?.responses ?? []);
    const [planExecutions, participantExecutions, responseExecutions] = await Promise.all([
      planIds.length ? tx.sessionPlanExecution.findMany({ where: { planId: { in: planIds } } }) : [],
      participantIds.length ? tx.sessionParticipantExecution.findMany({ where: { participantId: { in: participantIds } }, select: { participantId: true, tuteeId: true } }) : [],
      currentResponses.length ? tx.sessionResponseExecution.findMany({ where: { responseId: { in: currentResponses.map((response) => response.id) } }, select: { responseId: true, userId: true, profileKind: true, profileId: true } }) : [],
    ]);
    const executionByPlan = new Map(planExecutions.map((row) => [row.planId, row]));
    // A dated move or mapped school day is not the recurring assignment's slot.
    // Only the extra-session picker requests current clocks; ordinary agenda
    // callers retain their existing projection and perform no additional read.
    const currentPairingIds = options.includeRecurringSchedule ? [...new Set(rows.flatMap((row) => {
      const execution = executionByPlan.get(row.planId);
      const mappings = execution ? new Map(executionAssignments.parse(execution.assignments)
        .map((mapping) => [mapping.sourcePairingId, mapping.targetPairingId])) : null;
      return row.plan.assignments.map((assignment) => mappings?.get(assignment.pairingId) ?? assignment.pairingId);
    }))] : [];
    const canTutorWrite =
      role === "tutor" &&
      tutor?.status === "ACTIVE" &&
      !account.tutorAccessRevoked;
    const [currentPairings, tutorExtraPairings] = await Promise.all([
      currentPairingIds.length
        ? tx.pairing.findMany({
            where: { id: { in: currentPairingIds } },
            select: {
              id: true,
              dayOfWeek: true,
              startMin: true,
              endMin: true,
              scheduleConfirmed: true,
              roomId: true,
              scheduleEffectiveFrom: true,
            },
          })
        : Promise.resolve([]),
      canTutorWrite &&
      options.includeRecurringSchedule &&
      tutor?.id &&
      typeof tx.pairing?.findMany === "function"
        ? tx.pairing.findMany({
            where: {
              tutorId: tutor.id,
              term: { active: true },
              tutor: { status: "ACTIVE" },
            },
            include: extraPairingInclude,
            orderBy: { id: "asc" },
          })
        : Promise.resolve([]),
    ]);
    const extraPairingSources = (() => {
      if (!options.includeRecurringSchedule || !canTutorWrite) return undefined;
      return tutorExtraPairings;
    })();
    const activeExtraPairingSources = await (async () => {
      if (!extraPairingSources) return undefined;
      if (!extraPairingSources.length) return [];
      const superseded =
        typeof tx.pairingExecutionSuccessor?.findMany === "function"
          ? new Set(
              await supersededPairingIds(
                tx,
                extraPairingSources.map((row) => row.id),
              ),
            )
          : new Set<string>();
      const liveRows = extraPairingSources.filter(
        (row) => !superseded.has(row.id),
      );
      const today = publication.today;
      const result: {
        id: string;
        primaryPairingId: string;
        pairingIds: string[];
        subjects: string[];
        tutees: { id: string; name: string }[];
        roomId: string | null;
        roomName: string | null;
        recurringSchedule: RecurringSchedule;
        defaultDate: string;
        defaultStartMin: number;
      }[] = [];
      for (const entry of pairingEntries(liveRows)) {
        if (entry.groupStatus === "needsRepair") continue;
        const tuteeById = new Map<string, { id: string; name: string }>();
        for (const pairing of entry.pairings) {
          for (const member of pairing.tutees) {
            if (!tuteeById.has(member.tuteeId)) {
              tuteeById.set(member.tuteeId, {
                id: member.tuteeId,
                name: member.tutee.englishName,
              });
            }
          }
        }
        const sortedTuteeIds = [...tuteeById.keys()].sort();
        if (!sortedTuteeIds.length) continue;
        const term = entry.primary.term;
        const refresh = refreshSchedules.get(term.id);
        const termStartDate = termDateKey(term.startDate);
        const termEndDate = termDateKey(term.endDate);
        const refreshExecuteAt =
          refresh?.state === "SCHEDULED" ? refresh.executeAt : null;
        let defaultDate = eligibleExtraPairingDefaultDate({
          today,
          termStartDate,
          termEndDate,
          refreshExecuteAt,
          now,
          timeZone,
        });
        if (!defaultDate) continue;
        const defaultStartMin =
          entry.primary.scheduleConfirmed &&
          entry.primary.startMin >= 0 &&
          entry.primary.startMin <= 1395
            ? entry.primary.startMin
            : DEFAULT_EXTRA_START_MIN;
        // If today's default start clock has already passed, prefill tomorrow
        // when tomorrow still fits within the term and refresh boundary.
        if (defaultDate === today) {
          let todaySlotPassed = false;
          try {
            todaySlotPassed =
              plannedWindow(
                { date: today, startMin: defaultStartMin, online: true },
                timeZone,
              ).startsAt <= now;
          } catch {
            todaySlotPassed = false;
          }
          if (todaySlotPassed) {
            const tomorrow = addPlanningDays(today, 1);
            const nextDate = eligibleExtraPairingDefaultDate({
              today,
              termStartDate:
                termStartDate && termStartDate > tomorrow
                  ? termStartDate
                  : tomorrow,
              termEndDate,
              refreshExecuteAt,
              now,
              timeZone,
            });
            if (nextDate) defaultDate = nextDate;
          }
        }
        result.push({
          id: entry.id,
          primaryPairingId: entry.primary.id,
          pairingIds: entry.pairings.map((row) => row.id),
          subjects: [...new Set(entry.pairings.map((row) => row.subject))],
          tutees: sortedTuteeIds.map((id) => tuteeById.get(id)!),
          roomId: entry.primary.roomId,
          roomName: entry.primary.roomId
            ? (roomNameById.get(entry.primary.roomId) ?? null)
            : null,
          recurringSchedule: {
            dayOfWeek: entry.primary.dayOfWeek,
            startMin: entry.primary.startMin,
            endMin: entry.primary.endMin,
            scheduleConfirmed: entry.primary.scheduleConfirmed,
          },
          defaultDate,
          defaultStartMin,
        });
      }
      return result;
    })();
    const recurringSchedules = new Map<string, RecurringSchedule>(
      currentPairings.map(({ id, dayOfWeek, startMin, endMin, scheduleConfirmed }) => [
        id,
        { dayOfWeek, startMin, endMin, scheduleConfirmed },
      ]),
    );
    const currentPairingDetails = new Map<string, PairingScheduleDetail>(
      currentPairings.map(({ id, ...detail }) => [id, detail]),
    );
    const agendaDateTimeParser = options.includeRecurringSchedule
      ? createProgramDateTimeParser()
      : null;
    const executingStudent = new Map(participantExecutions.map((row) => [row.participantId, row.tuteeId]));
    const executionByResponse = new Map(responseExecutions.map((row) => [row.responseId, row]));
    const pendingIds = new Set(currentResponses.filter((response) => response.state === "PENDING").map((response) => response.id));
    const pendingExecutions = responseExecutions.filter((row) => pendingIds.has(row.responseId));
    const tutorIds = [...new Set([...planExecutions.map((row) => row.tutorId), ...pendingExecutions.filter((row) => row.profileKind === "TUTOR").map((row) => row.profileId)])];
    const studentIds = [...new Set([...executingStudent.values(), ...pendingExecutions.filter((row) => row.profileKind === "TUTEE").map((row) => row.profileId)])];
    const [tutorProfiles, studentProfiles] = await Promise.all([
      tutorIds.length ? tx.tutor.findMany({ where: { id: { in: tutorIds } }, select: { id: true, englishName: true } }) : [],
      studentIds.length ? tx.tutee.findMany({ where: { id: { in: studentIds } }, select: { id: true, englishName: true } }) : [],
    ]);
    const tutorNames = new Map(tutorProfiles.map((row) => [row.id, row.englishName]));
    const studentNames = new Map(studentProfiles.map((row) => [row.id, row.englishName]));
    const currentStudents = new Set(context.currentStudentIds);
    const ownedSources = (plan: Pick<Plan, "participants">) => plan.participants
      .filter((person) => currentStudents.has(executingStudent.get(person.id) ?? person.tuteeId))
      .map((person) => person.tuteeId);
    const planCurrentCache = new Map<string, boolean>();
    const cohorts = [];
    for (const row of rows) {
      if (row.refreshSuppressed || (!row.sessions.length && sessionRefreshSuppressed(row, refreshSchedules.get(row.plan.termId), now))) continue;
      const rowContext = role === "tutee" ? { ...context, owned: ownedSources(row.plan) } : context;
      const redactLiveExcuseText =
        role === "tutor" && tutor?.status !== "ACTIVE"
          ? () => true
          : undefined;
      const projectedRows = projectAgendaCohort(
        { ...row, tuteeExcuses: excusesByCohort.get(row.id) ?? [] },
        role,
        rowContext,
        roomNameById,
        calendarSnapshot,
        now,
        false,
        tutoringPauses,
        options.includeRecurringSchedule ? null : undefined,
        options.includeRecurringSchedule ? null : undefined,
        redactLiveExcuseText,
      );
      if (projectedRows.some((projected) => projected.canArrangeException)) {
        let isCurrent = planCurrentCache.get(row.planId);
        if (isCurrent === undefined) {
          isCurrent = await sourceIsCurrent(tx, row.plan, false, undefined, true);
          planCurrentCache.set(row.planId, isCurrent);
        }
        if (!isCurrent) {
          for (const projected of projectedRows) { projected.canArrangeException = false; projected.unavailable = true; }
        }
      }
      const execution = executionByPlan.get(row.planId);
      if (execution && !row.sessions.length) {
        const assignmentMap = new Map(executionAssignments.parse(execution.assignments).map((mapping) => [mapping.sourcePairingId, mapping.targetPairingId]));
        const studentMap = new Map(row.participants.map((person) => [person.tuteeId, executingStudent.get(person.id)]));
        for (const projected of projectedRows) {
          projected.tutorId = execution.tutorId;
          projected.tutorName = tutorNames.get(execution.tutorId) ?? fail("The executing tutor profile is unavailable.", "CONFLICT");
          projected.pairingIds = projected.pairingIds.map((pairingId) => assignmentMap.get(pairingId) ?? pairingId);
          projected.primaryPairingId = projected.primaryPairingId ? assignmentMap.get(projected.primaryPairingId) ?? projected.primaryPairingId : null;
          projected.tutees = projected.tutees.map((person) => {
            const id = studentMap.get(person.id);
            return id
              ? {
                  id,
                  name:
                    studentNames.get(id) ??
                    fail("The executing learner profile is unavailable.", "CONFLICT"),
                  ...(person.excuse ? { excuse: person.excuse } : {}),
                }
              : person;
          });
          if (projected.pausedTutees) projected.pausedTutees = projected.pausedTutees.map((person) => {
            const id = studentMap.get(person.id);
            return id ? { id, name: studentNames.get(id) ?? fail("The executing learner profile is unavailable.", "CONFLICT") } : person;
          });
        }
      }
      if (options.includeRecurringSchedule)
        for (const projected of projectedRows) {
          projected.recurringSchedule = projected.primaryPairingId
            ? recurringSchedules.get(projected.primaryPairingId) ?? null
            : null;
          const hasPendingMoveBlocker = plansWithPendingMoveBlocker.has(row.planId);
          if (
            role === "tutor" &&
            !projected.tutoringPaused &&
            !projected.unavailable &&
            !hasPendingMoveBlocker &&
            projected.primaryPairingId &&
            agendaDateTimeParser
          ) {
            const move = resolveNewScheduleMove(
              row,
              currentPairingDetails.get(projected.primaryPairingId),
              calendarSnapshot,
              tutoringPauses,
              refreshSchedules,
              roomNameById,
              now,
              agendaDateTimeParser,
            );
            if (move) {
              projected.newScheduleMove = {
                date: move.date,
                startMin: move.startMin,
                endMin: move.endMin,
                startsAt: move.startsAt,
                roomId: move.roomId,
                roomName: move.roomName,
              };
            }
          }
        }
      cohorts.push(...projectedRows);
    }
    const explicitOfferIds = new Set<string>();
    const unpausedOfferIds: string[] = [];
    for (const request of requests) {
      const offer = request.offers.find((row) => row.id === request.currentOfferId);
      if (!offer) continue;
      if (isRegularTutoringPaused(offer.date, tutoringPauses)) {
        explicitOfferIds.add(offer.id);
      } else {
        unpausedOfferIds.push(offer.id);
      }
    }
    if (unpausedOfferIds.length) {
      const explicitNotices = await tx.sessionNotice.findMany({
        where: {
          offerId: { in: unpausedOfferIds },
          attemptStartedAt: { not: null },
          context: { path: ["requiresExplicitAcceptance"], equals: true },
        },
        select: { offerId: true },
        distinct: ["offerId"],
      });
      for (const row of explicitNotices) {
        if (row.offerId) explicitOfferIds.add(row.offerId);
      }
    }
    const projected = [];
    for (const request of requests) {
      const source = rowById.get(request.cohortId);
      const offer = request.offers.find((row) => row.id === request.currentOfferId);
      if (source && (source.refreshSuppressed || sessionRefreshSuppressed(source, refreshSchedules.get(source.plan.termId), now)) ||
        offer && sessionExceedsRefresh(offer, refreshSchedules.get(request.plan.termId))) continue;
      const requestOwned = role === "tutee" ? ownedSources(request.plan) : owned;
      if (
        role === "tutee" &&
        !ids(request.participantIds).some((id) => requestOwned.includes(id))
      )
        continue;
      const responseName = (response: Request["offers"][number]["responses"][number]) => {
        const pin = response.state === "PENDING" ? executionByResponse.get(response.id) : undefined;
        if (pin) {
          const names = pin.profileKind === "TUTOR" ? tutorNames : studentNames;
          return names.get(pin.profileId) ?? fail("The executing response profile is unavailable.", "CONFLICT");
        }
        return response.actorKey.startsWith("tutor:") ? request.plan.tutor.englishName
          : request.plan.participants.find((person) => `tutee:${person.tuteeId}` === response.actorKey)?.tutee.englishName ?? "Tutee";
      };
      const responses =
        offer?.responses
          .filter(
            (response) =>
              role === "tutor" ||
              (executionByResponse.get(response.id)?.userId ?? response.actorUserId) === actor.id ||
              response.actorKey.startsWith("tutor:"),
          )
          .map((response) => ({
            id: response.id,
            actorKey: response.actorKey,
            name: responseName(response),
            state: response.state,
            deadline: response.deadline,
            deliveredAt: response.deliveredAt,
            acceptedBy: response.acceptedBy,
            isMe: (executionByResponse.get(response.id)?.userId ?? response.actorUserId) === actor.id,
          })) ?? [];
      const requiresExplicitAcceptance = Boolean(
        offer && explicitOfferIds.has(offer.id),
      );
      const effectiveCutoffAt = offer
        ? effectiveOfferCutoffAt(
            offer.cutoffAt,
            offer.startsAt,
            source?.startsAt ?? offer.startsAt,
          )
        : null;
      const cutoffReached = Boolean(
        effectiveCutoffAt && effectiveCutoffAt.getTime() <= now.getTime(),
      );
      const hasOpenPendingResponse =
        offer?.responses.some(
          (response) =>
            response.state === "PENDING" &&
            !isPendingResponseDueTimeout(response, {
              now,
              requiresExplicitAcceptance,
              cutoffReached,
            }),
        ) ?? false;
      const myResponses = responses
        .filter((response) => response.isMe)
        .sort((a, b) =>
          compareOwnedOfferResponses(a, b, {
            now,
            requiresExplicitAcceptance,
            cutoffReached,
          }),
        );
      const myResponse = myResponses[0] ?? null;
      projected.push({
        id: request.id,
        version: request.version,
        planId: request.planId,
        cohortId: request.cohortId,
        kind: request.kind,
        scope: request.scope,
        status: request.status,
        stage: request.stage,
        participantIds:
          role === "tutor"
            ? ids(request.participantIds)
            : ids(request.participantIds).filter((id) => requestOwned.includes(id)),
        currentOffer: offer
          ? {
              id: offer.id,
              date: offer.date,
              startMin: offer.startMin,
              endMin: offer.endMin,
              roomId: offer.roomId,
              online: offer.online,
              startsAt: offer.startsAt,
              endsAt: offer.endsAt,
              cutoffAt: offer.cutoffAt,
              ...(requiresExplicitAcceptance ? { requiresExplicitAcceptance: true } : {}),
              responses,
              myResponse,
              schoolClosed: !calendarSnapshot.resolve(offer.date).isSchoolDay,
              canReject:
                request.status === "PENDING" &&
                !cutoffReached &&
                myResponse?.state === "PENDING" &&
                !isPendingResponseDueTimeout(myResponse, {
                  now,
                  requiresExplicitAcceptance,
                  cutoffReached,
                }) &&
                (request.scope === "ONE" ||
                  !ids(request.rejectionKeys).includes(myResponse.actorKey)),
              canRequestSplit:
                request.kind !== "CANCEL" &&
                request.status === "PENDING" &&
                !cutoffReached &&
                hasOpenPendingResponse &&
                request.scope === "ALL" &&
                myResponses.some((response) =>
                  ids(request.rejectionKeys).includes(response.actorKey),
                ),
            }
          : null,
      });
    }
    const notices = await tx.sessionNotice.findMany({
      where: options.compactNotices
        ? {
            recipientUserId: actor.id,
            OR: [{ status: { not: "SENT" } }, { event: "deadline_missed" }],
          }
        : { recipientUserId: actor.id },
      orderBy: { createdAt: "desc" },
      take: 50,
      select: {
        id: true,
        requestId: true,
        event: true,
        status: true,
        lastError: true,
        acceptedAt: true,
        createdAt: true,
        context: true,
      },
    });
    const referencedRequestCohortIds = new Set(
      projected.map((request) => request.cohortId),
    );
    const visibleCohorts = cohorts.filter(
      (cohort) =>
        cohort.kind !== EXTRA_SOURCE_PLAN_KIND ||
        referencedRequestCohortIds.has(cohort.id),
    );
    // Optional at the type boundary for older consumers/fixtures, but always
    // returned by this reader. Newest work is bounded without claiming a total.
    const projectedCohortById = new Map(
      visibleCohorts.map((cohort) => [cohort.id, cohort]),
    );
    const suggestionOwnerByTuteeId = new Map<string, string | null>();
    if (
      suggestions.length > 0 &&
      typeof tx.studentProfileOwnership?.findMany === "function" &&
      typeof tx.user?.findMany === "function"
    ) {
      const rawTuteeIds = [...new Set(suggestions.map((row) => row.tuteeId))];
      const operationalByRaw = new Map<string, string>();
      for (const rawId of rawTuteeIds) {
        operationalByRaw.set(
          rawId,
          await executionParticipantId(tx, "TUTEE", rawId),
        );
      }
      const operationalIds = [...new Set(operationalByRaw.values())];
      const [ownerships, directUsers] = await Promise.all([
        tx.studentProfileOwnership.findMany({
          where: { tuteeId: { in: operationalIds } },
          select: { tuteeId: true, userId: true },
        }),
        tx.user.findMany({
          where: { studentId: { in: operationalIds } },
          select: { id: true, studentId: true },
        }),
      ]);
      const ownerByOp = new Map<string, string>();
      for (const user of directUsers) {
        if (user.studentId) ownerByOp.set(user.studentId, user.id);
      }
      for (const ownership of ownerships) {
        ownerByOp.set(ownership.tuteeId, ownership.userId);
      }
      for (const rawId of rawTuteeIds) {
        const opId = operationalByRaw.get(rawId) ?? rawId;
        suggestionOwnerByTuteeId.set(rawId, ownerByOp.get(opId) ?? null);
      }
    }
    const visibleSuggestions = [];
    for (const suggestion of suggestions) {
      const source = rowById.get(suggestion.cohortId);
      const projectedCohort = projectedCohortById.get(suggestion.cohortId);
      if (
        !projectedCohort ||
        projectedCohort.unavailable ||
        !isFormalizableSuggestion(suggestion, source, {
          now,
          refreshSchedule: source
            ? refreshSchedules.get(source.plan.termId)
            : undefined,
          tutoringPauses,
          ...(suggestionOwnerByTuteeId.has(suggestion.tuteeId)
            ? { ownerUserId: suggestionOwnerByTuteeId.get(suggestion.tuteeId) }
            : {}),
        })
      ) {
        continue;
      }
      const sourcePlan = source?.plan;
      if (
        role === "tutor" ||
        (sourcePlan && ownedSources(sourcePlan).includes(suggestion.tuteeId))
      ) {
        visibleSuggestions.push(suggestion);
      }
    }
    const backlogPage: { attendanceBacklogHasMore?: boolean } = {
      attendanceBacklogHasMore: backlogRows.length > 300,
    };
    const visibleCalendarDays = options.activeCalendarOnly
      ? calendar.filter(
          (day: { date: string; active?: boolean }) =>
            day.active !== false && day.date >= publication.start,
        )
      : calendar;
    const activeTerm =
      typeof tx.term?.findFirst === "function"
        ? await tx.term.findFirst({
            where: { active: true },
            orderBy: { createdAt: "desc" },
            select: { id: true, startDate: true, endDate: true },
          })
        : null;
    const activeTermStartDate = termDateKey(activeTerm?.startDate);
    const activeTermEndDate = termDateKey(activeTerm?.endDate);
    const activeTermRefresh = activeTerm
      ? refreshSchedules.get(activeTerm.id)
      : undefined;
    const extraSessionWindow = activeTerm
      ? {
          ...extraSessionWindowStatus({
            today: publication.today,
            termStartDate: activeTermStartDate,
            termEndDate: activeTermEndDate,
            refreshExecuteAt:
              activeTermRefresh?.state === "SCHEDULED"
                ? activeTermRefresh.executeAt
                : null,
            now,
            timeZone: publication.timeZone,
          }),
          endDate: activeTermEndDate,
        }
      : undefined;
    return {
      ...backlogPage,
      timeZone: publication.timeZone,
      ...(extraSessionWindow ? { extraSessionWindow } : {}),
      ...(agendaSettings.tuteeSessionExcuseCutoffDays !==
        DEFAULT_PROGRAM_TIMING_SETTINGS.tuteeSessionExcuseCutoffDays ||
      agendaSettings.tuteeSessionExcuseCutoffTimeEnabled !==
        DEFAULT_PROGRAM_TIMING_SETTINGS.tuteeSessionExcuseCutoffTimeEnabled ||
      agendaSettings.tuteeSessionExcuseCutoffMinutes !==
        DEFAULT_PROGRAM_TIMING_SETTINGS.tuteeSessionExcuseCutoffMinutes
        ? {
            tuteeExcuseCutoff: {
              cutoffDays: agendaSettings.tuteeSessionExcuseCutoffDays,
              cutoffTimeEnabled:
                agendaSettings.tuteeSessionExcuseCutoffTimeEnabled,
              cutoffMinutes: agendaSettings.tuteeSessionExcuseCutoffMinutes,
            },
          }
        : {}),
      windowStart: publication.start,
      windowEnd: publication.end,
      canTutorWrite,
      ...(activeExtraPairingSources !== undefined
        ? { extraPairingSources: activeExtraPairingSources }
        : {}),
      weeklyPublication: {
        // Deprecated compatibility field; never expose the publisher's global
        // diagnostic count through an individual participant's agenda.
        unavailable: 0,
        normalized: publication.normalized,
        preparedThrough: publication.prepareEnd,
      },
      rooms: roomRows,
      ...(tutoringPauses.length ? {
        tutoringPauses: tutoringPauses.map(({ date, endDate, schedulingEffect, active }) => ({ date, endDate, schedulingEffect, active })),
      } : {}),
      schoolCalendarDays: visibleCalendarDays.map(
        (day: {
          date: string;
          isSchoolDay: boolean;
          timetableWeekday?: number | null;
          active?: boolean;
        }) => ({
          date: day.date,
          isSchoolDay: day.isSchoolDay,
          timetableWeekday: day.timetableWeekday ?? null,
          active: day.active !== false,
        }),
      ),
      cohorts: visibleCohorts,
      requests: projected,
      suggestions: visibleSuggestions.map((row) => {
        const source = rowById.get(row.cohortId);
        const execution = source && !source.sessions.length ? executionByPlan.get(row.planId) : undefined;
        const participant = source?.participants.find((person) => person.tuteeId === row.tuteeId);
        const mappedTuteeId =
          execution && participant
            ? (executingStudent.get(participant.id) ?? row.tuteeId)
            : row.tuteeId;
        const mappedTuteeName =
          (mappedTuteeId !== row.tuteeId ? studentNames.get(mappedTuteeId) : undefined) ??
          tuteeNameById.get(row.tuteeId) ??
          "Tutee";
        return {
          id: row.id,
          planId: row.planId,
          cohortId: row.cohortId,
          tuteeId: mappedTuteeId,
          date: row.date,
          startMin: row.startMin,
          roomId: row.roomId,
          online: row.online,
          version: row.version,
          sourceVersion: row.sourceVersion,
          tuteeName: mappedTuteeName,
        };
      }),
      notices: notices.map((row) => ({
        ...row,
        context: sessionNoticeContext(row.context),
        actionRequired: row.event === "deadline_missed",
      })),
    };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

/** Adapter accepts the extended calendar shape without changing its owning writer/schema. */
export function resolvePlanningTimetableDay(
  date: string,
  overrides: Parameters<typeof resolvePlanningCalendarDay>[1],
) {
  return resolvePlanningCalendarDay(date, overrides);
}

/** Attendance uses the effective dated roster, never the whole recurring assignment roster.
 * Unscheduled sessions and dates before the planned session day are blocked; same-day
 * submissions are allowed without time warnings, while factual/drift anomalies collect warnings. */
export async function sessionAttendanceContext(
  tx: TransactionDb,
  actor: Actor,
  cohortId: string,
  expectedVersion?: number,
  now = new Date(),
  lock = true,
  prelocked = false,
) {
  if (lock && !prelocked) {
    await loadOwnedTutorCohort(tx, actor, cohortId, true);
    await lockPolicy(tx, "tutor-policy");
    await lockSessionPlanning(tx);
  }
  const readOnlySource = !lock || prelocked;
  const cohort = await loadOwnedTutorCohort(tx, actor, cohortId, readOnlySource);
  if (
    cohort.status !== "SCHEDULED" ||
    cohort.refreshSuppressed ||
    sessionRefreshSuppressed(
      cohort,
      (await readSessionRefreshSchedules(tx)).get(cohort.plan.termId),
      now,
    )
  )
    return fail(
      "Attendance cannot be submitted for an unscheduled or cancelled session.",
      "CONFLICT",
    );
  const schoolToday = programDateKey(now, cohort.plan.timeZone);
  if (cohort.date > schoolToday)
    return fail(
      "Attendance is available starting on the planned session date.",
      "CONFLICT",
    );
  if (await tx.session.count({ where: { planningCohortId: cohort.id } }))
    return fail(
      "Attendance already exists for this dated session.",
      "CONFLICT",
    );
  const participants = cohort.plan.participants.filter(
    (person) => person.cohortId === cohort.id && person.status === "SCHEDULED",
  );
  if (!participants.length)
    return fail("This session has no active commitments.", "CONFLICT");
  if (await readRegularTutoringPausedAt(tx, cohort.date, cohort.startsAt)) {
    const retained = await retainedPauseParticipants(tx, cohort.plan, cohort);
    if (participants.some((person) => !retained.has(person.tuteeId)))
      return fail(
        "This tutoring date required explicit agreement before attendance could be recorded.",
        "CONFLICT",
      );
  }
  const warnings: AttendanceSubmissionWarning[] = [];
  if (expectedVersion !== undefined && cohort.version !== expectedVersion)
    warnings.push("stale_cohort_version");
  // When read-only (`!lock`) or pre-locked (`prelocked`, e.g. `tutor.submitAttendance`
  // holding attendance-schedule -> program:period -> username-namespace ->
  // policy:tutor-policy -> planned-room-schedule -> session-planning -> student-survey:*
  // -> tutee:* -> Tutee FOR UPDATE), skip row locks in `sourceIsCurrent` so we never
  // acquire Tutor/Tutee/Pairing/PairingTutee row locks after `tutee:*` or invert
  // ascending `Tutee` row-lock order; the held exclusive schedule/planning fences
  // serialize all source roster/lifecycle writers (only `Pairing.subject` renames
  // under `course-catalogue` can run concurrently when discipline pre-lock is off,
  // which is benign because `sourceIsCurrent` only feeds the advisory `source_changed` warning).
  if (!(await sourceIsCurrent(tx, cohort.plan, true, undefined, readOnlySource)))
    warnings.push("source_changed");
  const assignments = cohort.plan.assignments
    .map((row) => ({
      pairingId: row.pairingId,
      subject: row.subject,
      primary: row.primary,
      tuteeIds: assignmentRoster(cohort.plan, row, cohort.startsAt).filter((id) =>
        participants.some((person) => person.tuteeId === id),
      ),
    }))
    .filter((row) => row.tuteeIds.length);
  if (!assignments.length)
    return fail("This session has no active commitments.", "CONFLICT");
  assignments.sort(
    (a, b) =>
      Number(b.primary) - Number(a.primary) ||
      a.pairingId.localeCompare(b.pairingId),
  );
  const execution = await tx.sessionPlanExecution.findUnique({ where: { planId: cohort.planId } });
  const studentExecutions = execution ? await tx.sessionParticipantExecution.findMany({ where: { participantId: { in: participants.map((person) => person.id) } } }) : [];
  const studentMap = new Map(participants.map((person) => [person.tuteeId, studentExecutions.find((mapping) => mapping.participantId === person.id)?.tuteeId ?? person.tuteeId]));
  if (execution) {
    const pairingMap = new Map(executionAssignments.parse(execution.assignments).map((row) => [row.sourcePairingId, row.targetPairingId]));
    for (const assignment of assignments) {
      assignment.pairingId = pairingMap.get(assignment.pairingId) ?? assignment.pairingId;
      assignment.tuteeIds = assignment.tuteeIds.map((id) => studentMap.get(id) ?? id);
    }
  }
  return {
    cohortId: cohort.id,
    version: cohort.version,
    planId: cohort.planId,
    tutorId: execution?.tutorId ?? cohort.plan.tutorId,
    date: cohort.date,
    startMin: cohort.startMin,
    endMin: cohort.endMin,
    roomId: cohort.roomId,
    online: cohort.online,
    kind: cohort.plan.kind,
    rescheduled:
      cohort.rescheduled ||
      participants.some((person) => person.scheduleOverride),
    tuteeIds: participants.map((person) => studentMap.get(person.tuteeId) ?? person.tuteeId),
    primaryPairingId: assignments[0]!.pairingId,
    pairingIds: assignments.map((row) => row.pairingId),
    assignments,
    warnings,
  };
}

/** Called inside the attendance transaction after actual evidence has been saved.
 * Callers must already hold the canonical planning prerequisites (`program:period` /
 * `username-namespace` or `lockActivePlanningUsers`) before `lockSessionPlanning`,
 * because settling pending requests can insert `SessionNotice` rows referencing `User`. */
export async function markSessionCohortRecorded(
  tx: TransactionDb,
  cohortId: string,
  now = new Date(),
) {
  await lockSessionPlanning(tx);
  await tx.sessionPlanCohort.update({
    where: { id: cohortId },
    data: { status: "RECORDED", version: { increment: 1 } },
  });
  // Recording attendance before the planned start closes open negotiations and
  // unused suggestions on this cohort so stale request/suggestion cards clear.
  if (typeof tx.sessionPlanningRequest?.findMany === "function") {
    await reconcileCohortPendingRequests(tx, cohortId, now);
  }
  if (typeof tx.sessionPlanningSuggestion?.updateMany === "function") {
    await tx.sessionPlanningSuggestion.updateMany({
      where: { cohortId, usedAt: null },
      data: { usedAt: now },
    });
  }
}

/** Continuation enrollment changes only that learner's future commitments. Original
 * publication, peer agreements and completed attendance remain retained evidence. */
export async function syncContinuationPlanMembership(
  tx: TransactionDb,
  rawInput: {
    assignmentId?: string;
    sourceSurveyId?: string;
    legacySourceTuteeId?: string;
    sourceTuteeId?: string;
    pairingId: string;
    tuteeId: string;
    joinedAt: Date;
    releasedAt?: Date;
  },
  now = new Date(),
) {
  const input = rawInput;
  if ([input.assignmentId, input.sourceSurveyId, input.legacySourceTuteeId].filter(Boolean).length !== 1 ||
    (input.legacySourceTuteeId && !input.releasedAt)) fail("Select exactly one original membership authority.");
  await lockSessionPlanning(tx);
  const sourcePairing = !input.releasedAt
    ? await tx.pairing.findUnique({ where: { id: input.pairingId } })
    : null;
  const calendar = !input.releasedAt
    ? await tx.schoolCalendarDay.findMany()
    : [];
  const tutoringPauses = !input.releasedAt ? await pauseRanges(tx) : [];
  const refreshSchedules = !input.releasedAt ? await readSessionRefreshSchedules(tx) : new Map<string, SessionRefreshSchedule>();
  const plans = await tx.sessionPlan.findMany({
    where: { assignments: { some: { pairingId: { in: await pairingEvidenceIds(tx, [input.pairingId]) } } } },
    include: { ...planInclude, cohorts: true },
  });
  const publications = latestContinuationPublications(plans);
  const notifiedRemovalReviewTuteeIds = new Set<string>();
  for (const plan of plans) {
    const execution = await tx.sessionPlanExecution.findUnique({ where: { planId: plan.id } });
    const executedMembers = execution ? await tx.sessionParticipantExecution.findMany({ where: { participantId: { in: plan.participants.map((row) => row.id) }, tuteeId: rawInput.tuteeId } }) : [];
    let originalMember = plan.participants.find((row) => executedMembers.some((mapping) => mapping.participantId === row.id));
    if (rawInput.legacySourceTuteeId) {
      const original = plan.participants.find((row) => row.tuteeId === rawInput.legacySourceTuteeId);
      if (original && (!execution || executedMembers.some((mapping) => mapping.participantId === original.id))) originalMember = original;
      else {
        if (executedMembers.length > 1) fail("The manual publication's original actor needs review.");
        originalMember = plan.participants.find((row) => executedMembers.some((mapping) => mapping.participantId === row.id)) ?? plan.participants.find((row) => row.tuteeId === rawInput.tuteeId);
      }
      if (!originalMember) {
        // On a scope="ONE" EXTRA_SOURCE plan, an uninvited co-tutee has no
        // SessionPlanParticipant row but still appears in assignments; record
        // their continuation release so assignmentSourceMatches stays current
        // for the invited learner's open request.
        const originalPairingForUninvited = execution
          ? executionAssignments
              .parse(execution.assignments)
              .find((row) => row.targetPairingId === rawInput.pairingId)
              ?.sourcePairingId
          : null;
        const targetPairingId =
          originalPairingForUninvited ?? rawInput.pairingId;
        if (
          isExtraSourcePlan(plan) &&
          plan.assignments.some(
            (assignment) =>
              assignment.pairingId === targetPairingId &&
              ids(assignment.tuteeIds).includes(rawInput.tuteeId),
          )
        ) {
          await tx.sessionPlanContinuationMember.upsert({
            where: {
              planId_pairingId_tuteeId: {
                planId: plan.id,
                pairingId: targetPairingId,
                tuteeId: rawInput.tuteeId,
              },
            },
            create: {
              planId: plan.id,
              pairingId: targetPairingId,
              tuteeId: rawInput.tuteeId,
              assignmentId: rawInput.assignmentId,
              sourceSurveyId: rawInput.sourceSurveyId,
              sourceTuteeId: rawInput.legacySourceTuteeId,
              joinedAt: rawInput.joinedAt,
              releasedAt: rawInput.releasedAt,
            },
            update: { releasedAt: rawInput.releasedAt },
          });
        }
        continue;
      }
    }
    if (rawInput.sourceSurveyId) {
      const authority = executedMembers.find((row) => row.sourceSurveyIds.includes(rawInput.sourceSurveyId!));
      if (authority) {
        const otherOwners = await tx.studentRequestExecutionAssignment.findMany({ where: { surveyId: { in: authority.sourceSurveyIds.filter((id) => id !== rawInput.sourceSurveyId) }, pairingId: rawInput.pairingId, tuteeId: rawInput.tuteeId, releasedAt: null }, select: { surveyId: true, sourceTuteeId: true } });
        const open = await tx.studentSurvey.findMany({ where: { id: { in: otherOwners.map((row) => row.surveyId) }, state: "OPEN" }, select: { id: true, tuteeId: true } });
        if (open.some((row) => otherOwners.some((owner) => owner.surveyId === row.id && owner.sourceTuteeId === row.tuteeId))) continue;
        originalMember = plan.participants.find((row) => row.id === authority.participantId);
      } else {
        // Fresh canonical publications and older empty-provenance mappings are
        // released only when the exact current physical membership really ends.
        if (executedMembers.some((row) => row.sourceSurveyIds.length) || await tx.pairingTutee.count({ where: { pairingId: rawInput.pairingId, tuteeId: rawInput.tuteeId } })) continue;
        originalMember ??= plan.participants.find((row) => row.tuteeId === rawInput.tuteeId);
      }
      if (!originalMember) {
        // On a scope="ONE" EXTRA_SOURCE plan, an uninvited co-tutee has no
        // SessionPlanParticipant row but still appears in assignments; record
        // their continuation release so assignmentSourceMatches stays current
        // for the invited learner's open request.
        const originalPairingForUninvited = execution
          ? executionAssignments
              .parse(execution.assignments)
              .find((row) => row.targetPairingId === rawInput.pairingId)
              ?.sourcePairingId
          : null;
        const targetPairingId =
          originalPairingForUninvited ?? rawInput.pairingId;
        if (
          isExtraSourcePlan(plan) &&
          plan.assignments.some(
            (assignment) =>
              assignment.pairingId === targetPairingId &&
              ids(assignment.tuteeIds).includes(rawInput.tuteeId),
          )
        ) {
          await tx.sessionPlanContinuationMember.upsert({
            where: {
              planId_pairingId_tuteeId: {
                planId: plan.id,
                pairingId: targetPairingId,
                tuteeId: rawInput.tuteeId,
              },
            },
            create: {
              planId: plan.id,
              pairingId: targetPairingId,
              tuteeId: rawInput.tuteeId,
              assignmentId: rawInput.assignmentId,
              sourceSurveyId: rawInput.sourceSurveyId,
              sourceTuteeId: rawInput.legacySourceTuteeId,
              joinedAt: rawInput.joinedAt,
              releasedAt: rawInput.releasedAt,
            },
            update: { releasedAt: rawInput.releasedAt },
          });
        }
        continue;
      }
    }
    const originalPairing = execution ? executionAssignments.parse(execution.assignments).find((row) => row.targetPairingId === rawInput.pairingId)?.sourcePairingId : null;
    const input = { ...rawInput, pairingId: originalPairing ?? rawInput.pairingId, tuteeId: originalMember?.tuteeId ?? rawInput.tuteeId };
    if (!input.releasedAt) {
      const publication = continuationPublication(plan);
      if (
        (publication &&
          publications.get(publication.sourceDate)?.id !== plan.id) ||
        !(await assignmentSourceMatches(tx, plan, input))
      )
        continue;
    }
    const existing = plan.participants.find(
      (person) => person.tuteeId === input.tuteeId,
    );
    if (!input.releasedAt && (existing || plan.kind !== "REGULAR")) continue;
    let original = plan.cohorts.find(
      (cohort) =>
        cohort.date === plan.originalDate &&
        !cohort.rescheduled &&
        cohort.status === "SCHEDULED",
    );
    if (!input.releasedAt && original && (original.refreshSuppressed || sessionExceedsRefresh(original, refreshSchedules.get(plan.termId)))) continue;
    const day = resolvePlanningTimetableDay(plan.originalDate, calendar);
    const tutoringPaused = !input.releasedAt && isRegularTutoringPaused(plan.originalDate, tutoringPauses);
    const preCutover = Boolean(
      sourcePairing?.scheduleEffectiveFrom &&
        plan.originalDate < sourcePairing.scheduleEffectiveFrom,
    );
    const suppressed =
      !input.releasedAt &&
      (!day.isSchoolDay ||
        !timetableWeekdayMatchesPlan(
          day.effectiveTimetableWeekday,
          plan.originalDate,
          sourcePairing?.dayOfWeek,
          preCutover,
        ));
    if (!input.releasedAt && !original && sourcePairing) {
      // Peers may already have completed an earlier agreed move. The new
      // learner still receives a future weekly default, never that past move.
      const window = plannedWindow(
        {
          date: plan.originalDate,
          startMin: sourcePairing.startMin,
          roomId: sourcePairing.roomId,
          online: false,
        },
        plan.timeZone,
      );
      if (window.startsAt <= now) continue;
      if (sessionExceedsRefresh(window, refreshSchedules.get(plan.termId))) continue;
      // A same-day attendance submission can precede the default clock.
      // A separate earlier move is still compatible with a future default.
      if (plan.cohorts.some((cohort) =>
        cohort.status === "RECORDED" && cohort.startsAt.getTime() === window.startsAt.getTime()
      )) continue;
      // Returning to the weekly clock does not erase peers' explicit consent.
      // Share only a live physical cohort; cancelled UIDs remain tombstones.
      const shared = plan.cohorts.find(
        (cohort) =>
          cohort.status === "SCHEDULED" &&
          cohort.startsAt.getTime() === window.startsAt.getTime() &&
          cohort.endsAt.getTime() === window.endsAt.getTime() &&
          cohort.roomId === window.roomId &&
          cohort.online === window.online,
      );
      // Calendar suppression remains reversible source state. Prefer any live
      // exact cohort above it; explicit cancellations never qualify here.
      const suppressedSource = plan.cohorts.find(
        (cohort) =>
          cohort.date === plan.originalDate &&
          !cohort.rescheduled &&
          cohort.status === "CANCELLED" &&
          plan.participants.some(
            (person) =>
              person.cohortId === cohort.id && (person.calendarSuppressed || person.tutoringPauseSuppressed),
          ),
      );
      const candidate: Cohort = {
        id: randomUUID(),
        planId: plan.id,
        ...window,
        status: suppressed || tutoringPaused ? "CANCELLED" : "SCHEDULED",
        sourceInvalidated: Boolean(suppressed),
        refreshSuppressed: false,
        rescheduled: false,
        version: 1,
        createdAt: now,
        updatedAt: now,
      };
      if (!shared && !suppressedSource && !suppressed && !tutoringPaused)
        await validateTarget(
          tx,
          plan,
          candidate,
          [input.tuteeId],
          candidate,
          "ALL",
          undefined,
          now,
        );
      original =
        shared ??
        suppressedSource ??
        (await tx.sessionPlanCohort.create({ data: candidate }));
    }
    if (!input.releasedAt && (!original || original.startsAt <= now)) continue;
    if (!input.releasedAt && original && !suppressed && !tutoringPaused)
      await validateTarget(
        tx,
        plan,
        original,
        [input.tuteeId],
        original,
        "ALL",
        undefined,
        now,
        undefined,
        true,
      );
    await tx.sessionPlanContinuationMember.upsert({
      where: {
        planId_pairingId_tuteeId: {
          planId: plan.id,
          pairingId: input.pairingId,
          tuteeId: input.tuteeId,
        },
      },
      create: {
        planId: plan.id,
        pairingId: input.pairingId,
        tuteeId: input.tuteeId,
        assignmentId: input.assignmentId,
        sourceSurveyId: input.sourceSurveyId,
        sourceTuteeId: input.legacySourceTuteeId,
        joinedAt: input.joinedAt,
        releasedAt: input.releasedAt,
      },
      update: input.releasedAt ? { releasedAt: input.releasedAt } : {},
    });
    if (input.releasedAt) {
      if (!existing?.cohortId) continue;
      const cohort = plan.cohorts.find((item) => item.id === existing.cohortId);
      if (
        !cohort ||
        cohort.startsAt <= now ||
        cohort.status === "RECORDED" ||
        (typeof tx.session?.count === "function" &&
          (await tx.session.count({ where: { planningCohortId: cohort.id } })) >
            0)
      )
        continue;
      const alreadyReleased = plan.continuationMembers.some(
        (member) =>
          member.pairingId === input.pairingId &&
          member.tuteeId === input.tuteeId &&
          member.releasedAt !== null,
      );
      const narrowedCohort =
        !alreadyReleased &&
        plan.assignments.some(
          (assignment) =>
            assignment.pairingId === input.pairingId &&
            assignmentRoster(plan, assignment, cohort.startsAt).includes(
              input.tuteeId,
            ),
        );
      const refreshed = await tx.sessionPlan.findUniqueOrThrow({
        where: { id: plan.id },
        include: planInclude,
      });
      const stillAssigned = refreshed.assignments.some((assignment) =>
        assignmentRoster(refreshed, assignment).includes(input.tuteeId),
      );
      const cancellationNoticePlan = {
        ...refreshed,
        continuationMembers: refreshed.continuationMembers.map((member) =>
          member.pairingId === input.pairingId &&
          member.tuteeId === input.tuteeId
            ? { ...member, releasedAt: null }
            : member,
        ),
      };
      const pending = await tx.sessionPlanningRequest.findMany({
        where: {
          planId: plan.id,
          status: { in: ["PENDING", "SPLIT_REQUESTED"] },
        },
        include: requestInclude,
      });
      const survivingCohortRequest = pending.some(
        (request) =>
          request.cohortId === cohort.id &&
          !ids(request.participantIds).includes(input.tuteeId),
      );
      if (!stillAssigned) {
        await tx.sessionPlanParticipant.update({
          where: { id: existing.id },
          data: {
            status: "CANCELLED",
            calendarSuppressed: false,
            tutoringPauseSuppressed: false,
            version: { increment: 1 },
          },
        });
        const remaining = await tx.sessionPlanParticipant.count({
          where: { cohortId: cohort.id, status: "SCHEDULED" },
        });
        const isExtraSource = isExtraSourcePlan(plan);
        const changed = await tx.sessionPlanCohort.update({
          where: { id: cohort.id },
          data: {
            status: remaining ? cohort.status : "CANCELLED",
            version: { increment: 1 },
            ...(isExtraSource
              ? !survivingCohortRequest
                ? { sourceInvalidated: true }
                : {}
              : !remaining
                ? { sourceInvalidated: false }
                : {}),
          },
        });
        if (!isExtraSource) {
          await reconcileCohortExcuses(tx, {
            cohortId: cohort.id,
            tuteeIds: [input.tuteeId],
            reason: "Participant released from scheduled session.",
            now,
            notifiedRemovalReviewTuteeIds,
          });
          await notifyPlanChange(
            tx,
            cancellationNoticePlan,
            changed,
            "cancelled",
            cohort.startsAt,
            [input.tuteeId],
          );
        }
      } else if (
        narrowedCohort &&
        existing.status === "SCHEDULED" &&
        cohort.status === "SCHEDULED"
      ) {
        // Releasing one pairing of a multi-subject cohort narrows the cohort's
        // active pairings/primaryPairingId without cancelling the participant;
        // bump cohort.version so open attendance/scheduling forms detect drift.
        await tx.sessionPlanCohort.update({
          where: { id: cohort.id },
          data: { version: { increment: 1 } },
        });
      }
      for (const request of pending) {
        const requestParticipantIds = ids(request.participantIds);
        if (requestParticipantIds.includes(input.tuteeId)) {
          await closeRequest(
            tx,
            request,
            "STALE",
            "stale",
            now,
            cancellationNoticePlan,
          );
        }
      }
    } else if (original) {
      await tx.sessionPlanParticipant.create({
        data: {
          planId: plan.id,
          tuteeId: input.tuteeId,
          cohortId: original.id,
          status: suppressed || tutoringPaused ? "CANCELLED" : "SCHEDULED",
          scheduleOverride: false,
          calendarSuppressed: Boolean(suppressed),
          tutoringPauseSuppressed: Boolean(tutoringPaused),
        },
      });
      const changed = await tx.sessionPlanCohort.update({
        where: { id: original.id },
        data: {
          ...(!suppressed && !tutoringPaused
            ? { status: "SCHEDULED", sourceInvalidated: false }
            : {}),
          version: { increment: 1 },
        },
      });
      const refreshed = await tx.sessionPlan.findUniqueOrThrow({
        where: { id: plan.id },
        include: planInclude,
      });
      await notifyPlanChange(
        tx,
        refreshed,
        changed,
        suppressed || tutoringPaused ? "cancelled" : "schedule_updated",
        original.startsAt,
        [input.tuteeId],
        tutoringPaused && !suppressed
          ? tutoringPauseNoticeRange(plan.originalDate, tutoringPauses)
          : undefined,
      );
    }
  }
}

/** Release only this original request's published actors. Current shared roster
 * authority belongs to the remaining requests; completed cohorts stay unchanged. */
export async function releaseSessionRequestParticipation(
  tx: TransactionDb,
  input: { surveyId: string; sourceTuteeId: string; assignments: readonly { pairingId: string; tuteeId: string }[] },
  now = new Date(),
) {
  const source = await tx.studentSurvey.findUnique({ where: { id: input.surveyId }, select: { tuteeId: true, submittedAt: true } });
  if (source?.tuteeId !== input.sourceTuteeId) fail("The original request membership changed.");
  for (const assignment of input.assignments) await syncContinuationPlanMembership(tx, {
    sourceSurveyId: input.surveyId, sourceTuteeId: input.sourceTuteeId,
    pairingId: assignment.pairingId, tuteeId: assignment.tuteeId,
    joinedAt: source.submittedAt, releasedAt: now,
  }, now);
}

/** A surveyless current source can release only its own detached physical
 * membership. Exact request/publication authority is never borrowed by legacy
 * deletion, and the shared membership writer preserves peers and past cohorts. */
export async function releaseSessionLegacyParticipation(
  tx: TransactionDb,
  input: { pairingId: string; tuteeId: string; termId: string; sourceTuteeId: string },
  now = new Date(),
) {
  await lockSessionPlanning(tx);
  if (await tx.pairingTutee.count({ where: { pairingId: input.pairingId, tuteeId: input.tuteeId } }) ||
    await tx.studentRequestExecutionAssignment.count({ where: { pairingId: input.pairingId, tuteeId: input.tuteeId, releasedAt: null } }))
    fail("Legacy publication release requires an exact detached manual membership.");
  const pairing = await tx.pairing.findFirst({ where: { id: input.pairingId, termId: input.termId, term: { active: true } }, select: { id: true } });
  if (!pairing) fail("The manual assignment's period changed.");
  const executed = await tx.sessionParticipantExecution.findMany({ where: { tuteeId: input.tuteeId, sourceSurveyIds: { isEmpty: false } }, select: { participantId: true } });
  if (executed.length) {
    const relatedPairingIds = await pairingEvidenceIds(tx, [input.pairingId]);
    const exactFutureMembers = await tx.sessionPlanParticipant.count({
      where: {
        id: { in: executed.map((row) => row.participantId) },
        status: "SCHEDULED",
        cohort: {
          startsAt: { gt: now },
          status: { not: "RECORDED" },
          sessions: { none: {} },
        },
        plan: {
          termId: input.termId,
          assignments: { some: { pairingId: { in: relatedPairingIds } } },
        },
      },
    });
    if (exactFutureMembers)
      fail("This publication has exact request authority. Review its original enrollment before manual withdrawal.");
  }
  const source = await tx.tutee.findUniqueOrThrow({ where: { id: input.sourceTuteeId }, select: { createdAt: true } });
  await syncContinuationPlanMembership(tx, { ...input, legacySourceTuteeId: input.sourceTuteeId, joinedAt: source.createdAt, releasedAt: now }, now);
}

/** Existing lifecycle writers may call this under their room fence; reads also catch stale requests. */
export async function invalidateSessionPlansForPairings(
  tx: TransactionDb,
  pairingIds: string[],
  now = new Date(),
  options: {
    prelockedUsers?: boolean;
    preserveExcuseCardsForTuteeIds?: readonly string[];
  } = {},
) {
  if (!options.prelockedUsers) {
    await lockActivePlanningUsers(tx, [], { pairingIds });
  }
  await lockSessionPlanning(tx);
  const plans = await tx.sessionPlan.findMany({
    where: {
      assignments: { some: { pairingId: { in: await pairingEvidenceIds(tx, pairingIds) } } },
      OR: [
        {
          cohorts: {
            some: {
              status: "SCHEDULED",
              startsAt: { gt: now },
              sessions: { none: {} },
            },
          },
        },
        {
          cohorts: {
            some: {
              startsAt: { gt: now },
              status: { not: "RECORDED" },
              sessions: { none: {} },
              participants: { some: { OR: [{ calendarSuppressed: true }, { tutoringPauseSuppressed: true }] } },
            },
          },
        },
        {
          requests: {
            some: { status: { in: ["PENDING", "SPLIT_REQUESTED"] } },
          },
        },
      ],
    },
    include: planInclude,
  });
  const evidence = await loadSourceEvidence(tx, plans);
  const notifiedRemovalReviewTuteeIds = new Set<string>();
  for (const plan of plans) {
    if (await sourceIsCurrent(tx, plan, false, evidence)) continue;
    const cohorts = await tx.sessionPlanCohort.findMany({
      where: {
        planId: plan.id,
        startsAt: { gt: now },
        status: { not: "RECORDED" },
        sessions: { none: {} },
        OR: [
          { status: "SCHEDULED" },
          { participants: { some: { OR: [{ calendarSuppressed: true }, { tutoringPauseSuppressed: true }] } } },
        ],
      },
    });
    for (const cohort of cohorts) {
      const cancelled = await tx.sessionPlanCohort.update({
        where: { id: cohort.id },
        data: {
          status: "CANCELLED",
          sourceInvalidated: false,
          version: { increment: 1 },
        },
      });
      await tx.sessionPlanParticipant.updateMany({
        where: { cohortId: cohort.id },
        data: {
          status: "CANCELLED",
          calendarSuppressed: false,
          tutoringPauseSuppressed: false,
          version: { increment: 1 },
        },
      });
      await reconcileCohortExcuses(tx, {
        cohortId: cohort.id,
        preserveExcuseCardsForTuteeIds: options.preserveExcuseCardsForTuteeIds,
        reason: "Session cancelled because pairing membership changed.",
        now,
        notifiedRemovalReviewTuteeIds,
      });
      await notifyPlanChange(tx, plan, cancelled, "cancelled");
    }
    const requests = await tx.sessionPlanningRequest.findMany({
      where: {
        planId: plan.id,
        status: { in: ["PENDING", "SPLIT_REQUESTED"] },
      },
      include: requestInclude,
    });
    if (isExtraSourcePlan(plan) && requests.length > 0) {
      await tx.sessionPlanCohort.updateMany({
        where: { planId: plan.id, sourceInvalidated: false },
        data: { sourceInvalidated: true, version: { increment: 1 } },
      });
    }
    for (const request of requests)
      await closeRequest(tx, request, "STALE", "stale", now);
    if (plan.kind === "REGULAR" && cohorts.length > 0) {
      const retainedCohorts = await tx.sessionPlanCohort.count({
        where: {
          planId: plan.id,
          OR: [
            { startsAt: { lte: now } },
            { status: { in: ["SCHEDULED", "RECORDED"] } },
            { sessions: { some: {} } },
          ],
        },
      });
      if (retainedCohorts === 0)
        await tx.sessionPlan.update({
          where: { id: plan.id },
          data: { sourceScheduleFingerprint: INVALIDATED_SCHEDULE_FINGERPRINT },
        });
    }
  }
}

/** Extend the existing recurring allocator with dated exceptions/holds. The caller
 * still owns ordinary weekly conflict checks and must hold this shared fence. */
export async function assertSessionPlanningWeeklyAvailable(
  tx: TransactionDb,
  schedule: {
    tutorId: string;
    termId: string;
    dayOfWeek: number;
    startMin: number;
    roomId?: string | null;
    excludePairingIds?: readonly string[];
    tuteeIds?: readonly string[];
    preservedPlanIds?: readonly string[];
    effectiveFrom?: string | null;
  },
  now = new Date(),
) {
  await lockSessionPlanning(tx);
  if (schedule.startMin < 0 || schedule.startMin > 1395)
    return fail("Choose a 45-minute planned session within one school date.");
  const overrides = await tx.schoolCalendarDay.findMany();
  const timeZone = await getProgramTimeZone(tx);
  const excluded = new Set(await pairingEvidenceIds(tx, schedule.excludePairingIds ?? []));
  const term = await tx.term.findUniqueOrThrow({
    where: { id: schedule.termId },
  });
  // Inactive historical periods never publish future weekly sessions and must
  // not collide with live dated commitments from a newer active period.
  if (term.active === false) return;
  const calendar = createSchoolCalendarSnapshot(overrides);
  const tutoringPauses = await pauseRanges(tx);
  const refreshSchedules = await readSessionRefreshSchedules(tx);
  const scheduledRefresh = refreshSchedules.get(schedule.termId);
  let termStart: string | undefined;
  let termEnd: string | undefined;
  const applies = (date: string) => {
    const day = calendar.resolve(date);
    return (
      day.isSchoolDay &&
      !isRegularTutoringPaused(date, tutoringPauses) &&
      day.effectiveTimetableWeekday === schedule.dayOfWeek &&
      (!schedule.effectiveFrom || date >= schedule.effectiveFrom) &&
      (!term.startDate ||
        date >= (termStart ??= storedCalendarDateKey(term.startDate))) &&
      (!term.endDate ||
        date <= (termEnd ??= storedCalendarDateKey(term.endDate))) &&
      (scheduledRefresh?.state !== "SCHEDULED" || !sessionRefreshSuppressed(plannedWindow({ date, startMin: schedule.startMin, online: false }, timeZone), scheduledRefresh, now))
    );
  };
  const cohorts = await tx.sessionPlanCohort.findMany({
    where: { status: "SCHEDULED", startsAt: { gt: now } },
    include: {
      plan: { include: { assignments: true } },
      participants: {
        where: { status: "SCHEDULED" },
        select: { tuteeId: true, scheduleOverride: true },
      },
    },
    take: 5001,
  });
  if (cohorts.length > 5000)
    return fail(
      "Too many dated commitments to safely review this weekly change.",
      "CONFLICT",
    );
  const requests = await tx.sessionPlanningRequest.findMany({
    where: { status: "PENDING", kind: { not: "CANCEL" } },
    include: { plan: true, offers: true },
    take: 5001,
  });
  if (requests.length > 5000)
    return fail(
      "Too many pending offers to safely review this weekly change.",
      "CONFLICT",
    );
  const requestSources = await readSessionRequestSources(tx, requests);
  const planIds = [...new Set([...cohorts.map((row) => row.planId), ...requests.map((row) => row.planId)])];
  const executions = await tx.sessionPlanExecution.findMany({ where: { planId: { in: planIds } } });
  const originalPeople = executions.length ? await tx.sessionPlanParticipant.findMany({ where: { planId: { in: executions.map((row) => row.planId) } }, select: { id: true, planId: true, tuteeId: true } }) : [];
  const learnerExecutions = originalPeople.length ? await tx.sessionParticipantExecution.findMany({ where: { participantId: { in: originalPeople.map((row) => row.id) } } }) : [];
  const learner = (planId: string, sourceId: string) => learnerExecutions.find((mapping) => originalPeople.some((row) => row.id === mapping.participantId && row.planId === planId && row.tuteeId === sourceId))?.tuteeId ?? sourceId;
  for (const cohort of cohorts) {
    cohort.plan.tutorId = executions.find((row) => row.planId === cohort.planId)?.tutorId ?? cohort.plan.tutorId;
    for (const person of cohort.participants) person.tuteeId = learner(cohort.planId, person.tuteeId);
  }
  for (const request of requests) {
    request.plan.tutorId = executions.find((row) => row.planId === request.planId)?.tutorId ?? request.plan.tutorId;
    request.participantIds = ids(request.participantIds).map((id) => learner(request.planId, id));
  }
  const keys = await participantKeys(
    tx,
    [
      ...new Set([
        schedule.tutorId,
        ...cohorts.map((row) => row.plan.tutorId),
        ...requests.map((row) => row.plan.tutorId),
      ]),
    ],
    [
      ...new Set([
        ...(schedule.tuteeIds ?? []),
        ...cohorts.flatMap((row) =>
          row.participants.map((person) => person.tuteeId),
        ),
        ...requests.flatMap((row) => ids(row.participantIds)),
      ]),
    ],
  );
  const candidateCohorts = cohorts.filter((cohort) => {
    if (schedule.preservedPlanIds?.includes(cohort.planId)) return false;
    if (
      !cohort.participants.length ||
      cohort.refreshSuppressed ||
      sessionRefreshSuppressed(
        cohort,
        refreshSchedules.get(cohort.plan.termId),
        now,
      ) ||
      !applies(cohort.date) ||
      cohort.startMin >= schedule.startMin + 45 ||
      cohort.endMin <= schedule.startMin
    )
      return false;
    if (
      cohort.plan.originalDate === cohort.date &&
      cohort.plan.assignments.length &&
      cohort.plan.assignments.every((row) => excluded.has(row.pairingId))
    )
      return false;
    return true;
  });
  const ordinaryStatus = await evaluateOrdinaryCohorts(
    tx,
    candidateCohorts,
    calendar,
    excluded,
    executions,
  );
  for (const cohort of candidateCohorts) {
    const status = ordinaryStatus.get(cohort.id);
    if (status) {
      const overrideTutees = cohort.participants
        .filter((person) => person.scheduleOverride)
        .map((person) => person.tuteeId);
      const ordinaryTutees = status.scheduleLive
        ? cohort.participants
            .filter(
              (person) =>
                !person.scheduleOverride &&
                status.liveOrdinaryTuteeIds.has(person.tuteeId),
            )
            .map((person) => person.tuteeId)
        : [];
      const hasLiveSchedule = overrideTutees.length > 0 || status.scheduleLive;
      const hasLiveRoom = overrideTutees.length > 0 || status.roomLive;
      if (!hasLiveSchedule) continue;
      if (
        (hasLiveRoom && schedule.roomId && schedule.roomId === cohort.roomId) ||
        participantsOverlap(
          keys,
          schedule.tutorId,
          schedule.tuteeIds ?? [],
          cohort.plan.tutorId,
          [...overrideTutees, ...ordinaryTutees],
        )
      )
        return fail(
          "The weekly change conflicts with an agreed dated session.",
          "CONFLICT",
        );
      continue;
    }
    if (
      (schedule.roomId && schedule.roomId === cohort.roomId) ||
      participantsOverlap(
        keys,
        schedule.tutorId,
        schedule.tuteeIds ?? [],
        cohort.plan.tutorId,
        cohort.participants.map((person) => person.tuteeId),
      )
    )
      return fail(
        "The weekly change conflicts with an agreed dated session.",
        "CONFLICT",
      );
  }
  for (const request of requests) {
    if (schedule.preservedPlanIds?.includes(request.planId)) continue;
    const offer = request.offers.find(
      (row) => row.id === request.currentOfferId,
    );
    if (
      !offer ||
      !isPendingOfferHoldLive({
        requestKind: request.kind,
        offer,
        source: requestSources.get(request.cohortId),
        termId: request.plan.termId,
        schedules: refreshSchedules,
        now,
      }) ||
      !applies(offer.date) ||
      offer.startMin >= schedule.startMin + 45 ||
      offer.endMin <= schedule.startMin
    )
      continue;
    if (
      (schedule.roomId && offer.roomId === schedule.roomId) ||
      participantsOverlap(
        keys,
        schedule.tutorId,
        schedule.tuteeIds ?? [],
        request.plan.tutorId,
        ids(request.participantIds),
      )
    )
      return fail(
        "The weekly change conflicts with a pending dated offer.",
        "CONFLICT",
      );
  }
}

/**
 * Before an already-confirmed pairing moves to a new recurring slot starting at
 * `effectiveFrom`, durably materialize any missing upcoming regular sessions on
 * its current slot before `effectiveFrom` so kept sessions survive the edit and
 * retain live room/participant occupancy until they pass.
 *
 * Caller already holds `program:period` and `planned-room-schedule`; this helper
 * acquires only `session-planning` (preserving canonical lock order, no User locks).
 */
export async function materializePreCutoverPlansForPairings(
  tx: TransactionDb,
  pairingIds: readonly string[],
  effectiveFrom: string,
  now = new Date(),
) {
  if (!pairingIds.length) return;
  await lockSessionPlanning(tx);
  const timeZone = await getProgramTimeZone(tx);
  const weeks = planningWeeks(now, timeZone);
  const lastKeptDate = addPlanningDays(effectiveFrom, -1);
  if (lastKeptDate < weeks.start) return;

  const superseded = await supersededPairingIds(tx);
  const rows = await tx.pairing.findMany({
    where: {
      id: { in: [...pairingIds], notIn: superseded },
      term: { active: true },
      tutor: { status: "ACTIVE" },
      scheduleConfirmed: true,
    },
    include: {
      group: { select: { primaryPairingId: true } },
      term: true,
      tutees: {
        where: { tutee: { status: { not: "INACTIVE" } } },
        select: { tuteeId: true },
      },
    },
    orderBy: { id: "asc" },
  });
  if (!rows.length) return;

  const overrides = await tx.schoolCalendarDay.findMany();
  const computation: PlanningComputation = {
    calendar: createSchoolCalendarSnapshot(overrides),
    parseDateTime: createProgramDateTimeParser(),
    tutoringPauses: await pauseRanges(tx),
    refreshSchedules: await readSessionRefreshSchedules(tx),
  };
  const semanticPauses = tutoringPauseSemanticRanges(
    computation.tutoringPauses ?? [],
  );
  const evidencePairingIds = await pairingEvidenceIds(
    tx,
    rows.map((row) => row.id),
  );
  const publicationRoster = await readRecordedOccurrences(
    tx, evidencePairingIds, weeks.start, lastKeptDate,
  );
  const continuationPairingIds = await readContinuationPairingIds(
    tx,
    evidencePairingIds,
  );
  const successorRows = await tx.pairingExecutionSuccessor.findMany({
    where: { sourcePairingId: { in: evidencePairingIds } },
  });
  for (;;) {
    const before = continuationPairingIds.size;
    for (const successor of successorRows)
      if (continuationPairingIds.has(successor.sourcePairingId))
        continuationPairingIds.add(successor.targetPairingId);
    if (before === continuationPairingIds.size) break;
  }

  for (const entry of pairingEntries(rows)) {
    const primary = entry.primary;
    if (
      entry.groupStatus === "needsRepair" ||
      entry.groupStatus === "awaiting" ||
      !primary.scheduleConfirmed ||
      !primary.tutees.length ||
      primary.startMin > 1395
    )
      continue;
    const prefix = `regular:${primary.termId}:${entry.id}:`;
    const scheduleHash = fingerprint([
      primary.dayOfWeek,
      primary.startMin,
      primary.roomId,
      ...(primary.scheduleEffectiveFrom ? [primary.scheduleEffectiveFrom] : []),
      timeZone,
      computation.calendar.semanticDays(),
      ...(semanticPauses.length ? [semanticPauses] : []),
    ]);
    const rosterHash = fingerprint(
      entry.pairings.map((row) => [
        row.id,
        row.subject,
        row.tutees.map((item) => item.tuteeId).sort(),
      ]),
    );
    const currentPairingIds = entry.pairings.map((row) => row.id);
    const predecessors = (
      await pairingEvidenceIds(tx, currentPairingIds)
    ).filter((id) => !currentPairingIds.includes(id));
    const inheritedDates = new Set(
      predecessors.length
        ? (
            await tx.sessionPlan.findMany({
              where: {
                assignments: { some: { pairingId: { in: predecessors } } },
                originalDate: { gte: weeks.start, lte: lastKeptDate },
              },
              select: { originalDate: true },
            })
          ).map((row) => row.originalDate)
        : [],
    );
    const continuing = entry.pairings.every((pairing) =>
      continuationPairingIds.has(pairing.id),
    );
    const publications = continuing
      ? latestContinuationPublications(
          await tx.sessionPlan.findMany({
            where: { generationKey: { startsWith: prefix }, kind: "REGULAR" },
            include: planInclude,
          }),
        )
      : null;
    const regularPlans = continuing
      ? []
      : await tx.sessionPlan.findMany({
          where: {
            generationKey: { startsWith: prefix },
            originalDate: { gte: weeks.start, lte: lastKeptDate },
            kind: "REGULAR",
          },
          select: { generationKey: true, sourceScheduleFingerprint: true },
        });
    const candidates: { date: string; generationKey: string }[] = [];
    let termStart: string | undefined;
    let termEnd: string | undefined;
    for (
      let date = weeks.start;
      date <= lastKeptDate;
      date = addPlanningDays(date, 1)
    ) {
      // Never fabricate sessions before an already-pending prior cutover date.
      if (primary.scheduleEffectiveFrom && date < primary.scheduleEffectiveFrom)
        continue;
      if (inheritedDates.has(date)) continue;
      const day = computation.calendar.resolve(date);
      const pausedClosedSource =
        !day.isSchoolDay &&
        isRegularTutoringPaused(date, computation.tutoringPauses ?? []) &&
        (new Date(`${date}T00:00:00Z`).getUTCDay() || 7) === primary.dayOfWeek;
      if (
        !pausedClosedSource &&
        (!day.isSchoolDay || day.effectiveTimetableWeekday !== primary.dayOfWeek)
      )
        continue;
      if (
        (primary.term.startDate &&
          date <
            (termStart ??= storedCalendarDateKey(primary.term.startDate))) ||
        (primary.term.endDate &&
          date > (termEnd ??= storedCalendarDateKey(primary.term.endDate)))
      )
        continue;
      if (continuing) {
        const continuationKey = `${prefix}${date}:continuation`;
        const previous = publications?.get(continuationKey);
        if (
          previous &&
          previous.sourceScheduleFingerprint !==
            INVALIDATED_SCHEDULE_FINGERPRINT &&
          (await assignmentSourceMatches(tx, previous, undefined, undefined, false, true))
        )
          continue;
        const generationKey = `${continuationKey}:${previous ? continuationPublication(previous)!.revision + 1 : 0}`;
        candidates.push({ date, generationKey });
      } else {
        const baseKey = `${prefix}${date}:${rosterHash}`;
        let latestRevision = -1;
        let latestInvalidated = false;
        for (const existingPlan of regularPlans) {
          const revision = regularPublicationRevision(
            existingPlan.generationKey,
            baseKey,
          );
          if (revision !== null && revision > latestRevision) {
            latestRevision = revision;
            latestInvalidated =
              existingPlan.sourceScheduleFingerprint ===
              INVALIDATED_SCHEDULE_FINGERPRINT;
          }
        }
        if (latestRevision >= 0 && !latestInvalidated) continue;
        const generationKey =
          latestRevision >= 0 ? `${baseKey}:r${latestRevision + 1}` : baseKey;
        candidates.push({ date, generationKey });
      }
    }
    const existing = new Set(
      candidates.length
        ? (
            await tx.sessionPlan.findMany({
              where: {
                generationKey: {
                  in: candidates.map((row) => row.generationKey),
                },
              },
              select: { generationKey: true },
            })
          ).map((row) => row.generationKey)
        : [],
    );
    for (const { date, generationKey } of candidates) {
      if (existing.has(generationKey)) continue;
      let window: ReturnType<typeof plannedWindow>;
      try {
        window = plannedWindow(
          {
            date,
            startMin: primary.startMin,
            roomId: primary.roomId,
            online: false,
          },
          timeZone,
          computation.parseDateTime,
        );
      } catch {
        continue;
      }
      if (!isAutoPublicationWindowEligible(window, now)) continue;
      if (
        sessionExceedsRefresh(
          window,
          computation.refreshSchedules?.get(primary.termId),
        )
      )
        continue;
      const planId = randomUUID();
      const cohortId = randomUUID();
      const roster = publicationRoster(entry.pairings, date, window.startsAt);
      if (!roster.length) continue;
      await tx.sessionPlan.createMany({
        data: {
          id: planId,
          generationKey,
          tutorId: primary.tutorId,
          termId: primary.termId,
          originalDate: date,
          timeZone,
          sourceScheduleFingerprint: scheduleHash,
          sourceFingerprint: rosterHash,
        },
      });
      await tx.sessionPlanAssignment.createMany({
        data: entry.pairings.map((row, index) => ({
          planId,
          pairingId: row.id,
          subject: row.subject,
          tuteeIds: row.tutees.map((item) => item.tuteeId),
          primary: index === 0,
        })),
      });
      existing.add(generationKey);
      const tutoringPaused = isRegularTutoringPaused(
        date,
        computation.tutoringPauses ?? [],
      );
      const schoolSuppressed = !computation.calendar.resolve(date).isSchoolDay;
      let available = !tutoringPaused;
      const plan: ValidationPlan = {
        id: planId,
        tutorId: primary.tutorId,
        termId: primary.termId,
        originalDate: date,
        timeZone,
        term: primary.term,
        assignments: entry.pairings.map((row) => ({ pairingId: row.id })),
      };
      const candidate = {
        id: cohortId,
        planId,
        ...window,
        rescheduled: false,
        sourceInvalidated: false,
        refreshSuppressed: false,
        status: "SCHEDULED",
        version: 1,
        createdAt: now,
        updatedAt: now,
      };
      if (!tutoringPaused) {
        try {
          const publication = await readPublicationValidationSnapshot(tx, {
            tutorId: plan.tutorId,
            termId: plan.termId,
            originalDate: plan.originalDate,
            participantIds: roster,
            weekdayHint:
              computation.calendar.resolve(date).effectiveTimetableWeekday ?? 0,
            now,
            ...window,
          });
          await validateTarget(
            tx,
            plan,
            window,
            roster,
            candidate,
            "ALL",
            undefined,
            now,
            computation,
            false,
            publication,
          );
        } catch (error) {
          if (!(error instanceof TRPCError)) throw error;
          available = false;
        }
      }
      await tx.sessionPlanCohort.create({
        data: {
          id: cohortId,
          planId,
          ...window,
          status: available ? "SCHEDULED" : "CANCELLED",
          sourceInvalidated:
            !available && (!tutoringPaused || schoolSuppressed),
        },
      });
      await tx.sessionPlanParticipant.createMany({
        data: roster.map((tuteeId) => ({
          planId,
          tuteeId,
          cohortId,
          status: available ? "SCHEDULED" : "CANCELLED",
          calendarSuppressed: (!available && !tutoringPaused) || schoolSuppressed,
          tutoringPauseSuppressed: tutoringPaused,
        })),
      });
    }
  }
}

/**
 * Move an unpassed, unmoved pre-cutover regular session in the kept week onto
 * its pairing's new recurring slot for that same school week.
 * Explicitly agreed reschedules stay protected and are rejected here.
 */
export async function applyNewSessionSchedule(
  db: DomainDb,
  actor: Actor,
  input: Versioned & { cohortId: string },
  now = new Date(),
) {
  return inTransaction(db, async (tx) => {
    await actorAccount(tx, actor, true);
    if (
      !(await precheckPlanningReceipt(tx, actor.id, input.clientKey, [
        "applyNewSchedule",
        input,
      ]))
    ) {
      await loadOwnedTutorCohort(tx, actor, input.cohortId, true);
    }
    await lockPlanningEntry(tx, [actor.id], { policies: ["tutor-policy"] });
    await actorAccount(tx, actor);
    return receipt(tx, actor, input.clientKey, ["applyNewSchedule", input], async () => {
      const cohort = await loadOwnedTutorCohort(tx, actor, input.cohortId);
      await ensureWritable(tx, cohort, input.expectedVersion, now);
      if (
        cohort.plan.kind !== "REGULAR" ||
        cohort.status !== "SCHEDULED" ||
        cohort.rescheduled ||
        cohort.startsAt <= now
      )
        fail(
          "This session cannot be moved to the new schedule.",
          "CONFLICT",
        );
      const cohortParticipants = cohort.plan.participants.filter(
        (person) => person.cohortId === cohort.id && person.status === "SCHEDULED",
      );
      if (
        !cohortParticipants.length ||
        cohortParticipants.some((person) => person.scheduleOverride)
      )
        fail(
          "This session cannot be moved to the new schedule.",
          "CONFLICT",
        );
      const people = cohortParticipants.map((person) => person.tuteeId).sort();
      const pending = await tx.sessionPlanningRequest.findMany({
        where: {
          planId: cohort.planId,
          kind: { not: "EXTRA" },
          status: { in: ["PENDING", "SPLIT_REQUESTED"] },
        },
      });
      if (
        pending.some((row) =>
          ids(row.participantIds).some((id) => people.includes(id)),
        )
      )
        fail(
          "A scheduling request is already open for these learners.",
          "CONFLICT",
        );
      if (!(await sourceIsCurrent(tx, cohort.plan, false)))
        fail(
          "The underlying pairing changed. Reload your schedule before moving this session.",
          "CONFLICT",
        );

      const execution = await tx.sessionPlanExecution.findUnique({
        where: { planId: cohort.planId },
      });
      const mappings = execution
        ? new Map(
            executionAssignments
              .parse(execution.assignments)
              .map((row) => [row.sourcePairingId, row.targetPairingId]),
          )
        : null;
      const sortedAssignments = [...cohort.plan.assignments].sort(
        (a, b) =>
          Number(b.primary) - Number(a.primary) ||
          a.pairingId.localeCompare(b.pairingId),
      );
      const primarySourceId = sortedAssignments[0]?.pairingId;
      const primaryPairingId = primarySourceId
        ? (mappings?.get(primarySourceId) ?? primarySourceId)
        : null;
      const pairing = primaryPairingId
        ? await tx.pairing.findUnique({
            where: { id: primaryPairingId },
            select: {
              dayOfWeek: true,
              startMin: true,
              endMin: true,
              scheduleConfirmed: true,
              roomId: true,
              scheduleEffectiveFrom: true,
            },
          })
        : null;

      const [overrides, tutoringPauses, refreshSchedules, rooms] =
        await Promise.all([
          tx.schoolCalendarDay.findMany(),
          pauseRanges(tx),
          readSessionRefreshSchedules(tx),
          tx.room.findMany({
            orderBy: [{ programOrder: "asc" }, { name: "asc" }, { id: "asc" }],
            select: { id: true, name: true },
          }),
        ]);
      const computation: PlanningComputation = {
        calendar: createSchoolCalendarSnapshot(overrides),
        parseDateTime: createProgramDateTimeParser(),
        tutoringPauses,
        refreshSchedules,
      };
      const roomNameById = new Map(rooms.map((room) => [room.id, room.name]));
      const move = resolveNewScheduleMove(
        {
          ...cohort,
          participants: cohortParticipants,
        },
        pairing ?? undefined,
        computation.calendar,
        tutoringPauses,
        refreshSchedules,
        roomNameById,
        now,
        computation.parseDateTime,
      );
      if (!move)
        fail(
          "This session is no longer eligible to move to the new schedule.",
          "CONFLICT",
        );

      // Validate time, term, refresh cutoff, and participant overlaps once and
      // capture the conflict snapshot so candidate rooms scan in memory in O(1) DB queries.
      const snapshotRef: { current?: ValidationConflictSnapshot } = {};
      await validateTarget(
        tx,
        cohort.plan,
        {
          date: move.date,
          startMin: move.startMin,
          roomId: null,
          online: false,
        },
        people,
        cohort,
        "ALL",
        undefined,
        now,
        computation,
        false,
        undefined,
        "RESCHEDULE",
        false,
        snapshotRef,
      );

      // Resolve non-binding physical room only when the new recurring slot uses a
      // room: prefer the pairing's allocated room, falling back to another free
      // room or null if all classrooms are busy. Roomless pairings stay roomless.
      let resolvedRoomId: string | null = null;
      if (move.roomId !== null) {
        const candidates = [
          ...rooms.filter((room) => room.id === move.roomId),
          ...rooms.filter((room) => room.id !== move.roomId),
        ];
        const conflictSnapshot = snapshotRef.current!;
        for (const room of candidates) {
          if (!candidateRoomHasConflict(conflictSnapshot, room.id)) {
            resolvedRoomId = room.id;
            break;
          }
        }
      }

      const targetWindow = plannedWindow(
        {
          date: move.date,
          startMin: move.startMin,
          roomId: resolvedRoomId,
          online: false,
        },
        cohort.plan.timeZone,
        computation.parseDateTime,
      );
      const sourceRoster = cohort.plan.participants.filter(
        (person) =>
          person.cohortId === cohort.id &&
          (person.status === "SCHEDULED" ||
            person.calendarSuppressed ||
            person.tutoringPauseSuppressed),
      );
      const movesWholeCohort =
        sourceRoster.length > 0 &&
        sourceRoster.every((person) => people.includes(person.tuteeId));
      const shared = await tx.sessionPlanCohort.findFirst({
        where: {
          planId: cohort.planId,
          date: targetWindow.date,
          startMin: targetWindow.startMin,
          endMin: targetWindow.endMin,
          roomId: targetWindow.roomId,
          online: false,
          status: "SCHEDULED",
          id: { not: cohort.id },
        },
      });
      const updated =
        movesWholeCohort && !shared
          ? await tx.sessionPlanCohort.update({
              where: { id: cohort.id },
              data: {
                date: targetWindow.date,
                startMin: targetWindow.startMin,
                endMin: targetWindow.endMin,
                startsAt: targetWindow.startsAt,
                endsAt: targetWindow.endsAt,
                roomId: targetWindow.roomId,
                online: false,
                version: { increment: 1 },
              },
            })
          : shared
            ? await tx.sessionPlanCohort.update({
                where: { id: shared.id },
                data: { version: { increment: 1 } },
              })
            : await tx.sessionPlanCohort.create({
                data: {
                  planId: cohort.planId,
                  date: targetWindow.date,
                  startMin: targetWindow.startMin,
                  endMin: targetWindow.endMin,
                  startsAt: targetWindow.startsAt,
                  endsAt: targetWindow.endsAt,
                  roomId: targetWindow.roomId,
                  online: false,
                  rescheduled: false,
                },
              });
      // Every effective clock/room/cohort change must advance participant.version
      // so tutee calendar subscriptions emit a monotonically increasing SEQUENCE,
      // even when the cohort is updated in place (updated.id === cohort.id).
      for (const tuteeId of people) {
        await tx.sessionPlanParticipant.update({
          where: { planId_tuteeId: { planId: cohort.planId, tuteeId } },
          data: {
            ...(updated.id !== cohort.id ? { cohortId: updated.id } : {}),
            version: { increment: 1 },
          },
        });
      }
      const timeChanged =
        cohort.date !== targetWindow.date ||
        cohort.startMin !== targetWindow.startMin ||
        cohort.endMin !== targetWindow.endMin ||
        cohort.startsAt.getTime() !== targetWindow.startsAt.getTime() ||
        cohort.endsAt.getTime() !== targetWindow.endsAt.getTime();
      if (updated.id !== cohort.id) {
        const remaining = await tx.sessionPlanParticipant.count({
          where: { cohortId: cohort.id, status: "SCHEDULED" },
        });
        if (remaining === 0) {
          await tx.sessionPlanCohort.update({
            where: { id: cohort.id },
            data: { status: "CANCELLED", version: { increment: 1 } },
          });
          await reconcileCohortPendingRequests(tx, cohort.id, now);
        }
        const notifiedRemovalReviewTuteeIds = new Set<string>();
        await reconcileCohortExcuses(tx, {
          cohortId: cohort.id,
          tuteeIds: people,
          reason: "Session moved to the new weekly schedule.",
          now,
          notifiedRemovalReviewTuteeIds,
        });
        if (shared) {
          await reconcileCohortExcuses(tx, {
            cohortId: shared.id,
            tuteeIds: people,
            includeRejected: true,
            reason: "Session moved to a shared cohort on the new weekly schedule.",
            now,
            notifiedRemovalReviewTuteeIds,
          });
        }
      } else {
        if (timeChanged) {
          await reconcileCohortExcuses(tx, {
            cohortId: cohort.id,
            includeRejected: true,
            reason: "Session moved to the new weekly schedule.",
            now,
          });
        }
        if (updated.startsAt.getTime() < cohort.startsAt.getTime()) {
          await reconcileCohortPendingRequests(tx, cohort.id, now);
        }
      }
      const currentPlan = await tx.sessionPlan.findUniqueOrThrow({
        where: { id: cohort.planId },
        include: planInclude,
      });
      await notifyPlanChange(
        tx,
        currentPlan,
        updated,
        "schedule_updated",
        cohort.startsAt,
        people,
      );
      await recordDomainAudit(tx, {
        operation: "sessionPlanning.appliedNewSchedule",
        entity: "SessionPlanCohort",
        entityId: updated.id,
        action: "Session planning: appliedNewSchedule",
      });
      return {
        id: updated.id,
        cohortId: updated.id,
        version: updated.version,
        date: updated.date,
        startMin: updated.startMin,
        endMin: updated.endMin,
        roomId: updated.roomId,
      };
    });
  });
}

/**
 * Reconcile open scheduling requests after a term's endDate is tightened.
 * Any PENDING request whose current offer falls after `endDateKey` can no
 * longer be confirmed (`validateTarget` rejects dates past `Term.endDate`), so
 * close it as STALE immediately and release any orphaned `extra-source:` anchor
 * cohort while preserving already-started/recorded sessions.
 */
export async function reconcilePendingRequestsAfterTermEnd(
  tx: TransactionDb,
  termId: string,
  endDateKey: string | null,
  now = new Date(),
): Promise<{
  staleRequestsClosed: number;
  futureScheduledAfterEndDate: number;
}> {
  if (!endDateKey) {
    return { staleRequestsClosed: 0, futureScheduledAfterEndDate: 0 };
  }
  const timeZone = await getProgramTimeZone(tx);
  const today = programDateKey(now, timeZone);
  const refreshSchedules = await readSessionRefreshSchedules(tx);
  const termRefresh = refreshSchedules.get(termId);
  const termEndPassed = !extraSessionWindowStatus({
    today,
    termStartDate: null,
    termEndDate: endDateKey,
    refreshExecuteAt: null,
    now,
    timeZone,
  }).allowed;

  const openRequests = await tx.sessionPlanningRequest.findMany({
    where: {
      status: { in: ["PENDING", "SPLIT_REQUESTED"] },
      kind: { not: "CANCEL" },
      plan: { termId },
    },
    include: requestInclude,
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  let staleRequestsClosed = 0;
  for (const request of openRequests) {
    if (request.status === "SPLIT_REQUESTED") {
      if (!termEndPassed) continue;
      await closeRequest(tx, request, "STALE", "stale", now);
      staleRequestsClosed += 1;
      continue;
    }
    const offer = request.offers.find(
      (row) => row.id === request.currentOfferId,
    );
    if (!offer || offer.date <= endDateKey) continue;
    const source = await tx.sessionPlanCohort.findUnique({
      where: { id: request.cohortId },
      select: { startsAt: true },
    });
    const cutoffAt = effectiveOfferCutoffAt(
      offer.cutoffAt,
      offer.startsAt,
      source?.startsAt ?? offer.startsAt,
    );
    if (cutoffAt <= now) {
      await closeRequest(tx, request, "EXPIRED", "deadline_missed", now);
      continue;
    }
    await closeRequest(tx, request, "STALE", "stale", now);
    staleRequestsClosed += 1;
  }
  const futureScheduledAfterEndDate = await tx.sessionPlanCohort.count({
    where: {
      status: "SCHEDULED",
      refreshSuppressed: false,
      sourceInvalidated: false,
      startsAt: { gt: now },
      date: { gt: endDateKey },
      ...(termRefresh?.state === "SCHEDULED"
        ? { endsAt: { lte: termRefresh.executeAt } }
        : {}),
      participants: { some: { status: "SCHEDULED" } },
      plan: {
        termId,
        NOT: {
          generationKey: { startsWith: EXTRA_SOURCE_GENERATION_PREFIX },
        },
      },
    },
  });
  return { staleRequestsClosed, futureScheduledAfterEndDate };
}
