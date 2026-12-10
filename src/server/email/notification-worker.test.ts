import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deliverNotifications,
  drainNotificationQueue,
  startNotificationWorker,
  stopNotificationWorker,
} from "./notification-delivery";

const mocks = vi.hoisted(() => ({
  available: true,
  lease: vi.fn(),
  findUniqueOrThrow: vi.fn(),
  update: vi.fn(),
  send: vi.fn(),
  remindSchoolCalendar: vi.fn(),
  queueEventReminders: vi.fn(),
  admitIdentityNotice: vi.fn(),
  admitReminderNotice: vi.fn(),
  finishIdentityNotice: vi.fn(),
}));
vi.mock("~/server/db", () => ({
  db: {
    programSettings: {
      findUnique: async () => ({
        emailNotificationsEnabled: true,
        timeZone: "Asia/Shanghai",
        notificationLocks: {},
      }),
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
  isEmailDeliveryAvailable: () => mocks.available,
}));
vi.mock("./event-reminders", () => ({
  queueEventReminders: mocks.queueEventReminders,
  validateEventReminder: vi.fn(async () => true),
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
  mocks.available = true;
  mocks.remindSchoolCalendar.mockResolvedValue(undefined);
  mocks.queueEventReminders.mockResolvedValue(undefined);
  mocks.update.mockResolvedValue({ count: 0 });
  mocks.lease.mockResolvedValue([]);
});
afterEach(async () => {
  await stopNotificationWorker();
  (
    globalThis as typeof globalThis & {
      notificationWorkerShutdown?: boolean;
    }
  ).notificationWorkerShutdown = false;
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
    mocks.available = false;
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
});
