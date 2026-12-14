import { describe, expect, it } from "vitest";
import {
  publicSignupView,
  resolvePublicTransitionSchedule,
  type PublicSignupTransition,
} from "./public-signup-transition";

function makeTransition(
  overrides?: Partial<NonNullable<PublicSignupTransition["next"]>>,
): PublicSignupTransition {
  return {
    serverNow: "2026-11-01T00:00:00.000Z",
    timeZone: "UTC",
    current: {
      termId: "q1",
      label: "2026–27 Q1",
      kind: "quarter",
      window: {
        enabled: false,
        opensAt: null,
        closesAt: null,
        previewUrl: null,
      },
    },
    next: {
      label: "2026–27 Q2",
      opensAt: "2026-11-01T10:00:00.000Z",
      closesAt: "2026-11-10T10:00:00.000Z",
      enabled: true,
      previewUrl: "https://example.test/preview",
      preparationValid: true,
      refresh: null,
      ...overrides,
    },
  };
}

describe("publicSignupView", () => {
  it.each([true, false])(
    "classifies FAILED refresh as needsReview regardless of valid=%s",
    (valid) => {
      const data = makeTransition({
        refresh: {
          executeAt: "2026-11-01T09:00:00.000Z",
          state: "FAILED",
          valid,
        },
      });
      const now = Date.parse("2026-11-01T08:00:00.000Z");
      expect(publicSignupView(data, now)).toMatchObject({
        state: "needsReview",
        next: true,
        opensAt: "2026-11-01T10:00:00.000Z",
      });
    },
  );

  it("keeps SCHEDULED refresh with executeAt > opening in needsReview until executeAt arrives", () => {
    const opening = Date.parse("2026-11-01T10:00:00.000Z");
    const executeAt = Date.parse("2026-11-01T12:00:00.000Z");
    const data = makeTransition({
      opensAt: new Date(opening).toISOString(),
      refresh: {
        executeAt: new Date(executeAt).toISOString(),
        state: "SCHEDULED",
        valid: true,
      },
    });

    // now < opening
    expect(publicSignupView(data, opening - 60_000).state).toBe("needsReview");
    // now === opening (must not prematurely flip to pendingActivation)
    expect(publicSignupView(data, opening).state).toBe("needsReview");
    // opening < now < executeAt
    expect(publicSignupView(data, opening + 3_600_000).state).toBe(
      "needsReview",
    );
    expect(publicSignupView(data, executeAt - 1).state).toBe("needsReview");
    // now >= executeAt (activation is now due)
    expect(publicSignupView(data, executeAt).state).toBe("pendingActivation");
    expect(publicSignupView(data, executeAt + 60_000).state).toBe(
      "pendingActivation",
    );
  });

  it("transitions normally when SCHEDULED refresh has executeAt <= opening", () => {
    const executeAt = Date.parse("2026-11-01T09:00:00.000Z");
    const opening = Date.parse("2026-11-01T10:00:00.000Z");
    const data = makeTransition({
      opensAt: new Date(opening).toISOString(),
      refresh: {
        executeAt: new Date(executeAt).toISOString(),
        state: "SCHEDULED",
        valid: true,
      },
    });

    expect(publicSignupView(data, executeAt - 1).state).toBe("scheduled");
    expect(publicSignupView(data, executeAt).state).toBe("pendingActivation");
    expect(publicSignupView(data, opening).state).toBe("pendingActivation");
  });
});

describe("resolvePublicTransitionSchedule (#1008)", () => {
  const target = { destinationSchoolYear: "26-27", destinationQuarter: "Q2" };
  const executeAt = new Date("2026-11-01T09:00:00.000Z");

  it.each(["CANCELLED", "COMPLETED"] as const)(
    "ignores historical prior-target %s schedules so valid next-quarter preparations remain planned",
    (state) => {
      const resolved = resolvePublicTransitionSchedule(
        {
          destinationSchoolYear: "26-27",
          destinationQuarter: "Q3",
          semesterMode: true,
          executeAt,
          state,
          valid: false,
        },
        target,
      );
      expect(resolved).toEqual({ matchesSchedule: true, refresh: null });
      const view = publicSignupView(
        makeTransition({
          preparationValid: resolved.matchesSchedule,
          refresh: resolved.refresh,
        }),
        Date.parse("2026-11-01T08:00:00.000Z"),
      );
      expect(view).toMatchObject({
        state: "planned",
        opensAt: "2026-11-01T10:00:00.000Z",
      });
    },
  );

  it("retains same-target CANCELLED schedules as cancelled", () => {
    const resolved = resolvePublicTransitionSchedule(
      {
        destinationSchoolYear: "26-27",
        destinationQuarter: "Q2",
        semesterMode: false,
        executeAt,
        state: "CANCELLED",
        valid: false,
      },
      target,
    );
    expect(resolved).toEqual({
      matchesSchedule: true,
      refresh: {
        executeAt: executeAt.toISOString(),
        state: "CANCELLED",
        valid: false,
      },
    });
    const view = publicSignupView(
      makeTransition({
        preparationValid: resolved.matchesSchedule,
        refresh: resolved.refresh,
      }),
      Date.parse("2026-11-01T08:00:00.000Z"),
    );
    expect(view).toMatchObject({
      state: "cancelled",
      opensAt: "2026-11-01T10:00:00.000Z",
    });
  });

  it.each(["SCHEDULED", "BLOCKED", "FAILED"] as const)(
    "fails closed on unresolved prior-target %s schedules",
    (state) => {
      const resolved = resolvePublicTransitionSchedule(
        {
          destinationSchoolYear: "26-27",
          destinationQuarter: "Q3",
          semesterMode: true,
          executeAt,
          state,
          valid: state === "SCHEDULED",
        },
        target,
      );
      expect(resolved.matchesSchedule).toBe(false);
      expect(resolved.refresh?.state).toBe(state);
      const view = publicSignupView(
        makeTransition({
          preparationValid: resolved.matchesSchedule,
          refresh: resolved.refresh,
        }),
        Date.parse("2026-11-01T08:00:00.000Z"),
      );
      expect(view).toMatchObject({ state: "needsReview", opensAt: null });
    },
  );
});
