import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { standingFromCounts } from "~/lib/discipline";
import { notificationInAppEvent } from "~/lib/notification-details";
import { optOutCooldownMs } from "~/lib/program-timing";
import { lockUsernameNamespace } from "~/server/auth/username";
import { finalizeDueOptOuts } from "~/server/discipline/removal";
import { notifyAdmins } from "~/server/notifications/create";
import {
  activePairingRosterWhere,
  assertOperationalPairing,
  executionSourceIdsBatch,
  supersededPairingIds,
} from "~/server/participant-execution";
import { lockPolicy, requirePolicy } from "~/server/policy-acceptance";
import { getProgramTimingSettings } from "~/server/program/timing-settings";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
} from "~/server/transactions";
import { assertLiveActiveTutor } from "./profile";

export const requestTuteeRemovalInput = z.object({
  pairingId: z.string().cuid("Select a valid pairing."),
  tuteeId: z.string().cuid("Select a valid tutee."),
  reason: z.string().trim().max(1000).optional(),
});

export const recallTuteeRemovalInput = z.object({
  requestId: z.string().cuid("Select a valid request."),
});

/**
 * Disciplinary standing for each of the caller's active-term tutees — the 6-slot meter data
 * plus a reason-free card timeline (color / valid-or-pending / date). **Card reasons are
 * intentionally never returned to tutors** — only the count/standing is visible on their side.
 * Drives the meter in the attendance form and the punishment-history section.
 */
export async function myTuteeDiscipline(
  db: DomainDb,
  tutorId: string,
  canParticipate: boolean,
) {
  if (!canParticipate) return [];
  const callerTutor = await db.tutor.findUnique({
    where: { id: tutorId },
    select: { status: true },
  });
  if (callerTutor?.status !== "ACTIVE") return [];
  const superseded = await supersededPairingIds(db);
  const pairings = await db.pairing.findMany({
    where: {
      id: { notIn: superseded },
      tutorId,
      term: { active: true },
      ...activePairingRosterWhere(superseded),
    },
    select: {
      tutees: {
        where: { tutee: { status: { not: "INACTIVE" } } },
        select: {
          tuteeId: true,
          tutee: {
            select: {
              englishName: true,
              user: { select: { username: true } },
            },
          },
        },
      },
    },
  });
  // Current roster identity only; immutable session/audit name evidence stays raw.
  const names = new Map<string, { name: string; username: string | null }>();
  for (const p of pairings) {
    for (const x of p.tutees)
      names.set(x.tuteeId, {
        name: x.tutee.englishName,
        username: x.tutee.user?.username ?? null,
      });
  }
  const tuteeIds = [...names.keys()];
  if (tuteeIds.length === 0) return [];

  const cardSources = new Map<string, string>();
  const sourcesByTarget = await executionSourceIdsBatch(db, "TUTEE", tuteeIds);
  for (const tuteeId of tuteeIds) {
    for (const sourceId of sourcesByTarget.get(tuteeId) ?? [tuteeId]) {
      cardSources.set(sourceId, tuteeId);
    }
  }
  // VALID + PENDING cards remain on their original source, but follow current execution standing.
  const cards = await db.disciplinaryCard.findMany({
    where: {
      tuteeId: { in: [...cardSources.keys()] },
      reviewStatus: { in: ["VALID", "PENDING"] },
    },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      tuteeId: true,
      color: true,
      reviewStatus: true,
      createdAt: true,
      session: { select: { date: true } },
    },
  });

  const byTutee = new Map<string, typeof cards>();
  for (const c of cards) {
    const targetId = cardSources.get(c.tuteeId) ?? c.tuteeId;
    const list = byTutee.get(targetId) ?? [];
    list.push(c);
    byTutee.set(targetId, list);
  }

  return tuteeIds
    .map((id) => {
      const list = byTutee.get(id) ?? [];
      const counts = {
        validYellow: 0,
        validRed: 0,
        pendingYellow: 0,
        pendingRed: 0,
      };
      for (const c of list) {
        if (c.reviewStatus === "VALID") {
          if (c.color === "YELLOW") counts.validYellow++;
          else counts.validRed++;
        } else {
          if (c.color === "YELLOW") counts.pendingYellow++;
          else counts.pendingRed++;
        }
      }
      const standing = standingFromCounts(counts);
      return {
        tuteeId: id,
        englishName: names.get(id)?.name ?? "",
        username: names.get(id)?.username ?? null,
        validYellow: standing.validYellow,
        validRed: standing.validRed,
        pendingCount: counts.pendingYellow + counts.pendingRed,
        effectiveReds: standing.effectiveReds,
        removalPending: standing.removalPending,
        cards: list.map((c) => ({
          id: c.id,
          color: c.color,
          reviewStatus: c.reviewStatus,
          date: c.session?.date ?? c.createdAt,
        })),
      };
    })
    .sort(
      (a, b) =>
        b.effectiveReds - a.effectiveReds ||
        a.englishName.localeCompare(b.englishName),
    );
}

/** The caller's open (PENDING) opt-out requests, keyed for the pairings UI. */
export async function myTuteeRemovalRequests(db: DomainDb, tutorId: string) {
  // Lazily finalize any opt-out whose recall window elapsed (no scheduler).
  await finalizeDueOptOuts(db);
  return db.tuteeRemovalRequest.findMany({
    where: {
      requestedByTutorId: tutorId,
      kind: "VOLUNTARY",
      state: "PENDING",
    },
    select: {
      id: true,
      tuteeId: true,
      pairingId: true,
      reason: true,
      createdAt: true,
      eligibleAt: true,
    },
  });
}

/**
 * Relay a tutee's opt-out (they asked to leave). Scoped: the pairing must belong to the caller
 * and the tutee must be on it. Opens a PENDING request with a 7-day recall window (`eligibleAt`);
 * the tutee stays active until then. If not recalled (tutor) or cancelled (admin), it
 * auto-approves and the tutee is removed. Notifies admins. Idempotent per tutee+pairing.
 */
export function requestTuteeRemoval(
  db: DomainDb,
  userId: string,
  tutorId: string,
  input: z.infer<typeof requestTuteeRemovalInput>,
) {
  return inTransaction(db, async (tx) => {
    // Canonical lock order: period -> username-namespace -> User FOR SHARE
    // -> policy:tutor-policy -> tutee.
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR SHARE`;
    await assertLiveActiveTutor(tx, userId, tutorId);
    await lockPolicy(tx, "tutor-policy");
    await requirePolicy(tx, userId, "tutor-policy");
    await lockEntity(tx, `tutee:${input.tuteeId}`);
    const link = await tx.pairingTutee.findFirst({
      where: {
        tuteeId: input.tuteeId,
        pairingId: input.pairingId,
        pairing: { tutorId, term: { active: true } },
        tutee: { status: "ACTIVE" },
      },
      select: { tuteeId: true },
    });
    if (!link) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "That tutee isn't on one of your pairings.",
      });
    }
    await assertOperationalPairing(tx, input.pairingId);
    if (
      await tx.studentSurvey.findUnique({
        where: { tuteeId: input.tuteeId },
      })
    )
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "Tutees apply to leave the current period from their own account. Use schedule rejection for scheduling problems.",
      });
    const open = await tx.tuteeRemovalRequest.findFirst({
      where: { tuteeId: input.tuteeId, state: "PENDING" },
      select: { id: true },
    });
    if (open) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "A withdrawal request for this tutee is already pending.",
      });
    }
    const [tutee, tutor, timing] = await Promise.all([
      tx.tutee.findUnique({
        where: { id: input.tuteeId },
        select: { englishName: true },
      }),
      tx.tutor.findUnique({
        where: { id: tutorId },
        select: { englishName: true },
      }),
      getProgramTimingSettings(tx),
    ]);
    const cooldownDays = timing.optOutCooldownDays;
    const eligibleAt = new Date(Date.now() + optOutCooldownMs(cooldownDays));
    const req = await tx.tuteeRemovalRequest.create({
      data: {
        tuteeId: input.tuteeId,
        kind: "VOLUNTARY",
        pairingId: input.pairingId,
        requestedByTutorId: tutorId,
        reason: input.reason?.trim() ? input.reason.trim() : null,
        eligibleAt,
      },
      select: { id: true },
    });
    const cooldownDaysLabel = `${cooldownDays} ${cooldownDays === 1 ? "day" : "days"}`;
    await notifyAdmins(
      {
        ...notificationInAppEvent("tutee_optout_requested", undefined, {
          en: `${tutor?.englishName ?? "A tutor"} submitted a withdrawal request for ${tutee?.englishName ?? "a tutee"}. It will auto-approve after ${cooldownDaysLabel}.`,
          zh: `${tutor?.englishName ?? "辅导伙伴"}为${tutee?.englishName ?? "一位学习伙伴"}提交了退出申请，${cooldownDays} 天后将自动生效。`,
        }),
        title: "Tutee withdrawal",
        body: `${tutor?.englishName ?? "A tutor"} relayed a withdrawal request for ${tutee?.englishName ?? "a tutee"} (auto-approves in ${cooldownDaysLabel}).`,
        link: "/admin/tutee-requests",
      },
      undefined,
      tx,
    );
    return { ok: true, id: req.id, eligibleAt };
  });
}

/** Recall (cancel) the caller's own pending opt-out while it's still in the recall window. */
export function recallTuteeRemoval(
  db: DomainDb,
  userId: string,
  tutorId: string,
  input: z.infer<typeof recallTuteeRemovalInput>,
) {
  return inTransaction(db, async (tx) => {
    // Canonical lock order: period -> username-namespace -> User FOR SHARE -> tutee:*.
    // Matches requestTuteeRemoval, finalization, and recovery. The winner holds the
    // period and participant fences through its pending-state write.
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR SHARE`;
    await assertLiveActiveTutor(tx, userId, tutorId);
    const request = await tx.tuteeRemovalRequest.findFirst({
      where: {
        id: input.requestId,
        requestedByTutorId: tutorId,
        kind: "VOLUNTARY",
        state: "PENDING",
      },
      select: { tuteeId: true },
    });
    if (!request) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "No open request to recall.",
      });
    }
    await lockEntity(tx, `tutee:${request.tuteeId}`);
    const res = await tx.tuteeRemovalRequest.updateMany({
      where: {
        id: input.requestId,
        requestedByTutorId: tutorId,
        kind: "VOLUNTARY",
        state: "PENDING",
      },
      data: {
        state: "RECALLED",
        resolvedAt: new Date(),
        resolvedByName: "self",
      },
    });
    if (res.count === 0) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "No open request to recall.",
      });
    }
    return { ok: true };
  });
}
