import { describe, expect, it } from "vitest";
import { LOCALES } from "~/i18n/config";
import { formatHomeImageUploadError } from "./home-image-upload-error";

describe("formatHomeImageUploadError", () => {
  it("maps HTTP statuses and raw API tokens into plain localized guidance across all bundled locales", () => {
    const cases: Array<[number | null, string | null, RegExp]> = [
      [403, "forbidden", /forbidden/i],
      [413, "file too large (max 2 MB)", /file too large/i],
      [415, "unsupported type (allowed: image/jpeg, image/png)", /image\/jpeg/i],
      [408, "request body read timed out", /request body/i],
      [400, "empty file", /^empty file$/],
      [400, "missing file", /^missing file$/],
      [400, "expected multipart form data", /multipart/i],
      [400, "invalid content-length", /content-length/i],
      [503, "unavailable", /^unavailable$/],
      [null, "Failed to fetch", /failed to fetch/i],
    ];

    for (const [status, apiError, rawLeak] of cases) {
      for (const locale of LOCALES) {
        const message = formatHomeImageUploadError(
          status,
          apiError,
          locale,
          "Upload failed.",
        );
        expect(message.trim().length, `${locale} ${status} ${apiError}`).toBeGreaterThan(0);
        expect(message, `${locale} ${status} ${apiError}`).not.toMatch(rawLeak);
      }
    }

    expect(
      formatHomeImageUploadError(413, "file too large (max 5 MB)", "en", "Upload failed."),
    ).toContain("5 MB");
    expect(
      formatHomeImageUploadError(413, "file too large (max 5 MB)", "zh", "上传失败。"),
    ).toContain("5 MB");
    expect(
      formatHomeImageUploadError(500, "unexpected", "zh", "上传失败。"),
    ).toBe("上传失败。");
  });
});
