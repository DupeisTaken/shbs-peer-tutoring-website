import { z } from "zod";
import { captchaAction } from "~/lib/captcha";
import {
  nameAccountTypeSchema,
  nameFieldStatesSchema,
} from "~/lib/name-field-policy";
import { prepareNextRecruitmentSchema } from "~/lib/next-recruitment";
import { notificationLockCategories } from "~/lib/notification-categories";
import { setPeriodEndDateInputSchema } from "~/lib/period-end-date";
import { profilePolicySchema } from "~/lib/profile-policy";
import {
  programCalendarDate,
  programCalendarRemove,
  programCalendarWrite,
} from "~/lib/program-calendar";
import { isProgramTimeZone } from "~/lib/program-time";
import { programTimeZoneOptions } from "~/lib/program-time-zone-options";
import { setProgramTimingSettingsInputSchema } from "~/lib/program-timing";
import { tuteeContactConfigInputSchema } from "~/lib/signup-contact-config";
import { fieldStateSchema, signupFormSchema } from "~/lib/signup-fields";
import {
  adminOnlyProcedure,
  adminProcedure,
  createTRPCRouter,
  protectedProcedure,
  publicProcedure,
} from "~/server/api/trpc";
import {
  captchaStatus,
  publicCaptcha,
  verifySignupCaptcha,
} from "~/server/captcha";
import { aliyunProvider } from "~/server/captcha/aliyun";
import { getEmailDeliveryStatus } from "~/server/email/delivery-status";
import { isEmailDeliveryAvailable } from "~/server/email/sender";
import {
  listUncertainEmailDeliveries,
  UNCERTAIN_REVIEW_BATCH_LIMIT,
} from "~/server/email/uncertain-review";
import { getFeatures } from "~/server/program/features";
import {
  getNameFieldPolicy,
  saveNameFieldPolicy,
} from "~/server/program/name-fields";
import {
  readNextRecruitment,
  saveNextRecruitment,
} from "~/server/program/next-recruitment";
import {
  notificationLocksInput,
  saveNotificationLocks,
} from "~/server/program/notification-locks";
import {
  getPeriodEndDateSettings,
  savePeriodEndDate,
} from "~/server/program/period-end-date";
import { getProfilePolicy } from "~/server/program/profile-policy";
import {
  deleteCalendarDay,
  getEmailNotificationSettings,
  getFeatureSettings,
  previewCalendarImpactWithCheck,
  resolveNameFieldsForProfile,
  triggerAcknowledgeUncertainEmails,
  triggerResendStuckEmails,
  writeCalendarDay,
  writeCaptchaSetting,
  writeEmailNotifications,
  writeFeaturePending,
  writeProfilePolicy,
  writeProgramTimeZone,
  writeSecondaryEmailBinding,
  writeSignupContactOptions,
  writeSignupField,
  writeSignupWindow,
} from "~/server/program/settings-writers";
import { getSignupSettingsBundle } from "~/server/program/signup-fields";
import { getProgramTimeZone } from "~/server/program/time-zone";
import {
  getProgramTimingSettings,
  saveProgramTimingSettings,
} from "~/server/program/timing-settings";
import { withSignupAdmission } from "~/server/signup-admission";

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
    .query(({ ctx, input }) =>
      resolveNameFieldsForProfile(
        ctx.db,
        { userId: ctx.session.user.id, role: ctx.session.role },
        input,
      ),
    ),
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
    .query(({ ctx, input }) => previewCalendarImpactWithCheck(ctx.db, input)),
  setCalendarDay: adminOnlyProcedure
    .input(programCalendarWrite)
    .mutation(({ ctx, input }) =>
      writeCalendarDay(ctx.db, ctx.session.user.id, input),
    ),
  removeCalendarDay: adminOnlyProcedure
    .input(programCalendarRemove)
    .mutation(({ ctx, input }) =>
      deleteCalendarDay(ctx.db, ctx.session.user.id, input),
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
      writeCaptchaSetting(ctx.db, ctx.session.user, input),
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
      writeProfilePolicy(ctx.db, ctx.session.user, input),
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
    .mutation(({ ctx, input }) =>
      writeSignupField(ctx.db, ctx.session.user, input),
    ),
  setSignupContactOptions: adminOnlyProcedure
    .input(
      tuteeContactConfigInputSchema
        .extend({
          expectedVersion: z.number().int().min(0),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      writeSignupContactOptions(ctx.db, ctx.session.user, input),
    ),
  // Separate diagnostics keep slow SMTP authentication out of immediate settings reads.
  emailDeliveryStatus: adminProcedure.query(({ ctx }) =>
    getEmailDeliveryStatus(ctx.db),
  ),
  uncertainEmailDeliveries: adminOnlyProcedure.query(({ ctx }) =>
    listUncertainEmailDeliveries(ctx.db),
  ),
  acknowledgeUncertainEmails: adminOnlyProcedure
    .input(
      z
        .object({
          ids: z
            .array(z.string().trim().min(1).max(128))
            .min(1)
            .max(UNCERTAIN_REVIEW_BATCH_LIMIT),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      triggerAcknowledgeUncertainEmails(ctx.db, ctx.session.user, input.ids),
    ),
  resendStuckEmails: adminOnlyProcedure.mutation(({ ctx }) =>
    triggerResendStuckEmails(ctx.db, ctx.session.user),
  ),
  emailNotificationSettings: adminProcedure.query(({ ctx }) =>
    getEmailNotificationSettings(ctx.db, ctx.session.role),
  ),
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
    .mutation(({ ctx, input }) =>
      writeEmailNotifications(ctx.db, ctx.session.user.id, input),
    ),
  // Independent immediate availability setting; Coordinator changes require review.
  setSecondaryEmailBinding: adminOnlyProcedure
    .input(z.object({ enabled: z.boolean(), expectedEnabled: z.boolean() }))
    .mutation(({ ctx, input }) =>
      writeSecondaryEmailBinding(ctx.db, ctx.session.user.id, input),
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
    .mutation(({ ctx, input }) =>
      writeProgramTimeZone(ctx.db, ctx.session.user, input),
    ),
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
      writeSignupWindow(ctx.db, ctx.session.user, input),
    ),

  /** Current + staged state and separate proposal/direct capabilities for the Program UI. */
  featureSettings: adminProcedure.query(({ ctx }) =>
    getFeatureSettings(ctx.db, ctx.session.role),
  ),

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
    .mutation(({ ctx, input }) =>
      writeFeaturePending(ctx.db, ctx.session.user, input),
    ),
});
