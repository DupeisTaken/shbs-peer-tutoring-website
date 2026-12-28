import type { Prisma } from "../../../../generated/prisma";
import {
  type SessionRefreshSchedule,
  sessionRefreshSuppressed,
} from "../refresh-boundary";
import {
  type TutoringPauseRange,
  isRegularTutoringPaused,
} from "~/lib/tutoring-policy";
import type { TransactionDb } from "~/server/transactions";
import {
  executionParticipantId,
  executionParticipantIdsBatch,
} from "~/server/participant-execution";
import type { AgendaCohortRow } from "./shared";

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

export type AgendaSuggestionRow = Awaited<
  ReturnType<TransactionDb["sessionPlanningSuggestion"]["findMany"]>
>[number];

export async function loadFormalizableSuggestions(
  tx: TransactionDb,
  params: {
    hasVisiblePlans: boolean;
    allowedPlanIds: string[] | null;
    visibility: Prisma.SessionPlanWhereInput;
    planScopeWhere: Prisma.SessionPlanCohortWhereInput;
    role: "tutor" | "tutee";
    owned: string[];
    now: Date;
    refreshSchedules: ReadonlyMap<string, SessionRefreshSchedule>;
    tutoringPauses: readonly TutoringPauseRange[];
    hydrateCohortsByWhere: (
      where: Prisma.SessionPlanCohortWhereInput,
    ) => Promise<AgendaCohortRow[]>;
  },
): Promise<{
  suggestions: AgendaSuggestionRow[];
  suggestionCohortsById: Map<string, AgendaCohortRow>;
}> {
  const {
    hasVisiblePlans,
    allowedPlanIds,
    visibility,
    planScopeWhere,
    role,
    owned,
    now,
    refreshSchedules,
    tutoringPauses,
    hydrateCohortsByWhere,
  } = params;
  // Exclude obsolete suggestions (e.g. cohort version bumped by a group split,
  // cancelled/started/recorded cohort, or departed learner) before applying
  // the 100-item agenda cap so stale rows never crowd out formalizable suggestions.
  const suggestionPageLimit = 100;
  const maxSuggestionScanBatches = 50;
  const suggestionCohortsById = new Map<string, AgendaCohortRow>();
  const missingSuggestionCohortIds = new Set<string>();
  const suggestions: AgendaSuggestionRow[] = [];
  let suggestionCursor: { createdAt: Date; id: string } | null = null;
  for (
    let batchIndex = 0;
    hasVisiblePlans &&
    batchIndex < maxSuggestionScanBatches &&
    suggestions.length < suggestionPageLimit;
    batchIndex++
  ) {
    const suggestionWhere: Prisma.SessionPlanningSuggestionWhereInput = {
      usedAt: null,
      ...(allowedPlanIds !== null
        ? { planId: { in: allowedPlanIds } }
        : { plan: visibility }),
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
      const loadedCohorts = await hydrateCohortsByWhere({
        ...planScopeWhere,
        id: { in: uncachedCohortIds },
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
  return { suggestions, suggestionCohortsById };
}

export async function filterAndProjectVisibleSuggestions(
  tx: TransactionDb,
  params: {
    suggestions: readonly AgendaSuggestionRow[];
    rowById: ReadonlyMap<string, AgendaCohortRow>;
    projectedCohortById: ReadonlyMap<string, { unavailable: boolean }>;
    role: "tutor" | "tutee";
    ownedSources: (plan: {
      participants: readonly { id: string; tuteeId: string }[];
    }) => string[];
    now: Date;
    refreshSchedules: ReadonlyMap<string, SessionRefreshSchedule>;
    tutoringPauses: readonly TutoringPauseRange[];
    executionByPlan: ReadonlyMap<string, unknown>;
    executingStudent: ReadonlyMap<string, string>;
    studentNames: ReadonlyMap<string, string>;
    tuteeNameById: ReadonlyMap<string, string>;
  },
) {
  const {
    suggestions,
    rowById,
    projectedCohortById,
    role,
    ownedSources,
    now,
    refreshSchedules,
    tutoringPauses,
    executionByPlan,
    executingStudent,
    studentNames,
    tuteeNameById,
  } = params;
  const suggestionOwnerByTuteeId = new Map<string, string | null>();
  if (
    suggestions.length > 0 &&
    typeof tx.studentProfileOwnership?.findMany === "function" &&
    typeof tx.user?.findMany === "function"
  ) {
    const rawTuteeIds = [...new Set(suggestions.map((row) => row.tuteeId))];
    const operationalByRaw =
      typeof tx.participantConsolidation?.findMany === "function"
        ? await executionParticipantIdsBatch(tx, "TUTEE", rawTuteeIds)
        : new Map(
            await Promise.all(
              rawTuteeIds.map(
                async (rawId) =>
                  [
                    rawId,
                    await executionParticipantId(tx, "TUTEE", rawId),
                  ] as const,
              ),
            ),
          );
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
  const visibleSuggestions: AgendaSuggestionRow[] = [];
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
  return visibleSuggestions.map((row) => {
    const source = rowById.get(row.cohortId);
    const execution =
      source && !source.sessions.length
        ? executionByPlan.get(row.planId)
        : undefined;
    const participant = source?.participants.find(
      (person) => person.tuteeId === row.tuteeId,
    );
    const mappedTuteeId =
      execution && participant
        ? (executingStudent.get(participant.id) ?? row.tuteeId)
        : row.tuteeId;
    const mappedTuteeName =
      (mappedTuteeId !== row.tuteeId
        ? studentNames.get(mappedTuteeId)
        : undefined) ??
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
  });
}
