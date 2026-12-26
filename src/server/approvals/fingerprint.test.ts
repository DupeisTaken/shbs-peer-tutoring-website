import { describe, expect, it } from "vitest";
import { canonicalJson, fingerprint } from "./fingerprint";

describe("approvals/fingerprint", () => {
  it("canonicalizes nested objects with localeCompare key order while preserving array order", () => {
    const a = canonicalJson({ b: 1, a: [{ z: 2, a: 1 }, { c: 3 }] });
    const b = canonicalJson({ a: [{ a: 1, z: 2 }, { c: 3 }], b: 1 });
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(JSON.stringify(canonicalJson([2, 1]))).toBe("[2,1]");
  });

  it("uses canonical JSON for modern authorityContext/reviewAuthority envelopes and legacy insertion order otherwise", () => {
    const modern1 = fingerprint({
      authorityContext: { role: "HEAD", id: "u1" },
      b: 2,
      a: 1,
    });
    const modern2 = fingerprint({
      a: 1,
      b: 2,
      authorityContext: { id: "u1", role: "HEAD" },
    });
    expect(modern1).toBe(modern2);

    const review1 = fingerprint({
      reviewAuthority: { version: 1, scope: "x" },
      z: true,
      a: false,
    });
    const review2 = fingerprint({
      a: false,
      z: true,
      reviewAuthority: { scope: "x", version: 1 },
    });
    expect(review1).toBe(review2);

    // Legacy payloads without authorityContext/reviewAuthority preserve exact insertion order.
    const legacy1 = fingerprint({ a: 1, b: 2 });
    const legacy2 = fingerprint({ b: 2, a: 1 });
    expect(legacy1).not.toBe(legacy2);
  });
});
