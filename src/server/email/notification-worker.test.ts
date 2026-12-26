import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "~/server/db";
import { setPgListenerConnectedForTest } from "~/server/realtime/notify-bus";
import {
  computeNextRecurringReminderWakeMs,
  deliverNotifications,
  drainNotificationQueue,
  emailDeliveryPriorityRank,
  minEligibleSchoolCalendarDate,
  partitionDeliveryLanes,
  startNotificationWorker,
  stopNotificationWorker,
  wakeNotificationWorker,
} from "./notification-delivery";

const mocks = vi.hoisted(() => ({
  available: vi.fn<(category?: string) => boolean>(() => true),
  lease: vi.fn(),
  findUniqueOrThrow: vi.fn(),
  update: vi.fn(),
  send: vi.fn(),
  remindSchoolCalendar: vi.fn(),
  queueEventReminders: vi.fn(),
  queueAccountRequirementsReminders: vi.fn(),
  admitAccountRequirementsDelivery: vi.fn(),
  finishAccountRequirementsDelivery: vi.fn(),
  queueWeeklyScheduleReminders: vi.fn(),
  admitWeeklyScheduleDelivery: vi.fn(),
  finishWeeklyScheduleDelivery: vi.fn(),
  validateEventReminder: vi.fn(async () => true),
  admitIdentityNotice: vi.fn(),
  admitReminderNotice: vi.fn(),
  finishIdentityNotice: vi.fn(),
  programSettingsFindUnique: vi.fn(async () => ({
    emailNotificationsEnabled: true,
    timeZone: "Asia/Shanghai",
    notificationLocks: {},
  })),
}));
vi.mock("~/server/db", () => ({
  db: {
    programSettings: {
      findUnique: mocks.programSettingsFindUnique,
    },
    $queryRaw: mocks.lease,
    emailDelivery: {
      findUniqueOrThrow: mocks.findUniqueOrThrow,
      updateMany: mocks.update,
    },
  },
}));
vi.mock("./sender", () => ({
  emailSender: { send: mocks.send },
  isEmailDeliveryAvailable: (category?: string) => mocks.available(category),
}));
vi.mock("./event-reminders", () => ({
  queueEventReminders: mocks.queueEventReminders,
  validateEventReminder: mocks.validateEventReminder,
}));
vi.mock("./account-requirements-reminders", () => ({
  queueAccountRequirementsReminders: mocks.queueAccountRequirementsReminders,
  admitAccountRequirementsDelivery: mocks.admitAccountRequirementsDelivery,
  finishAccountRequirementsDelivery: mocks.finishAccountRequirementsDelivery,
}));
vi.mock("./weekly-schedule-reminders", () => ({
  queueWeeklyScheduleReminders: mocks.queueWeeklyScheduleReminders,
  admitWeeklyScheduleDelivery: mocks.admitWeeklyScheduleDelivery,
  finishWeeklyScheduleDelivery: mocks.finishWeeklyScheduleDelivery,
}));
vi.mock("../school-calendar-notifications", () => ({
  remindUpcomingSchoolCalendar: mocks.remindSchoolCalendar,
  schoolCalendarEmailEligible: vi.fn(async () => true),
}));
vi.mock("./identity-notice-admission", () => ({
  admitIdentityNotice: mocks.admitIdentityNotice,
  admitReminderNotice: mocks.admitReminderNotice,
  finishIdentityNotice: mocks.finishIdentityNotice,
}));
beforeEach(() => {
  vi.clearAllMocks();
  mocks.available.mockReset().mockReturnValue(true);
  mocks.programSettingsFindUnique.mockReset().mockResolvedValue({
    emailNotificationsEnabled: true,
    timeZone: "Asia/Shanghai",
    notificationLocks: {},
  });
  mocks.remindSchoolCalendar.mockResolvedValue(undefined);
  mocks.queueEventReminders.mockResolvedValue(0);
  mocks.queueAccountRequirementsReminders.mockResolvedValue(0);
  mocks.admitAccountRequirementsDelivery.mockResolvedValue(null);
  mocks.finishAccountRequirementsDelivery.mockResolvedValue(undefined);
  mocks.queueWeeklyScheduleReminders.mockResolvedValue(0);
  mocks.admitWeeklyScheduleDelivery.mockResolvedValue(null);
  mocks.finishWeeklyScheduleDelivery.mockResolvedValue(undefined);
  mocks.validateEventReminder.mockResolvedValue(true);
  mocks.update.mockResolvedValue({ count: 0 });
  mocks.lease.mockResolvedValue([]);
  setPgListenerConnectedForTest(false);
});
afterEach(async () => {
  await stopNotificationWorker();
  const mutableDelivery = db.emailDelivery as unknown as Record<string, unknown>;
  delete mutableDelivery.findMany;
  delete mutableDelivery.findFirst;
  setPgListenerConnectedForTest(false);
  const g = globalThis as typeof globalThis & {
    notificationWorkerToken?: symbol;
    notificationWorkerShutdown?: boolean;
    notificationWorkerRunning?: boolean;
    notificationWakePending?: boolean;
    notificationInitialTimer?: ReturnType<typeof setTimeout>;
    notificationFollowUpTimer?: ReturnType<typeof setTimeout>;
  };
  g.notificationWorkerToken = undefined;
  g.notificationWorkerShutdown = false;
  g.notificationWorkerRunning = false;
  g.notificationWakePending = false;
  if (g.notificationInitialTimer) {
    clearTimeout(g.notificationInitialTimer);
    g.notificationInitialTimer = undefined;
  }
  if (g.notificationFollowUpTimer) {
    clearTimeout(g.notificationFollowUpTimer);
    g.notificationFollowUpTimer = undefined;
  }
  vi.restoreAllMocks();
});

describe("bounded notification queue draining", () => {
  it("releases only its remaining exact leases when the deadline passes before dispatch", async () => {
    const leases = [
      {
        id: "first",
        leaseUntil: new Date("2026-10-28T07:35:00Z"),
        attemptId: null,
      },
      {
        id: "second",
        leaseUntil: new Date("2026-10-28T07:35:00Z"),
        attemptId: "attempt",
      },
    ];
    mocks.lease.mockResolvedValueOnce(leases);
    mocks.update.mockResolvedValueOnce({ count: 2 });
    expect(await deliverNotifications(10, performance.now() - 1)).toBe(0);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.update).toHaveBeenCalledWith({
      where: { status: { in: ["PENDING", "SENDING"] }, OR: leases },
      data: { leaseUntil: null },
    });
  });

  it("returns zero without leasing when both transports are unavailable", async () => {
    mocks.available.mockReturnValue(false);
    expect(await drainNotificationQueue()).toBe(0);
    expect(mocks.lease).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });
  it("drains a burst beyond one batch in order with serial dispatch", async () => {
    const pending = Array.from({ length: 35 }, (_, index) => index);
    const sent: number[] = [];
    let active = 0;
    let maximumActive = 0;
    const batch = vi.fn(async (limit: number) => {
      active++;
      maximumActive = Math.max(maximumActive, active);
      await Promise.resolve();
      const rows = pending.splice(0, limit);
      sent.push(...rows);
      active--;
      return rows.length;
    });
    expect(await drainNotificationQueue(batch, () => 0)).toBe(35);
    expect(sent).toEqual(Array.from({ length: 35 }, (_, index) => index));
    expect(maximumActive).toBe(1);
    expect(batch).toHaveBeenCalledTimes(4);
    expect(batch).toHaveBeenCalledWith(10, 20_000);
  });

  it("does not spin when transport is unavailable or no rows are due", async () => {
    const batch = vi.fn(async () => 0);
    expect(await drainNotificationQueue(batch, () => 0)).toBe(0);
    expect(batch).toHaveBeenCalledOnce();
  });

  it("stops admitting batches at the elapsed budget", async () => {
    let elapsed = 0;
    const batch = vi.fn(async () => {
      elapsed += 10_000;
      return 10;
    });
    expect(await drainNotificationQueue(batch, () => elapsed)).toBe(20);
    expect(batch).toHaveBeenCalledTimes(2);
  });

  it("has a finite 1000-row bound even when the clock does not advance", async () => {
    const batch = vi.fn(async () => 10);
    expect(await drainNotificationQueue(batch, () => 0)).toBe(1000);
    expect(batch).toHaveBeenCalledTimes(100);
  });

  it("stops a partially processed batch without immediately reacquiring released leases", async () => {
    const batch = vi.fn(async () => 3);
    expect(await drainNotificationQueue(batch, () => 0)).toBe(3);
    expect(batch).toHaveBeenCalledOnce();
  });

  it("backs off availableAt and returns 0 when all rows fail into catch (rowError), preventing hot loops", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const leases = Array.from({ length: 10 }, (_, index) => ({
      id: `row-${index}`,
      leaseUntil: new Date("2026-10-28T07:35:00Z"),
      attemptId: null,
    }));
    mocks.lease.mockResolvedValueOnce(leases);
    mocks.findUniqueOrThrow.mockRejectedValue(new Error("Transient row read failure"));

    const before = Date.now();
    const drained = await drainNotificationQueue();

    expect(drained).toBe(0);
    expect(mocks.lease).toHaveBeenCalledTimes(1);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
    const updateCalls = mocks.update.mock.calls as Array<
      [{ where?: Record<string, unknown>; data?: { availableAt?: Date; leaseUntil?: null; status?: string } }]
    >;
    const backoffCalls = updateCalls.filter(
      ([args]) =>
        args?.data?.leaseUntil === null && args?.data?.availableAt instanceof Date,
    );
    expect(backoffCalls).toHaveLength(10);
    for (const [args] of backoffCalls) {
      expect(args.data!.availableAt!.getTime()).toBeGreaterThanOrEqual(
        before + 59_000,
      );
    }
  });

  it("skips security emails for recovery-voided accounts without dispatching SMTP", async () => {
    const leaseUntil = new Date("2026-10-28T07:35:00Z");
    mocks.lease.mockResolvedValueOnce([
      { id: "sec-voided", leaseUntil, attemptId: null },
    ]);
    mocks.findUniqueOrThrow.mockResolvedValueOnce({
      id: "sec-voided",
      status: "PENDING",
      category: "security",
      event: "password_changed",
      context: null,
      destination: "/settings",
      recipient: "voided@example.test",
      preferenceTopic: null,
      previousPrimary: false,
      attempts: 0,
      createdAt: new Date("2026-10-28T07:30:00Z"),
      user: {
        id: "user-voided",
        email: "voided@example.test",
        role: "TUTOR",
        emailLocale: "en",
        mergedIntoId: null,
        recoveryVoidedAt: new Date("2026-10-28T07:00:00Z"),
        suspendedAt: null,
        emailSecondaryRecipients: false,
        emailReviewRequests: true,
        emailEventReminders: true,
        emailMessages: true,
        emailInfo: true,
        emails: [
          {
            email: "voided@example.test",
            verifiedAt: new Date("2026-10-01T00:00:00Z"),
          },
        ],
        notificationPreferences: [],
      },
    });

    expect(await deliverNotifications(10)).toBe(1);
    expect(mocks.send).not.toHaveBeenCalled();
    const skippedCalls = (
      mocks.update.mock.calls as Array<
        [{ where?: { id?: string; leaseUntil?: Date }; data?: { status?: string; leaseUntil?: null } }]
      >
    ).filter(
      ([args]) =>
        args?.where?.id === "sec-voided" &&
        args?.where?.leaseUntil === leaseUntil &&
        args?.data?.status === "SKIPPED" &&
        args?.data?.leaseUntil === null,
    );
    expect(skippedCalls).toHaveLength(1);
  });

  it("checks shutdown before queueEventReminders and before drainNotificationQueue", async () => {
    let releaseCalendar: (() => void) | undefined;
    mocks.remindSchoolCalendar.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseCalendar = resolve;
        }),
    );

    let stopping: Promise<void> | undefined;
    try {
      startNotificationWorker();
      await vi.waitFor(() => {
        expect(mocks.remindSchoolCalendar).toHaveBeenCalledOnce();
      });
      stopping = stopNotificationWorker();
      releaseCalendar?.();
      releaseCalendar = undefined;
      await stopping;
    } finally {
      releaseCalendar?.();
      await Promise.allSettled(stopping ? [stopping] : []);
    }

    expect(mocks.queueEventReminders).not.toHaveBeenCalled();
    expect(mocks.lease).not.toHaveBeenCalled();

    let releaseEventReminders: (() => void) | undefined;
    mocks.remindSchoolCalendar.mockResolvedValueOnce(undefined);
    mocks.queueEventReminders.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseEventReminders = resolve;
        }),
    );

    let stoppingAfterEvents: Promise<void> | undefined;
    try {
      startNotificationWorker();
      await vi.waitFor(() => {
        expect(mocks.queueEventReminders).toHaveBeenCalledOnce();
      });
      stoppingAfterEvents = stopNotificationWorker();
      releaseEventReminders?.();
      releaseEventReminders = undefined;
      await stoppingAfterEvents;
    } finally {
      releaseEventReminders?.();
      await Promise.allSettled(stoppingAfterEvents ? [stoppingAfterEvents] : []);
    }

    expect(mocks.lease).not.toHaveBeenCalled();
  });

  it("rethrows completionError and releases unprocessed leases when shutdown triggers mid-batch after a post-SMTP completion failure", async () => {
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const leases = [
      {
        id: "row-1",
        leaseUntil: new Date("2026-10-28T07:35:00Z"),
        attemptId: null,
      },
      {
        id: "row-2",
        leaseUntil: new Date("2026-10-28T07:35:00Z"),
        attemptId: null,
      },
    ];
    mocks.lease.mockResolvedValueOnce(leases);
    mocks.findUniqueOrThrow.mockResolvedValueOnce({
      id: "row-1",
      status: "PENDING",
      category: "info",
      event: "program_update",
      context: null,
      destination: "/dashboard",
      recipient: "user@example.test",
      preferenceTopic: null,
      previousPrimary: false,
      attempts: 0,
      createdAt: new Date("2026-10-28T07:30:00Z"),
      user: {
        id: "user-1",
        email: "user@example.test",
        role: "TUTOR",
        emailLocale: "en",
        mergedIntoId: null,
        recoveryVoidedAt: null,
        suspendedAt: null,
        emailSecondaryRecipients: false,
        emailReviewRequests: true,
        emailEventReminders: true,
        emailMessages: true,
        emailInfo: true,
        emails: [
          {
            email: "user@example.test",
            verifiedAt: new Date("2026-10-01T00:00:00Z"),
          },
        ],
        notificationPreferences: [],
      },
    });
    mocks.admitIdentityNotice.mockResolvedValueOnce("attempt-1");
    mocks.send.mockResolvedValueOnce(undefined);
    mocks.finishIdentityNotice.mockImplementationOnce(async () => {
      // Trigger graceful shutdown mid-batch as the completion DB write fails.
      void stopNotificationWorker();
      throw new Error("DB completion write failed");
    });

    await expect(deliverNotifications(10)).rejects.toThrow(
      "Email completion failed; retained admitted delivery evidence.",
    );

    expect(mocks.findUniqueOrThrow).toHaveBeenCalledTimes(1);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.update).toHaveBeenCalledWith({
      where: {
        status: { in: ["PENDING", "SENDING"] },
        OR: [leases[1]],
      },
      data: { leaseUntil: null },
    });
    expect(errorSpy).toHaveBeenCalled();
  });
});

describe("startNotificationWorker lifecycle and fault containment", () => {
  const workerState = globalThis as typeof globalThis & {
    notificationWorker?: ReturnType<typeof setInterval>;
    notificationWorkerShutdown?: boolean;
    notificationWorkerActiveTick?: Promise<void>;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-28T07:30:00Z"));
  });

  afterEach(async () => {
    await stopNotificationWorker();
    if (workerState.notificationWorker) {
      clearInterval(workerState.notificationWorker);
    }
    delete workerState.notificationWorker;
    delete workerState.notificationWorkerShutdown;
    delete workerState.notificationWorkerActiveTick;
    vi.useRealTimers();
  });

  it("idempotently registers one unref'd 30s interval, skips overlapping ticks, and stops cleanly", async () => {
    const realSetInterval = globalThis.setInterval;
    const unrefSpy = vi.fn();
    const setIntervalSpy = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation(((fn: () => void, delay?: number) => {
        const handle = realSetInterval(fn, delay);
        const realUnref = handle.unref.bind(handle);
        handle.unref = () => {
          unrefSpy();
          return realUnref();
        };
        return handle;
      }) as typeof setInterval);

    const order: string[] = [];
    let releaseFirstTick: (() => void) | undefined;
    mocks.remindSchoolCalendar
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            order.push("calendar");
            releaseFirstTick = resolve;
          }),
      )
      .mockImplementation(async () => {
        order.push("calendar");
      });
    mocks.queueEventReminders.mockImplementation(async () => {
      order.push("reminders");
    });
    mocks.lease.mockImplementation(async () => {
      order.push("drain");
      return [];
    });

    try {
      startNotificationWorker();
      startNotificationWorker();

      expect(setIntervalSpy).toHaveBeenCalledTimes(1);
      expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 30_000);
      expect(unrefSpy).toHaveBeenCalledTimes(1);
      expect(mocks.remindSchoolCalendar).toHaveBeenCalledTimes(1);
      expect(mocks.queueEventReminders).not.toHaveBeenCalled();
      expect(mocks.lease).not.toHaveBeenCalled();

      // Multiple 30s intervals pass while the initial tick is still in flight; none overlap.
      await vi.advanceTimersByTimeAsync(90_000);
      expect(mocks.remindSchoolCalendar).toHaveBeenCalledTimes(1);
      expect(mocks.queueEventReminders).not.toHaveBeenCalled();
      expect(mocks.lease).not.toHaveBeenCalled();

      // Release the first tick and verify phase order.
      releaseFirstTick?.();
      releaseFirstTick = undefined;
      await vi.advanceTimersByTimeAsync(0);
      expect(order).toEqual(["calendar", "reminders", "drain"]);

      // Next 30s tick drains immediately while respecting the 2m/5m reminder gates.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(mocks.remindSchoolCalendar).toHaveBeenCalledTimes(1);
      expect(mocks.queueEventReminders).toHaveBeenCalledTimes(1);
      expect(mocks.lease).toHaveBeenCalledTimes(2);

      // After 2 minutes total, event reminders run again while calendar stays gated until 5m.
      await vi.advanceTimersByTimeAsync(90_000);
      expect(mocks.remindSchoolCalendar).toHaveBeenCalledTimes(1);
      expect(mocks.queueEventReminders).toHaveBeenCalledTimes(2);

      // After 5 minutes total, school calendar reminders run again.
      await vi.advanceTimersByTimeAsync(180_000);
      expect(mocks.remindSchoolCalendar).toHaveBeenCalledTimes(2);

      // Stopping prevents any further scheduled ticks.
      const leaseCountAtStop = mocks.lease.mock.calls.length;
      const reminderCountAtStop = mocks.queueEventReminders.mock.calls.length;
      await stopNotificationWorker();
      await vi.advanceTimersByTimeAsync(300_000);
      expect(mocks.remindSchoolCalendar).toHaveBeenCalledTimes(2);
      expect(mocks.queueEventReminders).toHaveBeenCalledTimes(reminderCountAtStop);
      expect(mocks.lease).toHaveBeenCalledTimes(leaseCountAtStop);
    } finally {
      releaseFirstTick?.();
    }
  });

  it("contains remindUpcomingSchoolCalendar and queueEventReminders failures with safeErrorMeta while allowing drainNotificationQueue to run", async () => {
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    mocks.remindSchoolCalendar.mockRejectedValueOnce(
      Object.assign(new Error("SENSITIVE_CALENDAR_SECRET"), { code: "P2024" }),
    );
    mocks.queueEventReminders.mockRejectedValueOnce(
      Object.assign(new Error("SENSITIVE_REMINDER_SECRET"), { code: "P2028" }),
    );

    startNotificationWorker();
    await vi.advanceTimersByTimeAsync(0);

    expect(mocks.remindSchoolCalendar).toHaveBeenCalledTimes(1);
    expect(mocks.queueEventReminders).toHaveBeenCalledTimes(1);
    expect(mocks.lease).toHaveBeenCalledTimes(1);

    expect(errorSpy).toHaveBeenCalledWith(
      "[school-calendar] Reminder sweep failed; retrying on the next delivery sweep.",
      { name: "Error", code: "P2024" },
    );
    expect(errorSpy).toHaveBeenCalledWith(
      "[email-notifications] Reminder sweep failed; existing mail delivery will continue.",
      { name: "Error", code: "P2028" },
    );
    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).not.toContain("SENSITIVE_CALENDAR_SECRET");
    expect(logged).not.toContain("SENSITIVE_REMINDER_SECRET");
  });

  it("contains a drainNotificationQueue failure and recovers cleanly on the next 30s tick", async () => {
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    mocks.lease
      .mockRejectedValueOnce(
        Object.assign(new Error("SENSITIVE_DRAIN_SECRET"), {
          code: "ECONNRESET",
        }),
      )
      .mockResolvedValue([]);

    startNotificationWorker();
    await vi.advanceTimersByTimeAsync(0);

    expect(mocks.remindSchoolCalendar).toHaveBeenCalledTimes(1);
    expect(mocks.queueEventReminders).toHaveBeenCalledTimes(1);
    expect(mocks.lease).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      "[email-notifications] Delivery sweep failed; check database and transport availability.",
      { name: "Error", code: "ECONNRESET" },
    );
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(
      "SENSITIVE_DRAIN_SECRET",
    );

    // Next 30s tick drains cleanly without stale error or running-lock state;
    // successful calendar/event reminder sweeps stay within their 5m/2m gates.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mocks.remindSchoolCalendar).toHaveBeenCalledTimes(1);
    expect(mocks.queueEventReminders).toHaveBeenCalledTimes(1);
    expect(mocks.lease).toHaveBeenCalledTimes(2);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it("preserves an immediate wake arriving during an in-flight combined probe without overwriting nextProbeAt (#1012)", async () => {
    setPgListenerConnectedForTest(true);
    const mutableDelivery = db.emailDelivery as unknown as Record<string, unknown>;
    mutableDelivery.findFirst = vi.fn(async () => null);
    let resolveProbe: ((rows: unknown[]) => void) | undefined;
    mocks.lease
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveProbe = resolve;
          }),
      )
      .mockResolvedValue([
        {
          timeZone: "Asia/Shanghai",
          emailEnabled: true,
          drainDue: false,
          nextDrainAt: null,
          earliestCalDate: null,
          nextNonRecurringDueAt: null,
          recurringSlots: [],
          calendarOverrides: [],
        },
      ]);

    startNotificationWorker();
    expect(mocks.lease).toHaveBeenCalledTimes(1);

    // Concurrent wake arrives while the probe is still in flight.
    wakeNotificationWorker({ immediate: true });
    expect(mocks.lease).toHaveBeenCalledTimes(1);

    // First probe returns idle (would otherwise sleep 60 minutes).
    resolveProbe?.([
      {
        timeZone: "Asia/Shanghai",
        emailEnabled: true,
        drainDue: false,
        nextDrainAt: null,
        earliestCalDate: null,
        nextNonRecurringDueAt: null,
        recurringSlots: [],
        calendarOverrides: [],
      },
    ]);
    await vi.advanceTimersByTimeAsync(0);

    // Follow-up probe runs immediately via 0ms timer rather than sleeping 60 minutes.
    expect(mocks.lease).toHaveBeenCalledTimes(2);
  });

  it("suppresses a pending immediate wake when stopNotificationWorker is called mid-tick (#1012)", async () => {
    let releaseCalendar: (() => void) | undefined;
    mocks.remindSchoolCalendar.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseCalendar = resolve;
        }),
    );

    let stopping: Promise<void> | undefined;
    try {
      startNotificationWorker();
      expect(mocks.remindSchoolCalendar).toHaveBeenCalledTimes(1);
      wakeNotificationWorker({ immediate: true });
      stopping = stopNotificationWorker();
      releaseCalendar?.();
      releaseCalendar = undefined;
      await stopping;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mocks.remindSchoolCalendar).toHaveBeenCalledTimes(1);
      expect(mocks.lease).not.toHaveBeenCalled();
    } finally {
      releaseCalendar?.();
      await Promise.allSettled(stopping ? [stopping] : []);
    }
  });

  it("anchors recurring cadence to staggered startup so deadlines inside the first window are not skipped", async () => {
    setPgListenerConnectedForTest(true);
    const mutableDelivery = db.emailDelivery as unknown as Record<string, unknown>;
    mutableDelivery.findFirst = vi.fn(async () => null);
    const startMs = Date.now();
    const dueInsideFirstCadence = new Date(startMs + 20_000);
    mocks.lease
      .mockResolvedValueOnce([
        {
          timeZone: "Asia/Shanghai",
          emailEnabled: true,
          drainDue: false,
          nextDrainAt: dueInsideFirstCadence,
          earliestCalDate: null,
          nextNonRecurringDueAt: null,
          recurringSlots: [],
          calendarOverrides: [],
        },
      ])
      .mockResolvedValue([
        {
          timeZone: "Asia/Shanghai",
          emailEnabled: true,
          drainDue: false,
          nextDrainAt: null,
          earliestCalDate: null,
          nextNonRecurringDueAt: null,
          recurringSlots: [],
          calendarOverrides: [],
        },
      ]);

    // 1. Staggered start is idempotent while initialTimer is pending and anchors recurring 30s cadence to t=4500ms.
    startNotificationWorker({ initialDelayMs: 4_500 });
    startNotificationWorker({ initialDelayMs: 4_500 });
    expect(mocks.lease).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(4_499);
    expect(mocks.lease).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.lease).toHaveBeenCalledTimes(1);

    // Next tick fires at t=34_500ms (4_500 + 30_000), NOT skipped until t=60_000ms.
    await vi.advanceTimersByTimeAsync(29_999);
    expect(mocks.lease).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.lease).toHaveBeenCalledTimes(2);
    await stopNotificationWorker();
    expect(vi.getTimerCount()).toBe(0);

    // 2. Early immediate wake runs before initialDelayMs, cancels initialTimer (no double-fire), and anchors cadence.
    mocks.lease.mockClear();
    startNotificationWorker({ initialDelayMs: 4_500 });
    await vi.advanceTimersByTimeAsync(500);
    expect(mocks.lease).not.toHaveBeenCalled();
    wakeNotificationWorker({ immediate: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.lease).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4_500);
    expect(mocks.lease).toHaveBeenCalledTimes(1);
    await stopNotificationWorker();
    expect(vi.getTimerCount()).toBe(0);

    // 3. Stopping before initialDelayMs fires leaves zero timers and runs zero probes.
    mocks.lease.mockClear();
    startNotificationWorker({ initialDelayMs: 4_500 });
    await stopNotificationWorker();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(mocks.lease).not.toHaveBeenCalled();
  });
});

describe("batching, channel isolation, and wake math (#1005, #1012)", () => {
  function sampleRow(
    id: string,
    overrides: Partial<{
      category: string;
      userId: string;
      recipient: string;
      event: string;
      createdAt: Date;
    }> = {},
  ) {
    const email = overrides.recipient ?? `${id}@example.test`;
    return {
      id,
      status: "PENDING",
      category: overrides.category ?? "info",
      event: overrides.event ?? "program_update",
      context: null,
      destination: "/dashboard",
      recipient: email,
      preferenceTopic: null,
      previousPrimary: false,
      attempts: 0,
      userId: overrides.userId ?? `user-${id}`,
      createdAt: overrides.createdAt ?? new Date("2026-10-28T07:30:00Z"),
      user: {
        id: overrides.userId ?? `user-${id}`,
        email,
        role: "TUTOR",
        emailLocale: "en",
        mergedIntoId: null,
        recoveryVoidedAt: null,
        suspendedAt: null,
        emailSecondaryRecipients: true,
        emailReviewRequests: true,
        emailEventReminders: true,
        emailMessages: true,
        emailInfo: true,
        emails: [{ email, verifiedAt: new Date("2026-10-01T00:00:00Z") }],
        notificationPreferences: [],
      },
    };
  }

  it("batches claimed EmailDelivery reads, reuses programSettings once, and isolates SECURITY from slow PROGRAM SMTP (#1005)", async () => {
    vi.stubEnv("AUTH_URL", "https://school.example.test");
    vi.stubEnv("AUTH_SECRET", "synthetic-secret");
    const leaseUntil = new Date("2026-10-28T07:35:00Z");
    const secRow = sampleRow("sec-1", {
      category: "security",
      event: "security_changed",
      userId: "u-sec",
    });
    const progRow1 = sampleRow("prog-1", {
      category: "info",
      userId: "u-prog-1",
    });
    const progRow2 = sampleRow("prog-2", {
      category: "info",
      userId: "u-prog-1",
      recipient: "prog-1-secondary@example.test",
    });
    progRow2.user.email = progRow1.recipient;
    progRow2.user.emails = [
      { email: progRow1.recipient, verifiedAt: new Date("2026-10-01T00:00:00Z") },
      { email: progRow2.recipient, verifiedAt: new Date("2026-10-01T00:00:00Z") },
    ];
    const findMany = vi.fn(async () => [progRow1, progRow2, secRow]);
    (db.emailDelivery as unknown as Record<string, unknown>).findMany = findMany;
    mocks.lease.mockResolvedValueOnce([
      { id: "sec-1", leaseUntil, attemptId: null },
      { id: "prog-1", leaseUntil, attemptId: null },
      { id: "prog-2", leaseUntil, attemptId: null },
    ]);
    mocks.admitIdentityNotice.mockResolvedValue("attempt-token");
    mocks.finishIdentityNotice.mockResolvedValue(undefined);

    const events: string[] = [];
    let releaseSlowProgram: (() => void) | undefined;
    mocks.send.mockImplementation(async (message: { category: string; to: string }) => {
      events.push(`start:${message.category}:${message.to}`);
      if (message.to === progRow1.recipient) {
        await new Promise<void>((resolve) => {
          releaseSlowProgram = resolve;
        });
      }
      events.push(`end:${message.category}:${message.to}`);
    });

    try {
      const delivering = deliverNotifications(10);
      // SECURITY must finish while PROGRAM row 1 is still stalled, and same-user
      // PROGRAM row 2 must NOT start until PROGRAM row 1 completes.
      await vi.waitFor(() => {
        expect(events).toContain(`end:SECURITY:${secRow.recipient}`);
        expect(events).toContain(`start:PROGRAM:${progRow1.recipient}`);
      });
      expect(events).not.toContain(`start:PROGRAM:${progRow2.recipient}`);

      releaseSlowProgram?.();
      releaseSlowProgram = undefined;
      expect(await delivering).toBe(3);

      expect(findMany).toHaveBeenCalledTimes(1);
      expect(mocks.findUniqueOrThrow).not.toHaveBeenCalled();
      expect(mocks.programSettingsFindUnique).toHaveBeenCalledTimes(1);
      expect(events.indexOf(`end:PROGRAM:${progRow1.recipient}`)).toBeLessThan(
        events.indexOf(`start:PROGRAM:${progRow2.recipient}`),
      );
    } finally {
      releaseSlowProgram?.();
      vi.unstubAllEnvs();
    }
  });

  it("does not run duplicate pre-admission validateEventReminder before admitReminderNotice (#1005)", async () => {
    vi.stubEnv("AUTH_URL", "https://school.example.test");
    vi.stubEnv("AUTH_SECRET", "synthetic-secret");
    const leaseUntil = new Date("2026-10-28T07:35:00Z");
    const reminderRow = sampleRow("rem-1", {
      category: "reminder",
      event: "meeting_upcoming",
    });
    (db.emailDelivery as unknown as Record<string, unknown>).findMany = vi.fn(
      async () => [reminderRow],
    );
    mocks.lease.mockResolvedValueOnce([
      { id: "rem-1", leaseUntil, attemptId: null },
    ]);
    mocks.admitReminderNotice.mockResolvedValueOnce("attempt-rem");
    mocks.send.mockResolvedValueOnce(undefined);
    mocks.finishIdentityNotice.mockResolvedValueOnce(undefined);
    try {
      expect(await deliverNotifications(10)).toBe(1);
      expect(mocks.validateEventReminder).not.toHaveBeenCalled();
      expect(mocks.admitReminderNotice).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("checks actionable availability/lease bounds in the idle guard so retrying rows allow idle backoff (#1012)", async () => {
    const findFirst = vi.fn(async () => null);
    (db.emailDelivery as unknown as Record<string, unknown>).findFirst =
      findFirst;

    expect(await deliverNotifications(10)).toBe(0);
    expect(findFirst).toHaveBeenCalledTimes(1);
    expect(mocks.lease).not.toHaveBeenCalled();
    const whereArg = (findFirst.mock.calls as unknown[][])[0]?.[0] as {
      where?: { OR?: unknown[] };
    };
    expect(JSON.stringify(whereArg)).toContain("availableAt");
    expect(JSON.stringify(whereArg)).toContain("leaseUntil");
    expect(JSON.stringify(whereArg)).toContain("attemptStartedAt");
  });

  it("computes minEligibleSchoolCalendarDate across the 12:00 noon cutoff so Day 2 reminders are not masked (#1012)", () => {
    expect(
      minEligibleSchoolCalendarDate(
        new Date("2026-11-01T03:59:00Z"), // 11:59 Asia/Shanghai
        "Asia/Shanghai",
      ),
    ).toBe("2026-11-01");
    expect(
      minEligibleSchoolCalendarDate(
        new Date("2026-11-01T04:00:00Z"), // 12:00 Asia/Shanghai
        "Asia/Shanghai",
      ),
    ).toBe("2026-11-02");
    expect(
      minEligibleSchoolCalendarDate(
        new Date("2026-11-01T10:00:00Z"), // 18:00 Asia/Shanghai
        "Asia/Shanghai",
      ),
    ).toBe("2026-11-02");
  });

  it("honors SchoolCalendarDay weekend make-up days, weekday swaps, and holiday closures in computeNextRecurringReminderWakeMs (#1012)", () => {
    // 2026-11-07 is Saturday (civil 6). Override makes it follow Monday (1) timetable.
    const monday1500Slot = 1 * 1440 + 15 * 60; // Monday 15:00
    const friMorningUtc = Date.parse("2026-11-06T01:00:00Z"); // Fri 09:00 Asia/Shanghai
    const wakeMakeup = computeNextRecurringReminderWakeMs(
      friMorningUtc,
      "Asia/Shanghai",
      [monday1500Slot],
      [
        {
          date: "2026-11-07",
          isSchoolDay: true,
          timetableWeekday: 1,
          active: true,
        },
      ],
    );
    // 24h before Saturday 2026-11-07 15:00 Asia/Shanghai = Friday 2026-11-06 15:00 Asia/Shanghai (07:00Z)
    expect(wakeMakeup).toBe(Date.parse("2026-11-06T07:00:00Z"));

    // Without the override, the next Monday slot is Monday 2026-11-09 15:00 (24h lead = Sun 2026-11-08 07:00Z).
    const wakeNormal = computeNextRecurringReminderWakeMs(
      friMorningUtc,
      "Asia/Shanghai",
      [monday1500Slot],
      [],
    );
    expect(wakeNormal).toBe(Date.parse("2026-11-08T07:00:00Z"));

    // If Monday 2026-11-09 is closed (holiday), wake skips it cleanly (returns null within 8-day window).
    const wakeHoliday = computeNextRecurringReminderWakeMs(
      friMorningUtc,
      "Asia/Shanghai",
      [monday1500Slot],
      [
        {
          date: "2026-11-09",
          isSchoolDay: false,
          timetableWeekday: null,
          active: true,
        },
      ],
    );
    expect(wakeHoliday).toBeNull();
  });

  it("exposes strict priority tiers and deterministic channel lane partitioning (#1005)", () => {
    expect(emailDeliveryPriorityRank("security")).toBeLessThan(
      emailDeliveryPriorityRank("request_service"),
    );
    expect(emailDeliveryPriorityRank("request_service")).toBe(
      emailDeliveryPriorityRank("school_hours"),
    );
    expect(emailDeliveryPriorityRank("school_hours")).toBeLessThan(
      emailDeliveryPriorityRank("reminder"),
    );
    expect(emailDeliveryPriorityRank("reminder")).toBeLessThan(
      emailDeliveryPriorityRank("review"),
    );
    expect(emailDeliveryPriorityRank("review")).toBe(
      emailDeliveryPriorityRank("messages"),
    );
    expect(emailDeliveryPriorityRank("messages")).toBeLessThan(
      emailDeliveryPriorityRank("info"),
    );

    const lanes = partitionDeliveryLanes([
      { id: "s1", category: "security", userId: "u1", recipient: "a@x" },
      { id: "p1", category: "info", userId: "u1", recipient: "a@x" },
      { id: "p2", category: "info", userId: "u2", recipient: "b@x" },
      { id: "p3", category: "info", userId: "u1", recipient: "a2@x" },
    ]);
    expect(lanes.security.map((b) => b.map((r) => r.id))).toEqual([["s1"]]);
    expect(lanes.program.map((b) => b.map((r) => r.id))).toEqual([
      ["p1", "p3"],
      ["p2"],
    ]);
  });

  it("stops dispatching remaining rows and releases their leases on post-SMTP completionError even without shutdown (#1005)", async () => {
    vi.stubEnv("AUTH_URL", "https://school.example.test");
    vi.stubEnv("AUTH_SECRET", "synthetic-secret");
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const leaseUntil = new Date("2026-10-28T07:35:00Z");
    const row1 = sampleRow("comp-1", { userId: "same-user", recipient: "u1@example.test" });
    const row2 = sampleRow("comp-2", { userId: "same-user", recipient: "u2@example.test" });
    row2.user.email = row1.recipient;
    row2.user.emails = [
      { email: row1.recipient, verifiedAt: new Date("2026-10-01T00:00:00Z") },
      { email: row2.recipient, verifiedAt: new Date("2026-10-01T00:00:00Z") },
    ];
    (db.emailDelivery as unknown as Record<string, unknown>).findMany = vi.fn(
      async () => [row1, row2],
    );
    const leases = [
      { id: "comp-1", leaseUntil, attemptId: null },
      { id: "comp-2", leaseUntil, attemptId: null },
    ];
    mocks.lease.mockResolvedValueOnce(leases);
    mocks.admitIdentityNotice.mockResolvedValue("attempt-1");
    mocks.send.mockResolvedValue(undefined);
    mocks.finishIdentityNotice.mockRejectedValueOnce(new Error("DB finish failed"));

    try {
      await expect(deliverNotifications(10)).rejects.toThrow(
        "Email completion failed; retained admitted delivery evidence.",
      );
      expect(mocks.send).toHaveBeenCalledTimes(1);
      expect(mocks.update).toHaveBeenCalledWith({
        where: {
          status: { in: ["PENDING", "SENDING"] },
          OR: [leases[1]],
        },
        data: { leaseUntil: null },
      });
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("backs off all claimed leases cleanly when batched findMany fails without double-releasing in finally (#1005)", async () => {
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const leaseUntil = new Date("2026-10-28T07:35:00Z");
    const leases = [
      { id: "b-1", leaseUntil, attemptId: null },
      { id: "b-2", leaseUntil, attemptId: null },
    ];
    (db.emailDelivery as unknown as Record<string, unknown>).findMany = vi.fn(
      async () => {
        throw new Error("Transient batch read failure");
      },
    );
    mocks.lease.mockResolvedValueOnce(leases);

    const before = Date.now();
    expect(await deliverNotifications(10)).toBe(0);
    expect(errorSpy).toHaveBeenCalled();
    const leaseReleaseUpdates = (
      mocks.update.mock.calls as Array<
        [{ where?: Record<string, unknown>; data?: { status?: string; leaseUntil?: null; availableAt?: Date } }]
      >
    ).filter(
      ([arg]) =>
        arg?.data?.leaseUntil === null &&
        arg?.data?.status === undefined &&
        arg?.where?.OR,
    );
    expect(leaseReleaseUpdates).toHaveLength(1);
    expect(leaseReleaseUpdates[0]![0].data?.availableAt?.getTime()).toBeGreaterThanOrEqual(
      before + 59_000,
    );
  });

  it("counts terminally skipped reminders toward processed while leaving contention deferrals at 0 (#1005)", async () => {
    vi.stubEnv("AUTH_URL", "https://school.example.test");
    vi.stubEnv("AUTH_SECRET", "synthetic-secret");
    const leaseUntil = new Date("2026-10-28T07:35:00Z");
    const expiredRow = sampleRow("rem-expired", {
      category: "reminder",
      event: "meeting_upcoming",
      userId: "u-exp",
    });
    const busyRow = sampleRow("rem-busy", {
      category: "reminder",
      event: "meeting_upcoming",
      userId: "u-busy",
    });
    (db.emailDelivery as unknown as Record<string, unknown>).findMany = vi.fn(
      async () => [expiredRow, busyRow],
    );
    mocks.lease.mockResolvedValueOnce([
      { id: "rem-expired", leaseUntil, attemptId: null },
      { id: "rem-busy", leaseUntil, attemptId: null },
    ]);
    mocks.admitReminderNotice.mockImplementation(
      async (
        _db: unknown,
        id: string,
        _lease: unknown,
        _attempt: unknown,
        _row: unknown,
        outcome?: { terminal?: boolean; deferred?: boolean },
      ) => {
        if (id === "rem-expired" && outcome) outcome.terminal = true;
        if (id === "rem-busy" && outcome) outcome.deferred = true;
        return null;
      },
    );

    try {
      expect(await deliverNotifications(10)).toBe(1);
      expect(mocks.send).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("delivers admitted account_requirements reminders and counts terminal skips vs deferrals cleanly", async () => {
    vi.stubEnv("AUTH_URL", "https://school.example.test");
    const leaseUntil = new Date("2026-12-14T04:15:00Z");
    const readyRow = sampleRow("acct-ready", {
      category: "account_requirements",
      event: "account_requirements_reminder",
      userId: "u-ready",
      recipient: "ready@example.test",
    });
    const skippedRow = sampleRow("acct-skip", {
      category: "account_requirements",
      event: "account_requirements_reminder",
      userId: "u-skip",
      recipient: "skip@example.test",
    });
    const busyRow = sampleRow("acct-busy", {
      category: "account_requirements",
      event: "account_requirements_reminder",
      userId: "u-busy",
      recipient: "busy@example.test",
    });
    (db.emailDelivery as unknown as Record<string, unknown>).findMany = vi.fn(
      async () => [readyRow, skippedRow, busyRow],
    );
    mocks.lease.mockResolvedValueOnce([
      { id: "acct-ready", leaseUntil, attemptId: null },
      { id: "acct-skip", leaseUntil, attemptId: null },
      { id: "acct-busy", leaseUntil, attemptId: null },
    ]);
    mocks.admitAccountRequirementsDelivery.mockImplementation(
      async (
        _db: unknown,
        id: string,
        _lease: unknown,
        _attempt: unknown,
        outcome?: { terminal?: boolean; deferred?: boolean },
      ) => {
        if (id === "acct-ready") {
          return {
            attemptId: "attempt-ready",
            recipient: "ready@example.test",
            createdAt: new Date("2026-12-14T04:00:00Z"),
            timeZone: "Asia/Shanghai",
            evaluation: {
              userId: "u-ready",
              recipient: "ready@example.test",
              locale: "en",
              destination: "/dashboard",
              missingFields: ["username"],
              missingPolicies: ["tutor-policy"],
              fingerprint: "a".repeat(64),
            },
          };
        }
        if (id === "acct-skip" && outcome) outcome.terminal = true;
        if (id === "acct-busy" && outcome) outcome.deferred = true;
        return null;
      },
    );

    try {
      expect(await deliverNotifications(10)).toBe(2);
      expect(mocks.send).toHaveBeenCalledTimes(1);
      expect(mocks.send.mock.calls[0]![0]).toMatchObject({
        category: "PROGRAM",
        to: "ready@example.test",
      });
      expect(mocks.finishAccountRequirementsDelivery).toHaveBeenCalledWith(
        db,
        "acct-ready",
        "attempt-ready",
        true,
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("propagates post-SMTP completion failures for account_requirements instead of silently swallowing them", async () => {
    vi.stubEnv("AUTH_URL", "https://school.example.test");
    const leaseUntil = new Date("2026-12-14T04:15:00Z");
    const readyRow = sampleRow("acct-finish-err", {
      category: "account_requirements",
      event: "account_requirements_reminder",
      userId: "u-finish-err",
      recipient: "finish-err@example.test",
    });
    (db.emailDelivery as unknown as Record<string, unknown>).findMany = vi.fn(
      async () => [readyRow],
    );
    mocks.lease.mockResolvedValueOnce([
      { id: "acct-finish-err", leaseUntil, attemptId: null },
    ]);
    mocks.admitAccountRequirementsDelivery.mockResolvedValueOnce({
      attemptId: "attempt-finish-err",
      recipient: "finish-err@example.test",
      createdAt: new Date("2026-12-14T04:00:00Z"),
      timeZone: "Asia/Shanghai",
      evaluation: {
        userId: "u-finish-err",
        recipient: "finish-err@example.test",
        locale: "en",
        destination: "/dashboard",
        missingFields: ["username"],
        missingPolicies: [],
        fingerprint: "b".repeat(64),
      },
    });
    mocks.finishAccountRequirementsDelivery.mockRejectedValueOnce(
      new Error("DB write lost"),
    );

    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    try {
      await expect(deliverNotifications(10)).rejects.toThrow(
        "Email completion failed; retained admitted delivery evidence.",
      );
      expect(mocks.send).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("delivers admitted weekly_schedule reminders with unsubscribe link and distinguishes terminal skips vs deferrals", async () => {
    vi.stubEnv("AUTH_URL", "https://school.example.test");
    vi.stubEnv("AUTH_SECRET", "synthetic-weekly-schedule-secret");
    const leaseUntil = new Date("2026-12-20T08:15:00Z");
    const readyRow = sampleRow("weekly-ready", {
      category: "weekly_schedule",
      event: "weekly_schedule_reminder",
      userId: "u-ready",
      recipient: "ready@example.test",
    });
    const skippedRow = sampleRow("weekly-skip", {
      category: "weekly_schedule",
      event: "weekly_schedule_reminder",
      userId: "u-skip",
      recipient: "skip@example.test",
    });
    const busyRow = sampleRow("weekly-busy", {
      category: "weekly_schedule",
      event: "weekly_schedule_reminder",
      userId: "u-busy",
      recipient: "busy@example.test",
    });
    (db.emailDelivery as unknown as Record<string, unknown>).findMany = vi.fn(
      async () => [readyRow, skippedRow, busyRow],
    );
    mocks.lease.mockResolvedValueOnce([
      { id: "weekly-ready", leaseUntil, attemptId: null },
      { id: "weekly-skip", leaseUntil, attemptId: null },
      { id: "weekly-busy", leaseUntil, attemptId: null },
    ]);
    mocks.admitWeeklyScheduleDelivery.mockImplementation(
      async (
        _db: unknown,
        id: string,
        _lease: unknown,
        _attempt: unknown,
        outcome?: { terminal?: boolean; deferred?: boolean },
      ) => {
        if (id === "weekly-ready") {
          return {
            attemptId: "attempt-weekly-ready",
            recipient: "ready@example.test",
            createdAt: new Date("2026-12-20T08:00:00Z"),
            timeZone: "Asia/Shanghai",
            weekStartDate: "2026-12-21",
            weekEndDate: "2026-12-27",
            requiredByProgram: false,
            evaluation: {
              userId: "u-ready",
              recipients: ["ready@example.test"],
              locale: "en",
              roleScope: "tutor",
              destination: "/schedule#sessions",
              items: [
                {
                  id: "cohort:1:tutor",
                  kind: "tutoring",
                  role: "tutor",
                  date: "2026-12-21",
                  startsAt: "2026-12-21T07:30:00.000Z",
                  endsAt: "2026-12-21T08:15:00.000Z",
                  title: "Mathematics",
                  partnerLabel: "Alex Chen",
                  location: { online: false, roomName: "204" },
                  tag: null,
                },
              ],
              truncatedCount: 0,
              calendarNotices: [],
              pendingRescheduleCount: 0,
              fingerprint: "c".repeat(64),
            },
          };
        }
        if (id === "weekly-skip") {
          if (outcome) outcome.terminal = true;
          return null;
        }
        if (outcome) outcome.deferred = true;
        return null;
      },
    );

    try {
      const processed = await deliverNotifications(10);
      expect(processed).toBe(2);
      expect(mocks.send).toHaveBeenCalledTimes(1);
      expect(mocks.send.mock.calls[0]?.[0]).toMatchObject({
        category: "PROGRAM",
        to: "ready@example.test",
        subject: "Next Week's Schedule",
      });
      expect(mocks.finishWeeklyScheduleDelivery).toHaveBeenCalledWith(
        db,
        "weekly-ready",
        "attempt-weekly-ready",
        true,
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("validates unsubscribe signing before admitting weekly_schedule so misconfiguration does not spend an attempt", async () => {
    vi.stubEnv("AUTH_URL", "https://school.example.test");
    vi.stubEnv("AUTH_SECRET", "");
    const leaseUntil = new Date("2026-12-20T08:15:00Z");
    const row = sampleRow("weekly-no-secret", {
      category: "weekly_schedule",
      event: "weekly_schedule_reminder",
      userId: "u-no-secret",
      recipient: "no-secret@example.test",
    });
    (db.emailDelivery as unknown as Record<string, unknown>).findMany = vi.fn(
      async () => [row],
    );
    mocks.lease.mockResolvedValueOnce([
      { id: "weekly-no-secret", leaseUntil, attemptId: null },
    ]);

    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    try {
      await deliverNotifications(10);
      expect(mocks.admitWeeklyScheduleDelivery).not.toHaveBeenCalled();
      expect(mocks.send).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});
