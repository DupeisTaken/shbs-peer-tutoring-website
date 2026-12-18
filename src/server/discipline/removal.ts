import { notificationInAppEvent } from "~/lib/notification-details";
import { TRPCError } from "@trpc/server";
import { recordDomainAudit } from "~/server/audit/evidence";
import { auditActorScope } from "~/server/db-scope";
import { REDS_FOR_REMOVAL, standingFromCounts } from "~/lib/discipline";
import { getActivePeriodOrNull } from "~/server/period";
import {
  managementNotificationRecipients,
  notifyAdmins,
  notifyUsers,
} from "~/server/notifications/core";
import { withRecoveryDeliverySource } from "~/server/recovery/delivery-effects";
import { preserveHistoricalAcademics } from "~/server/historical-academic-snapshot";
import { isImportedProgramRecord } from "~/server/imported-records";
import {
  executionParticipantId,
  executionSourceIds,
  releaseDisbandedPairingReservations,
  supersededPairingIds,
} from "~/server/participant-execution";
import { pairingGroupEligibility } from "~/lib/pairing-group-eligibility";
import { pairingEntries } from "~/lib/pairing-groups";
import { requireParticipantSourceParticipation } from "~/server/participant-source-restrictions";
import { assertTutorScheduleAvailable } from "~/server/tutor-scheduling";
import {
  assertPlannedRoomAvailable,
  lockPlannedRoomSchedule,
} from "~/server/room-bookings";
import {
  assertSessionPlanningWeeklyAvailable,
  invalidateSessionPlansForPairings,
  lockSessionPlanning,
} from "~/server/session-planning";
import { notificationTuteeRecipients } from "~/server/session-planning/notification-recipients";
import {
  canReinstatePunishmentRemoval,
  punishmentRemovalSnapshot,
} from "./punishment-restoration";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { participantOwnerIds } from "~/server/recovery/adapters/participant";

export const TUTEE_OPT_OUT_COOLDOWN_DAYS = 7;

export type CombinedGroupRestorationMember = {
  id: string;
  groupId: string | null;
  tutorId?: string;
  termId?: string;
  subject: string;
  scheduleConfirmed: boolean;
  dayOfWeek: number;
  startMin: number;
  endMin: number;
  roomId?: string | null;
  timeSlotId?: string | null;
  group?: { primaryPairingId: string } | null;
  tutees: readonly { tuteeId: string }[];
};

/**
 * Validate atomic restoration of a combined `PairingGroup` against all live
 * members of that group. Returns true iff every requested live member passed
 * individual eligibility AND adding `tuteeId` back to `eligibleCandidateIds`
 * leaves the entire combined group eligible and free of `needsRepair`.
 */
export function isCombinedGroupRestorationEligible(params: {
  tuteeId: string;
  requestedPairingIds: ReadonlySet<string>;
  eligibleCandidateIds: ReadonlySet<string>;
  liveMembers: readonly CombinedGroupRestorationMember[];
}): boolean {
  const { tuteeId, requestedPairingIds, eligibleCandidateIds, liveMembers } =
    params;
  if (
    eligibleCandidateIds.size === 0 ||
    liveMembers.length < 2 ||
    liveMembers.length > 6
  ) {
    return false;
  }
  const first = liveMembers[0]!;
  if (!first.groupId) return false;
  const liveIds = new Set<string>();
  for (const member of liveMembers) {
    if (member.groupId !== first.groupId) return false;
    if (first.tutorId !== undefined && member.tutorId !== first.tutorId)
      return false;
    if (first.termId !== undefined && member.termId !== first.termId)
      return false;
    liveIds.add(member.id);
    if (requestedPairingIds.has(member.id) && !eligibleCandidateIds.has(member.id))
      return false;
  }
  for (const id of eligibleCandidateIds) {
    if (!liveIds.has(id)) return false;
  }
  const simulated = liveMembers.map((member) => {
    if (!eligibleCandidateIds.has(member.id)) return member;
    if (member.tutees.some((row) => row.tuteeId === tuteeId)) return member;
    return {
      ...member,
      tutees: [...member.tutees, { tuteeId }],
    };
  });
  if (!pairingGroupEligibility(simulated).eligible) return false;
  const entries = pairingEntries(simulated);
  return (
    entries.length === 1 &&
    entries[0]!.groupId === first.groupId &&
    entries[0]!.groupStatus !== "needsRepair"
  );
}

/** Keep original assignments/custom subjects, but never reenroll into a current
 * independent restriction or collision. Validate every candidate before writing,
 * and restore or skip each combined `PairingGroup` atomically. */
export async function restorationPairings(
  tx: TransactionDb,
  tuteeId: string,
  pairingIds: string[],
) {
  await lockPlannedRoomSchedule(tx);
  await lockSessionPlanning(tx);
  const superseded = await supersededPairingIds(tx);
  const pairings = await tx.pairing.findMany({
    where: {
      AND: [{ id: { notIn: superseded } }],
      id: { in: pairingIds },
      term: { active: true },
      tutor: { status: "ACTIVE" },
    },
    include: { tutor: { include: { user: true } } },
    orderBy: { id: "asc" },
  });
  const existing = await tx.pairing.findMany({
    where: {
      id: { notIn: superseded },
      term: { active: true },
      tutees: { some: { tuteeId } },
    },
  });
  const groupIds = [
    ...new Set(
      pairings
        .map((pairing) => pairing.groupId)
        .filter((groupId): groupId is string => Boolean(groupId)),
    ),
  ].sort();
  const liveGroupMembers = groupIds.length
    ? await tx.pairing.findMany({
        where: {
          AND: [{ id: { notIn: superseded } }],
          groupId: { in: groupIds },
          term: { active: true },
        },
        select: {
          id: true,
          groupId: true,
          tutorId: true,
          termId: true,
          subject: true,
          scheduleConfirmed: true,
          dayOfWeek: true,
          startMin: true,
          endMin: true,
          roomId: true,
          timeSlotId: true,
          group: { select: { primaryPairingId: true } },
          tutees: {
            where: {
              OR: [{ tutee: { status: { not: "INACTIVE" } } }, { tuteeId }],
            },
            select: { tuteeId: true },
          },
        },
        orderBy: { id: "asc" },
      })
    : [];
  const liveMembersByGroupId = new Map<
    string,
    CombinedGroupRestorationMember[]
  >();
  for (const member of liveGroupMembers) {
    if (!member.groupId) continue;
    const list = liveMembersByGroupId.get(member.groupId);
    if (list) list.push(member);
    else liveMembersByGroupId.set(member.groupId, [member]);
  }

  type PairingCandidate = (typeof pairings)[number];
  const units: { groupId: string | null; members: PairingCandidate[] }[] = [];
  const groupUnitById = new Map<
    string,
    { groupId: string | null; members: PairingCandidate[] }
  >();
  for (const pairing of pairings) {
    if (!pairing.groupId) {
      units.push({ groupId: null, members: [pairing] });
      continue;
    }
    const existingUnit = groupUnitById.get(pairing.groupId);
    if (existingUnit) {
      existingUnit.members.push(pairing);
    } else {
      const unit = { groupId: pairing.groupId, members: [pairing] };
      groupUnitById.set(pairing.groupId, unit);
      units.push(unit);
    }
  }

  const requestedPairingIds = new Set(pairingIds);
  const accepted: PairingCandidate[] = [];

  const canRestorePairing = async (
    pairing: PairingCandidate,
  ): Promise<boolean> => {
    if (
      pairing.tutor.user &&
      (pairing.tutor.user.tutorAccessRevoked ||
        pairing.tutor.user.mergedIntoId ||
        pairing.tutor.user.role === "VIEWER")
    )
      return false;
    try {
      await requireParticipantSourceParticipation(tx, "TUTOR", pairing.tutorId);
      if (pairing.scheduleConfirmed) {
        const groupMembers = pairing.groupId
          ? (liveMembersByGroupId.get(pairing.groupId) ?? []).filter(
              (other) =>
                other.tutorId === pairing.tutorId &&
                other.termId === pairing.termId &&
                other.dayOfWeek === pairing.dayOfWeek &&
                other.startMin === pairing.startMin &&
                other.endMin === pairing.endMin &&
                other.roomId === pairing.roomId,
            )
          : [];
        const sameBlock = (
          other: PairingCandidate | (typeof existing)[number],
        ) =>
          pairing.groupId &&
          other.groupId === pairing.groupId &&
          other.tutorId === pairing.tutorId &&
          other.termId === pairing.termId &&
          other.dayOfWeek === pairing.dayOfWeek &&
          other.startMin === pairing.startMin &&
          other.endMin === pairing.endMin &&
          other.roomId === pairing.roomId;
        if (
          [...existing, ...accepted].some(
            (other) =>
              other.id !== pairing.id &&
              other.scheduleConfirmed &&
              other.dayOfWeek === pairing.dayOfWeek &&
              other.startMin < pairing.endMin &&
              other.endMin > pairing.startMin &&
              !sameBlock(other),
          )
        )
          return false;
        const excludePairingIds = [
          ...new Set([pairing.id, ...groupMembers.map((row) => row.id)]),
        ];
        await assertTutorScheduleAvailable(tx, {
          ...pairing,
          excludePairingIds,
          tuteeIds: [tuteeId],
        });
        await assertPlannedRoomAvailable(tx, {
          ...pairing,
          excludePairingId: pairing.id,
          excludePairingIds,
        });
        await assertSessionPlanningWeeklyAvailable(tx, {
          ...pairing,
          excludePairingIds,
          tuteeIds: [tuteeId],
        });
      }
      return true;
    } catch (error) {
      if (
        !(error instanceof TRPCError) ||
        ![
          "FORBIDDEN",
          "PRECONDITION_FAILED",
          "BAD_REQUEST",
          "CONFLICT",
        ].includes(error.code)
      )
        throw error;
      return false;
    }
  };

  for (const unit of units) {
    if (!unit.groupId) {
      const pairing = unit.members[0]!;
      if (await canRestorePairing(pairing)) accepted.push(pairing);
      continue;
    }
    const liveMembers = liveMembersByGroupId.get(unit.groupId) ?? [];
    const candidateIds = new Set(unit.members.map((member) => member.id));
    if (
      !isCombinedGroupRestorationEligible({
        tuteeId,
        requestedPairingIds,
        eligibleCandidateIds: candidateIds,
        liveMembers,
      })
    ) {
      continue;
    }
    let allEligible = true;
    for (const pairing of unit.members) {
      if (!(await canRestorePairing(pairing))) {
        allEligible = false;
        break;
      }
    }
    if (!allEligible) continue;
    accepted.push(...unit.members);
  }
  return accepted;
}

/** Preserve current membership before removing it; historical pairings remain evidence. */
export async function finalizeRemoval(
  tx: TransactionDb,
  tuteeId: string,
  requestId: string,
  options?: { kind?: "PUNISHMENT" | "VOLUNTARY" },
): Promise<boolean> {
  const period = await getActivePeriodOrNull(tx);
  const tutee = await tx.tutee.findUniqueOrThrow({ where: { id: tuteeId } });
  const requestKind =
    options?.kind ??
    (typeof tx.tuteeRemovalRequest?.findUnique === "function"
      ? (
          await tx.tuteeRemovalRequest.findUnique({
            where: { id: requestId },
            select: { kind: true },
          })
        )?.kind
      : undefined);
  const links = await tx.pairingTutee.findMany({
    where: {
      tuteeId,
      pairing: {
        id: { notIn: await supersededPairingIds(tx) },
        term: { active: true },
      },
    },
    include: {
      pairing: {
        include: {
          tutor: {
            select: {
              user: {
                select: {
                  id: true,
                  suspendedAt: true,
                  mergedIntoId: true,
                  recoveryVoidedAt: true,
                  tutorAccessRevoked: true,
                },
              },
            },
          },
        },
      },
    },
  });
  const now = new Date();
  // Claim the PENDING request conditionally before mutating participation so a
  // recalled or admin-cancelled removal can never be overwritten.
  const claimed = await tx.tuteeRemovalRequest.updateMany({
    where: { id: requestId, tuteeId, state: "PENDING" },
    data: {
      state: "APPROVED",
      resolvedAt: now,
      resolvedByName: "auto",
      removedPeriodKey: period
        ? `${period.schoolYear} ${period.quarter}`
        : null,
      pairingSnapshot: {
        pairingIds: links.map((l) => l.pairingId),
        status: tutee.status,
      },
    },
  });
  if (claimed.count !== 1) return false;
  await tx.tutee.update({
    where: { id: tuteeId },
    data: { status: "INACTIVE", updatedAt: now },
  });
  const removedPairingIds = links.map((l) => l.pairingId);
  await tx.pairingTutee.deleteMany({
    where: { tuteeId, pairingId: { in: removedPairingIds } },
  });
  await releaseDisbandedPairingReservations(tx, removedPairingIds);
  if (removedPairingIds.length > 0) {
    await invalidateSessionPlansForPairings(tx, removedPairingIds, now, {
      prelockedUsers: true,
      ...(requestKind === "PUNISHMENT"
        ? { preserveExcuseCardsForTuteeIds: [tuteeId] }
        : {}),
    });
  }
  const recipients = new Map<string, string>();
  for (const link of links) {
    const user = link.pairing.tutor.user;
    if (
      user &&
      !user.suspendedAt &&
      !user.mergedIntoId &&
      !user.recoveryVoidedAt &&
      !user.tutorAccessRevoked
    ) {
      recipients.set(user.id, "/dashboard");
    }
  }
  // One account gets one notice even across several pairings or both roles.
  // Only the existing eligible management audience receives the management link.
  for (const manager of await managementNotificationRecipients(
    tx,
    "tutee_removed",
  ))
    recipients.set(manager.id, "/admin/tutee-requests");
  if (recipients.size)
    await withRecoveryDeliverySource(
      tx,
      { entity: "TuteeRemovalRequest", recordId: requestId },
      () =>
        tx.notification.createMany({
          data: [...recipients].map(([userId, link]) => ({
            userId,
            link,
            ...notificationInAppEvent("tutee_removed", undefined, {
              en: `Tutee ${tutee.englishName} was removed from the current roster.`,
              zh: `学习伙伴 ${tutee.englishName} 已从本期名单移除。`,
            }),
            title: "Tutee removed",
            body: `${tutee.englishName} was removed from the current roster.`,
          })),
        }),
    );
  await recordDomainAudit(tx, {
    operation: "system.finalizeTuteeRemoval",
    entity: "TuteeRemovalRequest",
    entityId: requestId,
    action: "Applied automatic tutee removal",
    system: true,
    before: { id: requestId, tuteeId, state: "PENDING", status: tutee.status },
    after: {
      id: requestId,
      tuteeId,
      state: "APPROVED",
      status: "INACTIVE",
      resolvedAt: now,
    },
    effects: {
      removedPairingIds: links.map((link) => link.pairingId),
      removedPeriodKey: period
        ? `${period.schoolYear} ${period.quarter}`
        : null,
    },
  });
  return true;
}

/** Cards, removal, membership and notifications share one transaction. A reversal restores
 * only this removal's effects, never a subsequent manual status decision. */
export async function syncPunishmentRemoval(
  db: DomainDb,
  tuteeId: string,
  options?: { prelockedProfiles?: boolean },
): Promise<{ removed: boolean }> {
  return inTransaction(db, async (tx) => {
    // Serialize preflight even for a no-op: two concurrent card writers must
    // not both observe a below-threshold snapshot before either commits.
    await lockEntity(tx, "program:period");
    tuteeId = await executionParticipantId(tx, "TUTEE", tuteeId);
    // Most reconciliations are reads. Avoid manufacturing a checkpoint for a
    // no-op; the mutation path below still locks and recomputes every condition.
    const candidate = await tx.tutee.findUniqueOrThrow({
      where: { id: tuteeId },
      select: { id: true, status: true },
    });
    const valid = await tx.disciplinaryCard.groupBy({
      by: ["color"],
      where: {
        tuteeId: { in: await executionSourceIds(tx, "TUTEE", tuteeId) },
        reviewStatus: "VALID",
      },
      _count: { _all: true },
    });
    const candidateStanding = standingFromCounts({
      validYellow:
        valid.find((row) => row.color === "YELLOW")?._count._all ?? 0,
      validRed: valid.find((row) => row.color === "RED")?._count._all ?? 0,
      pendingYellow: 0,
      pendingRed: 0,
    });
    if (candidateStanding.removalPending) {
      if (candidate.status !== "ACTIVE") return { removed: false };
    } else {
      const removal = await tx.tuteeRemovalRequest.findFirst({
        where: { tuteeId, kind: "PUNISHMENT", state: "APPROVED" },
        orderBy: { resolvedAt: "desc" },
      });
      // A preserved historical decision is evidence, not authority to recreate
      // participation when a later native card correction runs.
      if (
        removal &&
        (await isImportedProgramRecord(tx, "TuteeRemovalRequest", removal.id))
      )
        return { removed: false };
      if (!(await canReinstatePunishmentRemoval(tx, candidate, removal)))
        return { removed: false };
    }
    const { withAutomaticRecoveryCheckpoint } =
      await import("~/server/recovery/checkpoint");
    const actor = auditActorScope.getStore();
    return withAutomaticRecoveryCheckpoint(
      tx,
      { adapter: "PARTICIPANT_TUTEE", sourceId: tuteeId },
      actor ? { id: actor.id, name: actor.name } : null,
      async () => {
        await lockSessionPlanning(tx);
        await lockEntity(tx, `tutee:${tuteeId}`);
        await tx.$queryRaw`SELECT id FROM "Tutee" WHERE id=${tuteeId} FOR UPDATE`;
        const tutee = await tx.tutee.findUniqueOrThrow({
          where: { id: tuteeId },
        });
        const cards = await tx.disciplinaryCard.groupBy({
          by: ["color"],
          where: {
            tuteeId: { in: await executionSourceIds(tx, "TUTEE", tuteeId) },
            reviewStatus: "VALID",
          },
          _count: { _all: true },
        });
        const standing = standingFromCounts({
          validYellow:
            cards.find((c) => c.color === "YELLOW")?._count._all ?? 0,
          validRed: cards.find((c) => c.color === "RED")?._count._all ?? 0,
          pendingYellow: 0,
          pendingRed: 0,
        });
        if (!standing.removalPending) {
          const removal = await tx.tuteeRemovalRequest.findFirst({
            where: { tuteeId, kind: "PUNISHMENT", state: "APPROVED" },
            orderBy: { resolvedAt: "desc" },
          });
          if (
            removal &&
            (await isImportedProgramRecord(
              tx,
              "TuteeRemovalRequest",
              removal.id,
            ))
          )
            return { removed: false };
          const snapshot = punishmentRemovalSnapshot.safeParse(
            removal?.pairingSnapshot,
          );
          if (
            removal &&
            snapshot.success &&
            (await canReinstatePunishmentRemoval(tx, tutee, removal))
          ) {
            // Card corrections that restore roster membership are reversals of applied
            // removal, so their initiating correction must already have Admin/Head authority.
            if (
              !["ADMIN", "HEAD"].includes(
                auditActorScope.getStore()?.role ?? "",
              )
            )
              throw new TRPCError({
                code: "FORBIDDEN",
                message:
                  "Admin or Head approval is required to restore removed participation.",
              });
            const pairings = await restorationPairings(
              tx,
              tuteeId,
              snapshot.data.pairingIds,
            );
            await preserveHistoricalAcademics(tx, "TUTEE", tuteeId);
            if (pairings.length) {
              await tx.pairingTutee.createMany({
                data: pairings.map((p) => ({ pairingId: p.id, tuteeId })),
                skipDuplicates: true,
              });
            }
            await tx.tutee.update({
              where: { id: tuteeId },
              data: {
                status: pairings.length ? snapshot.data.status : "PENDING",
              },
            });
            await tx.tuteeRemovalRequest.update({
              where: { id: removal.id },
              data: { state: "REINSTATED", resolvedByName: "Card correction" },
            });
            const original = await tx.auditLog.findFirst({
              where: {
                entity: "TuteeRemovalRequest",
                entityId: removal.id,
                operation: "system.finalizeTuteeRemoval",
              },
              orderBy: { createdAt: "asc" },
              select: { id: true },
            });
            await recordDomainAudit(tx, {
              operation: "system.reconcilePunishmentRemoval",
              entity: "TuteeRemovalRequest",
              entityId: removal.id,
              action:
                "Restored participation after Head-authorized card correction",
              system: true,
              before: {
                id: removal.id,
                tuteeId,
                state: "APPROVED",
                status: tutee.status,
              },
              after: {
                id: removal.id,
                tuteeId,
                state: "REINSTATED",
                status: pairings.length ? snapshot.data.status : "PENDING",
              },
              originalActionId: original?.id,
              effects: {
                originalRecordId: removal.id,
                restoredPairingIds: pairings.map((pairing) => pairing.id),
                ...(original
                  ? {}
                  : {
                      originalAuditAvailability: "Unavailable legacy evidence",
                    }),
              },
            });
          }
          return { removed: false };
        }
        if (tutee.status !== "ACTIVE") return { removed: false };
        const request = await tx.tuteeRemovalRequest.create({
          data: {
            tuteeId,
            kind: "PUNISHMENT",
            reason: `Reached the removal threshold (${standing.effectiveReds} red cards).`,
          },
        });
        await finalizeRemoval(tx, tuteeId, request.id, { kind: "PUNISHMENT" });
        return { removed: true };
      },
      options,
    );
  });
}

async function finalizeSingleDueOptOut(
  tx: TransactionDb,
  request: { id: string; tuteeId: string },
  options?: { prelockedProfiles?: boolean },
): Promise<boolean> {
  const pending = await tx.tuteeRemovalRequest.findUnique({
    where: { id: request.id },
    select: { state: true },
  });
  if (pending?.state !== "PENDING") return false;
  const { withAutomaticRecoveryCheckpoint } =
    await import("~/server/recovery/checkpoint");
  let finalized = false;
  await withAutomaticRecoveryCheckpoint(
    tx,
    { adapter: "PARTICIPANT_TUTEE", sourceId: request.tuteeId },
    null,
    async () => {
      await lockSessionPlanning(tx);
      await lockEntity(tx, `tutee:${request.tuteeId}`);
      const current = await tx.tuteeRemovalRequest.findUnique({
        where: { id: request.id },
      });
      if (current?.state !== "PENDING") return;
      const participation =
        current.pairingId && current.requestedByTutorId
          ? await tx.pairingTutee.findFirst({
              where: {
                pairingId: current.pairingId,
                tuteeId: current.tuteeId,
                pairing: {
                  tutorId: current.requestedByTutorId,
                  term: { active: true },
                },
                tutee: { status: "ACTIVE" },
              },
              select: { tuteeId: true },
            })
          : null;
      if (!participation) {
        const cancelled = await tx.tuteeRemovalRequest.updateMany({
          where: {
            id: current.id,
            tuteeId: request.tuteeId,
            state: "PENDING",
          },
          data: {
            state: "DENIED",
            resolvedAt: new Date(),
            resolvedByName: "Participation changed; stale withdrawal cancelled",
          },
        });
        if (cancelled.count !== 1) return;
        await recordDomainAudit(tx, {
          operation: "system.cancelStaleOptOut",
          entity: "TuteeRemovalRequest",
          entityId: current.id,
          action: "Cancelled stale voluntary removal",
          system: true,
          before: current,
          after: { id: current.id, state: "DENIED" },
          reason: "Participation changed before withdrawal became due",
          outcome: "CANCELLED_STALE",
          effects: { rosterChanged: false },
        });
        return;
      }
      if (
        await finalizeRemoval(tx, request.tuteeId, request.id, {
          kind: current.kind,
        })
      ) {
        finalized = true;
      }
    },
    options,
  );
  return finalized;
}

/** Due voluntary removals are idempotent, even when several readers trigger processing.
 * Each due opt-out runs in its own bounded transaction (when given a root client) so
 * iteration 2+ never re-enters account-profile/User locks after course-catalogue/tutee:*. */
export async function finalizeDueOptOuts(db: DomainDb): Promise<number> {
  if ("$transaction" in db) {
    const due = await inTransaction(db, (tx) =>
      tx.tuteeRemovalRequest.findMany({
        where: {
          kind: "VOLUNTARY",
          state: "PENDING",
          eligibleAt: { lte: new Date() },
        },
        select: { id: true, tuteeId: true },
        orderBy: [{ tuteeId: "asc" }, { id: "asc" }],
      }),
    );
    let count = 0;
    for (const request of due) {
      const finalized = await inTransaction(db, async (tx) => {
        // A relay from an earlier period must never remove newly enrolled participation.
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        return finalizeSingleDueOptOut(tx, request);
      });
      if (finalized) count++;
    }
    return count;
  }
  return inTransaction(db, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    const due = await tx.tuteeRemovalRequest.findMany({
      where: {
        kind: "VOLUNTARY",
        state: "PENDING",
        eligibleAt: { lte: new Date() },
      },
      orderBy: [{ tuteeId: "asc" }, { id: "asc" }],
    });
    const ownerIds = new Set<string>();
    if (typeof tx.tutee?.findUnique === "function") {
      for (const request of due) {
        for (const ownerId of await participantOwnerIds(
          tx,
          "TUTEE",
          request.tuteeId,
        )) {
          ownerIds.add(ownerId);
        }
      }
    }
    const sortedOwnerIds = [...ownerIds].sort();
    for (const ownerId of sortedOwnerIds) {
      await lockEntity(tx, `account-profile:${ownerId}`);
    }
    for (const ownerId of sortedOwnerIds) {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ownerId} FOR UPDATE`;
    }
    let count = 0;
    for (const request of due) {
      if (
        await finalizeSingleDueOptOut(tx, request, { prelockedProfiles: true })
      )
        count++;
    }
    return count;
  });
}

/**
 * Lock-free notification and audit hook for non-Admin/Head excuse-card revocations
 * (e.g., tutor marking `TUTOR_ABSENT` or `PRESENT`, tutee cancelling an excuse, or
 * session-planning cancellations/reschedules). When invalidating an automatic excuse
 * red card drops an `INACTIVE` punishment-removed tutee below `REDS_FOR_REMOVAL` and
 * their removal is eligible for reinstatement, alert management (`/admin/tutee-requests`)
 * and the tutee (`/student?view=support`) instead of silently stranding the tutee or
 * bypassing Admin/Head reinstatement authority.
 */
export async function notifyPunishmentRemovalReinstatementReview(
  tx: TransactionDb,
  params: {
    tuteeId: string;
    reason: string;
  },
): Promise<boolean> {
  if (
    typeof tx.tutee?.findUnique !== "function" ||
    typeof tx.tuteeRemovalRequest?.findFirst !== "function" ||
    typeof tx.disciplinaryCard?.groupBy !== "function"
  ) {
    return false;
  }

  const canonicalTuteeId = await executionParticipantId(
    tx,
    "TUTEE",
    params.tuteeId,
  );
  const tutee = await tx.tutee.findUnique({
    where: { id: canonicalTuteeId },
    select: { id: true, status: true, englishName: true },
  });
  if (tutee?.status !== "INACTIVE") {
    return false;
  }

  const removal = await tx.tuteeRemovalRequest.findFirst({
    where: { tuteeId: canonicalTuteeId, kind: "PUNISHMENT", state: "APPROVED" },
    orderBy: { resolvedAt: "desc" },
  });
  if (!removal) {
    return false;
  }
  if (
    typeof tx.importedRecordProvenance?.findFirst === "function" &&
    (await isImportedProgramRecord(tx, "TuteeRemovalRequest", removal.id))
  ) {
    return false;
  }

  const sourceIds = await executionSourceIds(tx, "TUTEE", canonicalTuteeId);
  const valid = await tx.disciplinaryCard.groupBy({
    by: ["color"],
    where: {
      tuteeId: { in: sourceIds },
      reviewStatus: "VALID",
    },
    _count: { _all: true },
  });
  const standing = standingFromCounts({
    validYellow: valid.find((row) => row.color === "YELLOW")?._count._all ?? 0,
    validRed: valid.find((row) => row.color === "RED")?._count._all ?? 0,
    pendingYellow: 0,
    pendingRed: 0,
  });
  if (standing.removalPending) {
    return false;
  }

  if (!(await canReinstatePunishmentRemoval(tx, tutee, removal))) {
    return false;
  }

  const reasonDetail = params.reason.trim() || "Excuse red card invalidated.";
  if (
    typeof tx.user?.findMany === "function" &&
    typeof tx.notification?.createMany === "function"
  ) {
    await notifyAdmins(
      {
        ...notificationInAppEvent("tutee_removed", undefined, {
          en: `${tutee.englishName}'s automatic excuse red card was invalidated (${reasonDetail}). Valid red cards dropped to ${standing.effectiveReds}/${REDS_FOR_REMOVAL}, while the tutee remains inactive from automatic removal. Review reinstatement on Tutee Requests.`,
          zh: `学习伙伴 ${tutee.englishName} 的自动请假红牌已作废（${reasonDetail}）。当前有效红牌数降至 ${standing.effectiveReds}/${REDS_FOR_REMOVAL}，但该学习伙伴仍处于自动移除后的停用状态，请前往学习伙伴申请页面审核是否恢复参与资格。`,
        }),
        title: "Tutee removal reinstatement review needed",
        body: `${tutee.englishName} dropped to ${standing.effectiveReds}/${REDS_FOR_REMOVAL} valid red cards after an excuse red card was invalidated (${reasonDetail}).`,
        link: "/admin/tutee-requests",
      },
      undefined,
      tx,
    );

    if (typeof tx.studentProfileOwnership?.findMany === "function") {
      const recipients = await notificationTuteeRecipients(tx, [
        ...new Set([params.tuteeId, canonicalTuteeId]),
      ]);
      const recipientUserIds = [
        ...new Set(
          recipients
            .filter(
              (recipient) =>
                !recipient.user.suspendedAt &&
                !recipient.user.mergedIntoId &&
                !recipient.user.recoveryVoidedAt,
            )
            .map((recipient) => recipient.user.id),
        ),
      ];
      if (recipientUserIds.length > 0) {
        await notifyUsers(
          recipientUserIds,
          {
            ...notificationInAppEvent("tutee_excuse_red_card", undefined, {
              en: `Your automatic excuse red card was invalidated (${reasonDetail}), reducing your valid red cards to ${standing.effectiveReds}/${REDS_FOR_REMOVAL}. Management has been notified to review reinstating your tutoring participation.`,
              zh: `你的自动请假红牌已作废（${reasonDetail}），当前有效红牌数已降至 ${standing.effectiveReds}/${REDS_FOR_REMOVAL}。系统已通知管理人员审核恢复你的辅导参与资格。`,
            }),
            title: "Automatic red card invalidated — reinstatement under review",
            body: `Your automatic excuse red card was invalidated (${standing.effectiveReds}/${REDS_FOR_REMOVAL} valid red cards). Management was notified to review reinstatement.`,
            link: "/student?view=support",
          },
          tx,
        );
      }
    }
  }

  if (typeof tx.auditLog?.create === "function") {
    await recordDomainAudit(tx, {
      operation: "system.flagRemovalReinstatementReview",
      entity: "TuteeRemovalRequest",
      entityId: removal.id,
      action:
        "Flagged punishment removal for reinstatement review after excuse red card invalidation",
      system: true,
      reason: reasonDetail,
      before: {
        id: removal.id,
        tuteeId: canonicalTuteeId,
        state: removal.state,
        status: tutee.status,
      },
      after: {
        id: removal.id,
        tuteeId: canonicalTuteeId,
        state: removal.state,
        status: tutee.status,
      },
      effects: {
        tuteeId: canonicalTuteeId,
        effectiveReds: standing.effectiveReds,
        redsForRemoval: REDS_FOR_REMOVAL,
        reinstatementReviewRequested: true,
      },
    });
  }

  return true;
}
