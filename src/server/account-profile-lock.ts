import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { lockEntity, type TransactionDb } from "~/server/transactions";

/** Account writes share one order: username namespace, account lock, User row,
 * then linked roster rows. The namespace belongs here because callers may retain
 * this lock across nested name/handle writes; acquiring it later creates a cycle
 * with reviewed policies that fence every live identity before refreshing labels. */
export async function lockAccountProfile(tx: TransactionDb, userId: string) {
  await lockUsernameNamespace(tx);
  await lockEntity(tx, `account-profile:${userId}`);
  // Email/credential writers already lock User through UPDATE. Take the same row first,
  // so a profile edit never holds Tutor while waiting behind an email change on User.
  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
}

export interface AccountProfileLockPlan {
  /** Sorted unique user IDs whose `account-profile:<id>` advisory lock is taken. */
  profileLockIds: string[];
  /** Sorted unique User row locks with `FOR UPDATE` winning over `FOR SHARE` on overlap. */
  userRowLocks: Array<{ id: string; mode: "UPDATE" | "SHARE" }>;
}

/**
 * Pure canonical lock planner for account-profile and User row locks:
 * 1. `account-profile:<id>` advisory locks for every target in sorted ascending ID order.
 * 2. `User` row locks in sorted ascending ID order across targets and distinct actors,
 *    using `FOR UPDATE` for targets and `FOR SHARE` for distinct actors (preventing
 *    `FOR SHARE -> FOR UPDATE` self-upgrades when an actor edits their own account).
 */
export function planAccountProfileLocks(
  updateUserIds: readonly string[],
  shareUserIds: readonly string[] = [],
): AccountProfileLockPlan {
  const updateSet = new Set(updateUserIds.filter((id) => id.length > 0));
  const profileLockIds = [...updateSet].sort();
  const allUserIds = [
    ...new Set([...profileLockIds, ...shareUserIds.filter((id) => id.length > 0)]),
  ].sort();
  return {
    profileLockIds,
    userRowLocks: allUserIds.map((id) => ({
      id,
      mode: updateSet.has(id) ? "UPDATE" : "SHARE",
    })),
  };
}

/** Execute a precomputed account-profile lock plan in canonical two-phase order
 * (sorted `account-profile:*` advisory locks -> sorted `User` row locks) without
 * re-acquiring `lockUsernameNamespace`. Callers MUST already hold the namespace
 * fence (and any preceding setting/leadership barriers) before calling this. */
export async function applyAccountProfileLockPlan(
  tx: TransactionDb,
  plan: AccountProfileLockPlan,
): Promise<void> {
  for (const userId of plan.profileLockIds) {
    await lockEntity(tx, `account-profile:${userId}`);
  }
  for (const row of plan.userRowLocks) {
    if (row.mode === "UPDATE") {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${row.id} FOR UPDATE`;
    } else {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${row.id} FOR SHARE`;
    }
  }
}

/** Lock multiple accounts plus optional distinct actor rows in canonical two-phase order:
 * username-namespace -> sorted account-profile:* advisory locks -> sorted User row locks
 * (FOR UPDATE for updateUserIds, FOR SHARE for distinct shareUserIds). */
export async function lockAccountProfilesWithActors(
  tx: TransactionDb,
  updateUserIds: readonly string[],
  shareUserIds: readonly string[] = [],
) {
  await lockUsernameNamespace(tx);
  const plan = planAccountProfileLocks(updateUserIds, shareUserIds);
  await applyAccountProfileLockPlan(tx, plan);
}

/** Lock multiple accounts in canonical two-phase order: username-namespace -> sorted
 * account-profile:* advisory locks -> sorted User FOR UPDATE row locks (never interleaving
 * User row locks before another account's account-profile:* advisory lock). */
export async function lockAccountProfiles(
  tx: TransactionDb,
  userIds: readonly string[],
) {
  await lockAccountProfilesWithActors(tx, userIds);
}
