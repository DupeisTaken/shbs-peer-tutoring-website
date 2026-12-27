import { TRPCError } from "@trpc/server";
import { accountUsernameSchema } from "~/lib/username";
export { accountUsernameSchema } from "~/lib/username";
import { lockAccountProfilesWithActors } from "./account-profile-lock";
import { assertCanMutateTargetUser } from "./target-protection";
import { inTransaction, type DomainDb } from "./transactions";
import { staleConflict } from "./concurrency";

const USERNAME_RESULT_SELECT = {
  id: true,
  username: true,
  profileVersion: true,
} as const;

export async function updateAccountUsername(database: DomainDb, actorId: string, input: {
  userId: string; username: string; expectedProfileVersion: number; reason?: string;
}) {
  const username = accountUsernameSchema.parse(input.username);
  return inTransaction(database, async (tx) => {
    // Canonical lock order: username-namespace -> sorted account-profile:*
    // -> sorted User row locks (FOR UPDATE on target, FOR SHARE on distinct actor).
    await lockAccountProfilesWithActors(tx, [input.userId], [actorId]);
    const actor = await tx.user.findUnique({
      where: { id: actorId },
      select: {
        id: true,
        role: true,
        name: true,
        username: true,
        suspendedAt: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
      },
    });
    if (!actor || !["ADMIN", "HEAD"].includes(actor.role) || actor.suspendedAt || actor.mergedIntoId || actor.recoveryVoidedAt)
      throw new TRPCError({ code: "FORBIDDEN", message: "Only Admin or Head may edit usernames." });
    const current = await tx.user.findUnique({
      where: { id: input.userId },
      select: {
        id: true,
        role: true,
        username: true,
        profileVersion: true,
        tutorId: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
        suspendedAt: true,
      },
    });
    if (!current) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Account not found.",
      });
    }
    assertCanMutateTargetUser({
      actorRole: actor.role,
      targetRole: current.role,
      action: "edit the username of",
    });
    if (current.mergedIntoId || current.recoveryVoidedAt) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "Retired or voided accounts cannot be modified.",
      });
    }
    if (current.suspendedAt) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "Suspended accounts cannot change usernames. Reinstate the account first.",
      });
    }
    if (current.profileVersion !== input.expectedProfileVersion) staleConflict();
    const [userClash, tutorClash] = await Promise.all([
      tx.user.findFirst({ where: { username: { equals: username, mode: "insensitive" }, id: { not: current.id } }, select: { id: true } }),
      tx.tutor.findFirst({ where: { username: { equals: username, mode: "insensitive" }, ...(current.tutorId ? { id: { not: current.tutorId } } : {}) }, select: { id: true } }),
    ]);
    if (userClash || tutorClash)
      throw new TRPCError({ code: "CONFLICT", message: "That username is already taken." });
    const tutor = current.tutorId
      ? await tx.tutor.findUnique({
          where: { id: current.tutorId },
          select: { id: true, username: true },
        })
      : null;
    if (current.tutorId && !tutor) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Tutor profile not found.",
      });
    }
    if (current.username === username && (!tutor || tutor.username === username)) {
      return {
        id: current.id,
        username: current.username,
        profileVersion: current.profileVersion,
      };
    }
    const updated = await tx.user.update({
      where: { id: current.id },
      data: { username, profileVersion: { increment: 1 } },
      select: USERNAME_RESULT_SELECT,
    });
    if (tutor) await tx.tutor.update({ where: { id: tutor.id }, data: { username } });
    await tx.auditLog.create({ data: {
      userId: actor.id, userName: actor.name ?? actor.username, entity: "User", entityId: current.id,
      operation: "admin.updateAccountUsername", kind: "ACTION", action: "Updated account username",
      details: {
        oldUsername: current.username,
        newUsername: username,
        tutorId: current.tutorId,
        oldTutorUsername: tutor?.username ?? null,
        ...(input.reason ? { reason: input.reason } : {}),
      },
    } });
    return updated;
  });
}
