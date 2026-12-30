import { TRPCError } from "@trpc/server";
import type { z } from "zod";
import type {
  programCalendarRemove,
  programCalendarWrite,
} from "~/lib/program-calendar";
import type { profilePolicySchema } from "~/lib/profile-policy";
import type { tuteeContactConfigInputSchema } from "~/lib/signup-contact-config";
import {
  SIGNUP_FIELDS,
  type fieldStateSchema,
  type signupFormSchema,
} from "~/lib/signup-fields";
import { recordAudit } from "~/server/audit/log";
import { lockUsernameNamespace } from "~/server/auth/username";
import { aliyunProvider } from "~/server/captcha/aliyun";
import { captchaStatus } from "~/server/captcha";
import { staleConflict } from "~/server/concurrency";
import {
  databaseScope,
  deferUntilCommit,
  runWithAfterCommitScope,
} from "~/server/db-scope";
import { resendStuckEmails } from "~/server/email/resend-stuck";
import { acknowledgeUncertainEmails } from "~/server/email/uncertain-review";
import { isEmailDeliveryAvailable } from "~/server/email/sender";
import {
  removeProgramCalendar,
  saveProgramCalendar,
} from "~/server/program/calendar";
import { updateContinuationOpening } from "~/server/program/continuation-opening";
import { DEFAULT_FEATURES, FEATURE_KEYS } from "~/server/program/features";
import {
  allocateNameFallbacks,
  getNameFieldPolicy,
} from "~/server/program/name-fields";
import {
  advanceNextRecruitmentFence,
  assertNextRecruitmentActor,
  lockNextRecruitment,
} from "~/server/program/next-recruitment";
import { getProfilePolicy } from "~/server/program/profile-policy";
import { getSignupSettingsBundle } from "~/server/program/signup-fields";
import {
  getProgramTimeZone,
  invalidateProgramTimeZoneCache,
} from "~/server/program/time-zone";
import { previewProgramCalendarImpact } from "~/server/session-planning";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
} from "~/server/transactions";

type Actor = { id: string; name?: string | null };

export async function resolveNameFieldsForProfile(
  db: DomainDb,
  session: { userId: string; role: string },
  input: { userId?: string; tutorId?: string; tuteeId?: string },
) {
  const targeted = input.userId ?? input.tutorId ?? input.tuteeId;
  if (
    targeted &&
    input.userId !== session.userId &&
    !["HEAD", "ADMIN", "COORDINATOR"].includes(session.role)
  )
    throw new TRPCError({ code: "FORBIDDEN" });
  const user = await db.user.findFirst({
    where: input.userId
      ? { id: input.userId }
      : input.tutorId
        ? { tutorId: input.tutorId }
        : input.tuteeId
          ? { studentId: input.tuteeId }
          : { id: session.userId },
    select: { role: true },
  });
  const accountType = user?.role ?? (input.tuteeId ? "STUDENT" : "TUTOR");
  const policy = await getNameFieldPolicy(db);
  return {
    accountType,
    states: policy.policies[accountType],
    version: policy.version,
  };
}

export async function previewCalendarImpactWithCheck(
  db: DomainDb,
  input: {
    date: string;
    endDate: string;
    schedulingEffect?: "NOTICE" | "PAUSE_REGULAR";
    expectedVersion: number;
    remove?: boolean;
  },
) {
  const current = await db.programCalendarDay.findUnique({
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
  return previewProgramCalendarImpact(db, input);
}

export async function writeCalendarDay(
  db: DomainDb,
  actorId: string,
  input: z.infer<typeof programCalendarWrite>,
) {
  return inTransaction(db, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await assertNextRecruitmentActor(tx, actorId, ["ADMIN", "HEAD"]);
    return saveProgramCalendar(tx, input);
  });
}

export async function deleteCalendarDay(
  db: DomainDb,
  actorId: string,
  input: z.infer<typeof programCalendarRemove>,
) {
  return inTransaction(db, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await assertNextRecruitmentActor(tx, actorId, ["ADMIN", "HEAD"]);
    return removeProgramCalendar(tx, input);
  });
}

export async function writeCaptchaSetting(
  db: DomainDb,
  actor: Actor,
  input: { enabled: boolean; expectedVersion: number },
) {
  return inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    await lockEntity(tx, "program:captcha");
    await assertNextRecruitmentActor(tx, actor.id, ["ADMIN", "HEAD"]);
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
        userId: actor.id,
        userName: actor.name,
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
  });
}

export async function writeProfilePolicy(
  db: DomainDb,
  actor: Actor,
  input: z.infer<typeof profilePolicySchema> & {
    expectedPolicy: z.infer<typeof profilePolicySchema>;
  },
) {
  return inTransaction(db, async (tx) => {
    // Match canonical replay lock order (approval.ts): username-namespace ->
    // program:profile-policy -> EXCLUSIVE table locks before any User/Tutor/Tutee access.
    await lockUsernameNamespace(tx);
    await lockEntity(tx, "program:profile-policy");
    // EXCLUSIVE also fences SELECT FOR UPDATE profile locks. Take it before checking
    // the live actor's User row to avoid a ROW SHARE -> EXCLUSIVE lock upgrade.
    await tx.$executeRaw`LOCK TABLE "User", "Tutor", "Tutee" IN EXCLUSIVE MODE`;
    await assertNextRecruitmentActor(tx, actor.id, ["ADMIN", "HEAD"]);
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
        userId: actor.id,
        userName: actor.name,
        entity: "ProgramSettings",
        entityId: "program",
        operation: "program.setProfilePolicy",
        action: "Changed name display and grade settings",
        details: { before, after, existingRecordsPreserved: true },
      },
    });
    return after;
  });
}

export async function writeSignupField(
  db: DomainDb,
  actor: Actor,
  input: {
    form: z.infer<typeof signupFormSchema>;
    field: string;
    state: z.infer<typeof fieldStateSchema>;
    expectedState: z.infer<typeof fieldStateSchema>;
  },
) {
  return inTransaction(db, async (tx) => {
    const field = SIGNUP_FIELDS[input.form].find(
      (item) => item.key === input.field,
    );
    if (!field || field.locked)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "This field is locked or does not exist.",
      });
    await lockUsernameNamespace(tx);
    await lockEntity(tx, "signup-fields");
    await assertNextRecruitmentActor(tx, actor.id, ["ADMIN", "HEAD"]);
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
        userId: actor.id,
        userName: actor.name,
        entity: "ProgramSettings",
        entityId: "program",
        operation: "program.setSignupField",
        action: "Changed signup field",
        details: { ...input, before, existingSubmissionsPreserved: true },
      },
    });
    return { ok: true };
  });
}

export async function writeSignupContactOptions(
  db: DomainDb,
  actor: Actor,
  input: z.infer<typeof tuteeContactConfigInputSchema> & {
    expectedVersion: number;
  },
) {
  return inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    await lockEntity(tx, "signup-fields");
    await assertNextRecruitmentActor(tx, actor.id, ["ADMIN", "HEAD"]);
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
        userId: actor.id,
        userName: actor.name,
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
  });
}

export async function triggerResendStuckEmails(db: DomainDb, actor: Actor) {
  return inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    await lockEntity(tx, "email-notifications-setting");
    await assertNextRecruitmentActor(tx, actor.id, ["ADMIN", "HEAD"]);
    return resendStuckEmails(tx, actor);
  });
}

export async function triggerAcknowledgeUncertainEmails(
  db: DomainDb,
  actor: Actor,
  ids: readonly string[],
) {
  return inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    await lockEntity(tx, "email-notifications-setting");
    const liveActor = await assertNextRecruitmentActor(tx, actor.id, [
      "ADMIN",
      "HEAD",
    ]);
    const actorName =
      liveActor.name !== undefined || liveActor.username !== undefined
        ? (liveActor.name ?? liveActor.username ?? null)
        : (actor.name ?? null);
    return acknowledgeUncertainEmails(
      tx,
      { id: actor.id, name: actorName },
      ids,
    );
  });
}

export async function getEmailNotificationSettings(db: DomainDb, role: string) {
  const settings = await db.programSettings.findUnique({
    where: { id: "program" },
  });
  const failed = await db.emailDelivery.count({
    where: { status: "FAILED" },
  });
  return {
    enabled: settings?.emailNotificationsEnabled ?? false,
    secondaryEmailBindingEnabled: settings?.secondaryEmailBindingEnabled ?? true,
    canEdit: ["HEAD", "ADMIN", "COORDINATOR"].includes(role),
    canApply: ["HEAD", "ADMIN"].includes(role),
    deliveryAvailable: isEmailDeliveryAvailable("PROGRAM"),
    failed,
  };
}

export async function writeEmailNotifications(
  db: DomainDb,
  actorId: string,
  input: { enabled: boolean; expectedEnabled: boolean },
) {
  return inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    await lockEntity(tx, "email-notifications-setting");
    await assertNextRecruitmentActor(tx, actorId, ["ADMIN", "HEAD"]);
    const settings = await tx.programSettings.findUnique({
      where: { id: "program" },
    });
    if ((settings?.emailNotificationsEnabled ?? false) !== input.expectedEnabled)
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
    const now = new Date();
    // Drop only optional backlog on disable; mandatory security alerts must still be delivered.
    if (!input.enabled) {
      await tx.emailDelivery.updateMany({
        where: {
          status: "PENDING",
          category: {
            notIn: ["security", "request_service", "school_hours"],
          },
        },
        data: { status: "SKIPPED", completedAt: now, leaseUntil: null },
      });
      // Issued school instructions retain their baseline and receipt. Mail
      // availability blocks immediate/already-due deliveries, while future-scheduled
      // recipient reminders remain PENDING to be evaluated at their actual due time.
      await tx.emailDelivery.updateMany({
        where: {
          status: "PENDING",
          category: "school_hours",
          OR: [
            { schoolHoursScheduledFor: null },
            { schoolHoursScheduledFor: { lte: now } },
          ],
        },
        data: {
          status: "BLOCKED",
          completedAt: now,
          leaseUntil: null,
          lastError: "EMAIL_OFF",
        },
      });
    } else {
      // Unblock any future-scheduled school_hours recipient reminders that were
      // previously marked BLOCKED (EMAIL_OFF) before their scheduled due time.
      await tx.emailDelivery.updateMany({
        where: {
          status: "BLOCKED",
          category: "school_hours",
          lastError: "EMAIL_OFF",
          schoolHoursReminderSourceId: { not: null },
          schoolHoursScheduledFor: { gt: now },
        },
        data: {
          status: "PENDING",
          completedAt: null,
          leaseUntil: null,
          lastError: null,
        },
      });
    }
    return { ok: true };
  });
}

export async function writeSecondaryEmailBinding(
  db: DomainDb,
  actorId: string,
  input: { enabled: boolean; expectedEnabled: boolean },
) {
  return inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    await lockEntity(tx, "secondary-email-binding-setting");
    await assertNextRecruitmentActor(tx, actorId, ["ADMIN", "HEAD"]);
    const settings = await tx.programSettings.findUnique({
      where: { id: "program" },
    });
    if (
      (settings?.secondaryEmailBindingEnabled ?? true) !== input.expectedEnabled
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
  });
}

export async function writeProgramTimeZone(
  db: DomainDb,
  actor: Actor,
  input: { timeZone: string; expectedTimeZone: string },
) {
  return runWithAfterCommitScope(db, async () => {
    let changed = false;
    let deferred = false;
    const result = await inTransaction(db, async (tx) => {
      // Period first matches preparation/refresh; changing the display zone never
      // rewrites saved instants, but an older entered-time review must be reloaded.
      await lockNextRecruitment(tx);
      await assertNextRecruitmentActor(tx, actor.id, ["ADMIN", "HEAD"]);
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
          userId: actor.id,
          userName: actor.name,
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
      "$connect" in db &&
      !databaseScope.getStore()
    ) {
      invalidateProgramTimeZoneCache();
    }
    return result;
  });
}

export async function writeSignupWindow(
  db: DomainDb,
  actor: Actor,
  input: {
    audience: "tutor" | "tutee";
    expectedTermId?: string;
    enabled?: boolean;
    opensAt: Date | null;
    closesAt?: Date | null;
    previewUrl: string | null;
  },
) {
  return inTransaction(db, async (tx) => {
    // Canonical lock order: program:period -> username-namespace -> User FOR SHARE
    // (matching approval.ts replay and program calendar mutations).
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    const liveActor = await assertNextRecruitmentActor(tx, actor.id, [
      "ADMIN",
      "HEAD",
    ]);
    const actorName =
      liveActor.name !== undefined || liveActor.username !== undefined
        ? (liveActor.name ?? liveActor.username ?? null)
        : (actor.name ?? null);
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
        userId: actor.id,
        userName: actorName,
        role: liveActor.role,
        action: `Updated ${input.audience} recruitment window`,
        entity: "Term",
        entityId: updated.id,
      },
      tx,
    );
    return updated;
  });
}

export async function getFeatureSettings(db: DomainDb, role: string) {
  const rows = await db.programFeature.findMany();
  const byKey = new Map(rows.map((r) => [r.key, r]));
  return {
    canEdit: ["ADMIN", "HEAD", "COORDINATOR"].includes(role),
    canApply: ["HEAD", "ADMIN"].includes(role),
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
}

export async function writeFeaturePending(
  db: DomainDb,
  actor: Actor,
  input: {
    key: (typeof FEATURE_KEYS)[number];
    enabled: boolean;
    expectedRevision?: number;
  },
) {
  return inTransaction(db, async (tx) => {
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
    await assertNextRecruitmentActor(tx, actor.id, ["ADMIN", "HEAD"]);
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
        updatedByName: actor.name,
        ...(changed ? { revision: { increment: 1 } } : {}),
      },
      create: {
        key: input.key,
        enabled: current,
        pendingEnabled,
        revision: changed ? 1 : 0,
        updatedByName: actor.name,
      },
    });
    if (changed) await advanceNextRecruitmentFence(tx);
    await recordAudit(
      {
        userId: actor.id,
        userName: actor.name,
        action: `Staged ${input.key} ${input.enabled ? "on" : "off"} for next refresh`,
        entity: "ProgramFeature",
        entityId: input.key,
      },
      tx,
    );
    return { ok: true };
  });
}
