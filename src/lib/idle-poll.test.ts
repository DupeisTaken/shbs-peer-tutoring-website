import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  IN_FLIGHT_DELIVERY_BACKOFF_STEPS_MS,
  MAX_SCHEDULED_WAKEUP_DELAY_MS,
  SCHEDULED_REFRESH_POLL_WINDOW_MS,
  computeIdlePollInterval,
  computeInFlightDeliveryBackoffMs,
  computeScheduledRefreshBoundaryDelayMs,
  computeScheduledRefreshPollInterval,
  hasActiveEmailDeliveryWork,
  stepInFlightDeliveryBackoff,
} from "./idle-poll";

describe("idle-poll scheduling invariants", () => {
  it("always stops polling (returns false) whenever disabled, hidden, or idle", () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.integer({ min: 1_000, max: 600_000 }),
        (enabled, hidden, idle, activeIntervalMs) => {
          const interval = computeIdlePollInterval({
            enabled,
            hidden,
            idle,
            activeIntervalMs,
          });
          if (!enabled || hidden || idle) {
            expect(interval).toBe(false);
          } else {
            expect(interval).toBe(activeIntervalMs);
          }
        },
      ),
    );
  });

  it("stops scheduled-refresh polling when idle, hidden, terminal, or outside the 5-minute execution window", () => {
    const now = Date.UTC(2026, 10, 15, 12, 0, 0);
    // Far-future schedule (>5 min away) does not poll every 30s.
    expect(
      computeScheduledRefreshPollInterval({
        state: "SCHEDULED",
        executeAt: new Date(now + SCHEDULED_REFRESH_POLL_WINDOW_MS + 60_000),
        nowMs: now,
        hidden: false,
        idle: false,
      }),
    ).toBe(false);

    // Within 5 min of execution on an active visible tab polls at 30s.
    expect(
      computeScheduledRefreshPollInterval({
        state: "SCHEDULED",
        executeAt: new Date(now + 60_000),
        nowMs: now,
        hidden: false,
        idle: false,
      }),
    ).toBe(30_000);

    // Idle or hidden always stops polling even within the execution window.
    expect(
      computeScheduledRefreshPollInterval({
        state: "SCHEDULED",
        executeAt: new Date(now + 60_000),
        nowMs: now,
        hidden: false,
        idle: true,
      }),
    ).toBe(false);
    expect(
      computeScheduledRefreshPollInterval({
        state: "COMPLETED",
        executeAt: new Date(now + 60_000),
        nowMs: now,
        hidden: false,
        idle: false,
      }),
    ).toBe(false);
  });

  it("applies monotonic bounded exponential backoff for in-flight deliveries and stops when idle or terminal", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("PENDING", "SENDING", "SENT", "FAILED", null, undefined),
        fc.integer({ min: -2, max: 20 }),
        fc.boolean(),
        fc.boolean(),
        (status, attempt, hidden, idle) => {
          const delay = computeInFlightDeliveryBackoffMs({
            status,
            attempt,
            hidden,
            idle,
          });
          if ((status !== "PENDING" && status !== "SENDING") || hidden || idle) {
            expect(delay).toBe(false);
          } else {
            expect(delay).toBeGreaterThanOrEqual(
              IN_FLIGHT_DELIVERY_BACKOFF_STEPS_MS[0],
            );
            expect(delay).toBeLessThanOrEqual(
              IN_FLIGHT_DELIVERY_BACKOFF_STEPS_MS[
                IN_FLIGHT_DELIVERY_BACKOFF_STEPS_MS.length - 1
              ]!,
            );
          }
        },
      ),
    );
  });

  it("identifies active email delivery retry work accurately", () => {
    expect(hasActiveEmailDeliveryWork(undefined)).toBe(false);
    expect(hasActiveEmailDeliveryWork({ retrying: 0 })).toBe(false);
    expect(hasActiveEmailDeliveryWork({ retrying: 3 })).toBe(true);
  });

  it("computes bounded scheduled-refresh boundary wakeups at executeAt - 5 min and executeAt (#1215)", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("SCHEDULED", "COMPLETED", "CANCELLED", null, undefined),
        fc.integer({ min: -600_000, max: 10 * 24 * 60 * 60 * 1000 }),
        fc.boolean(),
        fc.boolean(),
        (state, offsetMs, hidden, idle) => {
          const nowMs = Date.UTC(2026, 10, 15, 12, 0, 0);
          const delay = computeScheduledRefreshBoundaryDelayMs({
            state,
            executeAt: new Date(nowMs + offsetMs),
            nowMs,
            hidden,
            idle,
          });
          if (state !== "SCHEDULED" || hidden || idle || offsetMs <= 0) {
            expect(delay).toBeNull();
          } else if (offsetMs > SCHEDULED_REFRESH_POLL_WINDOW_MS) {
            expect(delay).toBe(
              Math.min(
                offsetMs - SCHEDULED_REFRESH_POLL_WINDOW_MS,
                MAX_SCHEDULED_WAKEUP_DELAY_MS,
              ),
            );
          } else {
            expect(delay).toBe(offsetMs);
          }
        },
      ),
    );
  });

  it("never advances in-flight delivery backoff on repeated evaluations with the same updatedAt (#1215)", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("PENDING", "SENDING"),
        fc.integer({ min: 1, max: 50 }),
        fc.integer({ min: 1, max: 1_000_000 }),
        (status, rerenders, updatedAt) => {
          let state = { attempt: 0, lastUpdatedAt: 0 };
          for (let i = 0; i < rerenders; i++) {
            const step = stepInFlightDeliveryBackoff({
              previous: state,
              status,
              updatedAt,
              hidden: false,
              idle: false,
            });
            state = step.next;
            expect(step.delay).toBe(IN_FLIGHT_DELIVERY_BACKOFF_STEPS_MS[0]);
            expect(state.attempt).toBe(0);
          }
          // Only a genuinely new completed fetch timestamp advances the backoff tier.
          const nextStep = stepInFlightDeliveryBackoff({
            previous: state,
            status,
            updatedAt: updatedAt + 15_000,
            hidden: false,
            idle: false,
          });
          expect(nextStep.next.attempt).toBe(1);
          expect(nextStep.delay).toBe(IN_FLIGHT_DELIVERY_BACKOFF_STEPS_MS[1]);
        },
      ),
    );
  });
});
