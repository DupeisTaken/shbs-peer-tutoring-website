import { z } from "zod";
import { Prisma } from "../../../../generated/prisma";
import { TRPCError } from "@trpc/server";
import { createTRPCRouter, adminOnlyProcedure } from "~/server/api/trpc";
import { transferFilesSchema } from "~/lib/record-transfer";
import {
  applyRecords,
  exportRecords,
  lockRecordTransferUserProfiles,
  previewTicket,
  verifyPreviewTicket,
  type TransferSummary,
} from "~/server/record-transfer";
import { lockEntity, type TransactionDb } from "~/server/transactions";
import { lockUsernameNamespace } from "~/server/auth/username";

class PreviewRollback extends Error {
  constructor(readonly summary: TransferSummary) {
    super("Rollback successful preview");
  }
}

// Recheck rank inside the transaction and hold the account row against concurrent demotion.
// When prelocked=true, the caller already acquired sorted account-profile:* + User FOR UPDATE
// locks including this actor, avoiding FOR SHARE -> FOR NO KEY UPDATE self-upgrades.
async function assertManagementActor(
  tx: TransactionDb,
  id: string,
  prelocked = false,
) {
  const rows = await tx.$queryRaw<
    {
      role: string;
      suspendedAt: Date | null;
      mergedIntoId: string | null;
      recoveryVoidedAt: Date | null;
    }[]
  >(
    prelocked
      ? Prisma.sql`SELECT role,"suspendedAt","mergedIntoId","recoveryVoidedAt" FROM "User" WHERE id=${id}`
      : Prisma.sql`SELECT role,"suspendedAt","mergedIntoId","recoveryVoidedAt" FROM "User" WHERE id=${id} FOR SHARE`,
  );
  if (
    !rows[0] ||
    !["ADMIN", "HEAD"].includes(rows[0].role) ||
    rows[0].suspendedAt ||
    rows[0].mergedIntoId ||
    rows[0].recoveryVoidedAt
  )
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Administrator access required.",
    });
}

async function lockRecordTransferTransaction(
  tx: TransactionDb,
  files: z.infer<typeof transferFilesSchema>,
  actorId: string,
) {
  // Canonical global lock order: program:period -> identity:username-namespace ->
  // sorted account-profile:* (+ patrol owner verification) -> sorted User FOR UPDATE ->
  // program-record-transfer -> domain fences inside applyRecords.
  await lockEntity(tx, "program:period");
  await lockUsernameNamespace(tx);
  await lockRecordTransferUserProfiles(tx, files, actorId);
  await assertManagementActor(tx, actorId, true);
  await lockEntity(tx, "program-record-transfer");
}

export const recordTransferRouter = createTRPCRouter({
  export: adminOnlyProcedure
    .input(
      z.object({
        templates: z.boolean().default(false),
        reason: z.string().trim().min(1).max(1000).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) =>
      ctx.db.$transaction(
        async (tx) => {
          await assertManagementActor(tx, ctx.session.user.id);
          const result = await exportRecords(tx, input.templates);
          await tx.auditLog.create({
            data: {
              userId: ctx.session.user.id,
              userName: ctx.session.user.name,
              entity: "ProgramRecords",
              operation: "recordTransfer.export",
              action: input.templates
                ? "Downloaded program CSV templates"
                : `Exported ${result.total} program records`,
              details: {
                count: result.total,
                ...(input.reason ? { reason: input.reason } : {}),
              },
            },
          });
          return result;
        },
        { isolationLevel: "RepeatableRead", timeout: 20_000 },
      ),
    ),

  preview: adminOnlyProcedure
    .input(z.object({ files: transferFilesSchema }))
    .mutation(async ({ ctx, input }) => {
      try {
        await ctx.db.$transaction(
          async (tx) => {
            await lockRecordTransferTransaction(
              tx,
              input.files,
              ctx.session.user.id,
            );
            const summary = await applyRecords(tx, input.files, {
              prelockedUsers: true,
            });
            throw new PreviewRollback(summary);
          },
          { isolationLevel: "Serializable", timeout: 20_000 },
        );
      } catch (error) {
        if (error instanceof PreviewRollback)
          return {
            summary: error.summary,
            ticket: previewTicket(input.files, ctx.session.user.id),
          };
        throw error;
      }
      throw new Error("Preview must always roll back");
    }),

  import: adminOnlyProcedure
    .input(
      z.object({
        files: transferFilesSchema,
        ticket: z.string().max(200),
        reason: z.string().trim().min(1).max(1000).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      verifyPreviewTicket(input.files, ctx.session.user.id, input.ticket);
      return ctx.db.$transaction(
        async (tx) => {
          await lockRecordTransferTransaction(
            tx,
            input.files,
            ctx.session.user.id,
          );
          const summary = await applyRecords(tx, input.files, {
            prelockedUsers: true,
          });
          const created = summary.reduce((n, row) => n + row.created, 0);
          // Audit evidence commits with the records; CSV contents/PII are never copied into the log.
          await tx.auditLog.create({
            data: {
              userId: ctx.session.user.id,
              userName: ctx.session.user.name,
              entity: "ProgramRecords",
              operation: "recordTransfer.import",
              action: `Imported ${created} historical program records`,
              details: {
                summary,
                ...(input.reason ? { reason: input.reason } : {}),
              },
            },
          });
          return { summary };
        },
        { isolationLevel: "Serializable", timeout: 20_000 },
      );
    }),
});
