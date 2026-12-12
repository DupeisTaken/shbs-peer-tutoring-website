import { lockEntity, type TransactionDb } from "~/server/transactions";

/** Pre-lock target account-profile:* advisory locks in sorted order, then lock
 * [actorId, ...targetIds] User rows in ascending ID order (FOR UPDATE for targets,
 * FOR SHARE only if actorId is not a target) so adapters never upgrade FOR SHARE -> FOR UPDATE. */
export async function lockCheckpointActorAndProfiles(
  tx: TransactionDb,
  actorId: string | null,
  targetOwnerIds: readonly string[],
) {
  const sortedTargets = [...new Set(targetOwnerIds)].sort();
  for (const targetId of sortedTargets) {
    await lockEntity(tx, `account-profile:${targetId}`);
  }
  const targetSet = new Set(sortedTargets);
  const rowLockIds = [
    ...new Set([...(actorId ? [actorId] : []), ...sortedTargets]),
  ].sort();
  for (const userId of rowLockIds) {
    if (targetSet.has(userId)) {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id=${userId} FOR UPDATE`;
    } else {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id=${userId} FOR SHARE`;
    }
  }
}
