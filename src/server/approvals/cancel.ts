import { TRPCError } from "@trpc/server";
import { humanizeOperation } from "~/lib/approval-policy";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { databaseScope } from "~/server/db-scope";
import { inTransaction, lockEntity, type DomainDb } from "~/server/transactions";

export async function cancelApprovalRequest(
  database: DomainDb,
  session: { user: { id: string; name?: string | null } },
  id: string,
) {
  // Pre-check requester ownership before opening a transaction or acquiring any
  // advisory/row locks so unauthorized or nonexistent ID probes never contend on
  // identity:username-namespace or approval:<id> and cannot distinguish missing IDs
  // from another user's requests (no existence or lock-contention oracle).
  const previewClient = databaseScope.getStore() ?? database;
  const preview = await previewClient.approvalRequest.findUnique({
    where: { id },
    select: { requesterId: true },
  });
  if (preview?.requesterId !== session.user.id)
    throw new TRPCError({ code: "FORBIDDEN" });
  return inTransaction(database, async (tx) => {
    await lockUsernameNamespace(tx);
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${session.user.id} FOR SHARE`;
    const actor = await tx.user.findUnique({
      where: { id: session.user.id },
      select: {
        name: true,
        username: true,
        suspendedAt: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
      },
    });
    if (
      !actor ||
      actor.suspendedAt ||
      actor.mergedIntoId ||
      actor.recoveryVoidedAt
    )
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Your account can no longer cancel requests.",
      });
    await lockEntity(tx, `approval:${id}`);
    const request = await tx.approvalRequest.findUnique({
      where: { id },
    });
    if (!request) throw new TRPCError({ code: "FORBIDDEN" });
    if (request.requesterId !== session.user.id)
      throw new TRPCError({ code: "FORBIDDEN" });
    if (request.state !== "PENDING")
      throw new TRPCError({
        code: "CONFLICT",
        message: "This request has already been decided.",
      });
    await tx.approvalRequest.update({
      where: { id: request.id },
      data: { state: "CANCELLED", reviewedAt: new Date() },
    });
    const actorName =
      actor.name !== undefined || actor.username !== undefined
        ? (actor.name ?? actor.username ?? null)
        : (session.user.name ?? request.requesterName ?? null);
    await tx.auditLog.create({
      data: {
        userId: session.user.id,
        userName: actorName,
        action: `Cancelled request: ${humanizeOperation(request.operation)}`,
        entity: "ApprovalRequest",
        entityId: request.id,
        approvalId: request.id,
        operation: request.operation,
        kind: "CANCELLATION",
      },
    });
    return { ok: true };
  });
}
