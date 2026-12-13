import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  REQUEST_APPEAL_TTL_MS,
  verifyRequestAppealToken,
} from "./request-appeal-token";
import { requestNoticeEmailCopy as buildRequestNotice } from "./request-notice-copy";
import { renderEmail } from "./template";

const notice = {
  id: "synthetic-notice",
  createdAt: new Date("2026-11-08T02:00:00Z"),
  requestKind: "application",
  requestInvalid: true,
  requestSubmittedAt: new Date("2026-11-07T16:30:00Z"),
  requestTimeZone: "Asia/Shanghai",
  requestReason: "Review the synthetic evidence",
};
const appealUrl = "https://school.example.test/request-appeal?token=synthetic";

beforeEach(() => {
  vi.stubEnv("AUTH_URL", "https://school.example.test");
  vi.stubEnv("AUTH_SECRET", "synthetic-request-copy-only");
});
afterEach(() => vi.unstubAllEnvs());

describe.each(["en", "zh"] as const)(
  "%s request delivery wording",
  (locale) => {
    const requestNoticeEmailCopy = (
      row: Parameters<typeof buildRequestNotice>[0],
      verified: boolean,
      url?: string | null,
    ) => buildRequestNotice(row, verified, url, locale);
    it.each([
      ["application", "Tutor application", "辅导伙伴申请"],
      ["signup", "Tutee signup", "学习伙伴报名申请"],
      ["survey", "Tutee signup", "学习伙伴报名申请"],
    ])(
      "identifies %s and its actual invalidity outcome in the subject",
      (kind, en, zh) => {
        const invalid = requestNoticeEmailCopy(
          { ...notice, requestKind: kind },
          false,
          appealUrl,
        );
        expect(invalid.subject).toBe(
          locale === "en" ? `${en} flagged invalid` : `${zh}已标记为无效`,
        );
        expect(invalid.text).toContain(
          locale === "en"
            ? "was marked invalid and is paused for now"
            : "已被标记为无效，目前已暂停处理",
        );
        expect(invalid.presentation.action.url).toBe(appealUrl);
        const cleared = requestNoticeEmailCopy(
          { ...notice, requestKind: kind, requestInvalid: false },
          false,
          appealUrl,
        );
        expect(cleared.subject).toBe(
          locale === "en"
            ? `${en} invalid flag cleared`
            : `${zh}无效标记已解除`,
        );
        expect(cleared.text).toContain(
          locale === "en"
            ? "had its invalid flag cleared and is back in review"
            : "的无效标记已解除，已恢复正常审核",
        );
        expect(cleared.presentation.action.url).toBe(
          "https://school.example.test/privacy#contact",
        );
      },
    );

    it("uses a fixed generic title for unknown historical request kinds", () => {
      const copy = requestNoticeEmailCopy(
        { ...notice, requestKind: "PRIVATE_INTERNAL_KIND" },
        false,
        appealUrl,
      );
      expect(copy.subject).toBe(
        locale === "en" ? "Request flagged invalid" : "申请已标记为无效",
      );
      expect(copy.subject).not.toContain("PRIVATE_INTERNAL_KIND");
    });

    it("includes an authorized original reason once after localized metadata and escapes its markup", () => {
      const reason = "**Synthetic / 示例** <script>privateReason()</script>";
      const row = { ...notice, requestReason: reason };
      const unverified = requestNoticeEmailCopy(row, false, appealUrl);
      const verified = requestNoticeEmailCopy(row, true, appealUrl);
      expect(unverified.text).not.toContain("privateReason");
      const reasonLabel = locale === "en" ? "Reason:" : "原因：";
      expect(unverified.text).not.toContain(reasonLabel);
      expect(verified.text.split(reason)).toHaveLength(2);
      expect(verified.presentation.preview).not.toContain(reason);
      expect(verified.presentation.preview).not.toMatch(
        /synthetic|privateReason|https:/,
      );
      expect(verified.presentation.preview).not.toBe(verified.subject);
      expect(verified.text.indexOf(reasonLabel)).toBeGreaterThan(
        verified.text.indexOf(locale === "en" ? "Submitted:" : "提交时间："),
      );
      const html = renderEmail({ brand: "Synthetic program", ...verified });
      expect(html).toContain("&lt;script&gt;privateReason()&lt;/script&gt;");
      expect(html.match(/privateReason\(\)/g)).toHaveLength(1);
      expect(html).not.toContain("<script>");
      expect(html).not.toContain("PRIVATE_INTERNAL_KIND");
      expect(verified.text).toContain(
        locale === "en" ? "November 8, 2026" : "2026年11月8日",
      );
      expect(verified.text).toContain("Asia/Shanghai");
    });

    it.each([null, ""])(
      "omits an empty verified reason (%s)",
      (requestReason) => {
        const copy = requestNoticeEmailCopy(
          { ...notice, requestReason },
          true,
          appealUrl,
        );
        expect(copy.text).not.toContain(locale === "en" ? "Reason:" : "原因：");
      },
    );

    it("retains the survey appeal period and queue consequence without inventing an unavailable link", () => {
      const row = { ...notice, requestKind: "survey" };
      const available = requestNoticeEmailCopy(row, false, appealUrl);
      expect(available.text).toContain(
        locale === "en"
          ? "Submit an appeal before the current signup period ends"
          : "请在当前报名周期结束前提交申诉",
      );
      expect(available.text).toContain(
        locale === "en" ? "loses its place in line" : "失去原有排队顺序",
      );
      expect(available.text).toContain(
        locale === "en"
          ? "please don't forward it"
          : "请勿转发给他人",
      );
      expect(available.presentation.action.url).toBe(appealUrl);
      const unavailable = requestNoticeEmailCopy(row, false);
      expect(unavailable.text).toContain(
        locale === "en"
          ? "This appeal link is unavailable"
          : "此申诉链接不可用",
      );
      expect(unavailable.presentation.action.url).toBe(
        "https://school.example.test/privacy#contact",
      );
      expect(unavailable.text).not.toContain("?token=");
    });

    it("never substitutes a notice timestamp for missing original submission evidence", () => {
      const copy = requestNoticeEmailCopy(
        { ...notice, requestSubmittedAt: null },
        false,
        appealUrl,
      );
      expect(copy.text).toContain(
        locale === "en"
          ? "Original submission time unavailable"
          : "原始提交时间不可用",
      );
      expect(copy.text).not.toContain("November 8");
      expect(copy.text).not.toContain("2026年11月8日");
    });

    it.each(["application", "signup"] as const)(
      "degrades %s invalid-flag copy to unavailable contact guidance once the 90-day appeal window expires (#1017)",
      (kind) => {
        const createdAt = new Date("2026-01-15T10:00:00.500Z");
        const exactCutoffMs =
          Math.floor((createdAt.getTime() + REQUEST_APPEAL_TTL_MS) / 1000) *
          1000;
        const row = { ...notice, requestKind: kind, createdAt };

        // 1ms before cutoff -> signs a verifiable appeal link
        const open = buildRequestNotice(
          row,
          false,
          undefined,
          locale,
          exactCutoffMs - 1,
        );
        expect(open.presentation.action.url).toContain("/request-appeal?token=");
        const token = new URL(open.presentation.action.url).searchParams.get(
          "token",
        )!;
        expect(verifyRequestAppealToken(token, exactCutoffMs - 1)).toBe(row.id);

        // At or after exact cutoff -> degrades gracefully without signing an expired token
        for (const expiredNow of [exactCutoffMs, exactCutoffMs + 86_400_000]) {
          const expired = buildRequestNotice(
            row,
            false,
            undefined,
            locale,
            expiredNow,
          );
          expect(expired.presentation.action.url).toBe(
            "https://school.example.test/privacy#contact",
          );
          expect(expired.text).not.toContain("/request-appeal");
          expect(expired.text).not.toContain("?token=");
          expect(expired.text).toContain(
            locale === "en"
              ? "This appeal link is unavailable"
              : "此申诉链接不可用",
          );
          expect(expired.text).not.toContain(
            locale === "en"
              ? "You can appeal this decision using the button below"
              : "你可以点击下方按钮对此决定提出申诉",
          );
        }

        // Explicit null appealUrl from admission also degrades gracefully
        const explicitNull = buildRequestNotice(row, false, null, locale);
        expect(explicitNull.presentation.action.url).toBe(
          "https://school.example.test/privacy#contact",
        );
        expect(explicitNull.text).not.toContain("/request-appeal");
      },
    );
  },
);
