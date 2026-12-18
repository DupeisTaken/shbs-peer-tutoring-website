import { beforeEach, expect, it, vi } from "vitest";
import type { TransactionDb } from "~/server/transactions";
const steps = vi.hoisted(() => [] as string[]);
vi.mock("~/server/transactions", () => ({
  inTransaction: vi.fn(
    async (db: unknown, work: (tx: unknown) => Promise<unknown>) => work(db),
  ),
  lockEntity: vi.fn(async (_db: unknown, key: string) => {
    steps.push(key);
  }),
}));
vi.mock("~/server/history-row-ownership", () => ({
  notificationOwnershipWhere: vi.fn(async () => ({ id: { in: ["notice"] } })),
}));
import { inTransaction } from "~/server/transactions";
import {
  admitIdentityNotice,
  finishIdentityNotice,
} from "./identity-notice-admission";

function fixture() {
  const lease = new Date(Date.now() + 300_000);
  const row = {
    id: "mail",
    userId: "reader",
    category: "info",
    event: "program_update",
    destination: null as string | null,
    sourceNotificationId: "notice" as string | null,
    status: "PENDING",
    attempts: 0,
    leaseUntil: lease as Date | null,
    attemptId: null as string | null,
    attemptStartedAt: null as Date | null,
  };
  const state = {
    roots: [{ actionId: "root-z" }, { actionId: "root-a" }],
    cancelled: false,
  };
  const tx = {
    user: {
      findUnique: vi
        .fn<
          (
            args?: unknown,
          ) => Promise<{
            role: string;
            mergedIntoId: string | null;
            recoveryVoidedAt: Date | null;
            suspendedAt: Date | null;
            tutorAccessRevoked: boolean;
            schoolDeparture: { reason: string | null } | null;
            tutor: { status: string } | null;
          } | null>
        >()
        .mockResolvedValue({
          role: "TUTOR",
          mergedIntoId: null,
          recoveryVoidedAt: null,
          suspendedAt: null,
          tutorAccessRevoked: false,
          schoolDeparture: null,
          tutor: { status: "ACTIVE" },
        }),
    },
    historyRowOwnership: {
      findUnique: vi
        .fn<
          (args?: unknown) => Promise<{ readerUserId: string | null } | null>
        >()
        .mockResolvedValue(null),
    },
    notification: {
      count: vi.fn<(args?: unknown) => Promise<number>>().mockResolvedValue(1),
    },
    emailDelivery: {
      findUnique: vi.fn(async () => row),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const attempts =
          row.attempts + (typeof data.attempts === "object" ? 1 : 0);
        Object.assign(row, data, { attempts });
        return row;
      }),
      updateMany: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        Object.assign(row, data);
        return { count: 1 };
      }),
    },
    $executeRaw: vi.fn(async () => {
      steps.push("ownership");
      return 0;
    }),
    $queryRaw: vi.fn(async (parts: TemplateStringsArray) => {
      const sql = parts.join("?");
      if (sql.includes('SELECT DISTINCT "actionId"')) return state.roots;
      if (sql.includes('FROM "EmailDelivery"') && sql.includes("FOR UPDATE"))
        steps.push("delivery");
      if (sql.includes("SELECT true AS found"))
        return state.cancelled ? [{ found: true }] : [];
      return [];
    }),
  };
  return { tx, db: tx as unknown as TransactionDb, state, row, lease };
}
beforeEach(() => {
  steps.length = 0;
  vi.clearAllMocks();
});

it.each([false, true])(
  "uses one identity/root/row admission and one attempt (no causal roots=%s)",
  async (independent) => {
    const { tx, db, row, state, lease } = fixture();
    if (independent) state.roots = [];
    const attempt = await admitIdentityNotice(db, row.id, lease, null);
    expect(attempt).toBeTruthy();
    expect(vi.mocked(inTransaction)).toHaveBeenCalledTimes(1);
    expect(steps).toEqual(
      independent
        ? ["ownership", "delivery"]
        : ["ownership", "recovery:root-a", "recovery:root-z", "delivery"],
    );
    expect(tx.notification.count).toHaveBeenCalledWith({
      where: {
        id: "notice",
        recoveryWithdrawnAt: null,
        AND: [{ id: { in: ["notice"] } }],
      },
    });
    expect(tx.emailDelivery.update).toHaveBeenCalledTimes(1);
    expect(row).toMatchObject({
      status: "SENDING",
      attemptId: attempt,
      attempts: 1,
    });
    await finishIdentityNotice(db, row.id, attempt!, true);
    expect(vi.mocked(inTransaction)).toHaveBeenCalledTimes(2);
    expect(row).toMatchObject({
      status: "SENT",
      attemptId: attempt,
      attempts: 1,
    });
  },
);

it.each([
  "stop",
  "quarantine",
  "different-reader",
  "lost-notification",
  "retired",
  "voided",
  "suspended",
])("cannot bypass %s through an existing recovery origin", async (mode) => {
  const { tx, db, state, row, lease } = fixture();
  if (mode === "stop") state.cancelled = true;
  if (mode === "quarantine")
    tx.historyRowOwnership.findUnique.mockResolvedValue({ readerUserId: null });
  if (mode === "different-reader")
    tx.historyRowOwnership.findUnique.mockResolvedValue({
      readerUserId: "someone-else",
    });
  if (mode === "lost-notification") tx.notification.count.mockResolvedValue(0);
  if (mode === "retired")
    tx.user.findUnique.mockResolvedValue({
      role: "TUTOR",
      mergedIntoId: "survivor",
      recoveryVoidedAt: null,
      suspendedAt: null,
      tutorAccessRevoked: false,
      schoolDeparture: null,
      tutor: { status: "ACTIVE" },
    });
  if (mode === "voided")
    tx.user.findUnique.mockResolvedValue({
      role: "TUTOR",
      mergedIntoId: null,
      recoveryVoidedAt: new Date(),
      suspendedAt: null,
      tutorAccessRevoked: false,
      schoolDeparture: null,
      tutor: { status: "ACTIVE" },
    });
  if (mode === "suspended")
    tx.user.findUnique.mockResolvedValue({
      role: "TUTOR",
      mergedIntoId: null,
      recoveryVoidedAt: null,
      suspendedAt: new Date(),
      tutorAccessRevoked: false,
      schoolDeparture: null,
      tutor: { status: "ACTIVE" },
    });
  expect(await admitIdentityNotice(db, row.id, lease, null)).toBeNull();
  expect(tx.emailDelivery.update).not.toHaveBeenCalled();
  expect(row.attemptStartedAt).toBeNull();
});

it.each([
  "old-lease",
  "old-attempt",
  "expired",
  "started-pending",
  "SENDING",
  "UNCERTAIN",
])("rejects %s without admitting another attempt", async (mode) => {
  const { tx, db, row, lease } = fixture();
  if (mode === "started-pending") row.attemptStartedAt = new Date();
  if (mode === "SENDING" || mode === "UNCERTAIN") row.status = mode;
  const suppliedLease =
    mode === "old-lease"
      ? new Date(lease.getTime() - 1)
      : mode === "expired"
        ? new Date(0)
        : lease;
  expect(
    await admitIdentityNotice(
      db,
      row.id,
      suppliedLease,
      mode === "old-attempt" ? "stale" : null,
    ),
  ).toBeNull();
  expect(tx.emailDelivery.update).not.toHaveBeenCalled();
});

it("does not infer a notification for a legacy independent delivery", async () => {
  const { tx, db, row, state, lease } = fixture();
  state.roots = [];
  row.sourceNotificationId = null;
  expect(await admitIdentityNotice(db, row.id, lease, null)).toBeTruthy();
  expect(tx.historyRowOwnership.findUnique).toHaveBeenCalledWith({
    where: { entity_recordId: { entity: "EmailDelivery", recordId: row.id } },
  });
  expect(tx.notification.count).not.toHaveBeenCalled();
});

it.each([false, true])(
  "retains admitted uncertainty and exact late acceptance after an ownership change (stopped=%s)",
  async (stopped) => {
    const { tx, db, row, state, lease } = fixture();
    const attempt = await admitIdentityNotice(db, row.id, lease, null);
    await finishIdentityNotice(db, row.id, "stale-token", true);
    expect(tx.emailDelivery.updateMany).not.toHaveBeenCalled();
    await finishIdentityNotice(db, row.id, attempt!, false);
    expect(row).toMatchObject({ status: "UNCERTAIN", attempts: 1 });
    state.cancelled = stopped;
    tx.notification.count.mockResolvedValue(0);
    await finishIdentityNotice(db, row.id, attempt!, true);
    expect(row).toMatchObject({
      status: "SENT",
      attempts: 1,
      attemptId: attempt,
    });
  },
);

it.each(["CANCELLED", "CANCELLED_RECOVERY"])(
  "records exact late acceptance after a failed stopped attempt (%s), without replay",
  async (status) => {
    const { db, tx, row, state, lease } = fixture();
    const attempt = await admitIdentityNotice(db, row.id, lease, null);
    state.cancelled = true;
    await finishIdentityNotice(db, row.id, attempt!, false);
    expect(row).toMatchObject({
      status: "CANCELLED",
      attempts: 1,
      attemptId: attempt,
    });
    expect(row.attemptStartedAt).not.toBeNull();
    row.status = status;
    await finishIdentityNotice(db, row.id, attempt!, false);
    await finishIdentityNotice(db, row.id, "stale-token", true);
    expect(tx.emailDelivery.updateMany).toHaveBeenCalledTimes(1);
    expect(row.status).toBe(status);
    expect(await admitIdentityNotice(db, row.id, lease, attempt)).toBeNull();
    expect(tx.emailDelivery.update).toHaveBeenCalledTimes(1);
    await finishIdentityNotice(db, row.id, attempt!, true);
    expect(row).toMatchObject({
      status: "SENT",
      attempts: 1,
      attemptId: attempt,
    });
  },
);

it.each([
  "interview_scheduled",
  "interview_panel_assigned",
  "interview_votes_ready",
] as const)(
  "withholds %s email admission for revoked, VIEWER, departed, and inactive accounts while admitting active panelists and ordinary mail (#1016, #1312)",
  async (event) => {
    const blockedProfiles = [
      {
        label: "tutorAccessRevoked",
        account: {
          role: "TUTOR",
          mergedIntoId: null,
          recoveryVoidedAt: null,
          suspendedAt: null,
          tutorAccessRevoked: true,
          schoolDeparture: null,
          tutor: { status: "ACTIVE" },
        },
      },
      {
        label: "VIEWER",
        account: {
          role: "VIEWER",
          mergedIntoId: null,
          recoveryVoidedAt: null,
          suspendedAt: null,
          tutorAccessRevoked: false,
          schoolDeparture: null,
          tutor: { status: "ACTIVE" },
        },
      },
      {
        label: "GRADUATED departure",
        account: {
          role: "TUTOR",
          mergedIntoId: null,
          recoveryVoidedAt: null,
          suspendedAt: null,
          tutorAccessRevoked: false,
          schoolDeparture: { reason: "GRADUATED" },
          tutor: { status: "ACTIVE" },
        },
      },
      {
        label: "TRANSFERRED departure",
        account: {
          role: "TUTOR",
          mergedIntoId: null,
          recoveryVoidedAt: null,
          suspendedAt: null,
          tutorAccessRevoked: false,
          schoolDeparture: { reason: "TRANSFERRED" },
          tutor: { status: "ACTIVE" },
        },
      },
      {
        label: "OPTED_OUT tutor",
        account: {
          role: "TUTOR",
          mergedIntoId: null,
          recoveryVoidedAt: null,
          suspendedAt: null,
          tutorAccessRevoked: false,
          schoolDeparture: null,
          tutor: { status: "OPTED_OUT" },
        },
      },
      {
        label: "ARCHIVED tutor",
        account: {
          role: "TUTOR",
          mergedIntoId: null,
          recoveryVoidedAt: null,
          suspendedAt: null,
          tutorAccessRevoked: false,
          schoolDeparture: null,
          tutor: { status: "ARCHIVED" },
        },
      },
      {
        label: "GRADUATED tutor",
        account: {
          role: "TUTOR",
          mergedIntoId: null,
          recoveryVoidedAt: null,
          suspendedAt: null,
          tutorAccessRevoked: false,
          schoolDeparture: null,
          tutor: { status: "GRADUATED" },
        },
      },
      {
        label: "TRANSFERRED tutor",
        account: {
          role: "TUTOR",
          mergedIntoId: null,
          recoveryVoidedAt: null,
          suspendedAt: null,
          tutorAccessRevoked: false,
          schoolDeparture: null,
          tutor: { status: "TRANSFERRED" },
        },
      },
      {
        label: "unlinked tutor",
        account: {
          role: "ADMIN",
          mergedIntoId: null,
          recoveryVoidedAt: null,
          suspendedAt: null,
          tutorAccessRevoked: false,
          schoolDeparture: null,
          tutor: null,
        },
      },
    ];

    for (const { account } of blockedProfiles) {
      const { db, tx, row, lease } = fixture();
      row.event = event;
      tx.user.findUnique.mockResolvedValue(account);
      expect(await admitIdentityNotice(db, row.id, lease, null)).toBeNull();
      expect(tx.user.findUnique).toHaveBeenCalledWith({
        where: { id: "reader" },
        select: {
          role: true,
          mergedIntoId: true,
          recoveryVoidedAt: true,
          suspendedAt: true,
          tutorAccessRevoked: true,
          schoolDeparture: { select: { reason: true } },
          tutor: { select: { status: true } },
        },
      });
      expect(tx.emailDelivery.update).not.toHaveBeenCalled();
      expect(row.status).toBe("CANCELLED");

      // Non-interview account mail remains admissible for the same recipient state.
      const ordinary = fixture();
      ordinary.row.event = "school_departure_updated";
      ordinary.tx.user.findUnique.mockResolvedValue(account);
      expect(
        await admitIdentityNotice(
          ordinary.db,
          ordinary.row.id,
          ordinary.lease,
          null,
        ),
      ).toBeTruthy();
    }

    // Active participating tutor (including returned from prior departure) is admitted.
    for (const schoolDeparture of [null, { reason: null }]) {
      const active = fixture();
      active.row.event = event;
      active.tx.user.findUnique.mockResolvedValue({
        role: "TUTOR",
        mergedIntoId: null,
        recoveryVoidedAt: null,
        suspendedAt: null,
        tutorAccessRevoked: false,
        schoolDeparture,
        tutor: { status: "ACTIVE" },
      });
      expect(
        await admitIdentityNotice(active.db, active.row.id, active.lease, null),
      ).toBeTruthy();
    }
  },
);

it("withholds announcement_published email admission for revoked, inactive, departed, suspended, merged, voided, and mismatched-destination accounts (#1399)", async () => {
  const blockedCases = [
    {
      destination: "/dashboard",
      account: {
        role: "TUTOR",
        mergedIntoId: null,
        recoveryVoidedAt: null,
        suspendedAt: null,
        tutorAccessRevoked: true,
        schoolDeparture: null,
        tutor: { status: "ACTIVE" },
      },
    },
    {
      destination: "/dashboard",
      account: {
        role: "ADMIN",
        mergedIntoId: null,
        recoveryVoidedAt: null,
        suspendedAt: null,
        tutorAccessRevoked: true,
        schoolDeparture: null,
        tutor: { status: "ACTIVE" },
      },
    },
    {
      destination: "/dashboard",
      account: {
        role: "TUTOR",
        mergedIntoId: null,
        recoveryVoidedAt: null,
        suspendedAt: null,
        tutorAccessRevoked: false,
        schoolDeparture: null,
        tutor: { status: "ARCHIVED" },
      },
    },
    {
      destination: "/dashboard",
      account: {
        role: "TUTOR",
        mergedIntoId: null,
        recoveryVoidedAt: null,
        suspendedAt: null,
        tutorAccessRevoked: false,
        schoolDeparture: { reason: "GRADUATED" },
        tutor: { status: "ACTIVE" },
      },
    },
    {
      destination: "/admin/announcements",
      account: {
        role: "ADMIN",
        mergedIntoId: null,
        recoveryVoidedAt: null,
        suspendedAt: null,
        tutorAccessRevoked: false,
        schoolDeparture: { reason: "TRANSFERRED" },
        tutor: null,
      },
    },
    {
      destination: "/admin/announcements",
      account: {
        role: "VIEWER",
        mergedIntoId: null,
        recoveryVoidedAt: null,
        suspendedAt: null,
        tutorAccessRevoked: false,
        schoolDeparture: { reason: "GRADUATED" },
        tutor: null,
      },
    },
    {
      destination: "/admin/announcements",
      account: {
        role: "TUTOR",
        mergedIntoId: null,
        recoveryVoidedAt: null,
        suspendedAt: null,
        tutorAccessRevoked: false,
        schoolDeparture: null,
        tutor: { status: "ACTIVE" },
      },
    },
    {
      destination: "/dashboard",
      account: {
        role: "VIEWER",
        mergedIntoId: null,
        recoveryVoidedAt: null,
        suspendedAt: null,
        tutorAccessRevoked: false,
        schoolDeparture: null,
        tutor: { status: "ACTIVE" },
      },
    },
  ];
  for (const { destination, account } of blockedCases) {
    const { db, tx, row, lease } = fixture();
    row.event = "announcement_published";
    row.destination = destination;
    tx.user.findUnique.mockResolvedValue(account);
    expect(await admitIdentityNotice(db, row.id, lease, null)).toBeNull();
    expect(row.status).toBe("CANCELLED");
  }

  const allowedCases = [
    {
      destination: "/dashboard",
      account: {
        role: "TUTOR",
        mergedIntoId: null,
        recoveryVoidedAt: null,
        suspendedAt: null,
        tutorAccessRevoked: false,
        schoolDeparture: null,
        tutor: { status: "ACTIVE" },
      },
    },
    {
      destination: "/dashboard",
      account: {
        role: "TUTOR",
        mergedIntoId: null,
        recoveryVoidedAt: null,
        suspendedAt: null,
        tutorAccessRevoked: false,
        schoolDeparture: { reason: null },
        tutor: { status: "ACTIVE" },
      },
    },
    {
      destination: "/admin/announcements",
      account: {
        role: "ADMIN",
        mergedIntoId: null,
        recoveryVoidedAt: null,
        suspendedAt: null,
        tutorAccessRevoked: true,
        schoolDeparture: null,
        tutor: { status: "ARCHIVED" },
      },
    },
    {
      destination: "/admin/announcements",
      account: {
        role: "VIEWER",
        mergedIntoId: null,
        recoveryVoidedAt: null,
        suspendedAt: null,
        tutorAccessRevoked: false,
        schoolDeparture: null,
        tutor: null,
      },
    },
  ];
  for (const { destination, account } of allowedCases) {
    const { db, tx, row, lease } = fixture();
    row.event = "announcement_published";
    row.destination = destination;
    tx.user.findUnique.mockResolvedValue(account);
    expect(await admitIdentityNotice(db, row.id, lease, null)).toBeTruthy();
  }
});
