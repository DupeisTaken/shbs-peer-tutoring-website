import { z } from "zod";
import { cancelApprovalRequest } from "~/server/approvals/cancel";
import { decideApprovalRequest } from "~/server/approvals/decision";
import {
  listApprovalRequests,
  reviewRequesterOptions,
} from "~/server/approvals/queries";
import {
  adminOnlyProcedure,
  createTRPCRouter,
  protectedProcedure,
} from "../trpc";

export { buildApprovalDecisionNotification } from "~/server/approvals/decision";
export { requestAuthority } from "~/server/approvals/queries";
export {
  approvalSettingLockKey,
  isIdentityApprovalOperation,
  isPeriodIdentityApprovalOperation,
  resolveApplicationPromotionProfileLockIds,
  resolveApprovalProfileLockIds,
  resolveUndoAuditProfileLockIds,
} from "~/server/approvals/replay-locks";

/** Approval is a single atomic transition: revalidation, live change, decision, audit,
 * and notifications either all commit or all roll back. The requester is never impersonated. */
export const approvalRouter = createTRPCRouter({
  requesters: adminOnlyProcedure.query(({ ctx }) =>
    reviewRequesterOptions(ctx.db),
  ),
  list: protectedProcedure
    .input(
      z
        .object({
          state: z
            .enum(["PENDING", "APPROVED", "REJECTED", "CANCELLED"])
            .optional(),
          requesterId: z.string().optional(),
          requestId: z.string().optional(),
          ownOnly: z.boolean().optional(),
          page: z.number().int().min(0).max(10_000).default(0),
        })
        .default({ page: 0 }),
    )
    .query(({ ctx, input }) =>
      listApprovalRequests(ctx.db, ctx.session, input),
    ),
  decide: adminOnlyProcedure
    .input(
      z.object({
        id: z.string(),
        approve: z.boolean(),
        note: z.string().trim().min(1).max(2000),
        ticket: z.string().optional(),
        overrideTicket: z.string().optional(),
        confirmPassword: z.string().min(1).max(1024).optional(),
      }),
    )
    .mutation(({ ctx, input }) => decideApprovalRequest(ctx, input)),
  cancel: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(({ ctx, input }) =>
      cancelApprovalRequest(ctx.db, ctx.session, input.id),
    ),
});
