import { notificationInAppEvent } from "~/lib/notification-details";
import { optionalPersonNameFields } from "~/lib/person-name";
import { accountHistoryIds } from "~/server/account-history";
import { currentAcademicInput, academicSummary } from "~/lib/academics";
import { confirmCurrentAccountAcademics } from "~/server/academics";
import { membershipSchema } from "~/lib/account-membership";
import { queueProposal } from "~/server/approvals";
import { lockAccountProfile, updateAccountProfile } from "~/server/account-profile";
import { normalizeEmailLocale } from "~/lib/email-locale";
import {
  requestSecondaryEmail,
  confirmSecondaryEmail,
  manageSecondaryEmail,
  associatedAccountEmails,
} from "~/server/auth/account-emails";
import { z } from "zod";
import { TRPCError } from "@trpc/server";

import { createTRPCRouter, protectedProcedure } from "~/server/api/trpc";
import { rateLimit } from "~/server/rate-limit";
import { verifyPasswordConfirmation } from "~/server/auth/password-confirmation";
import { changeVerifiedPassword } from "~/server/auth/session-version";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { databaseScope } from "~/server/db-scope";
import { inTransaction, lockEntity } from "~/server/transactions";
import { issueStepUpCode, verifyStepUpCode } from "~/server/auth/step-up";
import { getFeatures } from "~/server/program/features";
import { maskEmail } from "~/server/auth/mask";
import {
  NEW_PASSWORD_MIN_LENGTH,
  PASSWORD_MAX_LENGTH,
} from "~/lib/password-contract";
import { notifyAdmins } from "~/server/notifications/create";
import { isEmailDeliveryAvailable } from "~/server/email/sender";
import { eligibleReviewRecipient } from "~/server/email/notification-policy";
import {
  notificationCategories,
  effectiveNotificationPreference,
  informationCategories,
  isCategoryPermittedForUser,
  notificationLockFor,
  notificationLockCategories,
  type NotificationCategory,
} from "~/lib/notification-categories";
import {
  requestEmailChange,
  confirmEmailChange,
} from "~/server/auth/email-change";
import { completeRequiredProfileInput } from "~/lib/profile-completion";
import {
  completeRequiredAccountProfile,
  getProfileCompletionStatus,
} from "~/server/profile-completion";

const expectedNotificationLocksSchema = z
  .array(
    z.object({
      category: z.enum(notificationCategories),
      badgeLocked: z.boolean(),
      emailLocked: z.boolean(),
    }),
  )
  .length(notificationCategories.length)
  .refine(
    (rows) =>
      new Set(rows.map((row) => row.category)).size ===
      notificationCategories.length,
    "Include each notification category exactly once.",
  );

/**
 * Self-service account router — the signed-in user's own login (any role). Used by the admin/
 * coordinator account page (and available to viewers, who may still manage their own password).
 * Kept separate from the tutor router so an account without a linked tutor can use it.
 */
export const accountRouter = createTRPCRouter({
  notificationPreferences: protectedProcedure.query(({ ctx }) =>
    inTransaction(
      ctx.db,
      async (tx) => {
        const [user, program] = await Promise.all([
          tx.user.findUniqueOrThrow({
            where: { id: ctx.session.user.id },
            include: { notificationPreferences: true },
          }),
          tx.programSettings.findUnique({
            where: { id: "program" },
            select: { emailNotificationsEnabled: true, notificationLocks: true },
          }),
        ]);
        const emailEnabled = program?.emailNotificationsEnabled ?? false;
        const canReceiveReviewRequests = eligibleReviewRecipient(user);
        return {
          categories: notificationCategories.map((category) => ({
            ...effectiveNotificationPreference(
              user,
              category,
              user.notificationPreferences,
              program?.notificationLocks,
            ),
            ...notificationLockFor(program?.notificationLocks, category),
            permitted: isCategoryPermittedForUser(user, category),
            badgeAvailable: category !== "reminders",
            emailEditable:
              emailEnabled &&
              !notificationLockFor(program?.notificationLocks, category)
                .emailLocked &&
              (category !== "reviews" || canReceiveReviewRequests),
          })),
          emailEnabled,
          canReceiveReviewRequests,
          emailSecondaryRecipients: user.emailSecondaryRecipients,
          emailLocale: normalizeEmailLocale(user.emailLocale),
          deliveryAvailable: isEmailDeliveryAvailable("PROGRAM"),
        };
      },
      { isolationLevel: "RepeatableRead" },
    ),
  ),
  setNotificationPreferences: protectedProcedure
    .input(
      z.object({
        categories: z
          .array(
            z.object({
              category: z.enum(notificationCategories),
              badgeEnabled: z.boolean(),
              emailEnabled: z.boolean(),
            }),
          )
          .max(notificationCategories.length)
          .refine(
            (rows) =>
              new Set(rows.map((row) => row.category)).size === rows.length,
            "Each category can be submitted once.",
          ),
        emailSecondaryRecipients: z.boolean().optional(),
        emailLocale: z.enum(["en", "zh"]).optional(),
        expectedLocks: expectedNotificationLocksSchema.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await lockEntity(tx, "email-notifications-setting");
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ctx.session.user.id} FOR UPDATE`;
        const user = await tx.user.findUniqueOrThrow({
          where: { id: ctx.session.user.id },
          include: { notificationPreferences: true },
        });
        if (user.suspendedAt || user.mergedIntoId || user.recoveryVoidedAt)
          throw new TRPCError({ code: "FORBIDDEN" });
        const settings = await tx.programSettings.findUnique({
          where: { id: "program" },
        });
        if (
          input.expectedLocks &&
          notificationLockCategories(settings?.notificationLocks).some(
            (row) => {
              const expected = input.expectedLocks!.find(
                (item) => item.category === row.category,
              )!;
              return (
                expected.badgeLocked !== row.badgeLocked ||
                expected.emailLocked !== row.emailLocked
              );
            },
          )
        )
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "Notification requirements changed. Reload your settings before saving.",
          });
        for (const row of input.categories) {
          const current = effectiveNotificationPreference(
            user,
            row.category,
            user.notificationPreferences,
          );
          const required = notificationLockFor(
            settings?.notificationLocks,
            row.category,
          );
          if (
            (required.badgeLocked && !row.badgeEnabled) ||
            (required.emailLocked && !row.emailEnabled)
          )
            throw new TRPCError({
              code: "FORBIDDEN",
              message:
                "This notification choice is required by the program administrator. Reload your settings.",
            });
          if (
            row.category === "reminders" &&
            row.badgeEnabled !== current.badgeEnabled
          )
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Upcoming reminders are email-only.",
            });
          if (
            !required.emailLocked &&
            row.emailEnabled &&
            row.emailEnabled !== current.emailEnabled &&
            (!settings?.emailNotificationsEnabled ||
              (row.category === "reviews" && !eligibleReviewRecipient(user)))
          )
            throw new TRPCError({
              code: "FORBIDDEN",
              message:
                "Email cannot be enabled for this category with your current access and program settings.",
            });
          // Saving another choice must not replace a locked channel's underlying preference.
          const saved = {
            category: row.category,
            badgeEnabled: required.badgeLocked
              ? current.badgeEnabled
              : row.badgeEnabled,
            emailEnabled: required.emailLocked
              ? current.emailEnabled
              : row.emailEnabled,
          };
          await tx.notificationPreference.upsert({
            where: {
              userId_category: { userId: user.id, category: row.category },
            },
            create: { userId: user.id, ...saved },
            update: {
              badgeEnabled: saved.badgeEnabled,
              emailEnabled: saved.emailEnabled,
            },
          });
        }
        if (input.emailSecondaryRecipients !== undefined) {
          if (
            input.emailSecondaryRecipients &&
            !user.emailSecondaryRecipients &&
            !settings?.emailNotificationsEnabled
          )
            throw new TRPCError({
              code: "FORBIDDEN",
              message:
                "Email notifications are disabled by the program administrator.",
            });
          await tx.user.update({
            where: { id: user.id },
            data: { emailSecondaryRecipients: input.emailSecondaryRecipients },
          });
        }
        // Language controls presentation for essential and optional mail alike. Saving it
        // never opts into delivery and remains available when optional mail is disabled.
        if (
          input.emailLocale !== undefined &&
          input.emailLocale !== user.emailLocale
        )
          await tx.user.update({
            where: { id: user.id },
            data: { emailLocale: input.emailLocale },
          });
        const disabled = input.categories
          .filter((row) => !row.emailEnabled)
          .map((row) => row.category);
        if (disabled.length)
          await tx.emailDelivery.updateMany({
            where: {
              userId: user.id,
              status: "PENDING",
              preferenceTopic: { in: disabled },
            },
            data: {
              status: "SKIPPED",
              completedAt: new Date(),
              leaseUntil: null,
            },
          });
        return { ok: true };
      }),
    ),
  updateAcademics: protectedProcedure
    .input(currentAcademicInput)
    .mutation(({ ctx, input }) =>
      confirmCurrentAccountAcademics(ctx.db, ctx.session.user.id, input, {
        actorId: ctx.session.user.id,
        source: "SELF_SERVICE",
      }),
    ),
  academicHistory: protectedProcedure.query(({ ctx }) =>
    inTransaction(
      ctx.db,
      async (tx) =>
        tx.academicConfirmation.findMany({
          where: {
            userId: { in: await accountHistoryIds(tx, ctx.session.user.id) },
          },
          orderBy: { confirmedAt: "desc" },
          take: 50,
          select: {
            id: true,
            status: true,
            gradeLevel: true,
            rawGrade: true,
            schoolYear: true,
            confirmedAt: true,
            source: true,
            reason: true,
          },
        }),
      { isolationLevel: "RepeatableRead" },
    ),
  ),
  // Self-service participation requests never grant management rank. The trusted origin is
  // server-owned so a direct management mutation cannot impersonate this narrower workflow.
  requestMemberships: protectedProcedure
    .input(membershipSchema)
    .mutation(async ({ ctx, input }) => {
      const limit = rateLimit(
        `account:requestMemberships:${ctx.session.user.id}`,
        { max: 5, windowMs: 15 * 60_000, namespace: "authenticated" },
      );
      if (!limit.ok) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message:
            "Too many membership requests. Please wait before trying again.",
        });
      }
      const request = await queueProposal(
        ctx.session,
        "admin.setMemberships",
        { userId: ctx.session.user.id, membership: input },
        { participantSelfService: true },
      );
      return { id: request.id, state: request.state };
    }),
  emailSettings: protectedProcedure.query(({ ctx }) =>
    inTransaction(
      ctx.db,
      async (tx) => {
        const [user, program, emails] = await Promise.all([
          tx.user.findUniqueOrThrow({
            where: { id: ctx.session.user.id },
            select: {
              email: true,
              emailSecurity: true,
              emailMessages: true,
              emailInfo: true,
              emailReviewRequests: true,
              emailEventReminders: true,
              role: true,
              suspendedAt: true,
              mergedIntoId: true,
              recoveryVoidedAt: true,
              emailSecondaryRecipients: true,
              emailLocale: true,
            },
          }),
          tx.programSettings.findUnique({
            where: { id: "program" },
            select: {
              emailNotificationsEnabled: true,
              secondaryEmailBindingEnabled: true,
            },
          }),
          associatedAccountEmails(tx, ctx.session.user.id),
        ]);
        return {
          ...user,
          canReceiveReviewRequests: eligibleReviewRecipient(user),
          emails,
          enabled: program?.emailNotificationsEnabled ?? false,
          secondaryEmailBindingEnabled:
            program?.secondaryEmailBindingEnabled ?? true,
          deliveryAvailable: isEmailDeliveryAvailable("SECURITY"),
        };
      },
      { isolationLevel: "RepeatableRead" },
    ),
  ),
  setEmailPreferences: protectedProcedure
    .input(
      z.object({
        // Accepted from older clients only; security alerts cannot be opted out of.
        emailSecurity: z.boolean().optional(),
        emailMessages: z.boolean(),
        emailInfo: z.boolean(),
        emailReviewRequests: z.boolean().optional(),
        emailEventReminders: z.boolean().optional(),
        emailSecondaryRecipients: z.boolean(),
        expectedLocks: expectedNotificationLocksSchema.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      return inTransaction(ctx.db, async (tx) => {
        // Canonical order shared with program email/lock writers:
        // username-namespace -> email-notifications-setting -> User row.
        await lockUsernameNamespace(tx);
        await lockEntity(tx, "email-notifications-setting");
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ctx.session.user.id} FOR UPDATE`;
        const current = await tx.user.findUniqueOrThrow({
          where: { id: ctx.session.user.id },
          include: { notificationPreferences: true },
        });
        if (
          current.suspendedAt ||
          current.mergedIntoId ||
          current.recoveryVoidedAt
        )
          throw new TRPCError({ code: "FORBIDDEN" });
        const program = await tx.programSettings.findUnique({
          where: { id: "program" },
        });
        const required = notificationLockCategories(program?.notificationLocks);
        if (
          input.expectedLocks &&
          required.some((row) => {
            const expected = input.expectedLocks!.find(
              (item) => item.category === row.category,
            )!;
            return (
              expected.badgeLocked !== row.badgeLocked ||
              expected.emailLocked !== row.emailLocked
            );
          })
        )
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "Notification requirements changed. Reload your settings before saving.",
          });
        if (!program?.emailNotificationsEnabled)
          throw new TRPCError({
            code: "FORBIDDEN",
            message:
              "Email notifications are disabled by the program administrator.",
          });
        const requiredTopics = new Set(
          required.filter((row) => row.emailLocked).map((row) => row.category),
        );
        for (const category of requiredTopics) {
          const enabled =
            category === "messages"
              ? input.emailMessages
              : category === "reviews"
                ? input.emailReviewRequests
                : category === "reminders"
                  ? input.emailEventReminders
                  : input.emailInfo;
          if (enabled === false)
            throw new TRPCError({
              code: "FORBIDDEN",
              message:
                "This notification choice is required by the program administrator.",
            });
          // A broad legacy switch must not change the saved choice beneath a requirement.
          const original = effectiveNotificationPreference(
            current,
            category,
            current.notificationPreferences,
          );
          await tx.notificationPreference.upsert({
            where: { userId_category: { userId: current.id, category } },
            create: { userId: current.id, ...original },
            update: {},
          });
        }
        if (
          !requiredTopics.has("reviews") &&
          input.emailReviewRequests &&
          !current.emailReviewRequests
        ) {
          if (!eligibleReviewRecipient(current))
            throw new TRPCError({
              code: "FORBIDDEN",
              message:
                "Only active Admin or Head reviewers can enable review-request emails.",
            });
        }
        await tx.user.update({
          where: { id: ctx.session.user.id },
          data: {
            ...(!requiredTopics.has("messages")
              ? { emailMessages: input.emailMessages }
              : {}),
            emailInfo: input.emailInfo,
            ...(input.emailReviewRequests !== undefined &&
            !requiredTopics.has("reviews")
              ? { emailReviewRequests: input.emailReviewRequests }
              : {}),
            ...(input.emailEventReminders !== undefined &&
            !requiredTopics.has("reminders")
              ? { emailEventReminders: input.emailEventReminders }
              : {}),
            emailSecondaryRecipients: input.emailSecondaryRecipients,
          },
        });
        // Old clients submit broad switches on every save. Propagate only a real
        // switch change so unchanged fields cannot erase category-specific choices.
        const changedTopics: {
          category: NotificationCategory;
          enabled: boolean;
        }[] = [];
        if (input.emailMessages !== current.emailMessages)
          changedTopics.push({
            category: "messages",
            enabled: input.emailMessages,
          });
        if (input.emailInfo !== current.emailInfo)
          changedTopics.push(
            ...informationCategories.map((category) => ({
              category,
              enabled: input.emailInfo,
            })),
          );
        if (
          input.emailReviewRequests !== undefined &&
          input.emailReviewRequests !== current.emailReviewRequests
        )
          changedTopics.push({
            category: "reviews",
            enabled: input.emailReviewRequests,
          });
        if (
          input.emailEventReminders !== undefined &&
          input.emailEventReminders !== current.emailEventReminders
        )
          changedTopics.push({
            category: "reminders",
            enabled: input.emailEventReminders,
          });
        for (const topic of changedTopics.filter(
          (topic) => !requiredTopics.has(topic.category),
        ))
          await tx.notificationPreference.upsert({
            where: {
              userId_category: { userId: current.id, category: topic.category },
            },
            create: {
              userId: current.id,
              category: topic.category,
              emailEnabled: topic.enabled,
            },
            update: { emailEnabled: topic.enabled },
          });
        // Opting out cancels existing copies too; a later opt-in must not replay them.
        const stoppedCategories = [
          ...(input.emailMessages === false && current.emailMessages
            ? ["messages"]
            : []),
          ...(input.emailInfo === false &&
          current.emailInfo &&
          !informationCategories.some((category) =>
            requiredTopics.has(category),
          )
            ? ["info", "information"]
            : []),
          ...(input.emailReviewRequests === false && current.emailReviewRequests
            ? ["review"]
            : []),
          ...(input.emailEventReminders === false && current.emailEventReminders
            ? ["reminder"]
            : []),
        ];
        const stoppedTopics = changedTopics
          .filter(
            (topic) => !topic.enabled && !requiredTopics.has(topic.category),
          )
          .map((topic) => topic.category);
        if (stoppedCategories.length || stoppedTopics.length)
          await tx.emailDelivery.updateMany({
            where: {
              userId: ctx.session.user.id,
              status: "PENDING",
              OR: [
                { preferenceTopic: { in: stoppedTopics } },
                { preferenceTopic: null, category: { in: stoppedCategories } },
              ],
            },
            data: {
              status: "SKIPPED",
              completedAt: new Date(),
              leaseUntil: null,
            },
          });
        return { ok: true };
      });
    }),
  requestSecondaryEmail: protectedProcedure
    .input(
      z.object({
        email: z.string().trim().email().max(254),
        currentPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await requestSecondaryEmail(
        ctx.session.user.id,
        input.email,
        input.currentPassword,
        ctx.db,
      );
      return { ok: true };
    }),
  confirmSecondaryEmail: protectedProcedure
    .input(
      z.object({
        email: z.string().trim().email().max(254),
        code: z.string().trim().min(1).max(30),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (
        !(await confirmSecondaryEmail(
          ctx.session.user.id,
          input.email,
          input.code,
          ctx.db,
        ))
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "The code is incorrect or expired.",
        });
      return { ok: true };
    }),
  manageSecondaryEmail: protectedProcedure
    .input(
      z.object({
        email: z.string().trim().email().max(254),
        currentPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH),
        action: z.enum(["primary", "remove"]),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await manageSecondaryEmail(
        ctx.session.user.id,
        input.email,
        input.currentPassword,
        input.action,
        ctx.db,
      );
      return { ok: true };
    }),
  requestEmailChange: protectedProcedure
    .input(
      z.object({
        email: z.string().trim().email().max(254),
        currentPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await requestEmailChange(
        ctx.session.user.id,
        input.email,
        input.currentPassword,
        ctx.db,
      );
      return { ok: true };
    }),
  confirmEmailChange: protectedProcedure
    .input(z.object({ code: z.string().min(1).max(30) }))
    .mutation(async ({ ctx, input }) => {
      if (!(await confirmEmailChange(ctx.session.user.id, input.code, ctx.db)))
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "The code is incorrect or expired.",
        });
      return { ok: true };
    }),
  /** The caller's own login identity (name, username, email, role, tutor link). */
  me: protectedProcedure.query(async ({ ctx }) =>
    inTransaction(
      ctx.db,
      async (tx) => {
        const [user, term] = await Promise.all([
          tx.user.findUniqueOrThrow({
            where: { id: ctx.session.user.id },
            select: {
              name: true,
              firstName: true,
              lastName: true,
              preferredName: true,
              legacyName: true,
              alternativeNames: true,
              profileVersion: true,
              academicProfile: true,
              id: true,
              tutorId: true,
              tutorAccessRevoked: true,
              email: true,
              username: true,
              role: true,
              twoFactorEnabled: true,
              // The translator route's layout uses this capability to decide whether to render the editor.
              canTranslate: true,
              tuteeMember: true,
              crewStatus: true,
              tutor: { select: { id: true, status: true } },
            },
          }),
          tx.term.findFirst({
            where: { active: true },
            select: { schoolYear: true },
          }),
        ]);
        const { academicProfile, ...identity } = user;
        return {
          ...identity,
          academic: academicSummary(academicProfile, term?.schoolYear),
          currentSchoolYear: term?.schoolYear ?? null,
        };
      },
      { isolationLevel: "RepeatableRead" },
    ),
  ),

  /** Check whether this account still has incomplete required profile/tutor fields. */
  profileCompletion: protectedProcedure.query(({ ctx }) =>
    getProfileCompletionStatus(ctx.db, ctx.session.user.id),
  ),

  /** Resolve all incomplete required profile/tutor fields atomically from the completion dialog. */
  completeRequiredProfile: protectedProcedure
    .input(completeRequiredProfileInput)
    .mutation(({ ctx, input }) =>
      completeRequiredAccountProfile(ctx.db, ctx.session.user.id, input),
    ),

  /** The caller's suspension state + their latest appeal — drives the /suspended screen. */
  suspension: protectedProcedure.query(({ ctx }) =>
    inTransaction(
      ctx.db,
      async (tx) => {
        const user = await tx.user.findUniqueOrThrow({
          where: { id: ctx.session.user.id },
          select: { suspendedAt: true, suspendedReason: true },
        });
        if (!user.suspendedAt) {
          return {
            suspended: false,
            reason: user.suspendedReason,
            appeal: null,
          };
        }
        const latestAppeal = await tx.accountAppeal.findFirst({
          where: { userId: ctx.session.user.id },
          orderBy: { createdAt: "desc" },
          select: { id: true, state: true, message: true, createdAt: true },
        });
        const appeal = !latestAppeal
          ? null
          : latestAppeal.state === "PENDING" ||
              latestAppeal.createdAt >= user.suspendedAt
            ? latestAppeal
            : await tx.accountAppeal.findFirst({
                where: { userId: ctx.session.user.id, state: "PENDING" },
                orderBy: { createdAt: "desc" },
                select: {
                  id: true,
                  state: true,
                  message: true,
                  createdAt: true,
                },
              });
        return {
          suspended: true,
          reason: user.suspendedReason,
          appeal,
        };
      },
      { isolationLevel: "RepeatableRead" },
    ),
  ),

  /** Submit an appeal for reinstatement (suspended accounts only; one pending at a time). */
  submitAppeal: protectedProcedure
    .input(
      z.object({ message: z.string().trim().min(1, "Tell us why.").max(1000) }),
    )
    .mutation(async ({ ctx, input }) => {
      // The audited transaction keeps this order through notification creation.
      // The User row also fences reinstatement, suspension and credential writes.
      await lockUsernameNamespace(ctx.db);
      await lockEntity(ctx.db, "program:leadership");
      await lockAccountProfile(ctx.db, ctx.session.user.id);
      const user = await ctx.db.user.findUniqueOrThrow({
        where: { id: ctx.session.user.id },
        select: {
          suspendedAt: true,
          name: true,
          mergedIntoId: true,
          recoveryVoidedAt: true,
        },
      });
      if (user.mergedIntoId || user.recoveryVoidedAt)
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "Sign in again to continue.",
        });
      if (!user.suspendedAt) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Your account is not suspended.",
        });
      }
      const open = await ctx.db.accountAppeal.findFirst({
        where: { userId: ctx.session.user.id, state: "PENDING" },
        select: { id: true },
      });
      if (open) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "You already have a pending appeal.",
        });
      }
      await ctx.db.accountAppeal.create({
        data: { userId: ctx.session.user.id, message: input.message },
      });
      await notifyAdmins(
        {
          ...notificationInAppEvent("account_appeal_requested", undefined, {
            en: `${user.name ?? "A suspended user"} submitted an account suspension appeal.`,
            zh: `${user.name ?? "一位账号被暂停的用户"}提交了账号暂停申诉。`,
          }),
          title: "Account appeal",
          body: `${user.name ?? "A suspended user"} submitted an appeal.`,
          link: "/admin/users",
        },
        undefined,
        ctx.db,
      );
      return { ok: true };
    }),

  /** Update the caller's display name. */
  updateName: protectedProcedure
    .input(
      z.object({
        ...optionalPersonNameFields,
        name: z.string().trim().max(200),
        alternativeNames: z.string().trim().max(200).nullable().optional(),
        expectedProfileVersion: z.number().int().nonnegative().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await updateAccountProfile(ctx.db, ctx.session.user.id, input, {
        requireExpectedVersion: input.expectedProfileVersion !== undefined,
      });
      return { ok: true };
    }),

  /**
   * Enable or disable login email 2FA for the caller. Requiring the current password prevents a
   * stolen session from silently weakening or strengthening authentication. Enabling also checks
   * both the program flag and real delivery availability; disabling remains possible during an
   * email outage so an administrator can recover an affected account.
   */
  setTwoFactorEnabled: protectedProcedure
    .input(
      z.object({
        enabled: z.boolean(),
        currentPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH),
      }),
    )
    .mutation(async ({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockAccountProfile(tx, ctx.session.user.id);
        const user = await tx.user.findUniqueOrThrow({
          where: { id: ctx.session.user.id },
          select: {
            passwordHash: true,
            suspendedAt: true,
            mergedIntoId: true,
            recoveryVoidedAt: true,
            emailVerifiedAt: true,
            mustChangePassword: true,
          },
        });
        if (user.mergedIntoId || user.recoveryVoidedAt) {
          throw new TRPCError({ code: "UNAUTHORIZED" });
        }
        if (user.suspendedAt) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Suspended accounts cannot change two-factor settings.",
          });
        }
        if (user.mustChangePassword === true || user.emailVerifiedAt === null) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message:
              "Confirm your email address and password before making account changes.",
          });
        }
        if (
          !(verifyPasswordConfirmation(
            ctx.session.user.id,
            input.currentPassword,
            user.passwordHash,
          )) ||
          !user.passwordHash
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Current password is incorrect.",
          });
        }

        if (input.enabled) {
          const { EMAIL_2FA } = await getFeatures(tx);
          if (!EMAIL_2FA) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message:
                "Email two-factor authentication is disabled for this program.",
            });
          }
          if (!isEmailDeliveryAvailable("SECURITY")) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message:
                "Email delivery is unavailable. Contact the program team.",
            });
          }
        }

        try {
          await tx.user.update({
            where: {
              id: ctx.session.user.id,
              passwordHash: user.passwordHash,
              suspendedAt: null,
              mergedIntoId: null,
              recoveryVoidedAt: null,
            },
            data: { twoFactorEnabled: input.enabled },
          });
        } catch (error) {
          if (
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            error.code === "P2025"
          ) {
            throw new TRPCError({
              code: "CONFLICT",
              message: "Your account state changed. Reload and try again.",
            });
          }
          throw error;
        }
        return { ok: true, enabled: input.enabled };
      }),
    ),

  /**
   * Step 1 of a password change: verify the current password, then email a one-time verification
   * code (step-up 2FA). Returns the masked address it was sent to. The code is required in
   * `changePassword`. Fails closed for a passwordless account (finish setup first).
   */
  requestPasswordChangeCode: protectedProcedure
    .input(
      z.object({ currentPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH) }),
    )
    .mutation(async ({ ctx, input }) => {
      const user = await ctx.db.user.findUniqueOrThrow({
        where: { id: ctx.session.user.id },
        select: {
          passwordHash: true,
          emailVerifiedAt: true,
          mustChangePassword: true,
        },
      });
      if (user.mustChangePassword === true || user.emailVerifiedAt === null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message:
            "Confirm your email address and password before making account changes.",
        });
      }
      if (
        !(verifyPasswordConfirmation(
          ctx.session.user.id,
          input.currentPassword,
          user.passwordHash,
        )) ||
        !user.passwordHash
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Current password is incorrect.",
        });
      }
      const { EMAIL_2FA } = await getFeatures(ctx.db);
      if (!EMAIL_2FA) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Email two-factor authentication is disabled for this program.",
        });
      }
      if (!isEmailDeliveryAvailable("SECURITY")) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Email delivery is unavailable. Contact the program team.",
        });
      }
      const { email } = await issueStepUpCode(
        ctx.session.user.id,
        "PASSWORD_CHANGE",
        ctx.db,
        { expectedPasswordHash: user.passwordHash },
      );
      return { sent: true, email: maskEmail(email) };
    }),

  /**
   * Step 2: change the password. Requires the current password AND the emailed verification code
   * (issued by `requestPasswordChangeCode`). The code is single-use and expiring.
   */
  changePassword: protectedProcedure
    .input(
      z.object({
        currentPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH),
        newPassword: z
          .string()
          .min(NEW_PASSWORD_MIN_LENGTH, "Use at least 8 characters.")
          .max(PASSWORD_MAX_LENGTH),
        code: z.string().trim().max(30).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const user = await ctx.db.user.findUniqueOrThrow({
        where: { id: ctx.session.user.id },
        select: {
          passwordHash: true,
          emailVerifiedAt: true,
          mustChangePassword: true,
        },
      });
      if (user.mustChangePassword === true || user.emailVerifiedAt === null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message:
            "Confirm your email address and password before making account changes.",
        });
      }
      if (
        !(verifyPasswordConfirmation(
          ctx.session.user.id,
          input.currentPassword,
          user.passwordHash,
        )) ||
        !user.passwordHash
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Current password is incorrect.",
        });
      }
      const verifiedPasswordHash = user.passwordHash;
      const result = await inTransaction(ctx.db, (tx) =>
        databaseScope.run(databaseScope.getStore() ?? tx, async () => {
          // Canonical lock order: program:period (feature toggles / refresh) ->
          // username-namespace -> account-profile -> User FOR UPDATE.
          await lockEntity(tx, "program:period");
          await lockAccountProfile(tx, ctx.session.user.id);
          const liveUser = await tx.user.findUniqueOrThrow({
            where: { id: ctx.session.user.id },
            select: {
              emailVerifiedAt: true,
              mustChangePassword: true,
              suspendedAt: true,
              mergedIntoId: true,
              recoveryVoidedAt: true,
            },
          });
          if (liveUser.mergedIntoId || liveUser.recoveryVoidedAt) {
            throw new TRPCError({ code: "UNAUTHORIZED" });
          }
          if (liveUser.suspendedAt) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message: "Your account is suspended.",
            });
          }
          if (
            liveUser.mustChangePassword === true ||
            liveUser.emailVerifiedAt === null
          ) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message:
                "Confirm your email address and password before making account changes.",
            });
          }
          // The program flag gates the emailed step-up code. With the feature off, a verified current
          // password is sufficient; with it on, a delivery outage fails closed below.
          const { EMAIL_2FA } = await getFeatures(tx);
          if (EMAIL_2FA) {
            if (!isEmailDeliveryAvailable("SECURITY")) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message:
                  "Email delivery is unavailable. Contact the program team.",
              });
            }
            if (!input.code) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: "Request a verification code first.",
              });
            }
            const verified = await verifyStepUpCode(
              ctx.session.user.id,
              "PASSWORD_CHANGE",
              input.code,
              tx,
            );
            if (!verified.ok) {
              // Return rather than throw so failed guess attempt increments commit.
              return { ok: false as const, error: verified.error };
            }
          }
          await changeVerifiedPassword(
            tx,
            ctx.session.user.id,
            verifiedPasswordHash,
            input.newPassword,
          );
          return { ok: true as const };
        }),
      );
      if (!result.ok) {
        const message =
          result.error === "expired"
            ? "That code has expired. Request a new one."
            : result.error === "too-many-attempts"
              ? "Too many attempts. Request a new code."
              : result.error === "no-code"
                ? "Request a verification code first."
                : "That code is incorrect.";
        throw new TRPCError({ code: "BAD_REQUEST", message });
      }
      return { ok: true };
    }),
});
