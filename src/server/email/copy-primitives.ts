/**
 * Pure email copy and escaping primitives shared across email templates and
 * copy builders. Keep this module completely pure (zero DB, env, or
 * `server-only` imports) so offline preview scripts and unit tests stay
 * self-contained.
 */
import {
  emailText,
  normalizeEmailLocale,
  type EmailLocale,
} from "~/lib/email-locale";

/** Escape HTML special characters for safe interpolation in email HTML and attributes. */
export function escapeHtml(value: unknown): string {
  return String(value).replace(
    /[&<>"']/g,
    (character) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[character]!,
  );
}

/** Format the localized "Sent: ..." timestamp line in the program time zone. */
export function formatEmailSentLine(
  createdAt: Date,
  timeZone: string,
  locale: EmailLocale,
): string {
  const language = normalizeEmailLocale(locale);
  const time = new Intl.DateTimeFormat(language, {
    dateStyle: "long",
    timeStyle: "short",
    timeZone,
  }).format(createdAt);
  return emailText(language, {
    en: `Sent: ${time} (${timeZone})`,
    zh: `发送时间：${time}（${timeZone}）`,
  });
}

/**
 * Footer line for program-mandated notification categories (distinct from
 * security alerts and Monday account-requirements reminders).
 */
export function requiredCategoryFooter(locale: EmailLocale): string {
  const language = normalizeEmailLocale(locale);
  return emailText(language, {
    en: "This notification category is required by the program. You can manage optional emails in Account Settings.",
    zh: "此类别邮件为项目必发通知。你可以在账号设置中管理其他可选邮件。",
  });
}

/**
 * Preference link label: required categories link to preference management
 * without promising an opt-out; optional categories offer direct unsubscribe.
 */
export function emailPreferenceLabel(
  locale: EmailLocale,
  requiredByProgram: boolean,
): string {
  const language = normalizeEmailLocale(locale);
  return emailText(
    language,
    requiredByProgram
      ? { en: "Manage email preferences", zh: "管理邮件偏好" }
      : { en: "Unsubscribe", zh: "取消订阅" },
  );
}
