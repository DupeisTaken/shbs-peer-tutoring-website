import { TRPCError } from "@trpc/server";

export type TargetUserMutationCheck = {
  actorRole: string;
  targetRole: string;
  action?: string;
};

/**
 * Pure, lock-free predicate: returns true when a non-HEAD actor attempts to
 * mutate a HEAD target account.
 */
export function isHeadProtectedTarget(
  actorRole: string,
  targetRole: string,
): boolean {
  return targetRole === "HEAD" && actorRole !== "HEAD";
}

/**
 * Pure, lock-free authorization guard preventing non-HEAD actors (including
 * ADMIN and COORDINATOR) from mutating a HEAD account's memberships,
 * capabilities, profile, academics, username, departure, identity/participation
 * links, or messaging permissions/restrictions.
 */
export function assertCanMutateTargetUser({
  actorRole,
  targetRole,
  action,
}: TargetUserMutationCheck): void {
  if (isHeadProtectedTarget(actorRole, targetRole)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: action
        ? `Only Head may ${action} the Head account.`
        : "Only Head may modify the Head account.",
    });
  }
}

/**
 * Pure, lock-free batch guard for operations touching multiple user accounts
 * (e.g., person combine or participation transfer). Fails closed if any
 * affected target account holds role `HEAD` and the actor is not `HEAD`.
 */
export function assertCanMutateTargetUsers(
  actorRole: string,
  targets: readonly { role: string }[],
  action?: string,
): void {
  for (const target of targets) {
    assertCanMutateTargetUser({ actorRole, targetRole: target.role, action });
  }
}

/**
 * Pure, lock-free guard for role-scoped messaging permission changes
 * (`ROLE:HEAD` may only be altered by `HEAD`).
 */
export function assertCanMutateMessagePermissionRole(
  actorRole: string,
  targetRole: string,
): void {
  assertCanMutateTargetUser({
    actorRole,
    targetRole,
    action: "change messaging permissions for",
  });
}
