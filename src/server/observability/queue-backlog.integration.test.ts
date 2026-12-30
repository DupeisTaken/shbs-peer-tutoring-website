import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "~/server/db";
import {
  evaluateQueueBacklogReasons,
  getQueueBacklogSnapshot,
  resetQueueBacklogCacheForTest,
} from "~/server/observability/queue-backlog";
import { resetTestDatabase } from "~/test/db-reset";

beforeEach(async () => {
  resetQueueBacklogCacheForTest();
  await resetTestDatabase(db);
});

afterAll(async () => {
  resetQueueBacklogCacheForTest();
  await db.$disconnect();
});

describe("getQueueBacklogSnapshot (PostgreSQL integration)", () => {
  it("excludes future-scheduled and retry-backoff PENDING rows (availableAt > NOW()) from counts and oldestPendingSeconds", async () => {
    const user = await db.user.create({
      data: {
        id: "qb-user-1",
        email: "qb-user@example.test",
        name: "Queue User",
        role: "STUDENT",
      },
    });

    const nowMs = Date.now();
    const tenMinutesAhead = new Date(nowMs + 10 * 60_000);
    const twoHoursAgo = new Date(nowMs - 2 * 60 * 60_000);
    const tenSecondsAgo = new Date(nowMs - 10_000);
    const tenMinutesAgo = new Date(nowMs - 10 * 60_000);

    // 1. Only future-available PENDING rows (scheduled or in retry backoff) -> zero backlog, zero alarms.
    await db.emailDelivery.create({
      data: {
        id: "ed-future-backoff",
        category: "messages",
        event: "MESSAGE_RECEIVED",
        recipient: "qb-user@example.test",
        status: "PENDING",
        createdAt: twoHoursAgo,
        availableAt: tenMinutesAhead,
      },
    });
    await db.sessionNotice.create({
      data: {
        id: "sn-future-backoff",
        dedupeKey: "qb-sn-future",
        recipientUserId: user.id,
        recipientEmail: "qb-user@example.test",
        event: "OFFER_CREATED",
        context: {},
        status: "PENDING",
        createdAt: twoHoursAgo,
        availableAt: tenMinutesAhead,
      },
    });

    const futureOnly = await getQueueBacklogSnapshot(db);
    expect(futureOnly.available).toBe(true);
    if (!futureOnly.available) return;
    expect(futureOnly.emailDelivery.pending).toBe(0);
    expect(futureOnly.emailDelivery.oldestPendingSeconds).toBe(0);
    expect(futureOnly.sessionNotice.pending).toBe(0);
    expect(futureOnly.sessionNotice.oldestPendingSeconds).toBe(0);
    expect(evaluateQueueBacklogReasons(futureOnly)).toEqual([]);

    // 2. A retry-backed-off item that just became due (created 2h ago, available 10s ago)
    // counts as pending=1 with due age ~10s (NOT 7200s stale).
    resetQueueBacklogCacheForTest();
    await db.emailDelivery.create({
      data: {
        id: "ed-just-due",
        category: "messages",
        event: "MESSAGE_RECEIVED",
        recipient: "qb-user@example.test",
        status: "PENDING",
        createdAt: twoHoursAgo,
        availableAt: tenSecondsAgo,
      },
    });
    await db.sessionNotice.create({
      data: {
        id: "sn-just-due",
        dedupeKey: "qb-sn-just-due",
        recipientUserId: user.id,
        recipientEmail: "qb-user@example.test",
        event: "OFFER_CREATED",
        context: {},
        status: "PENDING",
        createdAt: twoHoursAgo,
        availableAt: tenSecondsAgo,
      },
    });

    const justDue = await getQueueBacklogSnapshot(db);
    expect(justDue.available).toBe(true);
    if (!justDue.available) return;
    expect(justDue.emailDelivery.pending).toBe(1);
    expect(justDue.emailDelivery.oldestPendingSeconds).toBeGreaterThanOrEqual(5);
    expect(justDue.emailDelivery.oldestPendingSeconds).toBeLessThan(60);
    expect(justDue.sessionNotice.pending).toBe(1);
    expect(justDue.sessionNotice.oldestPendingSeconds).toBeGreaterThanOrEqual(5);
    expect(justDue.sessionNotice.oldestPendingSeconds).toBeLessThan(60);
    expect(evaluateQueueBacklogReasons(justDue)).toEqual([]);

    // 3. Genuinely stale due items (availableAt 10m ago) trigger backlog reasons.
    resetQueueBacklogCacheForTest();
    await db.emailDelivery.create({
      data: {
        id: "ed-stale-due",
        category: "messages",
        event: "MESSAGE_RECEIVED",
        recipient: "qb-user@example.test",
        status: "PENDING",
        createdAt: tenMinutesAgo,
        availableAt: tenMinutesAgo,
      },
    });
    await db.sessionNotice.create({
      data: {
        id: "sn-stale-due",
        dedupeKey: "qb-sn-stale-due",
        recipientUserId: user.id,
        recipientEmail: "qb-user@example.test",
        event: "OFFER_CREATED",
        context: {},
        status: "PENDING",
        createdAt: tenMinutesAgo,
        availableAt: tenMinutesAgo,
      },
    });

    const staleDue = await getQueueBacklogSnapshot(db);
    expect(staleDue.available).toBe(true);
    if (!staleDue.available) return;
    expect(staleDue.emailDelivery.pending).toBe(2);
    expect(staleDue.emailDelivery.oldestPendingSeconds).toBeGreaterThan(500);
    expect(staleDue.sessionNotice.pending).toBe(2);
    expect(staleDue.sessionNotice.oldestPendingSeconds).toBeGreaterThan(500);
    expect(evaluateQueueBacklogReasons(staleDue)).toEqual([
      "queue_backlog:email_delivery",
      "queue_backlog:session_notice",
    ]);
  });

  it("counts unreviewed UNCERTAIN/UNCERTAIN_RECOVERY/attempted-FAILED rows as uncertain and clears active degradation once reviewed", async () => {
    const now = new Date();
    await db.emailDelivery.createMany({
      data: [
        {
          id: "ed-uncertain-open",
          category: "info",
          event: "announcement_published",
          recipient: "u1@example.test",
          status: "UNCERTAIN",
          createdAt: now,
          attemptStartedAt: now,
        },
        {
          id: "ed-uncertain-recovery-open",
          category: "info",
          event: "announcement_published",
          recipient: "u2@example.test",
          status: "UNCERTAIN_RECOVERY",
          createdAt: now,
          attemptStartedAt: now,
        },
        {
          id: "ed-attempted-failed-open",
          category: "info",
          event: "announcement_published",
          recipient: "u3@example.test",
          status: "FAILED",
          createdAt: now,
          attemptStartedAt: now,
        },
        {
          id: "ed-uncertain-reviewed",
          category: "info",
          event: "announcement_published",
          recipient: "u4@example.test",
          status: "UNCERTAIN",
          createdAt: now,
          attemptStartedAt: now,
          outcomeReviewedAt: now,
          outcomeReviewedById: "admin-1",
        },
      ],
    });

    const beforeReview = await getQueueBacklogSnapshot(db);
    expect(beforeReview.available).toBe(true);
    if (!beforeReview.available) return;
    expect(beforeReview.emailDelivery.failed).toBe(0);
    expect(beforeReview.emailDelivery.uncertain).toBe(3);
    expect(beforeReview.historical.emailDelivery.uncertain).toBe(1);
    expect(evaluateQueueBacklogReasons(beforeReview)).toEqual([
      "queue_backlog:email_delivery",
    ]);

    await db.emailDelivery.updateMany({
      where: {
        id: {
          in: [
            "ed-uncertain-open",
            "ed-uncertain-recovery-open",
            "ed-attempted-failed-open",
          ],
        },
      },
      data: { outcomeReviewedAt: now, outcomeReviewedById: "admin-1" },
    });
    resetQueueBacklogCacheForTest();

    const afterReview = await getQueueBacklogSnapshot(db);
    expect(afterReview.available).toBe(true);
    if (!afterReview.available) return;
    expect(afterReview.emailDelivery.failed).toBe(0);
    expect(afterReview.emailDelivery.uncertain).toBe(0);
    expect(afterReview.historical.emailDelivery.uncertain).toBe(4);
    expect(evaluateQueueBacklogReasons(afterReview)).toEqual([]);
  });
});
