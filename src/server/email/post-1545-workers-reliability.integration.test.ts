import { createHash, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EmailMessage } from "./sender";

const transport = vi.hoisted(() => ({
  send: vi.fn<(message: EmailMessage) => Promise<void>>(),
  available: vi.fn<(category?: "SECURITY" | "PROGRAM") => boolean>(() => true),
  configured: vi.fn<() => boolean>(() => true),
}));

vi.mock("./sender", () => ({
  emailSender: { send: transport.send },
  isEmailDeliveryAvailable: (category?: "SECURITY" | "PROGRAM") =>
    transport.available(category),
  isEmailConfigured: () => transport.configured(),
  verifyEmailTransport: vi.fn(),
}));

import { db } from "~/server/db";
import { EMAIL_NOTIFICATIONS_SETTING_LOCK } from "~/server/lock-keys";
import {
  getWorkersSnapshot,
  resetWorkerMonitorForTest,
} from "~/server/observability/worker-monitor";
import { currentPolicy } from "~/server/policy-acceptance";
import { setPgListenerConnectedForTest } from "~/server/realtime/notify-bus";
import {
  inspectRecoveryDeliveryEffects,
  withRecoveryDeliverySource,
} from "~/server/recovery/delivery-effects";
import {
  issueSchoolHoursToken,
  schoolHoursTokenHash,
} from "~/server/school-hours-link";
import { schoolHoursTestSnapshot } from "~/server/school-hours-test-fixture";
import { sweepSessionPlanning } from "~/server/session-planning";
import { inTransaction, lockEntity } from "~/server/transactions";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { resetTestDatabase } from "~/test/db-reset";
import { hashPasswordForTest } from "~/test/password-fixture";
import { queueAccountRequirementsReminders } from "./account-requirements-reminders";
import {
  deliverNotifications,
  drainNotificationQueue,
  notificationWorkerState,
} from "./delivery-handlers";
import { queueEventReminders } from "./event-reminders";
import {
  probeNotificationWork,
  startNotificationWorker,
  stopNotificationWorker,
  wakeNotificationWorker,
} from "./notification-worker";
import { queueWeeklyScheduleReminders } from "./weekly-schedule-reminders";

async function seedProgram(emailNotificationsEnabled = true) {
  await db.programSettings.upsert({
    where: { id: "program" },
    create: {
      id: "program",
      emailNotificationsEnabled,
      timeZone: "Asia/Shanghai",
      notificationLocks: {},
    },
    update: {
      emailNotificationsEnabled,
      timeZone: "Asia/Shanghai",
      notificationLocks: {},
    },
  });
  for (const key of [
    "CREW",
    "MEETINGS",
    "INTERVIEWS",
    "SERVICE_HOURS",
  ] as const) {
    await db.programFeature.upsert({
      where: { key },
      create: { key, enabled: true },
      update: { enabled: true, pendingEnabled: null },
    });
  }
}

async function createVerifiedUser(input: {
  id: string;
  email: string;
  role?: "ADMIN" | "TUTOR" | "STUDENT" | "CREW" | "VIEWER";
  suspendedAt?: Date | null;
  tutorId?: string | null;
  tuteeMember?: boolean;
  emailInfo?: boolean;
  emailMessages?: boolean;
  emailEventReminders?: boolean;
}) {
  const user = await db.user.create({
    data: {
      id: input.id,
      email: input.email,
      passwordHash: hashPasswordForTest("test-password-1234"),
      role: input.role ?? "ADMIN",
      name: `User ${input.id}`,
      firstName: "Test",
      lastName: input.id,
      username: input.id.replace(/[^a-z0-9_]/gi, "_").toLowerCase(),
      emailVerifiedAt: new Date("2026-09-01T00:00:00Z"),
      suspendedAt: input.suspendedAt ?? null,
      tutorId: input.tutorId ?? null,
      tuteeMember: input.tuteeMember ?? false,
      emailInfo: input.emailInfo ?? true,
      emailMessages: input.emailMessages ?? true,
      emailEventReminders: input.emailEventReminders ?? true,
      emailSecondaryRecipients: false,
    },
  });
  await db.accountEmail.upsert({
    where: { email: input.email },
    create: {
      userId: user.id,
      email: input.email,
      verifiedAt: new Date("2026-09-01T00:00:00Z"),
    },
    update: {
      userId: user.id,
      verifiedAt: new Date("2026-09-01T00:00:00Z"),
    },
  });
  // Clear trigger-generated account notices from user seeding.
  await db.emailDelivery.deleteMany({ where: { userId: user.id } });
  return user;
}

beforeEach(async () => {
  assertIsolatedTestDatabase(process.env.DATABASE_URL);
  vi.stubEnv("AUTH_URL", "https://school.example.test");
  vi.stubEnv(
    "AUTH_SECRET",
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  );
  transport.send.mockReset().mockResolvedValue(undefined);
  transport.available.mockReset().mockReturnValue(true);
  transport.configured.mockReset().mockReturnValue(true);
  await stopNotificationWorker();
  notificationWorkerState.notificationWorkerShutdown = false;
  setPgListenerConnectedForTest(false);
  resetWorkerMonitorForTest();
  await resetTestDatabase(db);
  await seedProgram(true);
});

afterEach(async () => {
  await stopNotificationWorker();
  notificationWorkerState.notificationWorkerShutdown = false;
  setPgListenerConnectedForTest(false);
  resetWorkerMonitorForTest();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

afterAll(async () => {
  try {
    assertIsolatedTestDatabase(process.env.DATABASE_URL);
    await resetTestDatabase(db);
  } finally {
    await db.$disconnect();
  }
});

describe("Post-#1545 worker & email reliability regressions (F4-01..F4-08)", () => {
  it("F4-01: unconfigured transport avoids mutations/self-echoes and probeNotificationWork gates drainDue on transport availability while keeping abandoned recovery active", async () => {
    const user = await createVerifiedUser({
      id: "f401-user",
      email: "f401@example.test",
    });
    const infoRow = await db.emailDelivery.create({
      data: {
        userId: user.id,
        category: "info",
        event: "program_update",
        recipient: user.email,
        availableAt: new Date(0),
      },
    });
    const secRow = await db.emailDelivery.create({
      data: {
        userId: user.id,
        category: "security",
        event: "security_changed",
        recipient: user.email,
        availableAt: new Date(0),
      },
    });

    // Both transports unavailable: probe is idle and deliverNotifications performs zero writes.
    transport.available.mockReturnValue(false);
    const probeOff = await probeNotificationWork(new Date());
    expect(probeOff?.drainDue).toBe(false);
    expect(probeOff?.nextDrainAt).toBeNull();

    const updateManySpy = vi.spyOn(db.emailDelivery, "updateMany");
    expect(await deliverNotifications(10)).toBe(0);
    expect(notificationWorkerState.notificationLastDrainIdle).toBe(true);
    expect(updateManySpy).not.toHaveBeenCalled();
    expect(transport.send).not.toHaveBeenCalled();
    expect(
      await db.emailDelivery.findUniqueOrThrow({ where: { id: infoRow.id } }),
    ).toMatchObject({ status: "PENDING", leaseUntil: null, attempts: 0 });
    updateManySpy.mockRestore();

    // Only SECURITY available: probe sees work, delivers security row, then goes idle with info row still queued.
    transport.available.mockImplementation((cat) => cat === "SECURITY");
    expect((await probeNotificationWork(new Date()))?.drainDue).toBe(true);
    expect(await deliverNotifications(10)).toBe(1);
    expect(
      await db.emailDelivery.findUniqueOrThrow({ where: { id: secRow.id } }),
    ).toMatchObject({ status: "SENT" });
    expect(
      await db.emailDelivery.findUniqueOrThrow({ where: { id: infoRow.id } }),
    ).toMatchObject({ status: "PENDING" });

    expect((await probeNotificationWork(new Date()))?.drainDue).toBe(false);
    expect(await deliverNotifications(10)).toBe(0);
    expect(notificationWorkerState.notificationLastDrainIdle).toBe(true);

    // Abandoned admitted optional row still wakes probe and transitions to UNCERTAIN even when all transports are off.
    transport.available.mockReturnValue(false);
    const abandoned = await db.emailDelivery.create({
      data: {
        userId: user.id,
        category: "info",
        event: "program_update",
        recipient: user.email,
        status: "SENDING",
        attempts: 1,
        attemptId: "abandoned-attempt",
        attemptStartedAt: new Date(Date.now() - 600_000),
        leaseUntil: new Date(0),
      },
    });
    expect((await probeNotificationWork(new Date()))?.drainDue).toBe(true);
    expect(await deliverNotifications(10)).toBe(0);
    expect(
      await db.emailDelivery.findUniqueOrThrow({ where: { id: abandoned.id } }),
    ).toMatchObject({ status: "UNCERTAIN", leaseUntil: null });
    expect((await probeNotificationWork(new Date()))?.drainDue).toBe(false);
  });

  it("F4-02: sweepSessionPlanning populates result.failed on candidate settlement error and honors shouldStop", async () => {
    const term = await db.term.create({
      data: {
        id: "f402-term",
        name: "26-27 Q1",
        schoolYear: "26-27",
        quarter: "Q1",
        active: true,
      },
    });
    const tutor = await db.tutor.create({
      data: {
        id: "f402-tutor",
        englishName: "F402 Tutor",
        status: "ACTIVE",
      },
    });
    const plan = await db.sessionPlan.create({
      data: {
        id: "f402-plan",
        generationKey: "f402-plan-key",
        tutorId: tutor.id,
        termId: term.id,
        originalDate: "2026-10-26",
        timeZone: "Asia/Shanghai",
        sourceFingerprint: "fp-f402",
      },
    });
    const pastStart = new Date("2026-10-26T04:00:00Z");
    const cohort = await db.sessionPlanCohort.create({
      data: {
        id: "f402-cohort",
        planId: plan.id,
        date: "2026-10-26",
        startMin: 720,
        endMin: 765,
        startsAt: pastStart,
        endsAt: new Date(pastStart.getTime() + 45 * 60_000),
        status: "SCHEDULED",
      },
    });
    const request = await db.sessionPlanningRequest.create({
      data: {
        id: "f402-req",
        planId: plan.id,
        cohortId: cohort.id,
        kind: "CANCEL",
        scope: "ALL",
        participantIds: [],
        status: "SPLIT_REQUESTED",
      },
    });

    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    await db.$executeRawUnsafe(`
      CREATE FUNCTION test_f402_fail_request_status() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.status IS DISTINCT FROM OLD.status THEN
          RAISE EXCEPTION 'Synthetic F4-02 settlement failure';
        END IF;
        RETURN NEW;
      END $$
    `);
    try {
      await db.$executeRawUnsafe(`
        CREATE TRIGGER test_f402_fail_request_status
        BEFORE UPDATE ON "SessionPlanningRequest"
        FOR EACH ROW EXECUTE FUNCTION test_f402_fail_request_status()
      `);

      const sweepNow = new Date("2026-10-27T00:00:00Z");
      const failedResult: {
        settled: number;
        failed: number;
        lastError?: unknown;
      } = { settled: 0, failed: 0 };
      const count = await sweepSessionPlanning(db, sweepNow, {
        result: failedResult,
      });
      expect(count).toBe(1);
      expect(failedResult.settled).toBe(0);
      expect(failedResult.failed).toBe(1);
      expect(failedResult.lastError).toBeDefined();

      // Request remains SPLIT_REQUESTED because status change was rejected, while updatedAt fairness touch succeeded.
      expect(
        (
          await db.sessionPlanningRequest.findUniqueOrThrow({
            where: { id: request.id },
          })
        ).status,
      ).toBe("SPLIT_REQUESTED");

      // shouldStop aborts cleanly without attempting settlement or incrementing failed.
      const stoppedResult: {
        settled: number;
        failed: number;
        lastError?: unknown;
      } = { settled: 0, failed: 0 };
      expect(
        await sweepSessionPlanning(db, sweepNow, {
          shouldStop: () => true,
          result: stoppedResult,
        }),
      ).toBe(0);
      expect(stoppedResult.failed).toBe(0);
    } finally {
      errorSpy.mockRestore();
      await db.$executeRawUnsafe(
        'DROP TRIGGER IF EXISTS test_f402_fail_request_status ON "SessionPlanningRequest"',
      );
      await db.$executeRawUnsafe(
        "DROP FUNCTION IF EXISTS test_f402_fail_request_status()",
      );
    }
  });

  it("F4-03: notification-worker records drainNotificationQueue completion failures as tick errors/degraded instead of falling back and double-draining", async () => {
    const user = await createVerifiedUser({
      id: "f403-user",
      email: "f403@example.test",
    });
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    await db.$executeRawUnsafe(`
      CREATE FUNCTION test_f403_completion_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'Synthetic F4-03 completion DB failure';
      END $$
    `);
    try {
      await db.$executeRawUnsafe(`
        CREATE TRIGGER test_f403_completion_failure
        BEFORE UPDATE ON "EmailDelivery"
        FOR EACH ROW WHEN (NEW.status = 'SENT' AND OLD."userId" = 'f403-user')
        EXECUTE FUNCTION test_f403_completion_failure()
      `);

      setPgListenerConnectedForTest(true);

      // Tick 1: probe sees drainDue=true; completion fails after 1 SMTP send -> must NOT fall back and double-drain.
      await db.emailDelivery.create({
        data: {
          userId: user.id,
          category: "info",
          event: "program_update",
          recipient: user.email,
          availableAt: new Date(0),
        },
      });
      startNotificationWorker();
      await vi.waitFor(() => {
        const snap = getWorkersSnapshot().workers.find(
          (w) => w.name === "notifications",
        );
        expect(snap?.totalTicks).toBeGreaterThanOrEqual(1);
        expect(snap?.inFlight).toBe(false);
        expect(notificationWorkerState.notificationWorkerRunning).toBe(false);
      });

      const afterFirst = getWorkersSnapshot().workers.find(
        (w) => w.name === "notifications",
      )!;
      expect(transport.send).toHaveBeenCalledTimes(1);
      expect(afterFirst.consecutiveFailures).toBe(1);
      expect(afterFirst.totalErrors).toBe(1);
      expect(afterFirst.probeFallbacks).toBe(0);

      // Ticks 2 & 3: two more completion failures transition worker health to degraded.
      for (const expectedFailures of [2, 3]) {
        await db.emailDelivery.create({
          data: {
            userId: user.id,
            category: "info",
            event: "program_update",
            recipient: user.email,
            availableAt: new Date(0),
          },
        });
        wakeNotificationWorker({ immediate: true });
        await vi.waitFor(() => {
          const snap = getWorkersSnapshot().workers.find(
            (w) => w.name === "notifications",
          );
          expect(snap?.consecutiveFailures).toBe(expectedFailures);
          expect(snap?.inFlight).toBe(false);
          expect(notificationWorkerState.notificationWorkerRunning).toBe(false);
        });
      }

      const afterThird = getWorkersSnapshot().workers.find(
        (w) => w.name === "notifications",
      )!;
      expect(transport.send).toHaveBeenCalledTimes(3);
      expect(afterThird.probeFallbacks).toBe(0);
      expect(afterThird.degraded).toBe(true);
      expect(afterThird.degradedReasons).toContain("consecutive_failures");
    } finally {
      await stopNotificationWorker();
      errorSpy.mockRestore();
      await db.$executeRawUnsafe(
        'DROP TRIGGER IF EXISTS test_f403_completion_failure ON "EmailDelivery"',
      );
      await db.$executeRawUnsafe(
        "DROP FUNCTION IF EXISTS test_f403_completion_failure()",
      );
    }
  });

  it("F4-04: pre-admission error on optional email releases lease without incrementing attempts so recovery disposition stays PENDING", async () => {
    const user = await createVerifiedUser({
      id: "f404-user",
      email: "f404@example.test",
    });

    const actionId = await db.$transaction(async (tx) => {
      const action = await tx.recoveryAction.create({
        data: {
          kind: "INITIAL_ADMISSION",
          applicationId: `f404-${randomUUID()}`,
          before: {},
          after: {},
        },
      });
      await tx.recoveryTrackedEntity.create({
        data: { actionId: action.id, entity: "User", recordId: user.id },
      });
      const [clock] = await tx.$queryRaw<
        Array<{ transactionId: string }>
      >`SELECT txid_current()::text AS "transactionId"`;
      await tx.recoveryEvent.create({
        data: {
          id: createHash("md5")
            .update(`${action.id}:${clock!.transactionId}`)
            .digest("hex"),
          actionId: action.id,
          transactionId: clock!.transactionId,
          kind: "ADMISSION",
        },
      });
      await tx.user.update({
        where: { id: user.id },
        data: { emailInfo: false },
      });
      await withRecoveryDeliverySource(
        tx,
        { entity: "User", recordId: user.id, actionId: action.id },
        () =>
          tx.notification.create({
            data: {
              userId: user.id,
              title: "Causal optional notice",
              link: "/messages",
            },
          }),
      );
      return action.id;
    });

    const delivery = await db.emailDelivery.findFirstOrThrow({
      where: { userId: user.id },
    });
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const beforeMs = Date.now();
    vi.stubEnv("AUTH_URL", "not-a-valid-origin");
    try {
      expect(await deliverNotifications(10)).toBe(0);
    } finally {
      vi.stubEnv("AUTH_URL", "https://school.example.test");
      errorSpy.mockRestore();
    }

    expect(transport.send).not.toHaveBeenCalled();
    const afterFailure = await db.emailDelivery.findUniqueOrThrow({
      where: { id: delivery.id },
    });
    expect(afterFailure).toMatchObject({
      status: "PENDING",
      attempts: 0,
      leaseUntil: null,
      attemptStartedAt: null,
    });
    expect(afterFailure.availableAt.getTime()).toBeGreaterThanOrEqual(
      beforeMs + 55_000,
    );

    const inventory = await db.$transaction((tx) =>
      inspectRecoveryDeliveryEffects(tx, { actionId }),
    );
    expect(inventory.coverage).toBe("COMPLETE");
    const emailEffect = inventory.effects.find(
      (effect) => effect.deliveryId === delivery.id,
    );
    expect(emailEffect?.disposition).toBe("PENDING");
  });

  it("F4-05: disabled-backlog skip acquires email-notifications-setting lock and never skips newly enabled PENDING optional emails", async () => {
    await seedProgram(false);
    const user = await createVerifiedUser({
      id: "f405-user",
      email: "f405@example.test",
    });
    // Existing security row keeps deliverNotifications actionable while emailNotificationsEnabled is false.
    await db.emailDelivery.create({
      data: {
        userId: user.id,
        category: "security",
        event: "security_changed",
        recipient: user.email,
        availableAt: new Date(0),
      },
    });

    let signalLockHeld!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      signalLockHeld = resolve;
    });
    let releaseLocker!: () => void;
    const lockerRelease = new Promise<void>((resolve) => {
      releaseLocker = resolve;
    });

    let freshOptionalId = "";
    const concurrentEnableTx = inTransaction(db, async (tx) => {
      await lockEntity(tx, EMAIL_NOTIFICATIONS_SETTING_LOCK);
      signalLockHeld();
      await lockerRelease;
      await tx.programSettings.update({
        where: { id: "program" },
        data: { emailNotificationsEnabled: true },
      });
      const created = await tx.emailDelivery.create({
        data: {
          userId: user.id,
          category: "info",
          event: "program_update",
          recipient: user.email,
          availableAt: new Date(0),
        },
      });
      freshOptionalId = created.id;
    });

    await lockHeld;
    // deliverNotifications reads stale emailNotificationsEnabled=false, then blocks on EMAIL_NOTIFICATIONS_SETTING_LOCK.
    const deliverPromise = deliverNotifications(10);

    try {
      await vi.waitFor(async () => {
        const waiters = await db.$queryRaw<Array<{ waiting: boolean }>>`
          SELECT EXISTS (
            SELECT 1 FROM pg_locks
            WHERE locktype = 'advisory' AND NOT granted
          ) AS waiting`;
        expect(waiters[0]?.waiting).toBe(true);
      });
    } finally {
      releaseLocker();
    }

    await concurrentEnableTx;
    await deliverPromise;

    const freshRow = await db.emailDelivery.findUniqueOrThrow({
      where: { id: freshOptionalId },
    });
    expect(freshRow.status).toBe("SENT");
    expect(transport.send).toHaveBeenCalledTimes(2);
  });

  it("F4-06: shouldStop cleanly aborts queueWeeklyScheduleReminders, queueAccountRequirementsReminders, and queueEventReminders", async () => {
    const term = await db.term.create({
      data: {
        id: "f406-term",
        name: "26-27 Q1",
        schoolYear: "26-27",
        quarter: "Q1",
        active: true,
      },
    });
    await db.timeSlot.create({
      data: {
        id: "f406-slot",
        label: "Mon A",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 945,
        active: true,
      },
    });
    const tutor = await db.tutor.create({
      data: {
        id: "f406-tutor",
        englishName: "F406 Tutor",
        status: "ACTIVE",
        preferredAssignedBlocks: null,
        workloadPreferenceVersion: 0,
      },
    });
    const tutee = await db.tutee.create({
      data: {
        id: "f406-tutee",
        englishName: "F406 Tutee",
        status: "ACTIVE",
      },
    });
    const user = await createVerifiedUser({
      id: "f406-user",
      email: "f406@example.test",
      role: "TUTOR",
      tutorId: tutor.id,
      emailEventReminders: true,
    });
    await db.pairing.create({
      data: {
        tutorId: tutor.id,
        termId: term.id,
        subject: "Physics",
        scheduleConfirmed: true,
        dayOfWeek: 1,
        startMin: 900,
        endMin: 945,
        tutees: { create: { tuteeId: tutee.id } },
      },
    });
    // Meeting 1 hour after Monday noon window (2026-12-14 13:10 Asia/Shanghai = 05:10Z).
    const mondayNoon = new Date("2026-12-14T04:10:00.000Z");
    const sundayAfternoon = new Date("2026-12-13T08:10:00.000Z");
    await db.tutorMeeting.create({
      data: {
        title: "F406 Sync",
        date: new Date(mondayNoon.getTime() + 60 * 60_000),
        termId: term.id,
      },
    });

    expect(
      await queueWeeklyScheduleReminders(db, sundayAfternoon, {
        shouldStop: () => true,
      }),
    ).toBe(0);
    expect(
      await queueAccountRequirementsReminders(db, mondayNoon, {
        shouldStop: () => true,
      }),
    ).toBe(0);
    expect(
      await queueEventReminders(db, mondayNoon, {
        shouldStop: () => true,
      }),
    ).toBe(0);
    expect(
      await db.emailDelivery.count({ where: { userId: user.id } }),
    ).toBe(0);

    // Without shouldStop, all three sweeps enqueue deliveries for this user.
    expect(
      await queueWeeklyScheduleReminders(db, sundayAfternoon, {
        shouldStop: () => false,
      }),
    ).toBe(1);
    expect(
      await queueAccountRequirementsReminders(db, mondayNoon, {
        shouldStop: () => false,
      }),
    ).toBe(1);
    expect(
      await queueEventReminders(db, mondayNoon, {
        shouldStop: () => false,
      }),
    ).toBe(1);
  });

  it("F4-07: queueAccountRequirementsReminders finds StudentProfileOwnership active tutees across cursor pages without unbounded pre-loads", async () => {
    await db.term.create({
      data: {
        id: "f407-term",
        name: "26-27 Q1",
        schoolYear: "26-27",
        quarter: "Q1",
        active: true,
      },
    });
    await db.policyDocument.upsert({
      where: { slug_locale: { slug: "tutee-policy", locale: "en" } },
      create: {
        slug: "tutee-policy",
        locale: "en",
        title: "Tutee Policy",
        version: "2026.12.03",
        body: "# Tutee Policy\nRules.",
      },
      update: {
        body: "# Tutee Policy\nRules.",
      },
    });

    // Seed 105 users linked ONLY via StudentProfileOwnership (> PAGE_SIZE=100 so u-104 lands on page 2).
    const total = 105;
    const tuteeData = Array.from({ length: total }, (_, idx) => {
      const pad = String(idx).padStart(3, "0");
      return {
        id: `f407-tutee-${pad}`,
        englishName: `Student ${pad}`,
        status: "ACTIVE" as const,
      };
    });
    const userData = Array.from({ length: total }, (_, idx) => {
      const pad = String(idx).padStart(3, "0");
      return {
        id: `f407-user-${pad}`,
        email: `f407-${pad}@example.test`,
        passwordHash: hashPasswordForTest("test-password-1234"),
        role: "STUDENT" as const,
        name: `Student ${pad}`,
        firstName: "Student",
        lastName: `Member${pad}`,
        // Leave username missing ONLY on page-1 first user (000) and page-2 last user (104).
        username: idx === 0 || idx === total - 1 ? null : `f407_user_${pad}`,
        emailVerifiedAt: new Date("2026-09-01T00:00:00Z"),
        tuteeMember: false,
        studentId: null,
      };
    });
    await db.tutee.createMany({ data: tuteeData });
    await db.user.createMany({ data: userData });
    await db.accountEmail.createMany({
      data: userData.map((u) => ({
        userId: u.id,
        email: u.email,
        verifiedAt: new Date("2026-09-01T00:00:00Z"),
      })),
      skipDuplicates: true,
    });
    await db.studentProfileOwnership.createMany({
      data: userData.map((u, idx) => ({
        userId: u.id,
        tuteeId: tuteeData[idx]!.id,
      })),
    });
    await db.academicProfile.createMany({
      data: userData.map((u) => ({
        userId: u.id,
        status: "REPORTED",
        gradeLevel: 10,
        schoolYear: "26-27",
        confirmedAt: new Date("2026-09-01T00:00:00Z"),
        reconfirmRequired: false,
      })),
    });

    // Accept tutee-policy for all 105 users except 000 (page 1) and 104 (page 2).
    const tuteePolicy = await currentPolicy(db, "tutee-policy");
    await db.policyAcceptance.createMany({
      data: userData
        .filter((_, idx) => idx !== 0 && idx !== total - 1)
        .map((u) => ({
          userId: u.id,
          slug: "tutee-policy",
          revision: tuteePolicy.revision,
          snapshot: tuteePolicy.documents,
          signature: u.name,
        })),
    });
    await db.emailDelivery.deleteMany();

    const tuteeFindSpy = vi.spyOn(db.tutee, "findMany");
    const ownershipFindSpy = vi.spyOn(db.studentProfileOwnership, "findMany");

    // Monday 2026-12-14 12:10 Asia/Shanghai = 04:10Z
    const mondayNoon = new Date("2026-12-14T04:10:00.000Z");
    const queued = await queueAccountRequirementsReminders(db, mondayNoon);
    expect(queued).toBe(2);

    // Every tutee / ownership query must be page-bounded (never an unfiltered full-table preload).
    for (const [args] of tuteeFindSpy.mock.calls) {
      const idFilter = (args as { where?: { id?: { in?: string[] } } })?.where
        ?.id?.in;
      expect(Array.isArray(idFilter)).toBe(true);
      expect(idFilter!.length).toBeLessThanOrEqual(100);
    }
    for (const [args] of ownershipFindSpy.mock.calls) {
      const userIdFilter = (args as { where?: { userId?: { in?: string[] } } })
        ?.where?.userId?.in;
      expect(Array.isArray(userIdFilter)).toBe(true);
      expect(userIdFilter!.length).toBeLessThanOrEqual(100);
    }

    const queuedRows = await db.emailDelivery.findMany({
      orderBy: { userId: "asc" },
    });
    expect(queuedRows.map((row) => row.userId)).toEqual([
      "f407-user-000",
      "f407-user-104",
    ]);
  });

  it("F4-08: terminally settled request_service, school_hours, and admitIdentityNotice rows count as processed so drainNotificationQueue drains past them to live mail in batch 2", async () => {
    const activeUser = await createVerifiedUser({
      id: "f408-active",
      email: "f408-active@example.test",
    });
    const suspendedUser = await createVerifiedUser({
      id: "f408-suspended",
      email: "f408-suspended@example.test",
      suspendedAt: new Date("2026-10-01T00:00:00Z"),
    });

    // 4 obsolete request_service rows (priority 1): pointing to an already-ACCEPTED application -> SUPERSEDED.
    const decidedApp = await db.tutorApplication.create({
      data: {
        name: "Decided Applicant",
        email: "decided-app@example.test",
        status: "ACCEPTED",
        invalidityVersion: 1,
        invalidatedAt: new Date("2026-10-01T00:00:00Z"),
      },
    });
    const requestIds: string[] = [];
    for (let i = 0; i < 4; i++) {
      const row = await db.emailDelivery.create({
        data: {
          category: "request_service",
          event: "request_invalid",
          recipient: "decided-app@example.test",
          requestKind: "application",
          requestId: decidedApp.id,
          requestVersion: i + 1,
          requestInvalid: true,
          requestReason: "Obsolete",
          requestTimeZone: "Asia/Shanghai",
          createdAt: new Date(`2026-01-01T00:00:0${i}Z`),
          availableAt: new Date(0),
        },
      });
      requestIds.push(row.id);
    }

    // 4 obsolete school_hours rows (priority 1): pointing to a revoked report -> SKIPPED.
    const reportId = "f408-revoked-report";
    const token = issueSchoolHoursToken(reportId, 1);
    const schoolRecipients = [
      "school-office-0@example.test",
      "school-office-1@example.test",
      "school-office-2@example.test",
      "school-office-3@example.test",
    ];
    await db.schoolHoursSchedule.upsert({
      where: { id: "program" },
      create: {
        id: "program",
        enabled: true,
        recipientEmails: schoolRecipients,
      },
      update: {
        enabled: true,
        recipientEmails: schoolRecipients,
      },
    });
    await db.schoolHoursReport.create({
      data: {
        id: reportId,
        scheduleId: "program",
        month: "2026-10",
        revision: 1,
        configVersion: 1,
        baselineVersion: 1,
        timeZone: "Asia/Shanghai",
        snapshot: schoolHoursTestSnapshot(),
        sourceBaseline: {},
        intendedRecipients: schoolRecipients,
        contentHash: "f408-hash",
        generationKey: "f408-gen-key",
        generationHash: "f408-gen-hash",
        linkTokenHash: schoolHoursTokenHash(token),
        linkRevokedAt: new Date("2026-10-01T00:00:00Z"),
      },
    });
    const schoolHoursIds: string[] = [];
    for (let i = 0; i < 4; i++) {
      const row = await db.emailDelivery.create({
        data: {
          category: "school_hours",
          event: "school_hours_report",
          schoolHoursReportId: reportId,
          recipient: schoolRecipients[i]!,
          createdAt: new Date(`2026-01-01T00:01:0${i}Z`),
          availableAt: new Date(0),
        },
      });
      schoolHoursIds.push(row.id);
    }

    // 4 withheld generic rows (older info rows for suspended user -> admitIdentityNotice marks CANCELLED).
    const withheldIds: string[] = [];
    for (let i = 0; i < 4; i++) {
      const row = await db.emailDelivery.create({
        data: {
          userId: suspendedUser.id,
          category: "info",
          event: "program_update",
          destination: "/dashboard",
          recipient: suspendedUser.email,
          createdAt: new Date(`2026-01-01T00:02:0${i}Z`),
          availableAt: new Date(0),
        },
      });
      withheldIds.push(row.id);
    }

    // 2 live lower-priority info rows placed strictly behind the 12 obsolete rows (batch 2 past DRAIN_BATCH_SIZE=10).
    const liveIds: string[] = [];
    for (let i = 0; i < 2; i++) {
      const row = await db.emailDelivery.create({
        data: {
          userId: activeUser.id,
          category: "info",
          event: "program_update",
          destination: "/dashboard",
          recipient: activeUser.email,
          createdAt: new Date(`2026-01-01T00:03:0${i}Z`),
          availableAt: new Date(0),
        },
      });
      liveIds.push(row.id);
    }

    const totalProcessed = await drainNotificationQueue();
    expect(totalProcessed).toBe(14);
    expect(transport.send).toHaveBeenCalledTimes(2);

    const reqRows = await db.emailDelivery.findMany({
      where: { id: { in: requestIds } },
    });
    expect(reqRows.every((r) => r.status === "SUPERSEDED")).toBe(true);

    const shRows = await db.emailDelivery.findMany({
      where: { id: { in: schoolHoursIds } },
    });
    expect(shRows.every((r) => r.status === "SKIPPED")).toBe(true);

    const whRows = await db.emailDelivery.findMany({
      where: { id: { in: withheldIds } },
    });
    expect(whRows.every((r) => r.status === "CANCELLED")).toBe(true);

    const sentRows = await db.emailDelivery.findMany({
      where: { id: { in: liveIds } },
    });
    expect(sentRows.every((r) => r.status === "SENT")).toBe(true);
  });
});
