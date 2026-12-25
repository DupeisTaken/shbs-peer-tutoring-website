import { captchaAction } from "~/lib/captcha";
import { updateContinuationOpening } from "~/server/program/continuation-opening";
import {
  captchaStatus,
  publicCaptcha,
  verifySignupCaptcha,
} from "~/server/captcha";
import { aliyunProvider } from "~/server/captcha/aliyun";
import { withSignupAdmission } from "~/server/signup-admission";
import { TRPCError } from "@trpc/server";
import { z } from "zod";

import {
  createTRPCRouter,
  publicProcedure,
  protectedProcedure,
  adminProcedure,
  adminOnlyProcedure,
} from "~/server/api/trpc";
import {
  getFeatures,
  FEATURE_KEYS,
  DEFAULT_FEATURES,
} from "~/server/program/features";
import { recordAudit } from "~/server/audit/log";
import { isEmailDeliveryAvailable } from "~/server/email/sender";
import { getEmailDeliveryStatus } from "~/server/email/delivery-status";
import { resendStuckEmails } from "~/server/email/resend-stuck";
import { notificationLockCategories } from "~/lib/notification-categories";
import {
  notificationLocksInput,
  saveNotificationLocks,
} from "~/server/program/notification-locks";

import {
  getProgramTimeZone,
  invalidateProgramTimeZoneCache,
} from "~/server/program/time-zone";
import { isProgramTimeZone } from "~/lib/program-time";
import { programTimeZoneOptions } from "~/lib/program-time-zone-options";
import {
  databaseScope,
  deferUntilCommit,
  runWithAfterCommitScope,
} from "~/server/db-scope";
import { inTransaction, lockEntity } from "~/server/transactions";
import { staleConflict } from "~/server/concurrency";
import { prepareNextRecruitmentSchema } from "~/lib/next-recruitment";
import {
  advanceNextRecruitmentFence,
  assertNextRecruitmentActor,
  lockNextRecruitment,
  readNextRecruitment,
  saveNextRecruitment,
} from "~/server/program/next-recruitment";

import {
  SIGNUP_FIELDS,
  signupFormSchema,
  fieldStateSchema,
} from "~/lib/signup-fields";
import { tuteeContactConfigInputSchema } from "~/lib/signup-contact-config";
import { getSignupSettingsBundle } from "~/server/program/signup-fields";
import { profilePolicySchema } from "~/lib/profile-policy";
import { getProfilePolicy } from "~/server/program/profile-policy";
import { lockUsernameNamespace } from "~/server/auth/username";
import {
  programCalendarDate,
  programCalendarWrite,
  programCalendarRemove,
} from "~/lib/program-calendar";
import {
  saveProgramCalendar,
  removeProgramCalendar,
} from "~/server/program/calendar";
import { previewProgramCalendarImpact } from "~/server/session-planning";
import {
  nameAccountTypeSchema,
  nameFieldStatesSchema,
} from "~/lib/name-field-policy";
import {
  getNameFieldPolicy,
  saveNameFieldPolicy,
  allocateNameFallbacks,
} from "~/server/program/name-fields";
import { setPeriodEndDateInputSchema } from "~/lib/period-end-date";
import {
  getPeriodEndDateSettings,
  savePeriodEndDate,
} from "~/server/program/period-end-date";
import { setProgramTimingSettingsInputSchema } from "~/lib/program-timing";
import {
  getProgramTimingSettings,
  saveProgramTimingSettings,
} from "~/server/program/timing-settings";

const featureKey = z.enum([
  "CREW",
  "DISCIPLINE",
  "MEETINGS",
  "INTERVIEWS",
  "SERVICE_HOURS",
  "QUARTER_SYSTEM",
  "VIEWER_SIGNUP",
  "EMAIL_2FA",
  "AUTO_ASSIGN_ROOMS",
]);

const httpUrl = z
  .string()
  .trim()
  .url()
  .max(2_048)
  .refine((value) => ["http:", "https:"].includes(new URL(value).protocol), {
    message: "Preview link must use http:// or https://.",
  });

/**
 * Program configuration: the optional-module feature flags. Effective flags are public (any surface
 * can hide a disabled module); Admin/Head stage changes for the next Head-executed refresh.
 */
export const programRouter = createTRPCRouter({
  nameFieldPolicy: publicProcedure.query(({ ctx }) =>
    getNameFieldPolicy(ctx.db),
  ),
  nameFieldSettings: adminProcedure.query(async ({ ctx }) => ({
    ...(await getNameFieldPolicy(ctx.db)),
    canEdit: ["HEAD", "ADMIN", "COORDINATOR"].includes(ctx.session.role),
    canApply: ["HEAD", "ADMIN"].includes(ctx.session.role),
  })),
  nameFieldsForProfile: protectedProcedure
    .input(
      z
        .object({
          userId: z.string().min(1).optional(),
          tutorId: z.string().min(1).optional(),
          tuteeId: z.string().min(1).optional(),
        })
        .strict()
        .refine(
          (value) =>
            [value.userId, value.tutorId, value.tuteeId].filter(
              (id) => id !== undefined,
            ).length <= 1,
        ),
    )
    .query(async ({ ctx, input }) => {
      const targeted = input.userId ?? input.tutorId ?? input.tuteeId;
      if (
        targeted &&
        input.userId !== ctx.session.user.id &&
        !["HEAD", "ADMIN", "COORDINATOR"].includes(ctx.session.role)
      )
        throw new TRPCError({ code: "FORBIDDEN" });
      const user = await ctx.db.user.findFirst({
        where: input.userId
          ? { id: input.userId }
          : input.tutorId
            ? { tutorId: input.tutorId }
            : input.tuteeId
              ? { studentId: input.tuteeId }
              : { id: ctx.session.user.id },
        select: { role: true },
      });
      const accountType = user?.role ?? (input.tuteeId ? "STUDENT" : "TUTOR");
      const policy = await getNameFieldPolicy(ctx.db);
      return {
        accountType,
        states: policy.policies[accountType],
        version: policy.version,
      };
    }),
  setNameFields: adminOnlyProcedure
    .input(
      z
        .object({
          accountType: nameAccountTypeSchema,
          states: nameFieldStatesSchema,
          expectedVersion: z.number().int().nonnegative(),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      saveNameFieldPolicy(ctx.db, input, ctx.session.user),
    ),
  // Schedule context grants no write or attendance authority; pauses affect planning server-side.
  calendar: protectedProcedure.query(({ ctx }) =>
    ctx.db.programCalendarDay.findMany({
      where: { active: true },
      orderBy: { date: "asc" },
      select: {
        date: true,
        endDate: true,
        reason: true,
        schedulingEffect: true,
      },
    }),
  ),
  // Participants read only bounded calendar facts; staff notes and editor history stay private.
  schoolCalendar: protectedProcedure
    .input(
      z
        .object({ from: programCalendarDate, to: programCalendarDate })
        .strict()
        .refine(
          ({ from, to }) =>
            to >= from && Date.parse(to) - Date.parse(from) < 92 * 86_400_000,
          "Choose a calendar range of at most 92 days.",
        ),
    )
    .query(({ ctx, input }) =>
      ctx.db.schoolCalendarDay.findMany({
        where: { active: true, date: { gte: input.from, lte: input.to } },
        orderBy: { date: "asc" },
        select: {
          date: true,
          isSchoolDay: true,
          timetableWeekday: true,
          version: true,
          scheduleRevision: true,
        },
      }),
    ),
  calendarSettings: adminProcedure.query(async ({ ctx }) => ({
    days: await ctx.db.programCalendarDay.findMany({
      orderBy: { date: "asc" },
    }),
    canEdit: ["HEAD", "ADMIN", "COORDINATOR"].includes(ctx.session.role),
    canApply: ["HEAD", "ADMIN"].includes(ctx.session.role),
  })),
  calendarImpact: adminProcedure
    .input(
      z
        .object({
          date: programCalendarDate,
          endDate: programCalendarDate,
          schedulingEffect: z.enum(["NOTICE", "PAUSE_REGULAR"]).optional(),
          expectedVersion: z.number().int().nonnegative(),
          remove: z.boolean().optional(),
        })
        .strict()
        .refine(
          (input) => input.endDate >= input.date,
          "Choose an inclusive date range.",
        ),
    )
    .query(async ({ ctx, input }) => {
      const current = await ctx.db.programCalendarDay.findUnique({
        where: { date: input.date },
      });
      if (
        (current?.version ?? 0) !== input.expectedVersion ||
        (input.remove && !current?.active)
      )
        throw new TRPCError({
          code: "CONFLICT",
          message: "The tutoring notice changed. Reload before reviewing.",
        });
      return previewProgramCalendarImpact(ctx.db, input);
    }),
  setCalendarDay: adminOnlyProcedure
    .input(programCalendarWrite)
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await assertNextRecruitmentActor(tx, ctx.session.user.id, [
          "ADMIN",
          "HEAD",
        ]);
        return saveProgramCalendar(tx, input);
      }),
    ),
  removeCalendarDay: adminOnlyProcedure
    .input(programCalendarRemove)
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await assertNextRecruitmentActor(tx, ctx.session.user.id, [
          "ADMIN",
          "HEAD",
        ]);
        return removeProgramCalendar(tx, input);
      }),
    ),
  captchaPublic: publicProcedure.query(({ ctx }) =>
    withSignupAdmission(ctx.db, ctx.headers, "read", undefined, () =>
      publicCaptcha(ctx.db),
    ),
  ),
  verifySignupCaptcha: publicProcedure
    .input(
      z.object({
        action: captchaAction,
        email: z.string().trim().email().max(254),
        proof: z.string().min(1).max(16_384),
      }),
    )
    .mutation(({ ctx, input }) =>
      verifySignupCaptcha(ctx.db, ctx.headers, input),
    ),
  captchaSettings: adminProcedure.query(async ({ ctx }) => ({
    ...(await captchaStatus(ctx.db)),
    ready: !!aliyunProvider(),
    canEdit: ["ADMIN", "HEAD", "COORDINATOR"].includes(ctx.session.role),
    canApply: ["HEAD", "ADMIN"].includes(ctx.session.role),
  })),
  setCaptcha: adminOnlyProcedure
    .input(
      z
        .object({
          enabled: z.boolean(),
          expectedVersion: z.number().int().nonnegative(),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await lockEntity(tx, "program:captcha");
        await assertNextRecruitmentActor(tx, ctx.session.user.id, [
          "ADMIN",
          "HEAD",
        ]);
        const before = await captchaStatus(tx);
        if (before.version !== input.expectedVersion)
          throw new TRPCError({ code: "CONFLICT", message: "CAPTCHA_CHANGED" });
        // Local validation only. Disabling never calls or depends on provider availability.
        if (input.enabled && !aliyunProvider())
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "CAPTCHA_CONFIG",
          });
        await tx.programSettings.upsert({
          where: { id: "program" },
          create: {
            id: "program",
            captchaEnabled: input.enabled,
            captchaVersion: 1,
          },
          update: {
            captchaEnabled: input.enabled,
            captchaVersion: { increment: 1 },
          },
        });
        await tx.auditLog.create({
          data: {
            userId: ctx.session.user.id,
            userName: ctx.session.user.name,
            entity: "ProgramSettings",
            entityId: "program",
            operation: "program.setCaptcha",
            action: "Changed public signup CAPTCHA verification",
            details: {
              before,
              after: { enabled: input.enabled, version: before.version + 1 },
            },
          },
        });
        return { enabled: input.enabled, version: before.version + 1 };
      }),
    ),
  profilePolicy: publicProcedure.query(async ({ ctx }) => ({
    ...(await getProfilePolicy(ctx.db)),
    currentSchoolYear:
      (
        await ctx.db.term.findFirst({
          where: { active: true },
          select: { schoolYear: true },
        })
      )?.schoolYear ?? null,
  })),
  profilePolicySettings: adminProcedure.query(async ({ ctx }) => ({
    ...(await getProfilePolicy(ctx.db)),
    canEdit: ["HEAD", "ADMIN", "COORDINATOR"].includes(ctx.session.role),
    canApply: ["HEAD", "ADMIN"].includes(ctx.session.role),
  })),
  setProfilePolicy: adminOnlyProcedure
    .input(profilePolicySchema.extend({ expectedPolicy: profilePolicySchema }))
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        // Match canonical replay lock order (approval.ts): username-namespace ->
        // program:profile-policy -> EXCLUSIVE table locks before any User/Tutor/Tutee access.
        await lockUsernameNamespace(tx);
        await lockEntity(tx, "program:profile-policy");
        // EXCLUSIVE also fences SELECT FOR UPDATE profile locks. Take it before checking
        // the live actor's User row to avoid a ROW SHARE -> EXCLUSIVE lock upgrade.
        await tx.$executeRaw`LOCK TABLE "User", "Tutor", "Tutee" IN EXCLUSIVE MODE`;
        await assertNextRecruitmentActor(tx, ctx.session.user.id, [
          "ADMIN",
          "HEAD",
        ]);
        const before = await getProfilePolicy(tx);
        if (JSON.stringify(before) !== JSON.stringify(input.expectedPolicy))
          throw new TRPCError({
            code: "CONFLICT",
            message: "PROFILE_POLICY_CHANGED",
          });
        const after = {
          requireLatinNames: true,
          requireLatinLegalNames: false,
          usePreferredNames: input.usePreferredNames,
          showAlternateNames: input.showAlternateNames,
          offeredGrades: input.offeredGrades,
        };
        await allocateNameFallbacks(
          tx,
          (await getNameFieldPolicy(tx)).policies,
          after,
        );
        await tx.programSettings.upsert({
          where: { id: "program" },
          create: { id: "program", ...after },
          update: after,
        });
        await tx.auditLog.create({
          data: {
            userId: ctx.session.user.id,
            userName: ctx.session.user.name,
            entity: "ProgramSettings",
            entityId: "program",
            operation: "program.setProfilePolicy",
            action: "Changed name display and grade settings",
            details: { before, after, existingRecordsPreserved: true },
          },
        });
        return after;
      }),
    ),
  // Coordinators propose changes; Admin/Head apply them directly.
  signupFieldSettings: adminProcedure.query(async ({ ctx }) => {
    const bundle = await getSignupSettingsBundle(ctx.db);
    return {
      fields: bundle.fields,
      contactConfig: bundle.contactConfig,
      canEdit: ["ADMIN", "HEAD", "COORDINATOR"].includes(ctx.session.role),
      canApply: ["HEAD", "ADMIN"].includes(ctx.session.role),
      secondaryEmailBindingEnabled: bundle.secondaryEmailBindingEnabled,
    };
  }),
  setSignupField: adminOnlyProcedure
    .input(
      z
        .object({
          form: signupFormSchema,
          field: z.string(),
          state: fieldStateSchema,
          expectedState: fieldStateSchema,
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        const field = SIGNUP_FIELDS[input.form].find(
          (field) => field.key === input.field,
        );
        if (!field || field.locked)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "This field is locked or does not exist.",
          });
        await lockUsernameNamespace(tx);
        await lockEntity(tx, "signup-fields");
        await assertNextRecruitmentActor(tx, ctx.session.user.id, [
          "ADMIN",
          "HEAD",
        ]);
        const bundle = await getSignupSettingsBundle(tx);
        const fields = bundle.fields;
        const before = fields[input.form][input.field];
        if (before !== input.expectedState)
          throw new TRPCError({
            code: "CONFLICT",
            message: "The field changed. Reload settings and try again.",
          });
        fields[input.form][input.field] = input.state;
        const stored = {
          ...fields,
          ...(bundle.hasStoredContactConfig
            ? { tuteeContact: bundle.contactConfig }
            : {}),
        };
        await tx.programSettings.upsert({
          where: { id: "program" },
          create: { id: "program", signupFields: stored },
          update: { signupFields: stored },
        });
        await tx.auditLog.create({
          data: {
            userId: ctx.session.user.id,
            userName: ctx.session.user.name,
            entity: "ProgramSettings",
            entityId: "program",
            operation: "program.setSignupField",
            action: "Changed signup field",
            details: { ...input, before, existingSubmissionsPreserved: true },
          },
        });
        return { ok: true };
      }),
    ),
  setSignupContactOptions: adminOnlyProcedure
    .input(
      tuteeContactConfigInputSchema
        .extend({
          expectedVersion: z.number().int().min(0),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await lockEntity(tx, "signup-fields");
        await assertNextRecruitmentActor(tx, ctx.session.user.id, [
          "ADMIN",
          "HEAD",
        ]);
        const bundle = await getSignupSettingsBundle(tx);
        const before = bundle.contactConfig;
        if (before.version !== input.expectedVersion)
          throw new TRPCError({
            code: "CONFLICT",
            message: "Contact options changed. Reload settings and try again.",
          });
        const nextConfig = {
          version: before.version + 1,
          methods: input.methods,
          phoneSample: input.phoneSample,
          contactSample: input.contactSample,
        };
        const stored = {
          ...bundle.fields,
          tuteeContact: nextConfig,
        };
        await tx.programSettings.upsert({
          where: { id: "program" },
          create: { id: "program", signupFields: stored },
          update: { signupFields: stored },
        });
        await tx.auditLog.create({
          data: {
            userId: ctx.session.user.id,
            userName: ctx.session.user.name,
            entity: "ProgramSettings",
            entityId: "program",
            operation: "program.setSignupContactOptions",
            action: "Changed signup contact methods and samples",
            details: {
              before,
              after: nextConfig,
              existingSubmissionsPreserved: true,
            },
          },
        });
        return { ok: true, contactConfig: nextConfig };
      }),
    ),
  // Separate diagnostics keep slow SMTP authentication out of immediate settings reads.
  emailDeliveryStatus: adminProcedure.query(({ ctx }) =>
    getEmailDeliveryStatus(ctx.db),
  ),
  resendStuckEmails: adminOnlyProcedure.mutation(({ ctx }) =>
    inTransaction(ctx.db, async (tx) => {
      await lockUsernameNamespace(tx);
      await lockEntity(tx, "email-notifications-setting");
      await assertNextRecruitmentActor(tx, ctx.session.user.id, [
        "ADMIN",
        "HEAD",
      ]);
      return resendStuckEmails(tx, ctx.session.user);
    }),
  ),
  emailNotificationSettings: adminProcedure.query(async ({ ctx }) => {
    const settings = await ctx.db.programSettings.findUnique({
      where: { id: "program" },
    });
    const failed = await ctx.db.emailDelivery.count({
      where: { status: "FAILED" },
    });
    return {
      enabled: settings?.emailNotificationsEnabled ?? false,
      secondaryEmailBindingEnabled:
        settings?.secondaryEmailBindingEnabled ?? true,
      canEdit: ["HEAD", "ADMIN", "COORDINATOR"].includes(ctx.session.role),
      canApply: ["HEAD", "ADMIN"].includes(ctx.session.role),
      deliveryAvailable: isEmailDeliveryAvailable("PROGRAM"),
      failed,
    };
  }),
  notificationLockSettings: adminProcedure.query(async ({ ctx }) => {
    const settings = await ctx.db.programSettings.findUnique({
      where: { id: "program" },
      select: { notificationLocks: true },
    });
    return {
      categories: notificationLockCategories(settings?.notificationLocks).map(
        (row) => ({ ...row, badgeAvailable: row.category !== "reminders" }),
      ),
      canEdit: ["ADMIN", "HEAD"].includes(ctx.session.role),
    };
  }),
  setNotificationLocks: adminOnlyProcedure
    .input(notificationLocksInput)
    .mutation(({ ctx, input }) =>
      saveNotificationLocks(ctx.db, input, ctx.session.user),
    ),
  setEmailNotifications: adminOnlyProcedure
    .input(z.object({ enabled: z.boolean(), expectedEnabled: z.boolean() }))
    .mutation(async ({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await lockEntity(tx, "email-notifications-setting");
        await assertNextRecruitmentActor(tx, ctx.session.user.id, [
          "ADMIN",
          "HEAD",
        ]);
        const settings = await tx.programSettings.findUnique({
          where: { id: "program" },
        });
        if (
          (settings?.emailNotificationsEnabled ?? false) !==
          input.expectedEnabled
        )
          throw new TRPCError({
            code: "CONFLICT",
            message: "The setting changed. Reload and try again.",
          });
        if (input.enabled && !isEmailDeliveryAvailable("PROGRAM"))
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "Configure email delivery before enabling notifications.",
          });
        await tx.programSettings.upsert({
          where: { id: "program" },
          create: { id: "program", emailNotificationsEnabled: input.enabled },
          update: { emailNotificationsEnabled: input.enabled },
        });
        // Drop only optional backlog on disable; mandatory security alerts must still be delivered.
        if (!input.enabled) {
          await tx.emailDelivery.updateMany({
            where: {
              status: "PENDING",
              category: {
                notIn: ["security", "request_service", "school_hours"],
              },
            },
            data: { status: "SKIPPED", completedAt: new Date() },
          });
          // Issued school instructions retain their baseline and receipt. Mail
          // availability may block delivery, but must not discard that evidence.
          await tx.emailDelivery.updateMany({
            where: { status: "PENDING", category: "school_hours" },
            data: {
              status: "BLOCKED",
              completedAt: new Date(),
              leaseUntil: null,
              lastError: "EMAIL_OFF",
            },
          });
        }
        return { ok: true };
      }),
    ),
  // Independent immediate availability setting; Coordinator changes require review.
  setSecondaryEmailBinding: adminOnlyProcedure
    .input(z.object({ enabled: z.boolean(), expectedEnabled: z.boolean() }))
    .mutation(async ({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await lockEntity(tx, "secondary-email-binding-setting");
        await assertNextRecruitmentActor(tx, ctx.session.user.id, [
          "ADMIN",
          "HEAD",
        ]);
        const settings = await tx.programSettings.findUnique({
          where: { id: "program" },
        });
        if (
          (settings?.secondaryEmailBindingEnabled ?? true) !==
          input.expectedEnabled
        )
          throw new TRPCError({
            code: "CONFLICT",
            message: "The setting changed. Reload and try again.",
          });
        await tx.programSettings.upsert({
          where: { id: "program" },
          create: {
            id: "program",
            secondaryEmailBindingEnabled: input.enabled,
          },
          update: { secondaryEmailBindingEnabled: input.enabled },
        });
        // Disabling preserves owned addresses, pending state and all authentication flows.
        return { ok: true };
      }),
    ),
  timeZoneSettings: adminProcedure.query(async ({ ctx }) => {
    const timeZone = await getProgramTimeZone(ctx.db);
    return {
      timeZone,
      timeZoneOptions: programTimeZoneOptions(timeZone),
      canEdit: ["HEAD", "ADMIN", "COORDINATOR"].includes(ctx.session.role),
      canApply: ["HEAD", "ADMIN"].includes(ctx.session.role),
    };
  }),
  periodEndDateSettings: adminProcedure.query(({ ctx }) =>
    getPeriodEndDateSettings(ctx.db, ctx.session.role),
  ),
  setPeriodEndDate: adminOnlyProcedure
    .input(setPeriodEndDateInputSchema)
    .mutation(({ ctx, input }) =>
      savePeriodEndDate(ctx.db, input, ctx.session.user),
    ),
  timingSettings: adminProcedure.query(async ({ ctx }) => ({
    ...(await getProgramTimingSettings(ctx.db)),
    canEdit: ["HEAD", "ADMIN", "COORDINATOR"].includes(ctx.session.role),
    canApply: ["HEAD", "ADMIN"].includes(ctx.session.role),
  })),
  setTimingSettings: adminOnlyProcedure
    .input(setProgramTimingSettingsInputSchema)
    .mutation(({ ctx, input }) =>
      saveProgramTimingSettings(ctx.db, input, ctx.session.user),
    ),
  // Coordinators propose this setting; Admin/Head apply it without activating refresh.
  setTimeZone: adminOnlyProcedure
    .input(
      z.object({
        timeZone: z
          .string()
          .max(100)
          .refine(isProgramTimeZone, "Choose a valid IANA time zone."),
        expectedTimeZone: z.string(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      return runWithAfterCommitScope(ctx.db, async () => {
        let changed = false;
        let deferred = false;
        const result = await inTransaction(ctx.db, async (tx) => {
          // Period first matches preparation/refresh; changing the display zone never
          // rewrites saved instants, but an older entered-time review must be reloaded.
          await lockNextRecruitment(tx);
          await assertNextRecruitmentActor(tx, ctx.session.user.id, [
            "ADMIN",
            "HEAD",
          ]);
          const previous = await getProgramTimeZone(tx);
          if (previous !== input.expectedTimeZone)
            throw new TRPCError({
              code: "CONFLICT",
              message:
                "The program time zone changed. Reload and review the latest setting.",
            });
          if (previous === input.timeZone) return { timeZone: previous };
          await tx.programSettings.upsert({
            where: { id: "program" },
            create: { id: "program", timeZone: input.timeZone },
            update: { timeZone: input.timeZone },
          });
          await advanceNextRecruitmentFence(tx);
          await tx.auditLog.create({
            data: {
              userId: ctx.session.user.id,
              userName: ctx.session.user.name,
              entity: "ProgramSettings",
              entityId: "program",
              operation: "program.setTimeZone",
              action: "Changed program time zone",
              details: {
                before: previous,
                after: input.timeZone,
                weeklyClockTimesPreserved: true,
                storedTimestampsPreserved: true,
              },
            },
          });
          changed = true;
          deferred = deferUntilCommit(async () => {
            invalidateProgramTimeZoneCache();
          });
          return { timeZone: input.timeZone };
        });
        if (
          changed &&
          !deferred &&
          "$connect" in ctx.db &&
          !databaseScope.getStore()
        ) {
          invalidateProgramTimeZoneCache();
        }
        return result;
      });
    }),
  /** Effective on/off for every optional module (missing row = on). Public so the landing page and
   *  public signup forms can hide a disabled module. */
  features: publicProcedure.query(async ({ ctx }) => ({
    ...(await getFeatures(ctx.db)),
    EMAIL_DELIVERY_AVAILABLE: isEmailDeliveryAvailable("SECURITY"),
  })),

  /** Next-period openings are separate from active intake and have independent save versions. */
  nextRecruitment: adminProcedure.query(async ({ ctx }) => ({
    ...(await readNextRecruitment(ctx.db)),
    canEdit: ["HEAD", "ADMIN", "COORDINATOR"].includes(ctx.session.role),
    canApply: ["HEAD", "ADMIN"].includes(ctx.session.role),
  })),
  prepareNextRecruitment: adminOnlyProcedure
    .input(prepareNextRecruitmentSchema)
    .mutation(({ ctx, input }) =>
      saveNextRecruitment(ctx.db, input, ctx.session.user),
    ),

  /** Immediate, independent intake settings; serialize with submissions and period refresh. */
  setSignupWindow: adminOnlyProcedure
    .input(
      z
        .object({
          audience: z.enum(["tutor", "tutee"]).default("tutee"),
          expectedTermId: z.string().optional(),
          enabled: z.boolean().optional(),
          opensAt: z.date().nullable(),
          closesAt: z.date().nullable().optional(),
          previewUrl: httpUrl.nullable(),
        })
        .superRefine((value, ctx) => {
          if (
            value.opensAt &&
            value.closesAt &&
            value.closesAt <= value.opensAt
          )
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["closesAt"],
              message: "Closing time must be after opening time.",
            });
        }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        // Canonical lock order: program:period -> username-namespace -> User FOR SHARE
        // (matching approval.ts replay and program calendar mutations).
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        const actor = await assertNextRecruitmentActor(
          tx,
          ctx.session.user.id,
          ["ADMIN", "HEAD"],
        );
        const actorName =
          actor.name !== undefined || actor.username !== undefined
            ? (actor.name ?? actor.username ?? null)
            : (ctx.session.user.name ?? null);
        const active = await tx.term.findFirst({
          where: { active: true },
          orderBy: { createdAt: "desc" },
        });
        if (!active)
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "Create an active program period first.",
          });
        if (input.expectedTermId && active.id !== input.expectedTermId)
          throw new TRPCError({
            code: "CONFLICT",
            message: "The program period changed. Reload before saving.",
          });
        const tutor = input.audience === "tutor";
        const closesAt =
          input.closesAt === undefined
            ? tutor
              ? active.tutorSignupClosesAt
              : active.signupClosesAt
            : input.closesAt;
        if (input.opensAt && closesAt && closesAt <= input.opensAt)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Closing time must be after opening time.",
          });
        const updated = !tutor
          ? await updateContinuationOpening(tx, active.id, {
              signupEnabled: input.enabled,
              signupOpensAt: input.opensAt,
              signupClosesAt: input.closesAt,
              signupPreviewUrl: input.previewUrl,
            })
          : await tx.term.update({
              where: { id: active.id },
              data: {
                tutorSignupEnabled: input.enabled,
                tutorSignupOpensAt: input.opensAt,
                tutorSignupClosesAt: input.closesAt,
                tutorSignupPreviewUrl: input.previewUrl,
              },
            });
        await recordAudit(
          {
            userId: ctx.session.user.id,
            userName: actorName,
            role: actor.role,
            action: `Updated ${input.audience} recruitment window`,
            entity: "Term",
            entityId: updated.id,
          },
          tx,
        );
        return updated;
      }),
    ),

  /** Current + staged state and separate proposal/direct capabilities for the Program UI. */
  featureSettings: adminProcedure.query(async ({ ctx }) => {
    const rows = await ctx.db.programFeature.findMany();
    const byKey = new Map(rows.map((r) => [r.key, r]));
    return {
      canEdit: ["ADMIN", "HEAD", "COORDINATOR"].includes(ctx.session.role),
      canApply: ["HEAD", "ADMIN"].includes(ctx.session.role),
      features: FEATURE_KEYS.map((key) => {
        const row = byKey.get(key);
        return {
          key,
          enabled: row?.enabled ?? DEFAULT_FEATURES[key],
          pending: row?.pendingEnabled ?? null,
          revision: row?.revision ?? 0,
        };
      }),
    };
  }),

  /** Admin/Head stage a feature change. It activates at the next program refresh. Setting the
   *  target back to the current effective value clears any pending change. */
  setFeaturePending: adminOnlyProcedure
    .input(
      z.object({
        key: featureKey,
        enabled: z.boolean(),
        expectedRevision: z.number().int().nonnegative().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        if (
          input.key === "EMAIL_2FA" &&
          input.enabled &&
          !isEmailDeliveryAvailable("SECURITY")
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "Configure SMTP before enabling email two-factor authentication.",
          });
        }
        // Every staged module shares refresh's barrier and durable source fence, so
        // an approval's older Serializable snapshot cannot silently miss a new toggle.
        if (input.key === "QUARTER_SYSTEM") await lockNextRecruitment(tx);
        else await lockEntity(tx, "program:period");
        await assertNextRecruitmentActor(tx, ctx.session.user.id, [
          "ADMIN",
          "HEAD",
        ]);
        const existing = await tx.programFeature.findUnique({
          where: { key: input.key },
          select: { enabled: true, pendingEnabled: true, revision: true },
        });
        if (
          input.expectedRevision !== undefined &&
          (existing?.revision ?? 0) !== input.expectedRevision
        ) {
          staleConflict();
        }
        const current = existing?.enabled ?? DEFAULT_FEATURES[input.key];
        const pendingEnabled = input.enabled === current ? null : input.enabled;
        const changed = (existing?.pendingEnabled ?? null) !== pendingEnabled;
        await tx.programFeature.upsert({
          where: { key: input.key },
          update: {
            pendingEnabled,
            updatedByName: ctx.session.user.name,
            ...(changed ? { revision: { increment: 1 } } : {}),
          },
          create: {
            key: input.key,
            enabled: current,
            pendingEnabled,
            revision: changed ? 1 : 0,
            updatedByName: ctx.session.user.name,
          },
        });
        if (changed) await advanceNextRecruitmentFence(tx);
        await recordAudit(
          {
            userId: ctx.session.user.id,
            userName: ctx.session.user.name,
            action: `Staged ${input.key} ${input.enabled ? "on" : "off"} for next refresh`,
            entity: "ProgramFeature",
            entityId: input.key,
          },
          tx,
        );
        return { ok: true };
      }),
    ),
});
