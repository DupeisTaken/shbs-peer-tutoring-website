import {
  DEFAULT_EMAIL_LOCALE,
  emailText,
  normalizeEmailLocale,
  type EmailLocale,
} from "~/lib/email-locale";
import {
  normalizeMissingPolicies,
  normalizeMissingProfileFields,
} from "~/lib/account-requirements-reminder";
import type { PolicySlug } from "~/lib/policy-evidence";
import type { RequiredProfileField } from "~/lib/profile-completion";
import type { EmailPresentation } from "./template";

const FIELD_LABELS: Record<RequiredProfileField, { en: string; zh: string }> = {
  username: { en: "Username", zh: "用户名" },
  name: { en: "Name", zh: "姓名" },
  academics: { en: "Academic Details", zh: "学业信息" },
  availability: { en: "Time Availability", zh: "空闲时间" },
  preferredSessions: { en: "Preferred Sessions", zh: "期望辅导次数" },
};

const POLICY_LABELS: Record<PolicySlug, { en: string; zh: string }> = {
  "tutee-policy": { en: "Tutee Policy", zh: "学习伙伴政策" },
  "tutor-policy": { en: "Tutor Policy", zh: "辅导伙伴政策" },
};

/**
 * Render localized subject, plain-text fallback, and shared HTML presentation
 * for the weekly Monday 12:00 account-requirements reminder email.
 */
export function accountRequirementsEmailCopy(input: {
  missingFields: readonly RequiredProfileField[];
  missingPolicies: readonly PolicySlug[];
  link: string;
  createdAt: Date;
  timeZone: string;
  locale?: EmailLocale;
}) {
  const locale = normalizeEmailLocale(input.locale ?? DEFAULT_EMAIL_LOCALE);
  const fields = normalizeMissingProfileFields(input.missingFields);
  const policies = normalizeMissingPolicies(input.missingPolicies);
  const hasFields = fields.length > 0;
  const hasPolicies = policies.length > 0;

  const subject =
    hasFields && hasPolicies
      ? emailText(locale, {
          en: "Action required: complete your account information and policy confirmation",
          zh: "需要操作：请完善账号信息并确认政策",
        })
      : hasPolicies
        ? emailText(locale, {
            en: "Action required: confirm your current program policy",
            zh: "需要操作：请确认当前项目政策",
          })
        : emailText(locale, {
            en: "Action required: complete your required account information",
            zh: "需要操作：请完善账号必填信息",
          });

  const intro =
    hasFields && hasPolicies
      ? emailText(locale, {
          en: "Your active program account still needs required information and policy confirmation before everything is up to date. Sign in to complete the items below.",
          zh: "你的活跃项目账号仍缺少必填信息且尚未确认当前政策。请登录网站完成以下事项。",
        })
      : hasPolicies
        ? emailText(locale, {
            en: "Your active program account still needs your confirmation of the current policy revision. Sign in to review and confirm it.",
            zh: "你的活跃项目账号尚未确认最新版本的项目政策。请登录网站阅读并确认。",
          })
        : emailText(locale, {
            en: "Your active program account is still missing required information. Sign in to complete the details below.",
            zh: "你的活跃项目账号仍缺少必填信息。请登录网站完善以下内容。",
          });

  const sections: string[] = [intro];

  if (hasFields) {
    const heading = emailText(locale, {
      en: "Missing account information:",
      zh: "缺少的账号信息：",
    });
    const list = fields
      .map((field) => `- ${emailText(locale, FIELD_LABELS[field])}`)
      .join("\n");
    sections.push(`${heading}\n${list}`);
  }

  if (hasPolicies) {
    const heading = emailText(locale, {
      en: "Pending policy confirmation:",
      zh: "待确认的政策：",
    });
    const list = policies
      .map((slug) => `- ${emailText(locale, POLICY_LABELS[slug])}`)
      .join("\n");
    sections.push(`${heading}\n${list}`);
  }

  const time = new Intl.DateTimeFormat(locale, {
    dateStyle: "long",
    timeStyle: "short",
    timeZone: input.timeZone,
  }).format(input.createdAt);

  const issued = emailText(locale, {
    en: `Sent: ${time} (${input.timeZone})`,
    zh: `发送时间：${time}（${input.timeZone}）`,
  });

  const footer = emailText(locale, {
    en: "This weekly reminder is sent every Monday at 12:00 PM to active members whose required account information or policy confirmations are incomplete. It stops automatically once completed.",
    zh: "此提醒每周一中午 12:00 发送给仍有未完善必填信息或未确认政策的活跃成员。完成所有事项后将自动停止发送。",
  });

  const body = [...sections, issued, footer].join("\n\n");
  const actionLabel = emailText(locale, {
    en: "Sign in to complete",
    zh: "登录并完成",
  });

  return {
    subject,
    text: `${body}\n\n${input.link}`,
    presentation: {
      locale,
      eyebrow: emailText(locale, {
        en: "ACCOUNT ACTION REQUIRED",
        zh: "账号待完善",
      }),
      preview: emailText(locale, {
        en: "Sign in to complete your required account details or policy confirmations.",
        zh: "请登录网站完善账号必填信息或确认当前项目政策。",
      }),
      body,
      action: {
        label: actionLabel,
        url: input.link,
      },
    } satisfies EmailPresentation,
  };
}
