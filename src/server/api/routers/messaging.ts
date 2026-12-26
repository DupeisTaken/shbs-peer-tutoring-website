import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { MESSAGING_ADMIN_OPERATIONS } from "~/lib/approval-policy";
import {
  MAX_MESSAGE_RECIPIENTS,
  MESSAGE_GROUPS,
  MESSAGE_ROLES,
} from "~/lib/messaging";
import {
  adminOnlyProcedure,
  createTRPCRouter,
  protectedProcedure,
} from "~/server/api/trpc";
import {
  getOwnMessagePermission,
  getUserMessagePermission,
  listMessageRoleSettings,
  listPermissionUsers,
  setMessagePermission,
} from "~/server/messaging/permissions";
import {
  fetchInboxPage,
  listEligibleRecipients,
  markDirectMessageRead,
  sendDirectMessage,
} from "~/server/messaging/send";
import {
  listSupervisedMessages,
  moderateSupervisedMessage,
  restrictUserMessaging,
  reviewSupervisedMessage,
} from "~/server/messaging/supervision";

/** Explicitly classified supervisor writes execute immediately; future unknown writes fail closed. */
const supervisorProcedure = adminOnlyProcedure.use(({ path, type, next }) => {
  if (type === "mutation" && !MESSAGING_ADMIN_OPERATIONS.has(path))
    throw new TRPCError({ code: "FORBIDDEN" });
  return next();
});

const pageInput = z
  .object({
    page: z.number().int().min(0).max(10000).default(0),
    sessionCohortId: z.string().min(1).max(200).optional(),
    unreadOnly: z.boolean().default(false),
  })
  .default({ page: 0, unreadOnly: false });
const searchInput = z
  .object({
    search: z.string().trim().max(100).default(""),
    page: z.number().int().min(0).max(10000).default(0),
    sessionCohortId: z.string().min(1).max(200).optional(),
  })
  .default({ search: "", page: 0 });
const reasonInput = z.string().trim().min(5).max(1000);

export const messagingRouter = createTRPCRouter({
  permission: protectedProcedure.query(({ ctx }) =>
    getOwnMessagePermission(ctx.db, ctx.session.user.id),
  ),
  recipients: protectedProcedure
    .input(searchInput)
    .query(({ ctx, input }) =>
      listEligibleRecipients(ctx.db, ctx.session.user.id, input),
    ),
  inbox: protectedProcedure
    .input(pageInput)
    .query(
      async ({ ctx, input }) =>
        (await fetchInboxPage(ctx.db, ctx.session.user.id, input)).rows,
    ),
  inboxPage: protectedProcedure
    .input(pageInput)
    .query(({ ctx, input }) =>
      fetchInboxPage(ctx.db, ctx.session.user.id, input),
    ),
  send: protectedProcedure
    .input(
      z
        .object({
          // The original shape is accepted for retries; fresh sends require the disclosed UI.
          recipientId: z.string().min(1).max(200).optional(),
          recipientIds: z
            .array(z.string().min(1).max(200))
            .min(1)
            .max(MAX_MESSAGE_RECIPIENTS)
            .optional(),
          disclosureVersion: z.literal(1).optional(),
          sessionCohortId: z.string().min(1).max(200).optional(),
          body: z.string().trim().min(1).max(4000),
          clientKey: z.string().uuid(),
        })
        .refine(
          (v) => Boolean(v.recipientId) !== Boolean(v.recipientIds),
          "Choose recipients.",
        )
        .refine(
          (v) => !v.recipientIds || v.disclosureVersion === 1,
          "Review the supervision notice before sending.",
        ),
    )
    .mutation(({ ctx, input }) =>
      sendDirectMessage(ctx.db, ctx.session.user.id, input),
    ),
  markRead: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(({ ctx, input }) =>
      markDirectMessageRead(
        ctx.db,
        {
          userId: ctx.session.user.id,
          historyAccessRevision: ctx.session.historyAccessRevision ?? 0,
        },
        input.id,
      ),
    ),
  settings: supervisorProcedure.query(({ ctx }) =>
    listMessageRoleSettings(ctx.db),
  ),
  permissionUsers: supervisorProcedure
    .input(searchInput)
    .query(({ ctx, input }) => listPermissionUsers(ctx.db, input)),
  userPermission: supervisorProcedure
    .input(z.object({ userId: z.string() }))
    .query(({ ctx, input }) => getUserMessagePermission(ctx.db, input.userId)),
  setPermission: supervisorProcedure
    .input(
      z.object({
        target: z.discriminatedUnion("type", [
          z.object({ type: z.literal("ROLE"), role: z.enum(MESSAGE_ROLES) }),
          z.object({ type: z.literal("USER"), userId: z.string().min(1) }),
        ]),
        groups: z
          .array(z.enum(MESSAGE_GROUPS))
          .max(MESSAGE_GROUPS.length)
          .nullable(),
        reason: reasonInput,
        expectedUpdatedAt: z.coerce.date().nullable().optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      setMessagePermission(ctx.db, ctx.session.user, input),
    ),
  supervision: supervisorProcedure
    .input(
      z.object({
        search: z.string().trim().max(100).default(""),
        page: z.number().int().min(0).max(10000).default(0),
        visibility: z.enum(["ALL", "VISIBLE", "HIDDEN"]).default("ALL"),
        participantId: z.string().optional(),
        conversation: z
          .object({ first: z.string().max(200), second: z.string().max(200) })
          .optional(),
      }),
    )
    .query(({ ctx, input }) => listSupervisedMessages(ctx.db, input)),
  // Opening content is an explicit audited review. It never updates participant readAt.
  review: supervisorProcedure
    .input(z.object({ id: z.string(), reason: reasonInput }))
    .mutation(({ ctx, input }) =>
      reviewSupervisedMessage(ctx.db, ctx.session.user, input),
    ),
  moderate: supervisorProcedure
    .input(z.object({ id: z.string(), hide: z.boolean(), reason: reasonInput }))
    .mutation(({ ctx, input }) =>
      moderateSupervisedMessage(ctx.db, ctx.session.user, input),
    ),
  restrict: supervisorProcedure
    .input(
      z.object({
        userId: z.string().min(1),
        restricted: z.boolean(),
        reason: reasonInput,
        expectedUpdatedAt: z.coerce.date().nullable().optional(),
        expectedRestricted: z.boolean().optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      restrictUserMessaging(ctx.db, ctx.session.user, input),
    ),
});
