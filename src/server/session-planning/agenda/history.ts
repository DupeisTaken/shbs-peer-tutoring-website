import type { Prisma } from "../../../../generated/prisma";
import { EXTRA_SOURCE_GENERATION_PREFIX } from "~/lib/session-planning";
import {
  readSessionRefreshSchedules,
  sessionRefreshSuppressed,
} from "../refresh-boundary";
import { createSchoolCalendarSnapshot } from "~/lib/school-calendar";
import {
  type TransactionDb,
  type DomainDb,
  inTransaction,
} from "~/server/transactions";
import { isLivePrismaClient } from "~/server/db-scope";
import { findAccountPolicy } from "~/server/policy-acceptance";
import type { Actor } from "../core";
import {
  agendaActorContext,
  type AgendaActorContext,
  agendaCohortBaseSelect,
  toAgendaCohortRow,
  loadCohortExcuses,
} from "./shared";
import { projectAgendaCohort } from "./cohort-projection";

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
      allowedPlanIds: string[];
      visibility: Prisma.SessionPlanWhereInput;
    }
  | {
      role: "tutee";
      allowedParticipantIds: string[];
      allowedPlanIds: string[] | null;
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
  preloaded: Pick<AgendaActorContext, "account" | "owned" | "tutor">,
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
      isLivePrismaClient(tx)
        ? tx.$queryRaw<{ planId: string }[]>`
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
          `
        : tx.sessionPlanExecution.findMany({
            where: { tutorId: eligibility.tutorId },
            select: { planId: true },
          }),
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
    const allowedPlanIds = [...allowedPlanIdSet];
    return {
      role: "tutor",
      allowedPlanIds,
      visibility: { id: { in: allowedPlanIds } },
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
    select: { id: true, planId: true },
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
    isLivePrismaClient(tx)
      ? tx.$queryRaw<{ participantId: string; planId: string }[]>`
          SELECT e."participantId", sp."planId"
          FROM "SessionParticipantExecution" e
          INNER JOIN "SessionPlanParticipant" sp ON sp.id = e."participantId"
          INNER JOIN "SessionPlanCohort" c ON c.id = sp."cohortId"
          INNER JOIN "SessionPlan" p ON p.id = c."planId"
          WHERE e."tuteeId" = ANY(${eligibility.currentStudentIds}::text[])
            AND c."endsAt" > ${now}
            AND NOT starts_with(p."generationKey", ${EXTRA_SOURCE_GENERATION_PREFIX})
        `
      : tx.sessionParticipantExecution
          .findMany({
            where: { tuteeId: { in: eligibility.currentStudentIds } },
            select: { participantId: true },
          })
          .then((rows) =>
            rows.map((row) => ({
              participantId: row.participantId,
              planId: undefined as unknown as string,
            })),
          ),
  ]);
  const outgoingByParticipantId = new Map(
    outgoing.map((mapping) => [mapping.participantId, mapping.tuteeId]),
  );
  const allowedParticipantIdSet = new Set<string>();
  const allowedPlanIdSet = new Set<string>();
  let hasAllPlanIds = true;
  for (const row of native) {
    const executorTuteeId = outgoingByParticipantId.get(row.id);
    if (
      !executorTuteeId ||
      eligibility.currentStudentIdSet.has(executorTuteeId)
    ) {
      allowedParticipantIdSet.add(row.id);
      if (typeof row.planId === "string") allowedPlanIdSet.add(row.planId);
      else hasAllPlanIds = false;
    }
  }
  for (const row of incoming) {
    allowedParticipantIdSet.add(row.participantId);
    if (typeof row.planId === "string") allowedPlanIdSet.add(row.planId);
    else hasAllPlanIds = false;
  }
  if (!allowedParticipantIdSet.size) return null;
  const allowedParticipantIds = [...allowedParticipantIdSet];
  return {
    role: "tutee",
    allowedParticipantIds,
    allowedPlanIds: hasAllPlanIds ? [...allowedPlanIdSet] : null,
    visibility: {
      participants: { some: { id: { in: allowedParticipantIds } } },
    },
  };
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
      // Push candidate plan IDs to the top-level AND so PostgreSQL narrows via
      // SessionPlanCohort(planId) instead of scanning all cohorts under the OR.
      const candidatePlanIds =
        context.allowedPlanIds !== null && liveFuture?.allowedPlanIds !== null
          ? [
              ...new Set([
                ...context.allowedPlanIds,
                ...(liveFuture?.allowedPlanIds ?? []),
              ]),
            ]
          : null;
      if (candidatePlanIds !== null && candidatePlanIds.length === 0) {
        return { cohorts: [], nextCursor: null };
      }
      const where: Prisma.SessionPlanCohortWhereInput = {
        AND: [
          ...(candidatePlanIds !== null
            ? [{ planId: { in: candidatePlanIds } }]
            : []),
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
      const rows = (
        await tx.sessionPlanCohort.findMany({
          where,
          select: agendaCohortBaseSelect,
          orderBy: [{ startsAt: "desc" }, { id: "desc" }],
          take: limit + 1,
        })
      ).map(toAgendaCohortRow);
      const page = rows.slice(0, limit);
      const pagePlanIds = [...new Set(page.map((row) => row.planId))];
      const pageParticipantIds =
        input.role === "tutee"
          ? [
              ...new Set(
                page.flatMap((row) => row.participants.map((p) => p.id)),
              ),
            ]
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
