import { describe, expect, it } from "vitest";
import { isStrongProductionSecret } from "./env.js";

describe("isStrongProductionSecret (src/env.js)", () => {
  it("accepts strong random and CI synthetic secrets of at least 32 characters", () => {
    expect(
      isStrongProductionSecret(
        "ci-only-secret-that-is-at-least-thirty-two-characters",
      ),
    ).toBe(true);
    expect(
      isStrongProductionSecret(
        "ci-help-capture-synthetic-secret-do-not-use-in-prod",
      ),
    ).toBe(true);
    expect(
      isStrongProductionSecret(
        "synthetic-recovery-build-secret-only-493-minimum-32",
      ),
    ).toBe(true);
    expect(
      isStrongProductionSecret("9f8e7d6c5b4a3210fedcba9876543210"),
    ).toBe(true);
  });

  it("rejects short, whitespace-padded, repeated-character, and placeholder secrets", () => {
    expect(isStrongProductionSecret("too-short-secret")).toBe(false);
    expect(
      isStrongProductionSecret(
        " 9f8e7d6c5b4a3210fedcba9876543210",
      ),
    ).toBe(false);
    expect(
      isStrongProductionSecret(
        "9f8e7d6c5b4a3210fedcba9876543210 ",
      ),
    ).toBe(false);
    expect(isStrongProductionSecret("a".repeat(40))).toBe(false);
    expect(isStrongProductionSecret("0".repeat(32))).toBe(false);
    expect(isStrongProductionSecret("abababababababababababababababab")).toBe(
      false,
    );
    expect(
      isStrongProductionSecret("change-me-in-production-right-away-1234"),
    ).toBe(false);
    expect(
      isStrongProductionSecret("replace-me-with-real-secret-value-1234"),
    ).toBe(false);
    expect(
      isStrongProductionSecret("placeholder-secret-value-do-not-use-1234"),
    ).toBe(false);
  });
});
