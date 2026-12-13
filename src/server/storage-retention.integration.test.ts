import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "~/server/db";
import {
  PROTECTED_EMAIL_DELIVERY_STATUSES,
  RETENTION_TABLES,
  runStorageRetentionSweep,
} from "~/server/storage-retention";
import { resetTestDatabase } from "~/test/db-reset";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const NOW = new Date("2026-12-11T03:00:00.000Z");

const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY_MS);
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * HOUR_MS);
const daysAhead = (days: number) => new Date(NOW.getTime() + days * DAY_MS);

beforeEach(async () => {
  await resetTestDatabase(db);
});

afterAll(async () => {
  await db.$disconnect();
});

describe("runStorageRetentionSweep (PostgreSQL integration)", () => {
  it("executes all 14 retention DELETE statements against real PostgreSQL and preserves active/tracked rows", async () => {
    const user = await db.user.create({
      data: {
        id: "ret-user-1",
        email: "ret-user@example.test",
        name: "Retention User",
        role: "STUDENT",
      },
    });
    const term = await db.term.create({
      data: {
        id: "ret-term-1",
        schoolYear: "26-27",
        quarter: "Q1",
        name: "Q1",
        active: true,
      },
    });
    const survey = await db.studentSurvey.create({
      data: {
        id: "ret-survey-1",
        intakeTermId: term.id,
        email: "ret-tutee@example.test",
        payload: {},
        policyRevision: "v1",
        policySnapshot: {},
        tokenHash: "ret-survey-token-hash",
        expiresAt: daysAhead(1),
      },
    });

    // 1. EmailVerificationCode: expired > 24h vs fresh
    await db.emailVerificationCode.createMany({
      data: [
        {
          id: "evc-old",
          userId: user.id,
          codeHash: "h1",
          expiresAt: hoursAgo(25),
        },
        {
          id: "evc-consumed-old",
          userId: user.id,
          codeHash: "h2",
          expiresAt: daysAhead(1),
          consumedAt: hoursAgo(25),
        },
        {
          id: "evc-fresh",
          userId: user.id,
          codeHash: "h3",
          expiresAt: hoursAgo(12),
        },
      ],
    });

    // 2. PasswordResetToken: expired > 24h vs fresh
    await db.passwordResetToken.createMany({
      data: [
        {
          id: "prt-old",
          userId: user.id,
          tokenHash: "prt-h1",
          expiresAt: hoursAgo(25),
        },
        {
          id: "prt-fresh",
          userId: user.id,
          tokenHash: "prt-h2",
          expiresAt: daysAhead(1),
        },
      ],
    });

    // 3. StudentActionConfirmation: expired or used > 1h vs active
    await db.studentActionConfirmation.createMany({
      data: [
        {
          id: "sac-expired",
          userId: user.id,
          action: "WITHDRAW",
          target: "t1",
          readyAt: hoursAgo(2),
          expiresAt: hoursAgo(1),
        },
        {
          id: "sac-used-old",
          userId: user.id,
          action: "WITHDRAW",
          target: "t2",
          readyAt: hoursAgo(3),
          expiresAt: daysAhead(1),
          usedAt: hoursAgo(2),
        },
        {
          id: "sac-active",
          userId: user.id,
          action: "WITHDRAW",
          target: "t3",
          readyAt: hoursAgo(1),
          expiresAt: daysAhead(1),
        },
      ],
    });

    // 4-8. Rate-limit / lease / captcha tables
    await db.signupQuota.createMany({
      data: [
        { key: "sq-old", count: 1, expiresAt: hoursAgo(1) },
        { key: "sq-fresh", count: 1, expiresAt: daysAhead(1) },
      ],
    });
    await db.signupLease.createMany({
      data: [
        { slot: "sl-old", owner: "o1", expiresAt: hoursAgo(1) },
        { slot: "sl-fresh", owner: "o2", expiresAt: daysAhead(1) },
      ],
    });
    await db.captchaProof.createMany({
      data: [
        { key: "cp-old", expiresAt: hoursAgo(1) },
        { key: "cp-fresh", expiresAt: daysAhead(1) },
      ],
    });
    await db.captchaGrant.createMany({
      data: [
        {
          tokenHash: "cg-old",
          action: "signup",
          identityHash: "id1",
          scene: "s1",
          version: 1,
          expiresAt: hoursAgo(1),
        },
        {
          tokenHash: "cg-fresh",
          action: "signup",
          identityHash: "id2",
          scene: "s1",
          version: 1,
          expiresAt: daysAhead(1),
        },
      ],
    });
    await db.publicApplicationRateLimit.createMany({
      data: [
        { key: "parl-old", count: 2, resetsAt: daysAgo(8) },
        { key: "parl-fresh", count: 2, resetsAt: daysAgo(2) },
      ],
    });

    // 9-11. Signup staging tables
    await db.crewSignupVerification.createMany({
      data: [
        {
          id: "csv-old",
          email: "csv-old@example.test",
          codeHash: "h1",
          codeExpiresAt: daysAgo(8),
        },
        {
          id: "csv-fresh",
          email: "csv-fresh@example.test",
          codeHash: "h2",
          codeExpiresAt: daysAgo(2),
        },
      ],
    });
    await db.viewerSignup.createMany({
      data: [
        {
          id: "vs-old",
          email: "vs-old@example.test",
          name: "Old Viewer",
          affiliation: "Parent",
          codeHash: "h1",
          codeExpiresAt: daysAgo(8),
        },
        {
          id: "vs-fresh",
          email: "vs-fresh@example.test",
          name: "Fresh Viewer",
          affiliation: "Parent",
          codeHash: "h2",
          codeExpiresAt: daysAhead(1),
        },
      ],
    });
    await db.studentSignup.createMany({
      data: [
        {
          email: "ss-old@example.test",
          name: "Old Student",
          codeHash: "h1",
          expiresAt: daysAgo(8),
        },
        {
          email: "ss-fresh@example.test",
          name: "Fresh Student",
          codeHash: "h2",
          expiresAt: daysAhead(1),
        },
      ],
    });

    // 12. StudentSignupIntent: expired uncompleted pruned; completed or RecoveryTracked preserved
    await db.studentSignupIntent.createMany({
      data: [
        {
          id: "ssi-old-prunable",
          keyHash: "kh-1",
          inputHash: "ih-1",
          email: "ssi1@example.test",
          surveyId: survey.id,
          expectedVersion: 1,
          payload: {},
          policySnapshot: {},
          tokenHash: "th-1",
          expiresAt: daysAgo(8),
        },
        {
          id: "ssi-old-completed",
          keyHash: "kh-2",
          inputHash: "ih-2",
          email: "ssi2@example.test",
          surveyId: survey.id,
          expectedVersion: 1,
          payload: {},
          policySnapshot: {},
          tokenHash: "th-2",
          expiresAt: daysAgo(8),
          completedAt: daysAgo(9),
        },
        {
          id: "ssi-old-tracked",
          keyHash: "kh-3",
          inputHash: "ih-3",
          email: "ssi3@example.test",
          surveyId: survey.id,
          expectedVersion: 1,
          payload: {},
          policySnapshot: {},
          tokenHash: "th-3",
          expiresAt: daysAgo(8),
        },
      ],
    });
    await db.recoveryTrackedEntity.create({
      data: {
        actionId: "act-1",
        entity: "StudentSignupIntent",
        recordId: "ssi-old-tracked",
      },
    });

    // 13. SessionCalendarToken: revoked > 30d pruned; active or RecoveryTracked preserved
    await db.sessionCalendarToken.createMany({
      data: [
        {
          id: "sct-revoked-old",
          userId: user.id,
          tokenHash: "sct-h1",
          revokedAt: daysAgo(31),
        },
        {
          id: "sct-revoked-tracked",
          userId: user.id,
          tokenHash: "sct-h2",
          revokedAt: daysAgo(31),
        },
        {
          id: "sct-active",
          userId: user.id,
          tokenHash: "sct-h3",
          revokedAt: null,
        },
      ],
    });
    await db.recoveryTrackedEntity.create({
      data: {
        actionId: "act-1",
        entity: "SessionCalendarToken",
        recordId: "sct-revoked-tracked",
      },
    });

    // 14. EmailDelivery: simple prunable row to prove all 14 tables execute
    await db.emailDelivery.create({
      data: {
        id: "ed-prunable-basic",
        category: "messages",
        event: "MESSAGE_RECEIVED",
        recipient: "ret-user@example.test",
        status: "SENT",
        createdAt: daysAgo(100),
        completedAt: daysAgo(100),
        attemptStartedAt: daysAgo(100),
      },
    });

    const summary = await runStorageRetentionSweep(db, { now: NOW });

    expect(summary.stoppedEarly).toBe(false);
    expect(summary.skippedByLock).toEqual([]);
    for (const table of RETENTION_TABLES) {
      expect(summary.deletedByTable[table], `table ${table}`).toBeGreaterThan(0);
    }
    expect(summary.deletedByTable.EmailVerificationCode).toBe(2);
    expect(summary.deletedByTable.PasswordResetToken).toBe(1);
    expect(summary.deletedByTable.StudentActionConfirmation).toBe(2);
    expect(summary.deletedByTable.StudentSignupIntent).toBe(1);
    expect(summary.deletedByTable.SessionCalendarToken).toBe(1);
    expect(summary.deletedByTable.EmailDelivery).toBe(1);

    // Remaining rows must be the exact protected/fresh set.
    expect(
      (await db.studentSignupIntent.findMany({ select: { id: true } }))
        .map((r) => r.id)
        .sort(),
    ).toEqual(["ssi-old-completed", "ssi-old-tracked"]);
    expect(
      (await db.sessionCalendarToken.findMany({ select: { id: true } }))
        .map((r) => r.id)
        .sort(),
    ).toEqual(["sct-active", "sct-revoked-tracked"]);
  });

  it("guards attemptStartedAt on non-SENT EmailDelivery rows, enforces tiered grace windows, and preserves every referenced/protected row", async () => {
    const base = {
      event: "TEST_EVENT",
      recipient: "recipient@example.test",
      createdAt: daysAgo(200),
      completedAt: daysAgo(200),
    };

    const schoolSchedule = await db.schoolHoursSchedule.create({
      data: { id: "program" },
    });
    const monthlySchedule = await db.monthlyHoursSchedule.create({
      data: { id: "program" },
    });
    const schoolReport = await db.schoolHoursReport.create({
      data: {
        id: "ret-school-report",
        scheduleId: schoolSchedule.id,
        month: "2026-05",
        revision: 1,
        configVersion: 1,
        baselineVersion: 1,
        timeZone: "Asia/Shanghai",
        snapshot: {},
        sourceBaseline: {},
        intendedRecipients: ["office@example.test"],
        contentHash: "b".repeat(64),
        generationKey: "ret-school-gen-key",
        generationHash: "c".repeat(64),
        linkTokenHash: "a".repeat(64),
      },
    });
    const monthlyReport = await db.monthlyHoursReport.create({
      data: {
        id: "ret-monthly-report",
        scheduleId: monthlySchedule.id,
        month: "2026-05",
        revision: 1,
        configVersion: 1,
        timeZone: "Asia/Shanghai",
        contentHash: "d".repeat(64),
        snapshot: {},
        intendedRecipients: [],
        generationKey: "ret-monthly-gen-key",
        generationHash: "e".repeat(64),
      },
    });

    // Rows that MUST be preserved
    const preservedIds: string[] = [
      // FAILED / CANCELLED / SKIPPED with attemptStartedAt != null (uncertain/admitted outcomes)
      "preserve-failed-admitted",
      "preserve-cancelled-admitted",
      "preserve-skipped-admitted",
      // Protected active/uncertain statuses
      ...PROTECTED_EMAIL_DELIVERY_STATUSES.map((s) => `preserve-status-${s}`),
      // Protected durable categories (valid against EmailDelivery_request_source_check)
      "preserve-cat-request_service",
      "preserve-cat-school_hours",
      "preserve-cat-monthly_hours",
      // Grace window boundaries (1 day too recent)
      "preserve-skipped-6d",
      "preserve-security-29d",
      "preserve-optional-94d",
      // Report column link on non-protected category
      "preserve-monthly-report-link",
      // Foreign/soft references
      "preserve-appeal-notice",
      "preserve-parent-reminder",
      "preserve-child-reminder",
      "preserve-recovery-effect",
      "preserve-recovery-tracked",
      "preserve-history-ownership",
    ];

    // Rows that MUST be pruned
    const prunableIds = [
      "prune-sent-optional-admitted-96d",
      "prune-sent-security-31d",
      "prune-failed-unadmitted-96d",
      "prune-cancelled-unadmitted-96d",
      "prune-skipped-unadmitted-8d",
    ];

    await db.emailDelivery.createMany({
      data: [
        // --- Preserved uncertain/admitted non-SENT rows ---
        {
          ...base,
          id: "preserve-failed-admitted",
          category: "messages",
          status: "FAILED",
          attemptStartedAt: daysAgo(200),
        },
        {
          ...base,
          id: "preserve-cancelled-admitted",
          category: "messages",
          status: "CANCELLED",
          attemptStartedAt: daysAgo(200),
        },
        {
          ...base,
          id: "preserve-skipped-admitted",
          category: "messages",
          status: "SKIPPED",
          attemptStartedAt: daysAgo(200),
        },
        // --- Preserved active/uncertain statuses ---
        ...PROTECTED_EMAIL_DELIVERY_STATUSES.map((status) => ({
          ...base,
          id: `preserve-status-${status}`,
          category: "messages",
          status,
          attemptStartedAt: null,
        })),
        // --- Preserved protected categories ---
        {
          ...base,
          id: "preserve-cat-request_service",
          category: "request_service",
          status: "SENT",
          attemptStartedAt: null,
          requestKind: "survey",
          requestId: "req-1",
          requestVersion: 1,
          requestInvalid: true,
          requestReason: "Invalid submission",
          requestTimeZone: "Asia/Shanghai",
        },
        {
          ...base,
          id: "preserve-cat-school_hours",
          category: "school_hours",
          status: "SENT",
          attemptStartedAt: null,
          schoolHoursReportId: schoolReport.id,
        },
        {
          ...base,
          id: "preserve-cat-monthly_hours",
          category: "monthly_hours",
          status: "SENT",
          attemptStartedAt: null,
        },
        // --- Preserved inside tiered grace windows ---
        {
          ...base,
          id: "preserve-skipped-6d",
          category: "messages",
          status: "SKIPPED",
          createdAt: daysAgo(6),
          completedAt: daysAgo(6),
          attemptStartedAt: null,
        },
        {
          ...base,
          id: "preserve-security-29d",
          category: "security",
          status: "SENT",
          createdAt: daysAgo(29),
          completedAt: daysAgo(29),
          attemptStartedAt: null,
        },
        {
          ...base,
          id: "preserve-optional-94d",
          category: "messages",
          status: "SENT",
          createdAt: daysAgo(94),
          completedAt: daysAgo(94),
          attemptStartedAt: daysAgo(94),
        },
        // --- Preserved report link on non-protected category ---
        {
          ...base,
          id: "preserve-monthly-report-link",
          category: "messages",
          status: "SENT",
          monthlyHoursReportId: monthlyReport.id,
        },
        // --- Preserved via soft/FK references ---
        {
          ...base,
          id: "preserve-appeal-notice",
          category: "messages",
          status: "SENT",
        },
        {
          ...base,
          id: "preserve-parent-reminder",
          category: "messages",
          status: "SENT",
        },
        {
          ...base,
          id: "preserve-recovery-effect",
          category: "messages",
          status: "SENT",
        },
        {
          ...base,
          id: "preserve-recovery-tracked",
          category: "messages",
          status: "SENT",
        },
        {
          ...base,
          id: "preserve-history-ownership",
          category: "messages",
          status: "SENT",
        },
        // --- Prunable rows ---
        {
          ...base,
          id: "prune-sent-optional-admitted-96d",
          category: "messages",
          status: "SENT",
          createdAt: daysAgo(96),
          completedAt: daysAgo(96),
          attemptStartedAt: daysAgo(96),
        },
        {
          ...base,
          id: "prune-sent-security-31d",
          category: "security",
          status: "SENT",
          createdAt: daysAgo(31),
          completedAt: daysAgo(31),
          attemptStartedAt: null,
        },
        {
          ...base,
          id: "prune-failed-unadmitted-96d",
          category: "messages",
          status: "FAILED",
          createdAt: daysAgo(96),
          completedAt: daysAgo(96),
          attemptStartedAt: null,
        },
        {
          ...base,
          id: "prune-cancelled-unadmitted-96d",
          category: "messages",
          status: "CANCELLED",
          createdAt: daysAgo(96),
          completedAt: daysAgo(96),
          attemptStartedAt: null,
        },
        {
          ...base,
          id: "prune-skipped-unadmitted-8d",
          category: "messages",
          status: "SKIPPED",
          createdAt: daysAgo(8),
          completedAt: daysAgo(8),
          attemptStartedAt: null,
        },
      ],
    });

    // Child reminder referencing preserve-parent-reminder (satisfies school_recipient_reminder_shape)
    await db.emailDelivery.create({
      data: {
        ...base,
        id: "preserve-child-reminder",
        category: "school_hours",
        event: "school_hours_reminder",
        status: "SENT",
        schoolHoursReportId: schoolReport.id,
        schoolHoursReminderSourceId: "preserve-parent-reminder",
        schoolHoursSendKey: "reminder:1",
        schoolHoursScheduledFor: daysAgo(200),
        schoolHoursReminderLinkVersion: 1,
        schoolHoursReminderIntentHash: "f".repeat(64),
      },
    });
    await db.requestInvalidityAppeal.create({
      data: {
        id: "ret-appeal-1",
        noticeId: "preserve-appeal-notice",
        body: "Appeal evidence",
      },
    });
    await db.recoveryDeliveryEffect.create({
      data: {
        id: "ret-rde-1",
        actionId: "act-1",
        eventId: "evt-1",
        deliveryId: "preserve-recovery-effect",
      },
    });
    await db.recoveryTrackedEntity.create({
      data: {
        actionId: "act-1",
        entity: "EmailDelivery",
        recordId: "preserve-recovery-tracked",
      },
    });
    await db.historyRowOwnership.create({
      data: {
        entity: "EmailDelivery",
        recordId: "preserve-history-ownership",
        receiptId: "rcpt-1",
      },
    });

    const summary = await runStorageRetentionSweep(db, { now: NOW });

    expect(summary.deletedByTable.EmailDelivery).toBe(prunableIds.length);
    const remainingIds = (
      await db.emailDelivery.findMany({ select: { id: true } })
    )
      .map((r) => r.id)
      .sort();
    expect(remainingIds).toEqual([...preservedIds].sort());
  });
});
