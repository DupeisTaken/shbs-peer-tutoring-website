import { TRPCError } from "@trpc/server";
import {
  isEffectiveTuteeExcuse,
  planExcuseAutoRedCard,
} from "~/lib/tutee-excuse";
import {
  REDS_FOR_REMOVAL,
  standingFromCounts,
  type DisciplineStanding,
} from "~/lib/discipline";
import { findAccountPolicy } from "~/server/policy-acceptance";
import { getFeatures } from "~/server/program/features";
import { getProgramTimingSettings } from "~/server/program/timing-settings-reader";
import { ownedStudentIds } from "~/server/student-ownership";
import {
  executionParticipantId,
  executionSourceIds,
  executionSourceIdsBatch,
} from "~/server/participant-execution";
import { inTransaction, type DomainDb } from "~/server/transactions";
import {
  type Actor,
  assertLiveActorAccount,
  resolveParticipantExecutionTuteeId,
} from "./shared";
import {
  countTuteeEffectiveExcusedAbsences,
  readAutoExcuseCardSnapshots,
} from "./red-cards";

export type TuteeExcuseSummary = {
  pastExcusedCount: number;
  excusedAbsencesPerRedCard: number;
  disciplineEnabled: boolean;
  alreadyEffectiveOnCohort: boolean;
  willAwardRedCard: boolean;
  willTriggerRemoval: boolean;
  excusesUntilNextRedCard: number | null;
  standing: DisciplineStanding;
  recentCards: {
    id: string;
    color: "YELLOW" | "RED";
    source: "TUTOR" | "AUTO";
    reviewStatus: "PENDING" | "VALID" | "INVALID";
    reason: string | null;
    createdAt: Date;
  }[];
};

/**
 * Read the signed-in tutee's total past excused absence count, disciplinary standing,
 * recent punishment record, and whether excusing `cohortId` will cross the automatic
 * red-card threshold.
 */
export async function readTuteeExcuseSummary(
  db: DomainDb,
  actor: Actor,
  input?: { cohortId?: string },
  now = new Date(),
): Promise<TuteeExcuseSummary> {
  return inTransaction(
    db,
    async (tx) => {
      const account = await assertLiveActorAccount(tx, actor.id);
      if (!account.tuteeMember) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Only active tutees can view absence excuse standing.",
        });
      }
      if (
        account.tutorId &&
        !(await findAccountPolicy(tx, actor.id, "tutee-policy"))
      ) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Accept the tutee policy before participating.",
        });
      }
      const owned = await ownedStudentIds(tx, actor.id);
      const ownedSet = new Set(owned);

      let scopedTuteeIds: string[] = [];
      let alreadyEffectiveOnCohort = false;

      if (input?.cohortId) {
        const cohort = await tx.sessionPlanCohort.findUnique({
          where: { id: input.cohortId },
          include: {
            participants: { select: { id: true, tuteeId: true, status: true } },
            tuteeExcuses: { select: { id: true, tuteeId: true, status: true } },
          },
        });
        if (cohort) {
          for (const participant of cohort.participants) {
            if (participant.status !== "SCHEDULED") continue;
            const resolvedId = await resolveParticipantExecutionTuteeId(
              tx,
              participant,
            );
            if (ownedSet.has(participant.tuteeId) || ownedSet.has(resolvedId)) {
              const existingExcuse = cohort.tuteeExcuses.find(
                (e) => e.tuteeId === participant.tuteeId,
              );
              alreadyEffectiveOnCohort = isEffectiveTuteeExcuse(
                existingExcuse?.status,
              );
              const canonicalId = await executionParticipantId(
                tx,
                "TUTEE",
                resolvedId,
              );
              scopedTuteeIds = await executionSourceIds(
                tx,
                "TUTEE",
                canonicalId,
              );
              break;
            }
          }
        }
      }

      if (scopedTuteeIds.length === 0 && owned.length > 0) {
        const sourceMap = await executionSourceIdsBatch(tx, "TUTEE", owned);
        scopedTuteeIds = [
          ...new Set([...owned, ...[...sourceMap.values()].flat()]),
        ];
      }

      const [
        features,
        timing,
        pastExcusedCount,
        cardGroups,
        recentCards,
        existingAutoExcuseCards,
      ] = await Promise.all([
        getFeatures(tx),
        getProgramTimingSettings(tx),
        countTuteeEffectiveExcusedAbsences(tx, scopedTuteeIds, {
          excludeCohortId: input?.cohortId,
          now,
        }),
        scopedTuteeIds.length
          ? tx.disciplinaryCard.groupBy({
              by: ["color", "reviewStatus"],
              where: {
                tuteeId: { in: scopedTuteeIds },
                reviewStatus: { in: ["VALID", "PENDING"] },
              },
              _count: { _all: true },
            })
          : Promise.resolve([]),
        scopedTuteeIds.length
          ? tx.disciplinaryCard.findMany({
              where: {
                tuteeId: { in: scopedTuteeIds },
                reviewStatus: { in: ["VALID", "PENDING"] },
              },
              orderBy: [{ createdAt: "desc" }, { id: "desc" }],
              take: 10,
              select: {
                id: true,
                color: true,
                source: true,
                reviewStatus: true,
                reason: true,
                createdAt: true,
              },
            })
          : Promise.resolve([]),
        readAutoExcuseCardSnapshots(tx, scopedTuteeIds),
      ]);

      const counts = {
        validYellow: 0,
        validRed: 0,
        pendingYellow: 0,
        pendingRed: 0,
      };
      for (const row of cardGroups) {
        if (row.reviewStatus === "VALID") {
          if (row.color === "YELLOW") counts.validYellow += row._count._all;
          else counts.validRed += row._count._all;
        } else if (row.reviewStatus === "PENDING") {
          if (row.color === "YELLOW") counts.pendingYellow += row._count._all;
          else counts.pendingRed += row._count._all;
        }
      }
      const standing = standingFromCounts(counts);

      const threshold = timing.tuteeExcusedAbsencesPerRedCard;
      const plan = planExcuseAutoRedCard({
        previousExcusedCount: pastExcusedCount,
        threshold,
        disciplineEnabled: features.DISCIPLINE,
        alreadyEffective: alreadyEffectiveOnCohort,
        existingAutoExcuseCards,
      });

      const willAwardRedCard = plan.shouldAwardRedCard;
      const excusesUntilNextRedCard = plan.excusesUntilNextRedCard;
      const willTriggerRemoval =
        willAwardRedCard && standing.effectiveReds + 1 >= REDS_FOR_REMOVAL;

      return {
        pastExcusedCount,
        excusedAbsencesPerRedCard: threshold,
        disciplineEnabled: features.DISCIPLINE,
        alreadyEffectiveOnCohort,
        willAwardRedCard,
        willTriggerRemoval,
        excusesUntilNextRedCard,
        standing,
        recentCards,
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}
