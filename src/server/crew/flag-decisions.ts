import { TRPCError } from "@trpc/server";
import {
  autoAbsenceCardTuteeIds,
  holdsSubmissionCredit,
  resolvePlannedSessionDurationMin,
} from "~/lib/attendance-submission";
import { notificationInAppEvent } from "~/lib/notification-details";
import { computeSessionHours } from "~/lib/service-hours";
import type { SESSION_FLAG_FILTERS } from "~/lib/session-flag-state";
import { activeManagementActor } from "~/server/admin/management-helpers";
import { recordAudit } from "~/server/audit/log";
import { lockUsernameNamespace } from "~/server/auth/username";
import { staleConflict } from "~/server/concurrency";
import { syncSessionFlag } from "~/server/crew/flags";
import { syncPunishmentRemoval } from "~/server/discipline/removal";
import { notifyUsers } from "~/server/notifications/create";
import {
  executionParticipantId,
  executionParticipantIdsBatch,
} from "~/server/participant-execution";
import { getFeatures } from "~/server/program/features";
import { lockCatalogue } from "~/server/qualifications";
import { participantOwnerIds } from "~/server/recovery/adapters/participant";
import { lockCheckpointActorAndProfiles } from "~/server/recovery/checkpoint-locks";
import { resolveActivePairingCoTuteeIds } from "~/server/request-review";
import { lockSessionPlanning } from "~/server/session-planning";
import { reconcileDeferredCohortExcusesOnHoldRelease } from "~/server/session-planning/tutee-excuse";
import {
  lockStudentRequestsInCanonicalOrder,
  planCanonicalExecutionTargets,
} from "~/server/student-request-state";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
} from "~/server/transactions";

/** Recorded attendance-discrepancy decisions. Default stays Pending; broader states
 * only extend this authorized read, never reopen a settled decision. */
export async function listSessionFlags(
  db: DomainDb,
  opts: { maskManagementData: boolean },
  input?: { state: (typeof SESSION_FLAG_FILTERS)[number] },
) {
  const flags = await db.sessionFlag.findMany({
    where:
      !input || input.state === "PENDING"
        ? { state: "PENDING" }
        : input.state === "ALL"
          ? {}
          : { state: input.state },
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      state: true,
      decisionNote: true,
      resolvedAt: true,
      resolvedByName: true,
      expected: true,
      observed: true,
      createdAt: true,
      tutor: { select: { englishName: true } },
      session: {
        select: {
          id: true,
          date: true,
          startMin: true,
          endMin: true,
          pairing: { select: { subject: true } },
          actualRoom: { select: { name: true } },
        },
      },
    },
  });
  return flags.map((f) => ({
    id: f.id,
    state: f.state,
    decisionNote: opts.maskManagementData ? null : f.decisionNote,
    resolvedAt: f.resolvedAt,
    resolvedByName: opts.maskManagementData ? null : f.resolvedByName,
    expected: f.expected,
    observed: f.observed,
    createdAt: f.createdAt,
    tutor: f.tutor.englishName,
    subject: f.session.pairing.subject,
    room: f.session.actualRoom?.name ?? null,
    date: f.session.date,
    startMin: f.session.startMin,
    endMin: f.session.endMin,
  }));
}

/**
 * Decide a flagged session: dismiss as valid, record a warning, apply a service-hour penalty
 * (a PUNISHMENT adjustment for the session's period), or escalate for removal review. Notifies
 * the tutor (except a silent dismissal).
 */
export async function decideSessionFlag(
  db: DomainDb,
  actorSession: { id: string; name?: string | null },
  input: {
    flagId: string;
    action: "DISMISS" | "WARN" | "PENALIZE" | "ESCALATE";
    note?: string;
    penaltyHours?: number;
  },
) {
  return inTransaction(db, async (tx) => {
    // Acquire canonical global fences before inspecting or mutating any flag so
    // revoked actors and concurrent period/identity transitions cannot race.
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    // A DISMISSED submission warning can be replaced by a fresh crew flag row, so a
    // retried decision on the old id resolves to a clean "already resolved" error.
    const reference = await tx.sessionFlag.findUnique({
      where: { id: input.flagId },
      select: {
        sessionId: true,
        expected: true,
        observed: true,
        session: {
          select: {
            id: true,
            mergeGroupId: true,
          },
        },
      },
    });
    if (!reference) {
      await activeManagementActor(tx, actorSession.id);
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "This flag is already resolved.",
      });
    }
    if (
      (reference.expected < 0 || reference.observed < 0) &&
      input.action === "DISMISS"
    ) {
      // Approving a submission-warning flag can issue withheld AUTO RED cards
      // and trigger punishment removal, so acquire the full canonical lock DAG
      // before locking session-flag:* and calling syncPunishmentRemoval.
      const refPrimaryId =
        reference.session.mergeGroupId ?? reference.session.id;
      const refBlockWhere = {
        OR: [{ id: refPrimaryId }, { mergeGroupId: refPrimaryId }],
      };
      const refBlockSessions =
        typeof tx.session?.findMany === "function"
          ? await tx.session.findMany({
              where: refBlockWhere,
              select: { id: true },
            })
          : [];
      // Pre-lock all UNEXCUSED_ABSENT and EXCUSED_ABSENT tutees regardless of
      // pre-lock tutorStatus so a concurrent TUTOR_ABSENT -> PRESENT correction
      // or deferred PENDING_TUTOR excuse approval cannot bypass pre-locking.
      const refBlockTutees = await tx.sessionTutee.findMany({
        where: { session: refBlockWhere },
        select: { tuteeId: true, status: true },
      });
      const candidateAbsentIds = autoAbsenceCardTuteeIds({
        tutorStatus: "PRESENT",
        tutees: refBlockTutees,
        overlappingReviewHold: false,
      });
      const candidateExcusedIds = refBlockTutees
        .filter((row) => row.status === "EXCUSED_ABSENT")
        .map((row) => row.tuteeId);
      const candidateDisciplineIds = [
        ...new Set([...candidateAbsentIds, ...candidateExcusedIds]),
      ].sort();
      const executionByRaw =
        candidateDisciplineIds.length > 0 &&
        typeof tx.participantConsolidation?.findMany === "function"
          ? await executionParticipantIdsBatch(
              tx,
              "TUTEE",
              candidateDisciplineIds,
            )
          : null;
      const resolvedExecutionByRaw = new Map<string, string>();
      if (executionByRaw) {
        for (const [rawId, targetId] of executionByRaw) {
          resolvedExecutionByRaw.set(rawId, targetId);
        }
      } else if (
        candidateDisciplineIds.length > 0 &&
        typeof tx.participantConsolidation?.findUnique === "function"
      ) {
        for (const tuteeId of candidateDisciplineIds) {
          resolvedExecutionByRaw.set(
            tuteeId,
            await executionParticipantId(tx, "TUTEE", tuteeId),
          );
        }
      }
      const baseLockTuteeIds = [
        ...new Set([
          ...candidateDisciplineIds,
          ...planCanonicalExecutionTargets(
            candidateDisciplineIds,
            resolvedExecutionByRaw,
          ),
        ]),
      ].sort();
      const ownerIds = new Set<string>();
      if (
        typeof tx.term?.findFirst === "function" &&
        typeof tx.studentProfileOwnership?.findUnique === "function"
      ) {
        for (const tuteeId of baseLockTuteeIds) {
          for (const ownerId of await participantOwnerIds(
            tx,
            "TUTEE",
            tuteeId,
          )) {
            ownerIds.add(ownerId);
          }
        }
      }
      await lockCheckpointActorAndProfiles(tx, actorSession.id, [...ownerIds]);
      await activeManagementActor(tx, actorSession.id, false, {
        prelocked: true,
      });
      await lockCatalogue(tx);
      await lockSessionPlanning(tx);
      // Expand the tutee lock scope after catalogue/planning fences with active-term
      // pairing co-tutees so syncPunishmentRemoval -> captureCheckpoint(PARTICIPANT_TUTEE)
      // -> lockParticipantDomain never acquires a new survey or tutee lock after session-flag:*.
      const coTuteeIds = await resolveActivePairingCoTuteeIds(
        tx,
        baseLockTuteeIds,
      );
      const lockTuteeIds = [
        ...new Set([...baseLockTuteeIds, ...coTuteeIds]),
      ].sort();
      await lockStudentRequestsInCanonicalOrder(tx, lockTuteeIds);
      for (const sessionId of [
        ...new Set([
          reference.sessionId,
          refPrimaryId,
          ...refBlockSessions.map((row) => row.id),
        ]),
      ].sort()) {
        await lockEntity(tx, `session-flag:${sessionId}`);
      }
    } else {
      await activeManagementActor(tx, actorSession.id);
      await lockEntity(tx, `session-flag:${reference.sessionId}`);
    }
    const flag = await tx.sessionFlag.findUnique({
      where: { id: input.flagId },
      select: {
        id: true,
        state: true,
        expected: true,
        observed: true,
        decisionNote: true,
        tutorId: true,
        tutor: {
          select: { englishName: true, user: { select: { id: true } } },
        },
        session: {
          select: {
            id: true,
            mergeGroupId: true,
            planningCohortId: true,
            tutorStatus: true,
            startMin: true,
            endMin: true,
            schoolYear: true,
            quarter: true,
            month: true,
            date: true,
            updatedAt: true,
            pairing: {
              select: { subject: true, startMin: true, endMin: true },
            },
            timeSlot: { select: { startMin: true, endMin: true } },
            planningCohort: { select: { startMin: true, endMin: true } },
          },
        },
      },
    });
    if (flag?.state !== "PENDING") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "This flag is already resolved.",
      });
    }
    const isSubmissionWarning = flag.expected < 0 || flag.observed < 0;
    const stateByAction = {
      DISMISS: "DISMISSED",
      WARN: "WARNED",
      PENALIZE: "PENALIZED",
      ESCALATE: "ESCALATED",
    } as const;
    const note = input.note?.trim()
      ? input.note.trim()
      : isSubmissionWarning
        ? flag.decisionNote
        : null;

    const changed = await tx.sessionFlag.updateMany({
      where: { id: flag.id, state: "PENDING" },
      data: {
        state: stateByAction[input.action],
        decisionNote: note,
        resolvedAt: new Date(),
        resolvedById: actorSession.id,
        resolvedByName: actorSession.name,
      },
    });

    if (changed.count !== 1) staleConflict();

    // When an admin dismisses (approves) a submission-warning flag whose hours were
    // auto-marked null, restore the session's computed service hours on the primary row,
    // issue any withheld AUTO RED absence cards under canonical locks, and run crew
    // patrol reconciliation so the approved entry is checked against patrol headcounts.
    const primaryId = flag.session.mergeGroupId ?? flag.session.id;
    let restoredHours: number | null = null;
    let remainingBlockHold = false;
    let touchedPrimarySession = false;
    const nextPrimaryUpdatedAt = async () => {
      const primarySession =
        primaryId === flag.session.id
          ? flag.session
          : typeof tx.session?.findUnique === "function"
            ? await tx.session.findUnique({
                where: { id: primaryId },
                select: { updatedAt: true },
              })
            : null;
      const prevUpdatedAtMs =
        primarySession?.updatedAt instanceof Date
          ? primarySession.updatedAt.getTime()
          : 0;
      return new Date(Math.max(Date.now(), prevUpdatedAtMs + 1));
    };
    if (isSubmissionWarning && input.action === "DISMISS") {
      const blockSessionWhere = {
        OR: [{ id: primaryId }, { mergeGroupId: primaryId }],
      };
      remainingBlockHold =
        typeof tx.sessionFlag?.findMany === "function"
          ? (
              await tx.sessionFlag.findMany({
                where: {
                  id: { not: flag.id },
                  session: blockSessionWhere,
                },
                select: {
                  state: true,
                  expected: true,
                  observed: true,
                },
              })
            ).some(holdsSubmissionCredit)
          : false;
      if (!remainingBlockHold) {
        const blockTutees = await tx.sessionTutee.findMany({
          where: { session: blockSessionWhere },
          select: { tuteeId: true, status: true },
        });
        const statusByTutee = new Map(
          blockTutees.map((row) => [row.tuteeId, row.status]),
        );
        const restored = computeSessionHours({
          tutorStatus: flag.session.tutorStatus,
          tuteeStatuses: [...statusByTutee.values()],
          startMin: flag.session.startMin,
          endMin: flag.session.endMin,
          date: flag.session.date,
          plannedDurationMin: resolvePlannedSessionDurationMin({
            planningCohort: flag.session.planningCohort,
            timeSlot: flag.session.timeSlot,
            pairing: flag.session.pairing,
          }),
        });
        await tx.session.update({
          where: { id: primaryId },
          data: {
            shFactor: restored.shFactor,
            shCount: restored.shCount,
            updatedAt: await nextPrimaryUpdatedAt(),
          },
        });
        touchedPrimarySession = true;
        restoredHours = restored.shCount;

        const features = await getFeatures(tx);
        const now = new Date();
        let excuseAutoRedSyncTuteeIds: string[] = [];
        if (
          flag.session.planningCohortId &&
          typeof tx.sessionTuteeExcuse?.findMany === "function"
        ) {
          const excusedOutcome =
            await reconcileDeferredCohortExcusesOnHoldRelease(tx, {
              cohortId: flag.session.planningCohortId,
              tutorStatus: flag.session.tutorStatus,
              tutees: blockTutees,
              reviewerUserId: actorSession.id,
              now,
              disciplineEnabled: features.DISCIPLINE,
            });
          excuseAutoRedSyncTuteeIds = excusedOutcome.excuseAutoRedSyncTuteeIds;
        }

        const autoRed = autoAbsenceCardTuteeIds({
          tutorStatus: flag.session.tutorStatus,
          tutees: blockTutees,
          overlappingReviewHold: false,
        }).sort();
        const missingAutoRed: string[] = [];
        if (features.DISCIPLINE && autoRed.length > 0) {
          const existingAuto = await tx.disciplinaryCard.findMany({
            where: {
              session: blockSessionWhere,
              source: "AUTO",
              tuteeId: { in: autoRed },
            },
            select: { tuteeId: true },
          });
          const alreadyIssued = new Set(
            existingAuto.map((row) => row.tuteeId),
          );
          for (const tuteeId of autoRed) {
            if (!alreadyIssued.has(tuteeId)) missingAutoRed.push(tuteeId);
          }
          if (missingAutoRed.length > 0) {
            await tx.disciplinaryCard.createMany({
              data: missingAutoRed.map((tuteeId) => ({
                tuteeId,
                color: "RED" as const,
                source: "AUTO" as const,
                reason: "Unexcused absence (auto-issued).",
                reviewStatus: "VALID" as const,
                issuedByTutorId: flag.tutorId,
                sessionId: primaryId,
              })),
            });
          }
        }
        if (
          features.DISCIPLINE &&
          (missingAutoRed.length > 0 || excuseAutoRedSyncTuteeIds.length > 0)
        ) {
          // Deduplicate and sort by canonical execution tuteeId before invoking
          // syncPunishmentRemoval so consolidated multi-tutee blocks never lock
          // consolidated Tutee rows in descending execution-ID order (#1425).
          const syncExecutionByRaw =
            missingAutoRed.length > 0 &&
            typeof tx.participantConsolidation?.findMany === "function"
              ? await executionParticipantIdsBatch(tx, "TUTEE", missingAutoRed)
              : null;
          const resolvedSyncByRaw = new Map<string, string>();
          if (syncExecutionByRaw) {
            for (const [rawId, targetId] of syncExecutionByRaw) {
              resolvedSyncByRaw.set(rawId, targetId);
            }
          } else if (
            missingAutoRed.length > 0 &&
            typeof tx.participantConsolidation?.findUnique === "function"
          ) {
            for (const tuteeId of missingAutoRed) {
              resolvedSyncByRaw.set(
                tuteeId,
                await executionParticipantId(tx, "TUTEE", tuteeId),
              );
            }
          }
          const syncTargets = [
            ...new Set([
              ...planCanonicalExecutionTargets(
                missingAutoRed,
                resolvedSyncByRaw,
              ),
              ...excuseAutoRedSyncTuteeIds,
            ]),
          ].sort();
          for (const tuteeId of syncTargets) {
            await syncPunishmentRemoval(tx, tuteeId, {
              prelockedProfiles: true,
            });
          }
        }

        await syncSessionFlag(tx, primaryId);
      }
    }

    // Touch primary Session.updatedAt whenever this decision did not already update
    // the primary session row so concurrent corrections.correctAttendance carrying
    // a stale expectedUpdatedAt rejects cleanly with CONFLICT instead of wiping
    // a freshly PENALIZED/WARNED/ESCALATED flag or its ServiceHourAdjustment.
    // Skip when dismissing a submission warning while another sibling still holds
    // credit, matching the withheld-credit contract (no primary session write).
    if (
      !touchedPrimarySession &&
      !(isSubmissionWarning && input.action === "DISMISS" && remainingBlockHold) &&
      typeof tx.session?.update === "function"
    ) {
      await tx.session.update({
        where: { id: primaryId },
        data: { updatedAt: await nextPrimaryUpdatedAt() },
      });
    }

    if (input.action === "PENALIZE") {
      await tx.serviceHourAdjustment.create({
        data: {
          id: `flag:${flag.id}`,
          tutorId: flag.tutorId,
          month: flag.session.month,
          schoolYear: flag.session.schoolYear,
          quarter: flag.session.quarter,
          type: "PUNISHMENT",
          amount: input.penaltyHours ?? 0.5,
          reason: `${isSubmissionWarning ? "Attendance warning review" : "Attendance discrepancy (crew check)"}${note ? ` — ${note}` : ""}.`,
        },
      });
    }

    if (
      (input.action !== "DISMISS" || isSubmissionWarning) &&
      flag.tutor.user?.id
    ) {
      const sourceLabel = isSubmissionWarning
        ? "an attendance submission warning"
        : "a crew check";
      const body =
        input.action === "DISMISS"
          ? remainingBlockHold
            ? "This attendance warning was approved, while service hours remain held by another warning on the combined block."
            : `Your flagged attendance entry was approved — ${restoredHours ?? 0} service hours were restored.`
          : input.action === "WARN"
            ? `An attendance entry was flagged after ${sourceLabel} — a warning was recorded.`
            : input.action === "PENALIZE"
              ? `An attendance entry was flagged after ${sourceLabel} — a service-hour penalty was applied.`
              : `An attendance entry was flagged after ${sourceLabel} and escalated for review.`;
      await notifyUsers(
        [flag.tutor.user.id],
        {
          title: "Attendance review",
          body,
          link: "/dashboard",
          ...notificationInAppEvent(
            input.action === "PENALIZE"
              ? "attendance_review_penalty"
              : input.action === "ESCALATE"
                ? "attendance_review_escalated"
                : "attendance_review_warning",
            undefined,
            {
              en: `Your ${flag.session.pairing.subject} session on ${flag.session.date.toISOString().slice(0, 10)}: ${input.action === "DISMISS" ? (remainingBlockHold ? "warning approved (service hours remain held by another warning on this combined block)" : `approved after review (${restoredHours ?? 0} service hours restored)`) : input.action === "WARN" ? "a warning was recorded" : input.action === "PENALIZE" ? `${input.penaltyHours ?? 0.5} service hours were deducted` : "flagged for further review"}.`,
              zh: `你 ${flag.session.date.toISOString().slice(0, 10)} 的 ${flag.session.pairing.subject} 辅导：${input.action === "DISMISS" ? (remainingBlockHold ? "该提示已通过审核（该合并时段仍有其他标记暂扣服务时数）" : `审核已通过（已恢复 ${restoredHours ?? 0} 服务时数）`) : input.action === "WARN" ? "已记录警告" : input.action === "PENALIZE" ? `已扣减 ${input.penaltyHours ?? 0.5} 服务时数` : "已提交进一步审核"}。`,
            },
          ),
        },
        tx,
      );
    }
    await recordAudit(
      {
        userId: actorSession.id,
        userName: actorSession.name,
        action: `${input.action} attendance flag for ${flag.tutor.englishName}`,
        entity: "SessionFlag",
        entityId: flag.id,
      },
      tx,
    );
    return { ok: true };
  });
}
