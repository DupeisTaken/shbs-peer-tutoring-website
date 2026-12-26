import { lockEntity, type TransactionDb } from "~/server/transactions";
import { executionParticipantId } from "~/server/participant-execution";
import { participantOwnerIds } from "~/server/recovery/adapters/participant-owners";

export type PlannedUserRowLock = {
  userId: string;
  mode: "UPDATE" | "SHARE";
};

export type ParticipantUserLockPlan = {
  tuteeIds: string[];
  profileLockUserIds: string[];
  userRowLocks: PlannedUserRowLock[];
};

/**
 * Pure canonical lock planner for participant corrections that may invoke
 * `syncPunishmentRemoval(..., { prelockedProfiles: true })`.
 * Deduplicates and sorts tutee IDs, profile advisory-lock user IDs, and User
 * row locks (`FOR UPDATE` dominates `FOR SHARE` when the actor also owns a target).
 */
export function planParticipantUserLocks(params: {
  actorId: string;
  rawTuteeIds: readonly string[];
  executionTuteeIds?: readonly string[];
  ownerIds: readonly string[];
}): ParticipantUserLockPlan {
  const tuteeIds = [
    ...new Set([
      ...params.rawTuteeIds,
      ...(params.executionTuteeIds ?? []),
    ]),
  ].sort();
  const profileLockUserIds = [...new Set(params.ownerIds)].sort();
  const ownerSet = new Set(profileLockUserIds);
  const userRowLocks: PlannedUserRowLock[] = [
    ...new Set([params.actorId, ...profileLockUserIds]),
  ]
    .sort()
    .map((userId) => ({
      userId,
      mode: ownerSet.has(userId) ? "UPDATE" : "SHARE",
    }));
  return { tuteeIds, profileLockUserIds, userRowLocks };
}

/**
 * Resolve the canonical lock plan (raw + consolidated execution tutees, their owner
 * accounts, and sorted User row modes) without acquiring any locks. Shared with
 * recovery checkpoint pre-locking so CARD/ATTENDANCE restores lock the same set
 * before catalogue/planning locks.
 */
export async function resolveTuteeLockPlan(
  tx: TransactionDb,
  actorId: string,
  rawTuteeIds: readonly string[],
): Promise<ParticipantUserLockPlan> {
  const uniqueRaw = [...new Set(rawTuteeIds)].sort();
  const executionTuteeIds: string[] = [];
  if (
    uniqueRaw.length > 0 &&
    typeof tx.participantConsolidation?.findUnique === "function"
  ) {
    for (const rawId of uniqueRaw) {
      executionTuteeIds.push(
        await executionParticipantId(tx, "TUTEE", rawId),
      );
    }
  }
  const allTuteeIds = [...new Set([...uniqueRaw, ...executionTuteeIds])].sort();
  const ownerIds: string[] = [];
  if (
    allTuteeIds.length > 0 &&
    typeof tx.term?.findFirst === "function" &&
    typeof tx.studentProfileOwnership?.findUnique === "function"
  ) {
    for (const tuteeId of allTuteeIds) {
      ownerIds.push(...(await participantOwnerIds(tx, "TUTEE", tuteeId)));
    }
  }
  return planParticipantUserLocks({
    actorId,
    rawTuteeIds: uniqueRaw,
    executionTuteeIds,
    ownerIds,
  });
}

/**
 * Resolve consolidated execution tutees and their owner accounts, then acquire
 * canonical `account-profile:*` advisory locks and sorted `User` row locks
 * (`FOR UPDATE` for target owners, `FOR SHARE` for a distinct actor).
 */
export async function resolveAndLockTuteeProfiles(
  tx: TransactionDb,
  actorId: string,
  rawTuteeIds: readonly string[],
): Promise<ParticipantUserLockPlan> {
  const plan = await resolveTuteeLockPlan(tx, actorId, rawTuteeIds);
  for (const ownerId of plan.profileLockUserIds) {
    await lockEntity(tx, `account-profile:${ownerId}`);
  }
  for (const row of plan.userRowLocks) {
    if (row.mode === "UPDATE") {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${row.userId} FOR UPDATE`;
    } else {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${row.userId} FOR SHARE`;
    }
  }
  return plan;
}
