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

  it("maps dimension, frame-limit, and malformed image errors via both structured codes and API error strings across all 8 locales", () => {
    const structuredCases: Array<{
      label: string;
      status: number;
      apiError: string;
      apiCode?: string;
      rawLeak: RegExp;
    }> = [
      {
        label: "dimensions via apiError phrase",
        status: 400,
        apiError: "Image dimensions exceed maximum allowed (4096x4096).",
        rawLeak: /DIMENSIONS_EXCEEDED|exceed maximum allowed/i,
      },
      {
        label: "dimensions via apiCode",
        status: 400,
        apiError: "bad",
        apiCode: "DIMENSIONS_EXCEEDED",
        rawLeak: /DIMENSIONS_EXCEEDED/i,
      },
      {
        label: "dimensions via GIF frame phrase",
        status: 400,
        apiError: "GIF frame exceeds maximum allowed (4096x4096).",
        rawLeak: /GIF frame exceeds/i,
      },
      {
        label: "frames via apiError phrase",
        status: 400,
        apiError: "APNG exceeds maximum allowed frames (120).",
        rawLeak: /APNG exceeds|FRAMES_EXCEEDED/i,
      },
      {
        label: "frames via FRAMES_EXCEEDED code",
        status: 400,
        apiError: "bad",
        apiCode: "FRAMES_EXCEEDED",
        rawLeak: /FRAMES_EXCEEDED/i,
      },
      {
        label: "frames via TOO_MANY_FRAMES code",
        status: 400,
        apiError: "TOO_MANY_FRAMES",
        rawLeak: /TOO_MANY_FRAMES/i,
      },
      {
        label: "malformed via apiError phrase",
        status: 400,
        apiError: "Corrupted PNG chunk CRC.",
        rawLeak: /chunk CRC|MALFORMED/i,
      },
      {
        label: "malformed via apiCode",
        status: 400,
        apiError: "bad",
        apiCode: "MALFORMED",
        rawLeak: /MALFORMED/i,
      },
      {
        label: "malformed via WebP trailing data phrase",
        status: 400,
        apiError: "Trailing data after WebP RIFF container.",
        rawLeak: /RIFF container/i,
      },
      {
        label: "malformed via APNG fcTL count mismatch phrase",
        status: 400,
        apiError: "APNG fcTL count exceeds acTL frame count.",
        rawLeak: /fcTL count/i,
      },
    ];

    for (const locale of LOCALES) {
      const genericBadRequest = formatHomeImageUploadError(
        400,
        "expected multipart form data",
        locale,
        "Upload failed.",
      );
      for (const tc of structuredCases) {
        const message = formatHomeImageUploadError(
          tc.status,
          tc.apiError,
          locale,
          "Upload failed.",
          tc.apiCode,
        );
        expect(message.trim().length, `${locale} ${tc.label}`).toBeGreaterThan(0);
        expect(message, `${locale} ${tc.label}`).not.toMatch(tc.rawLeak);
        expect(message, `${locale} ${tc.label} must not fall back to generic badRequest`).not.toBe(
          genericBadRequest,
        );
      }
    }

    // Verify specific actionable guidance in English
    expect(
      formatHomeImageUploadError(
        400,
        "Image dimensions exceed maximum allowed (4096x4096).",
        "en",
        "Upload failed.",
      ),
    ).toMatch(/4096×4096.*resize/i);
    expect(
      formatHomeImageUploadError(
        400,
        "GIF exceeds maximum allowed frames (120).",
        "en",
        "Upload failed.",
      ),
    ).toMatch(/120.*reduce/i);
    expect(
      formatHomeImageUploadError(400, "Truncated JPEG image.", "en", "Upload failed."),
    ).toMatch(/damaged|invalid/i);
  });
});
