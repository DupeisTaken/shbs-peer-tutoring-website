import { describe, expect, it, vi } from "vitest";
import superjson from "superjson";
import type * as TransactionsModule from "~/server/transactions";
import type { DomainDb, TransactionDb } from "~/server/transactions";
import { AppRouterDispatchNotRegisteredError } from "~/server/api/dispatch";
import { parseProposal } from "~/server/approvals";
import { notificationData, notifyUsers } from "./create";
import { reconcileManagementReviewNotifications } from "./management-reconcile";

vi.mock("~/server/db", () => ({ db: {} }));
vi.mock("~/server/transactions", async (importOriginal) => {
  const actual = await importOriginal<typeof TransactionsModule>();
  return {
    ...actual,
    inTransaction: async <T>(db: DomainDb, work: (tx: TransactionDb) => Promise<T>) =>
      work(db),
    lockEntity: vi.fn().mockResolvedValue(undefined),
  };
});
vi.mock("~/server/approvals", () => ({
  parseProposal: vi.fn().mockResolvedValue(undefined),
  canRequestProposal: vi.fn().mockReturnValue(true),
}));

describe("in-app notification fan-out", () => {
  it("preserves the recorded bilingual detail while deduplicating recipients", async () => {
    const createMany = vi.fn().mockResolvedValue({ count: 2 });
    const client = { notification: { createMany } } as unknown as TransactionDb;
    const detail = {
      en: "Tutee Morgan is assigned to Alex for Mathematics. The weekly schedule is awaiting confirmation.",
      zh: "学习伙伴 Morgan 已分配给 Alex，科目为数学。每周辅导时间待确认。",
    };
    await notifyUsers(
      ["student", "tutor", "student", ""],
      {
        ...notificationData("student_assignment_updated", undefined, detail),
        link: "/student",
      },
      client,
    );
    expect(createMany).toHaveBeenCalledWith({
      data: ["student", "tutor"].map((userId) => ({
        userId,
        title: "Tutoring Assignment Updated",
        body: null,
        link: "/student",
        event: "student_assignment_updated",
        context: { inAppDetail: detail },
      })),
    });
  });

  it("does not persist undeclared profile or review fields from a caller", async () => {
    const createMany = vi.fn();
    const client = { notification: { createMany } } as unknown as TransactionDb;
    await notifyUsers(
      ["reviewer"],
      {
        title: "Review",
        event: "management_review_pending",
        context: {
          privateReason: "Private reason",
          email: "private@example.test",
        } as never,
      },
      client,
    );
    expect(createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ context: {} })],
    });
  });

  it("routes PROGRAM_REFRESH and missing checkpoint restorations to Head only during reconciliation", async () => {
    const createMany = vi.fn().mockResolvedValue({ count: 3 });
    const reqRefresh = {
      id: "req-refresh",
      operation: "recovery.restoreCheckpoint",
      payload: superjson.serialize({ checkpointId: "cp-refresh", reason: "Undo" }),
      targets: {},
      requesterId: "coord-1",
      requesterName: "Coordinator",
    };
    const reqMissing = {
      id: "req-missing",
      operation: "recovery.restoreCheckpoint",
      payload: superjson.serialize({ checkpointId: "cp-missing", reason: "Undo" }),
      targets: {},
      requesterId: "coord-1",
      requesterName: "Coordinator",
    };
    const reqTutor = {
      id: "req-tutor",
      operation: "recovery.restoreCheckpoint",
      payload: superjson.serialize({ checkpointId: "cp-tutor", reason: "Undo" }),
      targets: {},
      requesterId: "coord-1",
      requesterName: "Coordinator",
    };
    let approvalCalls = 0;
    const userFindMany = vi
      .fn()
      .mockResolvedValueOnce([
        { id: "admin-1", role: "ADMIN" },
        { id: "head-1", role: "HEAD" },
      ])
      .mockResolvedValueOnce([{ id: "coord-1", role: "COORDINATOR" }]);
    const tx = {
      user: {
        findMany: userFindMany,
      },
      approvalRequest: {
        findMany: vi.fn().mockImplementation(async () => {
          approvalCalls++;
          return approvalCalls === 1 ? [reqRefresh, reqMissing, reqTutor] : [];
        }),
      },
      recoveryCheckpoint: {
        findMany: vi.fn().mockResolvedValue([
          { id: "cp-refresh", adapter: "PROGRAM_REFRESH" },
          { id: "cp-tutor", adapter: "PARTICIPANT_TUTOR" },
        ]),
      },
      notification: {
        findMany: vi.fn().mockResolvedValue([]),
        createMany,
      },
      tutorStatusRequest: { findMany: vi.fn().mockResolvedValue([]) },
      crewStatusRequest: { findMany: vi.fn().mockResolvedValue([]) },
      crewApplication: { findMany: vi.fn().mockResolvedValue([]) },
    } as unknown as DomainDb;

    await reconcileManagementReviewNotifications(tx);

    // Candidates and requesters both filter out recoveryVoidedAt.
    expect(userFindMany).toHaveBeenCalledTimes(2);
    const firstQuery = userFindMany.mock.calls[0]?.[0] as
      | { where?: { recoveryVoidedAt?: unknown } }
      | undefined;
    const secondQuery = userFindMany.mock.calls[1]?.[0] as
      | { where?: { recoveryVoidedAt?: unknown } }
      | undefined;
    expect(firstQuery?.where?.recoveryVoidedAt).toBeNull();
    expect(secondQuery?.where?.recoveryVoidedAt).toBeNull();
    expect(createMany).toHaveBeenCalledTimes(1);
    const deliveries = (
      createMany.mock.calls[0]![0] as { data: { userId: string; link: string; event: string }[] }
    ).data;
    expect(deliveries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          userId: "head-1",
          link: "/admin/approvals?request=req-refresh",
          event: "management_head_review_pending",
        }),
        expect.objectContaining({
          userId: "head-1",
          link: "/admin/approvals?request=req-missing",
          event: "management_head_review_pending",
        }),
        expect.objectContaining({
          userId: "admin-1",
          link: "/admin/approvals?request=req-tutor",
          event: "management_review_pending",
        }),
      ]),
    );
    expect(
      deliveries.some(
        (d) =>
          d.userId === "admin-1" &&
          (d.link.includes("req-refresh") || d.link.includes("req-missing")),
      ),
    ).toBe(false);
  });

  it("rethrows AppRouterDispatchNotRegisteredError instead of silently skipping pending approvals", async () => {
    vi.mocked(parseProposal).mockRejectedValueOnce(
      new AppRouterDispatchNotRegisteredError(),
    );
    const tx = {
      user: {
        findMany: vi
          .fn()
          .mockResolvedValueOnce([{ id: "admin-1", role: "ADMIN" }])
          .mockResolvedValueOnce([{ id: "coord-1", role: "COORDINATOR" }]),
      },
      approvalRequest: {
        findMany: vi.fn().mockResolvedValueOnce([
          {
            id: "req-1",
            operation: "admin.createRoom",
            payload: superjson.serialize({ name: "Room 101" }),
            targets: {},
            requesterId: "coord-1",
            requesterName: "Coordinator",
          },
        ]),
      },
      notification: {
        findMany: vi.fn().mockResolvedValue([]),
        createMany: vi.fn(),
      },
    } as unknown as DomainDb;

    await expect(reconcileManagementReviewNotifications(tx)).rejects.toThrow(
      AppRouterDispatchNotRegisteredError,
    );
  });
});
