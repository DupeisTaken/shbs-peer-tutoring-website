import { beforeEach, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
import type { db as database } from "~/server/db";
import type * as UncertainReview from "~/server/email/uncertain-review";

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  resend: vi.fn(),
  uncertainList: vi.fn(),
  acknowledgeUncertain: vi.fn(),
}));
vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/db", () => ({ db: {} }));
vi.mock("~/server/email/delivery-status", () => ({
  getEmailDeliveryStatus: mocks.status,
}));
vi.mock("~/server/email/resend-stuck", () => ({
  resendStuckEmails: mocks.resend,
}));
vi.mock("~/server/email/uncertain-review", async (importOriginal) => {
  const actual = await importOriginal<typeof UncertainReview>();
  return {
    ...actual,
    listUncertainEmailDeliveries: mocks.uncertainList,
    acknowledgeUncertainEmails: mocks.acknowledgeUncertain,
  };
});
import { createCaller } from "../root";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.status.mockResolvedValue({
    channels: [],
    retrying: 0,
    failed: 0,
    uncertain: 0,
  });
  mocks.resend.mockResolvedValue({ queued: 2 });
  mocks.uncertainList.mockResolvedValue({ total: 0, items: [] });
  mocks.acknowledgeUncertain.mockResolvedValue({ reviewed: 2 });
});

function fixture(role: Session["role"], claimedRole = role) {
  const actor = {
    id: "email-status-reader",
    historyAccessRevision: 7,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    suspendedAt: null,
    role,
    name: "Synthetic reader",
    tutorId: null,
    schoolDeparture: null,
  };
  const mock: Record<string, unknown> = {
    user: { findUnique: vi.fn(() => Promise.resolve({ ...actor })) },
    programSettings: {
      findUnique: vi.fn().mockResolvedValue({
        emailNotificationsEnabled: false,
        secondaryEmailBindingEnabled: true,
      }),
    },
    auditLog: { create: vi.fn() },
    emailDelivery: { count: vi.fn().mockResolvedValue(1) },
    $queryRaw: vi.fn().mockResolvedValue([]),
    $executeRaw: vi.fn().mockResolvedValue(0),
  };
  mock.$transaction = vi.fn(async <T>(fn: (tx: unknown) => Promise<T>) =>
    fn(mock),
  );
  return {
    mock: mock as {
      user: { findUnique: ReturnType<typeof vi.fn> };
      programSettings: { findUnique: ReturnType<typeof vi.fn> };
      auditLog: { create: ReturnType<typeof vi.fn> };
      emailDelivery: { count: ReturnType<typeof vi.fn> };
    },
    caller: createCaller({
      db: mock as unknown as typeof database,
      headers: new Headers(),
      session: {
        user: { id: "email-status-reader", name: "Synthetic reader" },
        role: claimedRole,
        tutorId: null,
        historyAccessRevision: actor.historyAccessRevision,
        expires: "2099-01-01",
      },
    }),
  };
}

it.each(["HEAD", "ADMIN", "COORDINATOR"] as const)(
  "returns separate proposal and direct-apply email permissions for live %s",
  async (role) => {
    const { caller, mock } = fixture(role, "ADMIN");
    const { deliveryAvailable, ...settings } =
      await caller.program.emailNotificationSettings();
    expect(settings).toEqual({
      enabled: false,
      secondaryEmailBindingEnabled: true,
      canEdit: true,
      canApply: role !== "COORDINATOR",
      failed: 1,
    });
    expect(typeof deliveryAvailable).toBe("boolean");
    expect(mock.auditLog.create).not.toHaveBeenCalled();
    expect(mocks.resend).not.toHaveBeenCalled();
  },
);

it.each(["HEAD", "ADMIN", "COORDINATOR"] as const)(
  "allows %s to read diagnostics without writes",
  async (role) => {
    const { caller, mock } = fixture(role);
    await expect(caller.program.emailDeliveryStatus()).resolves.toEqual({
      channels: [],
      retrying: 0,
      failed: 0,
      uncertain: 0,
    });
    expect(mocks.status).toHaveBeenCalledWith(mock);
    expect(mock.auditLog.create).not.toHaveBeenCalled();
  },
);

it.each(["STUDENT", "TUTOR", "VIEWER"] as const)(
  "rejects %s before accessing SMTP status even with stale admin claims",
  async (role) => {
    const { caller } = fixture(role, "ADMIN");
    await expect(caller.program.emailDeliveryStatus()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(mocks.status).not.toHaveBeenCalled();
  },
);

it.each(["HEAD", "ADMIN"] as const)(
  "allows %s to queue stuck mail",
  async (role) => {
    const { caller } = fixture(role);
    await expect(caller.program.resendStuckEmails()).resolves.toEqual({
      queued: 2,
    });
    expect(mocks.resend).toHaveBeenCalledWith(expect.anything(), {
      id: "email-status-reader",
      name: "Synthetic reader",
    });
  },
);

it.each(["COORDINATOR", "STUDENT", "TUTOR", "VIEWER"] as const)(
  "denies %s retry writes even with stale admin session claims",
  async (role) => {
    const { caller, mock } = fixture(role, "ADMIN");
    await expect(caller.program.resendStuckEmails()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(mocks.resend).not.toHaveBeenCalled();
    // A denied mutation leaves delivery untouched but records the live actor's attempt.
    expect(mock.auditLog.create).toHaveBeenCalledExactlyOnceWith({
      data: {
        userId: "email-status-reader",
        userName: "Synthetic reader",
        action: "Denied: Resend Stuck Emails",
        entity: "program",
        approvalId: undefined,
        operation: "program.resendStuckEmails",
        kind: "ATTEMPT",
        details: {
          actorRole: role,
          applied: false,
          errorCode: "FORBIDDEN",
          evidenceVersion: 1,
          outcome: "DENIED",
        },
      },
    });
    expect(mock.emailDelivery.count).not.toHaveBeenCalled();
  },
);

it.each(["HEAD", "ADMIN"] as const)(
  "allows %s to list and acknowledge uncertain email deliveries",
  async (role) => {
    const { caller } = fixture(role);
    const sample = {
      total: 1,
      items: [
        {
          id: "delivery-1",
          category: "info",
          preferenceTopic: "announcements",
          event: "announcement_published",
          recipient: "member@example.test",
          status: "UNCERTAIN",
          createdAt: new Date("2026-12-30T15:55:17Z"),
          attemptStartedAt: new Date("2026-12-30T15:55:18Z"),
        },
      ],
    };
    mocks.uncertainList.mockResolvedValueOnce(sample);
    await expect(caller.program.uncertainEmailDeliveries()).resolves.toEqual(
      sample,
    );
    await expect(
      caller.program.acknowledgeUncertainEmails({ ids: ["delivery-1"] }),
    ).resolves.toEqual({ reviewed: 2 });
    expect(mocks.acknowledgeUncertain).toHaveBeenCalledWith(
      expect.anything(),
      { id: "email-status-reader", name: "Synthetic reader" },
      ["delivery-1"],
    );
  },
);

it.each(["COORDINATOR", "STUDENT", "TUTOR", "VIEWER"] as const)(
  "denies %s access to uncertain email delivery lists and acknowledgement even with stale admin claims",
  async (role) => {
    const { caller, mock } = fixture(role, "ADMIN");
    await expect(
      caller.program.uncertainEmailDeliveries(),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(mocks.uncertainList).not.toHaveBeenCalled();
    await expect(
      caller.program.acknowledgeUncertainEmails({ ids: ["delivery-1"] }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(mocks.acknowledgeUncertain).not.toHaveBeenCalled();
    expect(mock.auditLog.create).toHaveBeenCalledExactlyOnceWith({
      data: {
        userId: "email-status-reader",
        userName: "Synthetic reader",
        action: "Denied: Acknowledge Uncertain Emails",
        entity: "program",
        approvalId: undefined,
        operation: "program.acknowledgeUncertainEmails",
        kind: "ATTEMPT",
        details: {
          actorRole: role,
          applied: false,
          errorCode: "FORBIDDEN",
          evidenceVersion: 1,
          outcome: "DENIED",
        },
      },
    });
  },
);

it("validates acknowledgeUncertainEmails input bounds", async () => {
  const { caller } = fixture("ADMIN");
  await expect(
    caller.program.acknowledgeUncertainEmails({ ids: [] }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(mocks.acknowledgeUncertain).not.toHaveBeenCalled();
});
