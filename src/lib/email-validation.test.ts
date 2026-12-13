import { describe, expect, it } from "vitest";
import { isValidEmailAddress } from "./email-validation";

describe("isValidEmailAddress", () => {
  it("accepts valid email addresses including trimmed surrounding whitespace", () => {
    expect(isValidEmailAddress("student@school.edu")).toBe(true);
    expect(isValidEmailAddress("  student+tag@sub.school.edu.cn  ")).toBe(true);
    expect(isValidEmailAddress("a@b.co")).toBe(true);
  });

  it("rejects domainless, empty, whitespace-only, and malformed addresses matching server z.string().email()", () => {
    expect(isValidEmailAddress("")).toBe(false);
    expect(isValidEmailAddress("   ")).toBe(false);
    expect(isValidEmailAddress("a@b")).toBe(false);
    expect(isValidEmailAddress("a@b.")).toBe(false);
    expect(isValidEmailAddress("a@.b")).toBe(false);
    expect(isValidEmailAddress("not-an-email")).toBe(false);
    expect(isValidEmailAddress("a b@example.com")).toBe(false);
  });
});
