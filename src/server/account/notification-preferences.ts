import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { normalizeEmailLocale } from "~/lib/email-locale";
import {
  effectiveNotificationPreference,
  informationCategories,
  isCategoryPermittedForUser,
  notificationCategories,
  notificationEventCategories,
  notificationLockCategories,
  notificationLockFor,
  type NotificationCategory,
} from "~/lib/notification-categories";
import { associatedAccountEmails } from "~/server/auth/account-emails";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { eligibleReviewRecipient } from "~/server/email/notification-policy";
import { isEmailDeliveryAvailable } from "~/server/email/sender";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
} from "~/server/transactions";

export const expectedNotificationLocksSchema = z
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

export const setNotificationPreferencesInput = z.object({
  categories: z
    .array(
      z.object({
        category: z.enum(notificationCategories),
        badgeEnabled: z.boolean().optional(),
        emailEnabled: z.boolean().optional(),
        expectedBadgeEnabled: z.boolean().optional(),
        expectedEmailEnabled: z.boolean().optional(),
      }),
    )
    .max(notificationCategories.length)
    .refine(
      (rows) =>
        new Set(rows.map((row) => row.category)).size === rows.length,
      "Each category can be submitted once.",
    )
    .optional()
    .default([]),
  emailSecondaryRecipients: z.boolean().optional(),
  expectedEmailSecondaryRecipients: z.boolean().optional(),
  emailLocale: z.enum(["en", "zh"]).optional(),
  expectedEmailLocale: z.enum(["en", "zh"]).optional(),
  expectedLocks: expectedNotificationLocksSchema.optional(),
});

export const setEmailPreferencesInput = z.object({
  // Accepted from older clients only; security alerts cannot be opted out of.
  emailSecurity: z.boolean().optional(),
  emailMessages: z.boolean(),
  emailInfo: z.boolean(),
  emailReviewRequests: z.boolean().optional(),
  emailEventReminders: z.boolean().optional(),
  emailSecondaryRecipients: z.boolean(),
  expectedLocks: expectedNotificationLocksSchema.optional(),
});

export async function getNotificationPreferences(db: DomainDb, userId: string) {
  return inTransaction(
    db,
    async (tx) => {
      const [user, program] = await Promise.all([
        tx.user.findUniqueOrThrow({
          where: { id: userId },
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
  );
}

export async function saveNotificationPreferences(
  db: DomainDb,
  userId: string,
  input: z.infer<typeof setNotificationPreferencesInput>,
) {
  return inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    await lockEntity(tx, "email-notifications-setting");
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
    const user = await tx.user.findUniqueOrThrow({
      where: { id: userId },
      include: { notificationPreferences: true },
    });
    if (user.suspendedAt || user.mergedIntoId || user.recoveryVoidedAt)
      throw new TRPCError({ code: "FORBIDDEN" });
    const settings = await tx.programSettings.findUnique({
      where: { id: "program" },
    });
    if (
      input.expectedLocks &&
      notificationLockCategories(settings?.notificationLocks).some((row) => {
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

    const stalePersonalSettingsConflict = () =>
      new TRPCError({
        code: "CONFLICT",
        message:
          "Your notification settings changed in another session. Reload your settings before saving.",
      });

    // Validate every submitted field before mutating so conflicts and
    // permission errors fail atomically with zero partial writes.
    const pendingCategoryWrites: {
      category: NotificationCategory;
      badgeEnabled: boolean;
      emailEnabled: boolean;
      disabledEmail: boolean;
    }[] = [];

    for (const row of input.categories) {
      if (row.badgeEnabled === undefined && row.emailEnabled === undefined) {
        continue;
      }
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
        (required.badgeLocked && row.badgeEnabled === false) ||
        (required.emailLocked && row.emailEnabled === false)
      )
        throw new TRPCError({
          code: "FORBIDDEN",
          message:
            "This notification choice is required by the program administrator. Reload your settings.",
        });
      if (
        row.category === "reminders" &&
        row.badgeEnabled !== undefined &&
        row.badgeEnabled !== current.badgeEnabled
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Upcoming reminders are email-only.",
        });
      if (
        !required.badgeLocked &&
        row.badgeEnabled !== undefined &&
        row.expectedBadgeEnabled !== undefined &&
        current.badgeEnabled !== row.expectedBadgeEnabled &&
        current.badgeEnabled !== row.badgeEnabled
      )
        throw stalePersonalSettingsConflict();
      if (
        !required.emailLocked &&
        row.emailEnabled !== undefined &&
        row.expectedEmailEnabled !== undefined &&
        current.emailEnabled !== row.expectedEmailEnabled &&
        current.emailEnabled !== row.emailEnabled
      )
        throw stalePersonalSettingsConflict();
      if (
        !required.emailLocked &&
        row.emailEnabled === true &&
        row.emailEnabled !== current.emailEnabled &&
        (!settings?.emailNotificationsEnabled ||
          (row.category === "reviews" && !eligibleReviewRecipient(user)))
      )
        throw new TRPCError({
          code: "FORBIDDEN",
          message:
            "Email cannot be enabled for this category with your current access and program settings.",
        });
      // Saving another choice must not replace a locked or omitted channel's underlying preference.
      pendingCategoryWrites.push({
        category: row.category,
        badgeEnabled:
          required.badgeLocked || row.badgeEnabled === undefined
            ? current.badgeEnabled
            : row.badgeEnabled,
        emailEnabled:
          required.emailLocked || row.emailEnabled === undefined
            ? current.emailEnabled
            : row.emailEnabled,
        disabledEmail: !required.emailLocked && row.emailEnabled === false,
      });
    }

    if (input.emailSecondaryRecipients !== undefined) {
      if (
        input.expectedEmailSecondaryRecipients !== undefined &&
        user.emailSecondaryRecipients !==
          input.expectedEmailSecondaryRecipients &&
        user.emailSecondaryRecipients !== input.emailSecondaryRecipients
      )
        throw stalePersonalSettingsConflict();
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
    }

    const currentLocale = normalizeEmailLocale(user.emailLocale);
    if (
      input.emailLocale !== undefined &&
      input.expectedEmailLocale !== undefined &&
      currentLocale !== input.expectedEmailLocale &&
      currentLocale !== input.emailLocale
    )
      throw stalePersonalSettingsConflict();

    for (const saved of pendingCategoryWrites) {
      await tx.notificationPreference.upsert({
        where: {
          userId_category: { userId: user.id, category: saved.category },
        },
        create: {
          userId: user.id,
          category: saved.category,
          badgeEnabled: saved.badgeEnabled,
          emailEnabled: saved.emailEnabled,
        },
        update: {
          badgeEnabled: saved.badgeEnabled,
          emailEnabled: saved.emailEnabled,
        },
      });
    }

    const userUpdate: {
      emailSecondaryRecipients?: boolean;
      emailLocale?: "en" | "zh";
    } = {};
    if (
      input.emailSecondaryRecipients !== undefined &&
      input.emailSecondaryRecipients !== user.emailSecondaryRecipients
    ) {
      userUpdate.emailSecondaryRecipients = input.emailSecondaryRecipients;
    }
    // Language controls presentation for essential and optional mail alike. Saving it
    // never opts into delivery and remains available when optional mail is disabled.
    if (
      input.emailLocale !== undefined &&
      input.emailLocale !== user.emailLocale
    ) {
      userUpdate.emailLocale = input.emailLocale;
    }
    if (Object.keys(userUpdate).length > 0) {
      await tx.user.update({
        where: { id: user.id },
        data: userUpdate,
      });
    }

    if (
      user.emailSecondaryRecipients &&
      input.emailSecondaryRecipients === false
    ) {
      await tx.emailDelivery.updateMany({
        where: {
          userId: user.id,
          status: "PENDING",
          category: { not: "security" },
          recipient: { not: user.email },
        },
        data: {
          status: "SKIPPED",
          completedAt: new Date(),
          leaseUntil: null,
        },
      });
    }

    const disabled = pendingCategoryWrites
      .filter((row) => row.disabledEmail)
      .map((row) => row.category);
    if (disabled.length) {
      const disabledSet = new Set(disabled);
      const lockedSet = new Set(
        notificationLockCategories(settings?.notificationLocks)
          .filter((row) => row.emailLocked)
          .map((row) => row.category),
      );
      const legacyCategories: string[] = [];
      if (disabledSet.has("messages")) legacyCategories.push("messages");
      if (disabledSet.has("reviews")) legacyCategories.push("review");
      if (disabledSet.has("reminders")) legacyCategories.push("reminder");
      const updatedPreferences = [
        ...user.notificationPreferences.filter(
          (pref) =>
            !pendingCategoryWrites.some(
              (write) => write.category === pref.category,
            ),
        ),
        ...pendingCategoryWrites.map(
          ({ category, badgeEnabled, emailEnabled }) => ({
            category,
            badgeEnabled,
            emailEnabled,
          }),
        ),
      ];
      const allInfoDisabled =
        informationCategories.some((category) => disabledSet.has(category)) &&
        !informationCategories.some((category) => lockedSet.has(category)) &&
        informationCategories.every(
          (category) =>
            !effectiveNotificationPreference(
              user,
              category,
              updatedPreferences,
              settings?.notificationLocks,
            ).emailEnabled,
        );
      if (allInfoDisabled) {
        legacyCategories.push("info", "information");
      }
      const disabledInfoEvents = !allInfoDisabled
        ? Object.entries(notificationEventCategories)
            .filter(
              ([, category]) =>
                informationCategories.includes(category) &&
                disabledSet.has(category),
            )
            .map(([event]) => event)
        : [];
      await tx.emailDelivery.updateMany({
        where: {
          userId: user.id,
          status: "PENDING",
          OR: [
            { preferenceTopic: { in: disabled } },
            ...(legacyCategories.length
              ? [{ preferenceTopic: null, category: { in: legacyCategories } }]
              : []),
            ...(disabledInfoEvents.length
              ? [
                  {
                    preferenceTopic: null,
                    category: { in: ["info", "information"] },
                    event: { in: disabledInfoEvents },
                  },
                ]
              : []),
          ],
        },
        data: {
          status: "SKIPPED",
          completedAt: new Date(),
          leaseUntil: null,
        },
      });
    }
    return { ok: true };
  });
}

export async function getEmailSettings(db: DomainDb, userId: string) {
  return inTransaction(
    db,
    async (tx) => {
      const [user, program, emails] = await Promise.all([
        tx.user.findUniqueOrThrow({
          where: { id: userId },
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
        associatedAccountEmails(tx, userId),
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
  );
}

export async function saveEmailPreferences(
  db: DomainDb,
  userId: string,
  input: z.infer<typeof setEmailPreferencesInput>,
) {
  return inTransaction(db, async (tx) => {
    // Canonical order shared with program email/lock writers:
    // username-namespace -> email-notifications-setting -> User row.
    await lockUsernameNamespace(tx);
    await lockEntity(tx, "email-notifications-setting");
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
    const current = await tx.user.findUniqueOrThrow({
      where: { id: userId },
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
      where: { id: userId },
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
      !informationCategories.some((category) => requiredTopics.has(category))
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
      .filter((topic) => !topic.enabled && !requiredTopics.has(topic.category))
      .map((topic) => topic.category);
    if (stoppedCategories.length || stoppedTopics.length)
      await tx.emailDelivery.updateMany({
        where: {
          userId,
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
    if (
      current.emailSecondaryRecipients &&
      input.emailSecondaryRecipients === false
    ) {
      await tx.emailDelivery.updateMany({
        where: {
          userId,
          status: "PENDING",
          category: { not: "security" },
          recipient: { not: current.email },
        },
        data: {
          status: "SKIPPED",
          completedAt: new Date(),
          leaseUntil: null,
        },
      });
    }
    return { ok: true };
  });
}
