import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getMessageFallback,
  missingKeyPlaceholder,
  onIntlError,
} from "./fallback";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("i18n fallback and onIntlError logging", () => {
  it("formats missing keys with namespace and placeholder markers", () => {
    expect(missingKeyPlaceholder("admin.users.title")).toBe(
      "⟦admin.users.title⟧",
    );
    expect(
      getMessageFallback({ namespace: "admin.users", key: "title" }),
    ).toBe("⟦admin.users.title⟧");
    expect(getMessageFallback({ key: "title" })).toBe("⟦title⟧");
  });

  it("swallows MISSING_MESSAGE in both non-production and production", () => {
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    vi.stubEnv("NODE_ENV", "development");
    onIntlError({ code: "MISSING_MESSAGE" });

    vi.stubEnv("NODE_ENV", "production");
    onIntlError({ code: "MISSING_MESSAGE" });

    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("logs the full error object in non-production environments", () => {
    vi.stubEnv("NODE_ENV", "development");
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const err = Object.assign(new Error("Malformed ICU template: {userEmail}"), {
      code: "FORMATTING_ERROR",
    });

    onIntlError(err);

    expect(errorSpy).toHaveBeenCalledOnce();
    expect(errorSpy).toHaveBeenCalledWith(err);
  });

  it("logs only sanitized metadata in production without leaking error messages or PII", () => {
    vi.stubEnv("NODE_ENV", "production");
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    const errWithCode = Object.assign(
      new Error("Failed formatting message for alice.student@example.edu"),
      { code: "FORMATTING_ERROR" },
    );
    onIntlError(errWithCode);

    expect(errorSpy).toHaveBeenCalledWith("[i18n] intl error", {
      code: "FORMATTING_ERROR",
    });

    const errWithoutCode = new Error("Sensitive runtime payload secret-123");
    onIntlError(errWithoutCode as { code?: string });

    expect(errorSpy).toHaveBeenCalledWith("[i18n] intl error", {
      code: "UNKNOWN",
    });

    const serialized = JSON.stringify(errorSpy.mock.calls);
    expect(serialized).not.toContain("alice.student@example.edu");
    expect(serialized).not.toContain("secret-123");
    expect(serialized).not.toContain("Failed formatting message");
  });
});
