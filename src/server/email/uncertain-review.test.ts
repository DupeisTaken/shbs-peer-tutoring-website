import { beforeEach, expect, it, vi } from "vitest";
import {
  acknowledgeUncertainEmails,
  listUncertainEmailDeliveries,
  normalizeAcknowledgeDeliveryIds,
  UNCERTAIN_REVIEW_BATCH_LIMIT,
  unreviewedUncertainEmailWhere,
} from "./uncertain-review";
import type { DomainDb } from "~/server/transactions";

beforeEach(() => {
  vi.clearAllMocks();
});

it("lists bounded unreviewed uncertain deliveries with safe metadata only", async () => {
  const sample = [
    {
      id: "delivery-1",
      category: "info",
      preferenceTopic: "announcements",
      event: "announcement_published",
      recipient: "user@example.test",
      status: "UNCERTAIN",
      createdAt: new Date("2026-12-30T15:55:17Z"),
      attemptStartedAt: new Date("2026-12-30T15:55:18Z"),
    },
  ];
  const count = vi.fn().mockResolvedValue(120);
  const findMany = vi.fn().mockResolvedValue(sample);
  const database = {
    emailDelivery: { count, findMany },
  } as unknown as Parameters<typeof listUncertainEmailDeliveries>[0];

  const result = await listUncertainEmailDeliveries(database);

  expect(result).toEqual({ total: 120, items: sample });
  expect(count).toHaveBeenCalledExactlyOnceWith({
    where: unreviewedUncertainEmailWhere(),
  });
  expect(findMany).toHaveBeenCalledExactlyOnceWith({
    where: unreviewedUncertainEmailWhere(),
    orderBy: [
      { attemptStartedAt: { sort: "desc", nulls: "last" } },
      { createdAt: "desc" },
      { id: "desc" },
    ],
    take: UNCERTAIN_REVIEW_BATCH_LIMIT,
    select: {
      id: true,
      category: true,
      preferenceTopic: true,
      event: true,
      recipient: true,
      status: true,
      createdAt: true,
      attemptStartedAt: true,
    },
  });
});

it("acknowledges only explicit unreviewed uncertain rows without mutating status or logging PII", async () => {
  const executeRaw = vi.fn().mockResolvedValue(0);
  const updateMany = vi.fn().mockResolvedValue({ count: 2 });
  const auditCreate = vi.fn().mockResolvedValue({ id: "audit-1" });
  const tx = {
    $executeRaw: executeRaw,
    emailDelivery: { updateMany },
    auditLog: { create: auditCreate },
  };
  const database = {
    ...tx,
    $transaction: vi.fn(async <T>(fn: (client: typeof tx) => Promise<T>) =>
      fn(tx),
    ),
  } as unknown as DomainDb;

  const result = await acknowledgeUncertainEmails(
    database,
    { id: "admin-1", name: "Head Admin" },
    [" delivery-1 ", "delivery-2", "delivery-1", "   "],
  );

  expect(result).toEqual({ reviewed: 2 });
  expect(updateMany).toHaveBeenCalledExactlyOnceWith({
    where: {
      id: { in: ["delivery-1", "delivery-2"] },
      ...unreviewedUncertainEmailWhere(),
    },
    data: {
      outcomeReviewedAt: expect.any(Date) as unknown,
      outcomeReviewedById: "admin-1",
    },
  });
  // Status, attempt timestamps, and attemptId are never altered.
  const firstCall = updateMany.mock.calls[0]?.[0] as {
    data: Record<string, unknown>;
  };
  expect(Object.keys(firstCall.data).sort()).toEqual([
    "outcomeReviewedAt",
    "outcomeReviewedById",
  ]);
  expect(auditCreate).toHaveBeenCalledExactlyOnceWith({
    data: {
      userId: "admin-1",
      userName: "Head Admin",
      operation: "program.acknowledgeUncertainEmails",
      action: "Acknowledged uncertain email delivery outcomes",
      entity: "EmailDelivery",
      details: { reviewed: 2, requestedCount: 2 },
    },
  });
});

it("skips writes when submitted IDs normalize to empty and caps batches at 100", async () => {
  const transaction = vi.fn();
  const database = { $transaction: transaction } as unknown as DomainDb;
  await expect(
    acknowledgeUncertainEmails(database, { id: "admin-1" }, ["", "   "]),
  ).resolves.toEqual({ reviewed: 0 });
  expect(transaction).not.toHaveBeenCalled();

  const oversized = Array.from({ length: 130 }, (_, i) => `id-${i}`);
  expect(normalizeAcknowledgeDeliveryIds(oversized)).toHaveLength(
    UNCERTAIN_REVIEW_BATCH_LIMIT,
  );
});
