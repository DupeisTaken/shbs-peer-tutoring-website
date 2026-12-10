import { describe, expect, it } from "vitest";
import { plannedWindow } from "~/lib/session-planning";
import { recordScheduledRefreshFailure } from "~/server/program/scheduled-refresh";
import type { DomainDb } from "~/server/transactions";
import {
  sessionExceedsRefresh,
  sessionRefreshSuppressed,
} from "./refresh-boundary";

const window = plannedWindow(
  { date: "2026-11-26", startMin: 950, online: false },
  "Asia/Shanghai",
);
const schedule = {
  sourceTermId: "synthetic-term",
  state: "SCHEDULED",
  executeAt: window.endsAt,
  version: 1,
  updatedAt: new Date("2026-11-16T00:00:00Z"),
};

describe("exact scheduled refresh boundary", () => {
  it("allows an exact end and excludes a one-millisecond overrun independently of timezone display", () => {
    expect(window.endsAt.toISOString()).toBe("2026-11-26T08:35:00.000Z");
    expect(sessionExceedsRefresh(window, schedule)).toBe(false);
    expect(
      sessionExceedsRefresh(window, {
        ...schedule,
        executeAt: new Date("2026-11-26T16:34:59.999+08:00"),
      }),
    ).toBe(true);
  });

  it.each(["CANCELLED", "BLOCKED", "FAILED", "COMPLETED"])(
    "does not use %s as a future cutoff",
    (state) => {
      expect(
        sessionExceedsRefresh(window, {
          ...schedule,
          state,
          executeAt: window.startsAt,
        }),
      ).toBe(false);
    },
  );

  it("preserves evidence that had already started when the cutoff was observed", () => {
    const cutoff = {
      ...schedule,
      executeAt: window.startsAt,
      updatedAt: window.startsAt,
    };
    expect(
      sessionRefreshSuppressed(
        window,
        cutoff,
        new Date(window.startsAt.getTime() - 1),
      ),
    ).toBe(true);
    expect(sessionRefreshSuppressed(window, cutoff, window.startsAt)).toBe(
      false,
    );
    expect(sessionRefreshSuppressed(window, cutoff, window.endsAt)).toBe(false);
  });

  it("keeps a preannounced cutoff effective when the first read arrives after the lesson ends", () => {
    const cutoff = { ...schedule, executeAt: window.startsAt };
    expect(sessionRefreshSuppressed(window, cutoff, window.startsAt)).toBe(
      true,
    );
    expect(
      sessionRefreshSuppressed(
        window,
        cutoff,
        new Date(window.endsAt.getTime() + 1),
      ),
    ).toBe(true);
  });

  it("keeps preannounced suppression intact across worker retry failures after lesson start while explicit reschedules preserve started lessons", async () => {
    const savedAt = new Date("2026-11-26T01:00:00.000Z"); // 09:00 Asia/Shanghai
    const executeAt = new Date("2026-11-26T02:00:00.000Z"); // 10:00 Asia/Shanghai
    const lesson = {
      startsAt: new Date("2026-11-26T02:05:00.000Z"), // 10:05 Asia/Shanghai
      endsAt: new Date("2026-11-26T02:50:00.000Z"), // 10:50 Asia/Shanghai
    };
    const retryFailedAt = new Date("2026-11-26T02:06:00.000Z"); // 10:06 Asia/Shanghai
    const readAt = new Date("2026-11-26T02:07:00.000Z"); // 10:07 Asia/Shanghai

    const stored = {
      id: "synthetic-refresh",
      sourceTermId: "synthetic-term",
      sourceSchoolYear: "26-27",
      sourceQuarter: "Q1",
      destinationSchoolYear: "26-27",
      destinationQuarter: "Q2",
      semesterMode: false,
      executeAt,
      timeZone: "Asia/Shanghai",
      state: "SCHEDULED",
      version: 1,
      expectedPreparation: {},
      authorizedById: "synthetic-head",
      authorityRevision: 1,
      authorizedByName: "Synthetic Head",
      attempts: 0,
      blockedReason: null as string | null,
      completedAt: null as Date | null,
      createdAt: savedAt,
      updatedAt: savedAt,
    };

    const mockTx = {
      $executeRaw: async () => 1,
      $queryRaw: async () => [],
      scheduledProgramRefresh: {
        findUnique: async ({ where }: { where: { id: string } }) =>
          where.id === stored.id ? { ...stored } : null,
        update: async ({
          data,
        }: {
          where: { id: string };
          data: {
            attempts: number;
            version: { increment: number };
            state: string;
            blockedReason: string | null;
            updatedAt?: Date;
          };
        }) => {
          stored.attempts = data.attempts;
          stored.version += data.version.increment;
          stored.state = data.state;
          stored.blockedReason = data.blockedReason;
          // Mirror Prisma @updatedAt: advance to now unless explicitly preserved.
          stored.updatedAt = data.updatedAt ?? retryFailedAt;
          return { ...stored };
        },
      },
      auditLog: { create: async () => ({ id: "synthetic-audit" }) },
      user: { findMany: async () => [] },
      notification: { createMany: async () => ({ count: 0 }) },
    } as unknown as DomainDb;

    expect(sessionRefreshSuppressed(lesson, stored, readAt)).toBe(true);

    for (let attempt = 1; attempt <= 4; attempt++) {
      const updated = await recordScheduledRefreshFailure(
        mockTx,
        stored.id,
        stored.version,
      );
      expect(updated).toMatchObject({
        attempts: attempt,
        state: "SCHEDULED",
        blockedReason: "SCHEDULED_REFRESH_EXECUTION_FAILED",
      });
      expect(stored.updatedAt).toEqual(savedAt);
      expect(sessionRefreshSuppressed(lesson, stored, readAt)).toBe(true);
    }

    // An explicit Head reschedule saved at or after lesson start advances updatedAt
    // and preserves the already-started lesson.
    const rescheduledAfterStart = {
      ...stored,
      executeAt: new Date("2026-11-26T02:30:00.000Z"),
      updatedAt: retryFailedAt,
    };
    expect(sessionRefreshSuppressed(lesson, rescheduledAfterStart, readAt)).toBe(
      false,
    );

    // The 5th consecutive failure transitions to terminal FAILED and clears suppression.
    const failed = await recordScheduledRefreshFailure(
      mockTx,
      stored.id,
      stored.version,
    );
    expect(failed).toMatchObject({ attempts: 5, state: "FAILED" });
    expect(stored.updatedAt).toEqual(retryFailedAt);
    expect(sessionRefreshSuppressed(lesson, stored, readAt)).toBe(false);
  });
});
