import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { lockUsernameNamespace } from "./auth/username-namespace";
import { approvalScope } from "./db-scope";
import { lockEntity, type TransactionDb } from "./transactions";

export const accountAppealDecisionInput = z.object({
  appealId: z.string().min(1),
  action: z.enum(["APPROVE", "DENY"]),
  expectedAuthorityRevision: z.number().int().nonnegative().optional(),
});

/** Old clients need a new explicit review, never an implicit latest version.
 * Validate raw queue input before it can reach Prisma or durable proposal audit. */
export function parseAccountAppealDecisionReview(value: unknown) {
  const parsed = accountAppealDecisionInput.safeParse(value);
  if (!parsed.success)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Please check the account appeal decision.",
      cause: parsed.error,
    });
  if (parsed.data.expectedAuthorityRevision === undefined)
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "Reload the current account restriction review before deciding this appeal.",
    });
  return {
    ...parsed.data,
    expectedAuthorityRevision: parsed.data.expectedAuthorityRevision,
  };
}

/** Both proposal admission and application retain these fences until commit.
 * Actor eligibility belongs to their existing queue/direct authority checks. */
export async function lockAccountAppealDecisionReview(
  tx: TransactionDb,
  input: ReturnType<typeof parseAccountAppealDecisionReview>,
  actorId?: string,
  options?: { prelockedProfiles?: boolean },
) {
  const missingAppealError = () =>
    approvalScope.getStore()
      ? new TRPCError({
          code: "CONFLICT",
          message:
            "This appeal is no longer available. Reload before reviewing.",
        })
      : new TRPCError({
          code: "NOT_FOUND",
          message: "Appeal not found.",
        });
  if (!options?.prelockedProfiles) {
    await lockUsernameNamespace(tx);
    await lockEntity(tx, "program:leadership");
    const target = await tx.accountAppeal.findUnique({
      where: { id: input.appealId },
      select: { userId: true },
    });
    if (!target) throw missingAppealError();
    await lockEntity(tx, `account-profile:${target.userId}`);
    const rowIds = [
      ...new Set([target.userId, ...(actorId ? [actorId] : [])]),
    ].sort();
    for (const id of rowIds) {
      if (id === target.userId) {
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${id} FOR UPDATE`;
      } else {
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${id} FOR SHARE`;
      }
    }
  }
  await tx.$queryRaw`SELECT id FROM "AccountAppeal" WHERE id = ${input.appealId} FOR UPDATE`;
  const appeal = await tx.accountAppeal.findUnique({
    where: { id: input.appealId },
    select: { id: true, state: true, userId: true, createdAt: true },
  });
  if (!appeal) throw missingAppealError();
  if (appeal.state !== "PENDING")
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "This appeal is already decided.",
    });
  const account = await tx.user.findUnique({
    where: { id: appeal.userId },
    select: {
      suspendedAt: true,
      refreshAuthorityRevision: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
    },
  });
  if (!account) throw missingAppealError();
  if (account.mergedIntoId || account.recoveryVoidedAt)
    throw new TRPCError({
      code: "CONFLICT",
      message: "Cannot decide an appeal for a retired or recovery-voided account.",
    });
  // The existing epoch rejects newer restrictions and role/suspension A→B→A.
  if (account.refreshAuthorityRevision !== input.expectedAuthorityRevision)
    throw new TRPCError({
      code: "CONFLICT",
      message:
        "The account restriction changed. Reload and review the current restriction before deciding this appeal.",
    });
  if (input.action === "DENY" && !account.suspendedAt)
    throw new TRPCError({
      code: "CONFLICT",
      message:
        "This account is already active. Reload and approve the pending appeal to close it without changing account access.",
    });
  return { appeal, account };
}
