import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { DEFAULT_TIME_ZONE } from "~/i18n/config";
import {
  nextRecruitmentRefreshEvidenceSchema,
  prepareNextRecruitmentSchema,
} from "~/lib/next-recruitment";
import {
  notificationCategories,
  notificationLockCategories,
} from "~/lib/notification-categories";
import {
  PERIOD_END_DATE_BEFORE_START_MESSAGE,
  PERIOD_END_DATE_CONFLICT_MESSAGE,
  termDateKey,
} from "~/lib/period-end-date";
import { ALL_GRADES, profilePolicySchema } from "~/lib/profile-policy";
import {
  schoolCalendarHoliday,
  schoolCalendarHolidayReset,
  schoolCalendarHolidayUnionDates,
  schoolCalendarHolidayUpdate,
  schoolCalendarReset,
  schoolCalendarWrite,
} from "~/lib/school-calendar";
import { tuteeContactConfig } from "~/lib/signup-contact-config";
import {
  SIGNUP_FIELDS,
  signupFormSchema,
  signupSettings,
} from "~/lib/signup-fields";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { staleConflict } from "~/server/concurrency";
import {
  lockNextRecruitment,
  validateNextRecruitmentRefresh,
  validateNextRecruitmentWrite,
} from "~/server/program/next-recruitment";
import { canonicalOfferedGrades } from "~/server/program/profile-policy";
import {
  cancelRefreshInput,
  scheduleRefreshInput,
  validateCancelRefresh,
  validateScheduleRefresh,
} from "~/server/program/scheduled-refresh";
import {
  schoolHoursLock,
  validateSchoolHoursSettings,
} from "~/server/school-hours";
import { schoolHoursSettingsInput } from "~/server/school-hours-input";
import { lockEntity } from "~/server/transactions";
import { ProgramFeatureKey, type Prisma } from "../../../../generated/prisma";
import { authoritySnapshot } from "../authority";
import type { TargetCaptureContext } from "./shared";

export async function captureEarlyProgramCalendarTargets(
  ctx: TargetCaptureContext,
): Promise<Record<string, Prisma.InputJsonValue> | null> {
  const { client, operation, input, fields, evidence, capturedTargets } = ctx;
  const includeAuthorityContext = evidence.includeAuthorityContext ?? false;

  if (operation === "schoolHours.save") {
    const proposed = schoolHoursSettingsInput.parse(input);
    await lockEntity(client, schoolHoursLock);
    await validateSchoolHoursSettings(client, proposed);
    const config = await client.schoolHoursSchedule.findUnique({
      where: { id: "program" },
      select: {
        id: true,
        enabled: true,
        recipientEmails: true,
        // Older queued proposals have no metadata field in their captured target.
        ...(proposed.recipientLabels !== undefined
          ? { recipientLabels: true }
          : {}),
        timeZone: true,
        includeStatistics: true,
        dateOverrides: true,
        version: true,
        baselineVersion: true,
        openingReviewedAt: true,
        headReportId: true,
      },
    });
    if ((config?.version ?? 0) !== proposed.expectedVersion)
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "The school report settings changed. Reload before proposing this change.",
      });
    return capturedTargets({
      schoolHoursSchedule: config,
      ...(includeAuthorityContext
        ? { authorityContext: await authoritySnapshot(client) }
        : {}),
    });
  }

  if (operation === "program.prepareNextRecruitment") {
    const proposal = prepareNextRecruitmentSchema.parse(input);
    const evidenceData = await validateNextRecruitmentWrite(client, proposal);
    // The shared target and this audience's version/closing bound own the review.
    // A separate Tutor/Tutee proposal or current-window edit must not invalidate it.
    // The marker distinguishes exact modern evidence from legacy review payloads;
    // live requester/reviewer authority is rechecked by the approval transaction.
    return capturedTargets({
      nextRecruitment: { audience: proposal.audience, ...evidenceData },
      ...(includeAuthorityContext ? { authorityContext: { version: 2 } } : {}),
    });
  }

  if (operation === "admin.scheduleRefresh") {
    const parsed = scheduleRefreshInput.parse(fields);
    const { snapshot, row } = await validateScheduleRefresh(client, parsed);
    return capturedTargets({
      nextRecruitment: snapshot,
      schedule: row,
      ...(includeAuthorityContext ? { authorityContext: { version: 1 } } : {}),
    });
  }

  if (operation === "admin.cancelRefresh") {
    const row = await validateCancelRefresh(
      client,
      cancelRefreshInput.parse(fields),
    );
    return capturedTargets({
      schedule: row,
      ...(includeAuthorityContext ? { authorityContext: { version: 1 } } : {}),
    });
  }

  if (operation === "admin.refresh") {
    const expected = nextRecruitmentRefreshEvidenceSchema.parse(
      fields.expectedPreparation,
    );
    if (fields.expectedTermId !== expected.target.sourceTermId)
      throw new TRPCError({
        code: "CONFLICT",
        message: "NEXT_RECRUITMENT_TARGET_CHANGED",
      });
    // Validate while capturing, not only while replaying: queue middleware runs
    // before the resolver. An already stale/invalid refresh never enters review.
    const evidenceData = await validateNextRecruitmentRefresh(client, expected);
    return capturedTargets({
      nextRecruitment: evidenceData,
      ...(includeAuthorityContext
        ? { authorityContext: await authoritySnapshot(client) }
        : {}),
    });
  }

  return null;
}

export async function guardProgramCalendarTarget(
  ctx: TargetCaptureContext,
): Promise<void> {
  const { client, operation, input, fields, evidence } = ctx;

  if (
    ["program.setCalendarDay", "program.removeCalendarDay"].includes(operation)
  ) {
    const { lockPlanningEntry } = await import("~/server/session-planning");
    await lockPlanningEntry(client);
    await lockEntity(
      client,
      `program-calendar:${z.string().parse(fields.date)}`,
    );
    const notice = await client.programCalendarDay.findUnique({
      where: { date: z.string().parse(fields.date) },
    });
    if (
      (notice?.version ?? 0) !== fields.expectedVersion ||
      (operation === "program.removeCalendarDay" && !notice?.active)
    )
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "The tutoring notice changed. Reload before requesting review.",
      });
    return;
  }

  if (
    ["student.setCalendarDay", "student.resetCalendarDay"].includes(operation)
  ) {
    const calendarInput =
      operation === "student.setCalendarDay"
        ? schoolCalendarWrite.parse(input)
        : schoolCalendarReset.parse(input);
    // Replay retains these locks while the writer reconciles dated plans. Match
    // direct calendar writes before taking the date lock to avoid date → period
    // or session-planning → User lock-order inversion.
    const { lockPlanningEntry } = await import("~/server/session-planning");
    await lockPlanningEntry(client);
    await lockEntity(client, `school-calendar:${calendarInput.date}`);
    const day = await client.schoolCalendarDay.findUnique({
      where: { date: calendarInput.date },
    });
    if ((day?.version ?? 0) !== calendarInput.expectedVersion)
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "The school calendar changed. Reload before requesting review.",
      });
    return;
  }

  if (operation === "student.setCalendarHoliday") {
    const { lockSchoolCalendarHoliday } =
      await import("~/server/program/school-calendar");
    await lockSchoolCalendarHoliday(client, schoolCalendarHoliday.parse(input));
    return;
  }

  if (operation === "student.updateCalendarHoliday") {
    const { lockSchoolCalendarHolidayUpdate } =
      await import("~/server/program/school-calendar");
    await lockSchoolCalendarHolidayUpdate(
      client,
      schoolCalendarHolidayUpdate.parse(input),
    );
    return;
  }

  if (operation === "student.resetCalendarHoliday") {
    const { lockSchoolCalendarHolidayReset } =
      await import("~/server/program/school-calendar");
    await lockSchoolCalendarHolidayReset(
      client,
      schoolCalendarHolidayReset.parse(input),
    );
    return;
  }

  if (operation === "program.setNameFields") {
    await lockUsernameNamespace(client);
    const settings = await client.programSettings.findUnique({
      where: { id: "program" },
      select: { nameFieldsVersion: true },
    });
    if ((settings?.nameFieldsVersion ?? 0) !== fields.expectedVersion)
      throw new TRPCError({
        code: "CONFLICT",
        message: "NAME_FIELD_POLICY_CHANGED",
      });
    return;
  }

  if (operation === "program.setCaptcha" && !evidence.prelockedScope) {
    await lockEntity(client, "program:captcha");
    return;
  }

  if (operation === "program.setProfilePolicy") {
    await lockUsernameNamespace(client);
    await lockEntity(client, "program:profile-policy");
    return;
  }

  if (operation === "program.setSignupField") {
    const form = signupFormSchema.parse(fields.form);
    const fieldKey = z.string().parse(fields.field);
    const fieldDef = SIGNUP_FIELDS[form].find(
      (entry) => entry.key === fieldKey,
    );
    if (!fieldDef || fieldDef.locked)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "This field is locked or does not exist.",
      });
    if (!evidence.prelockedScope) {
      await lockEntity(client, "signup-fields");
    }
    return;
  }

  if (
    operation === "program.setSignupContactOptions" &&
    !evidence.prelockedScope
  ) {
    await lockEntity(client, "signup-fields");
    return;
  }

  if (operation === "program.setEmailNotifications") {
    await lockUsernameNamespace(client);
    await lockEntity(client, "email-notifications-setting");
    return;
  }

  if (
    operation === "program.setNotificationLocks" &&
    !evidence.prelockedScope
  ) {
    await lockUsernameNamespace(client);
    await lockEntity(client, "email-notifications-setting");
    return;
  }

  if (
    operation === "program.setSecondaryEmailBinding" &&
    !evidence.prelockedScope
  ) {
    await lockUsernameNamespace(client);
    await lockEntity(client, "secondary-email-binding-setting");
    return;
  }

  if (operation === "program.setTimeZone" && !evidence.prelockedScope) {
    await lockNextRecruitment(client);
    return;
  }

  if (operation === "program.setTimingSettings" && !evidence.prelockedScope) {
    await lockUsernameNamespace(client);
    await lockEntity(client, "program:timing-settings");
    return;
  }

  if (operation === "program.setFeaturePending" && !evidence.prelockedScope) {
    const featureKey = z.nativeEnum(ProgramFeatureKey).parse(fields.key);
    if (featureKey === "QUARTER_SYSTEM") await lockNextRecruitment(client);
    else await lockEntity(client, "program:period");
    return;
  }

  if (
    (operation === "program.setSignupWindow" ||
      operation === "program.setPeriodEndDate") &&
    !evidence.prelockedScope
  ) {
    await lockEntity(client, "program:period");
  }
}

export async function captureProgramCalendarPreAuthorityTargets(
  ctx: TargetCaptureContext,
  targets: Record<string, unknown>,
): Promise<void> {
  const { client, primary, fields } = ctx;
  if (primary === "ProgramCalendarDay") {
    const notices = await client.programCalendarDay.findMany({
      where: { date: z.string().parse(fields.date) },
    });
    // Backfilled single-day rows keep pre-migration approval fingerprints. A real
    // range retains its endpoint; every later edit also advances the row version.
    targets.programCalendar = notices.map(
      ({ endDate, schedulingEffect, ...notice }) => ({
        ...notice,
        ...(endDate === notice.date ? {} : { endDate }),
        // Additive default preserves unchanged pre-policy approval fingerprints.
        ...(schedulingEffect === "NOTICE" ? {} : { schedulingEffect }),
      }),
    );
  }
}

export async function captureProgramCalendarTargets(
  ctx: TargetCaptureContext,
  targets: Record<string, unknown>,
): Promise<void> {
  const { client, operation, primary, fields } = ctx;

  if (primary === "ProgramSettings") {
    const settings = await client.programSettings.findUnique({
      where: { id: "program" },
    });
    if (
      operation === "program.setCaptcha" &&
      typeof fields.expectedVersion === "number" &&
      (settings?.captchaVersion ?? 0) !== fields.expectedVersion
    ) {
      throw new TRPCError({ code: "CONFLICT", message: "CAPTCHA_CHANGED" });
    }
    if (
      operation === "program.setProfilePolicy" &&
      fields.expectedPolicy !== undefined
    ) {
      const expectedPolicy = profilePolicySchema.parse(fields.expectedPolicy);
      const beforePolicy = {
        requireLatinNames: true,
        requireLatinLegalNames: false,
        usePreferredNames: settings?.usePreferredNames ?? true,
        showAlternateNames: settings?.showAlternateNames ?? false,
        offeredGrades: canonicalOfferedGrades(
          settings?.offeredGrades ?? ALL_GRADES,
        ),
      };
      if (JSON.stringify(beforePolicy) !== JSON.stringify(expectedPolicy))
        throw new TRPCError({
          code: "CONFLICT",
          message: "PROFILE_POLICY_CHANGED",
        });
    }
    if (
      operation === "program.setSignupField" &&
      typeof fields.expectedState === "string"
    ) {
      const form = signupFormSchema.parse(fields.form);
      const fieldKey = z.string().parse(fields.field);
      const currentState = signupSettings(settings?.signupFields)[form][
        fieldKey
      ];
      if (currentState !== fields.expectedState)
        throw new TRPCError({
          code: "CONFLICT",
          message: "The field changed. Reload settings and try again.",
        });
    }
    if (
      operation === "program.setSignupContactOptions" &&
      typeof fields.expectedVersion === "number"
    ) {
      const currentConfig = tuteeContactConfig(settings?.signupFields);
      if (currentConfig.version !== fields.expectedVersion)
        throw new TRPCError({
          code: "CONFLICT",
          message: "Contact options changed. Reload settings and try again.",
        });
    }
    if (
      operation === "program.setEmailNotifications" &&
      typeof fields.expectedEnabled === "boolean" &&
      (settings?.emailNotificationsEnabled ?? false) !== fields.expectedEnabled
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "The setting changed. Reload and try again.",
      });
    }
    if (
      operation === "program.setNotificationLocks" &&
      fields.expectedCategories !== undefined
    ) {
      const { notificationLocksInput } =
        await import("~/server/program/notification-locks");
      const parsed = notificationLocksInput.parse(fields);
      const before = notificationLockCategories(settings?.notificationLocks);
      const lockRecord = (rows: typeof before) =>
        Object.fromEntries(
          notificationCategories.map((category) => {
            const row = rows.find((entry) => entry.category === category)!;
            return [
              category,
              { badgeLocked: row.badgeLocked, emailLocked: row.emailLocked },
            ];
          }),
        );
      if (
        JSON.stringify(lockRecord(before)) !==
        JSON.stringify(lockRecord(parsed.expectedCategories))
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "Notification requirements changed. Reload settings and try again.",
        });
      }
    }
    if (
      operation === "program.setSecondaryEmailBinding" &&
      typeof fields.expectedEnabled === "boolean" &&
      (settings?.secondaryEmailBindingEnabled ?? true) !==
        fields.expectedEnabled
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "The setting changed. Reload and try again.",
      });
    }
    if (
      operation === "program.setTimeZone" &&
      typeof fields.expectedTimeZone === "string" &&
      (settings?.timeZone ?? DEFAULT_TIME_ZONE) !== fields.expectedTimeZone
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "The program time zone changed. Reload and review the latest setting.",
      });
    }
    if (
      operation === "program.setTimingSettings" &&
      typeof fields.expectedVersion === "number" &&
      (settings?.timingIntervalsVersion ?? 0) !== fields.expectedVersion
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "Time interval settings changed. Reload and try again.",
      });
    }
    targets.programSettings = settings;
    return;
  }

  if (primary === "ProgramFeature") {
    const featureKey = z.nativeEnum(ProgramFeatureKey).parse(fields.key);
    if (
      operation === "program.setFeaturePending" &&
      typeof fields.expectedRevision === "number"
    ) {
      const rows = await client.programFeature.findMany({
        where: { key: featureKey },
      });
      if ((rows[0]?.revision ?? 0) !== fields.expectedRevision) {
        staleConflict();
      }
      targets.programFeature = rows.map(
        ({ revision: _revision, ...row }) => row,
      );
    } else {
      targets.programFeature = await client.programFeature.findMany({
        where: { key: featureKey },
        omit: { revision: true },
      });
    }
    return;
  }

  if (primary === "Term") {
    const active = await client.term.findFirst({
      where: { active: true },
      orderBy: { createdAt: "desc" },
      omit: {
        nextRecruitmentRevision: true,
        signupOpeningStateSince: true,
        signupFirstOpenedAt: true,
        continuationSourceTermId: true,
        continuationQuarterTransition: true,
      },
    });
    if (
      operation === "program.setSignupWindow" ||
      operation === "program.setPeriodEndDate"
    ) {
      if (!active)
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Create an active program period first.",
        });
      if (
        typeof fields.expectedTermId === "string" &&
        fields.expectedTermId.length > 0 &&
        active.id !== fields.expectedTermId
      )
        throw new TRPCError({
          code: "CONFLICT",
          message: "The program period changed. Reload before saving.",
        });
      if (operation === "program.setPeriodEndDate") {
        const currentEndDate = termDateKey(active.endDate);
        const expectedEndDate =
          typeof fields.expectedEndDate === "string"
            ? fields.expectedEndDate
            : null;
        if (currentEndDate !== expectedEndDate) {
          throw new TRPCError({
            code: "CONFLICT",
            message: PERIOD_END_DATE_CONFLICT_MESSAGE,
          });
        }
        const currentStartDate = termDateKey(active.startDate);
        if (
          typeof fields.endDate === "string" &&
          currentStartDate &&
          fields.endDate < currentStartDate
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: PERIOD_END_DATE_BEFORE_START_MESSAGE,
          });
        }
      }
    }
    targets.term =
      operation === "program.setPeriodEndDate" && active
        ? {
            ...active,
            startDate: termDateKey(active.startDate),
            endDate: termDateKey(active.endDate),
          }
        : active;
    return;
  }

  if (primary === "SchoolCalendarDay") {
    targets.calendar = await client.schoolCalendarDay.findMany({
      where:
        operation === "student.setCalendarHoliday" ||
        operation === "student.resetCalendarHoliday"
          ? {
              date: {
                gte: z.string().parse(fields.from),
                lte: z.string().parse(fields.to),
              },
            }
          : operation === "student.updateCalendarHoliday"
            ? {
                date: {
                  in: schoolCalendarHolidayUnionDates(
                    z.string().parse(fields.originalFrom),
                    z.string().parse(fields.originalTo),
                    z.string().parse(fields.from),
                    z.string().parse(fields.to),
                  ),
                },
              }
            : { date: z.string().parse(fields.date) },
      orderBy: { date: "asc" },
    });
    return;
  }

  if (primary === "StudentSettings") {
    if (operation === "student.setFeedbackSettings") {
      await lockEntity(client, "student-settings:program");
    }
    const settingsRows = await client.studentSettings.findMany({
      where: { id: "program" },
    });
    if (
      operation === "student.setFeedbackSettings" &&
      typeof fields.expectedShare === "boolean"
    ) {
      const currentShare = settingsRows[0]?.shareFeedbackWithTutors ?? false;
      if (currentShare !== fields.expectedShare)
        throw new TRPCError({
          code: "CONFLICT",
          message: "The setting changed. Reload and try again.",
        });
    }
    targets.settings = settingsRows;
  }
}
