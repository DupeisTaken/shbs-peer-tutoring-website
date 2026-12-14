import type { HelpAudience } from "../src/lib/help/types";

export type DemoAccountKey =
  | "guest"
  | "student"
  | "studentFrank"
  | "studentWithdrawn"
  | "tutor"
  | "tutorBob"
  | "tutorEvan"
  | "crew"
  | "observer"
  | "translator"
  | "head";

export type PreCaptureStep =
  | {
      kind: "click";
      selector: string;
      waitFor?: string;
      ifNotSelected?: boolean;
      optional?: boolean;
    }
  | {
      kind: "fill";
      selector: string;
      value: string;
      optional?: boolean;
    }
  | {
      kind: "select";
      selector: string;
      value: string;
      optional?: boolean;
    }
  | {
      kind: "selectFirstOption";
      selector: string;
      ifEnabled?: boolean;
      optional?: boolean;
    }
  | {
      kind: "scrollIntoView";
      selector: string;
      block?: "start" | "center" | "end";
      optional?: boolean;
    }
  | {
      kind: "waitFor";
      selector: string;
      optional?: boolean;
    };

export type CaptureCalloutSpec = {
  selector: string;
  label: { en: string; zh: string };
};

export type StepCaptureOverride = {
  route?: string;
  accountKey?: DemoAccountKey;
  /** `null` explicitly requests the full 1280x800 viewport without falling back to `main`. */
  cropSelector?: string | null;
  readySelector?: string;
  preCapture?: PreCaptureStep[];
  callouts?: CaptureCalloutSpec[];
};

export const DEMO_ACCOUNTS: Record<
  Exclude<DemoAccountKey, "guest">,
  { identifier: string; password: string; role: string }
> = {
  student: {
    identifier: "emma@example.test",
    password: "Password123!",
    role: "STUDENT",
  },
  studentFrank: {
    identifier: "frank@example.test",
    password: "Password123!",
    role: "STUDENT",
  },
  studentWithdrawn: {
    identifier: "withdrawn@example.test",
    password: "Password123!",
    role: "STUDENT",
  },
  tutor: {
    identifier: "alice@example.edu",
    password: "Password123!",
    role: "TUTOR",
  },
  tutorBob: {
    identifier: "bob@example.edu",
    password: "Password123!",
    role: "TUTOR",
  },
  tutorEvan: {
    identifier: "evan@example.edu",
    password: "Password123!",
    role: "TUTOR",
  },
  crew: {
    identifier: "crew@example.edu",
    password: "Password123!",
    role: "CREW",
  },
  observer: {
    identifier: "parent@example.edu",
    password: "Password123!",
    role: "VIEWER",
  },
  translator: {
    identifier: "translator@example.test",
    password: "Password123!",
    role: "TRANSLATOR",
  },
  head: {
    identifier: "admin@example.edu",
    password: "Password123!",
    role: "HEAD",
  },
};

export function accountForAudience(audience: HelpAudience): {
  accountKey: DemoAccountKey;
  role: string;
} {
  switch (audience) {
    case "public":
      return { accountKey: "guest", role: "PUBLIC" };
    case "account":
    case "tutor":
      return { accountKey: "tutor", role: "TUTOR" };
    case "student":
      return { accountKey: "student", role: "STUDENT" };
    case "crew":
      return { accountKey: "crew", role: "CREW" };
    case "observer":
      return { accountKey: "observer", role: "VIEWER" };
    case "translator":
      return { accountKey: "translator", role: "TRANSLATOR" };
    case "staff":
    case "admin":
    case "head":
      return { accountKey: "head", role: "HEAD" };
  }
}

/**
 * Reviewed, locale-independent capture overrides for every screenshot step in
 * the Help catalogue. Selectors use IDs, ARIA roles, hrefs, data attributes,
 * and structural positions so EN and ZH captures align identically.
 */
export const STEP_CAPTURE_OVERRIDES: Record<string, StepCaptureOverride> = {
  // =========================================================================
  // PUBLIC GUIDES (guest)
  // =========================================================================
  "use-help-catalogue-step-1": {
    route: "/help",
    cropSelector: "main > div.space-y-6 > div.card",
    readySelector: 'main input[type="search"]',
    preCapture: [
      {
        kind: "scrollIntoView",
        selector: "main > div.space-y-6 > div.card",
        block: "start",
      },
    ],
    callouts: [
      {
        selector: 'main input[type="search"]',
        label: { en: "Search guides", zh: "搜索指南" },
      },
      {
        selector: "main fieldset",
        label: { en: "Guide audience filter", zh: "按适用对象筛选" },
      },
    ],
  },

  "use-help-catalogue-step-2": {
    route: "/help/use-help-catalogue",
    cropSelector: null,
    readySelector: "#guide-title",
    callouts: [
      {
        selector: "main aside nav",
        label: { en: "Guide Contents", zh: "指南目录" },
      },
      {
        selector: "main article header a.btn-primary",
        label: { en: "Open this page", zh: "打开相关页面" },
      },
    ],
  },

  "choose-registration-step-1": {
    route: "/",
    cropSelector: null,
    readySelector: 'main a[href="/tutee"]',
    preCapture: [
      {
        kind: "click",
        selector: 'header nav button[aria-haspopup="dialog"]',
        waitFor: 'header [role="dialog"]',
        optional: true,
      },
    ],
    callouts: [
      {
        selector: 'main a[href="/tutee"]',
        label: { en: "Request a Tutor", zh: "申请同伴辅导" },
      },
      {
        selector: 'header [role="dialog"]',
        label: { en: "All registration paths", zh: "全部注册入口" },
      },
    ],
  },

  "request-tutoring-step-1": {
    route: "/tutee-signup",
    cropSelector: null,
    readySelector: 'main form input[name="firstName"]',
    preCapture: [
      {
        kind: "scrollIntoView",
        selector: "main form",
        block: "start",
      },
    ],
    callouts: [
      {
        selector: 'main form div.grid:has(input[name="firstName"])',
        label: { en: "Required identity fields", zh: "必填身份信息" },
      },
      {
        selector: 'main form input[type="email"]',
        label: { en: "Email for verification", zh: "验证邮箱" },
      },
    ],
  },

  "request-tutoring-step-3": {
    route: "/register-account",
    cropSelector: "main .public-form-card",
    readySelector: 'main form button[type="submit"]',
    callouts: [
      {
        selector: 'main form [data-code-purpose="invitation"] input',
        label: { en: "Invitation code", zh: "邀请码" },
      },
      {
        selector: 'main form button[type="submit"]',
        label: { en: "Continue to account review", zh: "继续完成账号确认" },
      },
    ],
  },

  "apply-tutor-step-1": {
    route: "/tutor-signup",
    cropSelector: "main form > fieldset > fieldset:nth-of-type(2)",
    readySelector: "main form > fieldset > fieldset:nth-of-type(2) select",
    preCapture: [
      {
        kind: "selectFirstOption",
        selector: "main form > fieldset > fieldset:nth-of-type(2) select",
        ifEnabled: true,
        optional: true,
      },
      {
        kind: "scrollIntoView",
        selector: "main form > fieldset > fieldset:nth-of-type(2)",
        block: "start",
      },
    ],
    callouts: [
      {
        selector: "main form > fieldset > fieldset:nth-of-type(2) select",
        label: { en: "Offered subjects (up to 3)", zh: "拟辅导科目（最多 3 门）" },
      },
      {
        selector:
          "main form > fieldset > fieldset:nth-of-type(2) .rounded-lg:first-child > div:nth-child(2)",
        label: { en: "Qualification questions", zh: "科目资质问题" },
      },
    ],
  },

  "apply-crew-step-1": {
    route: "/crew-signup",
    cropSelector: null,
    readySelector: 'main [role="tablist"] button[role="tab"][id$="-existing"]',
    preCapture: [
      {
        kind: "scrollIntoView",
        selector: "main > div.card",
        block: "start",
        optional: true,
      },
    ],
    callouts: [
      {
        selector: 'main [role="tablist"] button[role="tab"][id$="-existing"]',
        label: { en: "Check application status", zh: "查看申请状态" },
      },
      {
        selector: "#crew-email",
        label: { en: "Application email", zh: "申请验证邮箱" },
      },
    ],
  },

  "register-viewer-step-1": {
    route: "/viewer-signup",
    cropSelector: null,
    readySelector: "#obs-aff",
    preCapture: [
      { kind: "scrollIntoView", selector: "main form", block: "center", optional: true },
    ],
    callouts: [
      {
        selector: "#obs-aff",
        label: { en: "Affiliation", zh: "身份与所属关系" },
      },
      {
        selector: "#obs-email",
        label: { en: "Email for verification", zh: "验证邮箱" },
      },
    ],
  },

  "accept-invitation-step-1": {
    route: "/register-account",
    cropSelector: "main .public-form-card",
    readySelector: 'main form [data-code-purpose="invitation"] input',
    callouts: [
      {
        selector: 'main form [data-code-purpose="invitation"] input',
        label: { en: "Green invitation code field", zh: "绿色邀请码输入框" },
      },
      {
        selector: 'main form button[type="submit"]',
        label: { en: "Continue", zh: "继续" },
      },
    ],
  },

  "sign-in-recover-step-1": {
    route: "/signin",
    cropSelector: "main .public-form-card",
    readySelector: "#signin-identifier",
    callouts: [
      {
        selector: "#signin-identifier",
        label: { en: "Username or email", zh: "用户名或邮箱" },
      },
      {
        selector: 'main form button[type="submit"]',
        label: { en: "Sign In", zh: "登录" },
      },
    ],
  },

  "sign-in-recover-step-3": {
    route: "/forgot-password",
    cropSelector: "main .public-form-card",
    readySelector: 'main form input[name="identifier"]',
    callouts: [
      {
        selector: 'main form input[name="identifier"]',
        label: { en: "Username or verified email", zh: "用户名或已验证邮箱" },
      },
      {
        selector: 'main form button[type="submit"]',
        label: { en: "Request recovery", zh: "申请恢复" },
      },
    ],
  },

  "report-problem-step-1": {
    route: "/help",
    cropSelector: "main > section.card:first-of-type",
    readySelector: 'main a[href^="/signin"]',
    callouts: [
      {
        selector: 'main a[href^="/signin"]',
        label: { en: "Sign In for private workspace", zh: "登录进入个人工作台" },
      },
    ],
  },

  "appeal-signup-from-email-step-1": {
    route: "/request-appeal",
    cropSelector: "main",
    readySelector: "main form textarea",
    callouts: [
      {
        selector: "main form textarea",
        label: { en: "Appeal explanation", zh: "申诉说明" },
      },
      {
        selector: 'main form button[type="submit"]',
        label: { en: "Submit appeal", zh: "提交申诉" },
      },
    ],
  },

  "use-school-report-link-step-1": {
    route: "/reports/service-hours/[private-link]",
    cropSelector: null,
    readySelector: "section.report-card.report-content, main h1",
    callouts: [
      {
        selector: "header.report-page-header a.button",
        label: { en: "Download CSV", zh: "下载 CSV" },
      },
      {
        selector: "section.report-card.report-content",
        label: { en: "Saved monthly service-hours report", zh: "已保存的月度服务时数报告" },
      },
    ],
  },

  // =========================================================================
  // ACCOUNT GUIDES
  // =========================================================================
  "navigate-workspaces-step-1": {
    route: "/my-account",
    cropSelector: null,
    readySelector: "header[data-sticky-header] details:has(> nav) > summary",
    preCapture: [
      {
        kind: "click",
        selector: "header[data-sticky-header] details:has(> nav) > summary",
        waitFor: "header[data-sticky-header] details[open] > nav",
      },
    ],
    callouts: [
      {
        selector: "header[data-sticky-header] details:has(> nav) > summary",
        label: { en: "Workspace switcher", zh: "工作区切换器" },
      },
      {
        selector: 'header[data-sticky-header] a[href="/help"]:not(nav a)',
        label: { en: "Help Center (?)", zh: "帮助中心（?）" },
      },
      {
        selector: 'header[data-sticky-header] details:has(a[href="/history"]) > summary',
        label: { en: "Account menu", zh: "账号菜单" },
      },
    ],
  },

  "read-recover-save-step-1": {
    route: "/my-account",
    cropSelector: null,
    readySelector: 'main [role="tabpanel"] form button[type="submit"]:not([disabled])',
    preCapture: [
      {
        kind: "click",
        selector: 'button[role="tab"][id$="-profile"]',
        ifNotSelected: true,
      },
      {
        kind: "click",
        selector: 'main [role="tabpanel"] form button[type="submit"]',
        waitFor: '[data-toast-stack] [role="status"]',
      },
    ],
    callouts: [
      {
        selector: '[data-toast-stack] [role="status"]',
        label: { en: "Save confirmation status", zh: "保存确认状态" },
      },
      {
        selector: 'main [role="tabpanel"] form button[type="submit"]',
        label: { en: "Section Save control", zh: "分区保存按钮" },
      },
    ],
  },

  "account-profile-step-1": {
    route: "/my-account",
    cropSelector: 'main [role="tabpanel"] > div:not([hidden]) > section.card:first-of-type',
    readySelector: 'main [role="tabpanel"] form input[name="firstName"]',
    preCapture: [
      {
        kind: "click",
        selector: 'button[role="tab"][id$="-profile"]',
        ifNotSelected: true,
      },
      {
        kind: "scrollIntoView",
        selector: 'main [role="tabpanel"] > div:not([hidden]) > section.card:first-of-type',
        block: "start",
      },
    ],
    callouts: [
      {
        selector: 'main [role="tabpanel"] form div.grid:has(input[name="firstName"])',
        label: { en: "Editable name fields", zh: "可编辑姓名栏位" },
      },
      {
        selector: 'main [role="tabpanel"] form button[type="submit"]',
        label: { en: "Save profile", zh: "保存个人资料" },
      },
    ],
  },

  "account-academics-step-1": {
    route: "/my-account#academic-details",
    cropSelector: "#academic-details",
    readySelector: "#academic-details button.btn-secondary:not([disabled])",
    preCapture: [
      {
        kind: "click",
        selector: 'button[role="tab"][id$="-profile"]',
        ifNotSelected: true,
      },
      {
        kind: "click",
        selector: "#academic-details button.btn-secondary",
        waitFor: "#academic-details form select",
        optional: true,
      },
      { kind: "scrollIntoView", selector: "#academic-details", block: "start" },
    ],
    callouts: [
      {
        selector: "#academic-details form .grid select",
        label: { en: "Grade choice", zh: "年级选择" },
      },
      {
        selector: '#academic-details form button[type="submit"]',
        label: { en: "Confirm academic details", zh: "确认学业信息" },
      },
    ],
  },

  "school-departure-step-1": {
    route: "/my-account#academic-details",
    cropSelector: "dialog[open]",
    readySelector: "#academic-details button.btn-danger:not([disabled])",
    preCapture: [
      {
        kind: "click",
        selector: 'button[role="tab"][id$="-profile"]',
        ifNotSelected: true,
      },
      {
        kind: "click",
        selector: "#academic-details button.btn-danger",
        waitFor: "dialog[open] select",
      },
    ],
    callouts: [
      {
        selector: "dialog[open] select",
        label: { en: "Departure type", zh: "变更类型" },
      },
      {
        selector: "dialog[open] textarea",
        label: { en: "Reason for review", zh: "审核原因" },
      },
    ],
  },

  "account-security-step-1": {
    route: "/my-account#account-password",
    cropSelector: "#account-password",
    readySelector: "#account-password button.btn-primary",
    preCapture: [
      {
        kind: "click",
        selector: 'button[role="tab"][id$="-security"]',
        ifNotSelected: true,
        waitFor: "#account-password",
      },
      { kind: "scrollIntoView", selector: "#account-password", block: "start" },
    ],
    callouts: [
      {
        selector: '#account-password input[autocomplete="current-password"]',
        label: { en: "Current password", zh: "当前密码" },
      },
      {
        selector: "#account-password button.btn-primary",
        label: { en: "Send code / Change password", zh: "发送验证码 / 修改密码" },
      },
    ],
  },

  "account-security-step-2": {
    route: "/my-account#account-twofactor",
    cropSelector: "#account-twofactor",
    readySelector: '#account-twofactor span[class*="badge-"]',
    preCapture: [
      {
        kind: "click",
        selector: 'button[role="tab"][id$="-security"]',
        ifNotSelected: true,
        waitFor: "#account-twofactor",
      },
      { kind: "scrollIntoView", selector: "#account-twofactor", block: "start" },
    ],
    callouts: [
      {
        selector: '#account-twofactor span[class*="badge-"]',
        label: { en: "Two-factor status", zh: "双重验证状态" },
      },
      {
        selector:
          '#account-twofactor form button[type="submit"]',
        label: { en: "Two-factor confirmation", zh: "双重验证确认" },
      },
    ],
  },

  "account-emails-step-1": {
    route: "/my-account#associated-emails",
    cropSelector: "#associated-emails",
    readySelector: "#associated-emails ul li",
    preCapture: [
      {
        kind: "click",
        selector: 'button[role="tab"][id$="-security"]',
        ifNotSelected: true,
        waitFor: "#associated-emails",
      },
      { kind: "scrollIntoView", selector: "#associated-emails", block: "start" },
    ],
    callouts: [
      {
        selector: "#associated-emails ul li:first-child",
        label: { en: "Associated emails & status", zh: "关联邮箱与验证状态" },
      },
      {
        selector: '#associated-emails form input[type="email"]',
        label: { en: "Add secondary email", zh: "添加备用邮箱" },
      },
    ],
  },

  "notification-preferences-step-1": {
    route: "/my-account#notification-preferences",
    cropSelector: null,
    readySelector:
      '#notification-preferences select[aria-labelledby="email-language-label"]',
    preCapture: [
      {
        kind: "click",
        selector: 'button[role="tab"][id$="-notifications"]',
        ifNotSelected: true,
        waitFor:
          '#notification-preferences select[aria-labelledby="email-language-label"]',
      },
      {
        kind: "scrollIntoView",
        selector: "#notification-preferences",
        block: "start",
      },
    ],
    callouts: [
      {
        selector:
          '#notification-preferences select[aria-labelledby="email-language-label"]',
        label: { en: "Email language", zh: "邮件语言" },
      },
      {
        selector: "#notification-preferences form fieldset section:first-of-type",
        label: { en: "Notification categories", zh: "通知分类设置" },
      },
    ],
  },

  "read-accept-policy-step-1": {
    route: "/student?view=dashboard",
    accountKey: "tutor",
    cropSelector: "dialog[open]",
    readySelector: 'dialog[open] [role="region"]',
    callouts: [
      {
        selector: 'dialog[open] [role="region"]',
        label: { en: "Policy document scroll area", zh: "政策正文滚动区" },
      },
      {
        selector: 'dialog[open] input[type="checkbox"]',
        label: { en: "Agreement checkbox", zh: "同意复选框" },
      },
    ],
  },

  "send-private-messages-step-1": {
    route: "/messages",
    cropSelector: "main form",
    readySelector: 'main form input[aria-describedby="allowed-contacts"]',
    preCapture: [
      { kind: "scrollIntoView", selector: "main form", block: "start" },
    ],
    callouts: [
      {
        selector: 'main form input[aria-describedby="allowed-contacts"]',
        label: { en: "Search recipients", zh: "搜索收件人" },
      },
      {
        selector: "main form textarea",
        label: { en: "Message composer", zh: "消息编辑框" },
      },
    ],
  },

  "find-own-history-step-1": {
    route: "/history",
    cropSelector: "main",
    readySelector:
      'section[aria-labelledby="tutor-history-title"] button[aria-haspopup="dialog"]',
    callouts: [
      {
        selector: 'section[aria-labelledby="tutor-history-title"]',
        label: { en: "Tutoring history", zh: "辅导历史记录" },
      },
      {
        selector:
          'section[aria-labelledby="tutor-history-title"] button[aria-haspopup="dialog"]',
        label: { en: "View History", zh: "查看历史记录" },
      },
    ],
  },

  "session-calendar-step-1": {
    route: "/student?view=schedule",
    accountKey: "student",
    cropSelector: "dialog[open]",
    readySelector: "#sessions > div:first-child button",
    preCapture: [
      {
        kind: "click",
        selector: "#sessions > div:first-child button",
        waitFor: "dialog[open] p.text-amber-900",
      },
    ],
    callouts: [
      {
        selector: "dialog[open] p.text-amber-900",
        label: { en: "Private link warning", zh: "私人订阅链接提醒" },
      },
      {
        selector: "dialog[open] .flex.flex-wrap.gap-2 button:first-of-type",
        label: { en: "Create or rotate feed", zh: "创建或重置订阅" },
      },
    ],
  },

  // =========================================================================
  // STUDENT / TUTEE GUIDES
  // =========================================================================
  "tutee-workspace-step-1": {
    route: "/student?view=dashboard",
    accountKey: "student",
    cropSelector: "main",
    readySelector: 'main a[href="/student?view=schedule"]',
    callouts: [
      {
        selector: 'main a[href="/tutee"].btn-primary',
        label: { en: "Request a Tutor", zh: "申请辅导" },
      },
      {
        selector: 'main nav a[href="/student?view=schedule"]',
        label: { en: "My Tutors & Schedule", zh: "我的辅导伙伴与日程" },
      },
    ],
  },

  "tutee-workspace-step-2": {
    route: "/student?view=schedule",
    accountKey: "student",
    cropSelector: "main",
    readySelector: '#sessions article[id^="session-"]',
    preCapture: [
      {
        kind: "scrollIntoView",
        selector: "main > div:nth-of-type(2) > div > section > div.card",
        block: "end",
      },
    ],
    callouts: [
      {
        selector: "main > div:nth-of-type(2) > div > section > div.card",
        label: { en: "Weekly schedule & room", zh: "每周时间与教室" },
      },
      {
        selector: '#sessions article[id^="session-"]:last-of-type',
        label: { en: "Dated session card", zh: "具体日期课程" },
      },
    ],
  },

  "manage-tutee-request-step-1": {
    route: "/student?view=requests",
    accountKey: "student",
    cropSelector: "#current-request article > div.card",
    readySelector: "#current-request article > div.card",
    preCapture: [
      {
        kind: "scrollIntoView",
        selector: "#current-request article > div.card",
        block: "start",
      },
    ],
    callouts: [
      {
        selector: "#current-request article > div.card button.btn-secondary",
        label: { en: "Edit request", zh: "编辑申请" },
      },
      {
        selector: "#current-request article > div.card ul",
        label: { en: "Tutor assignments", zh: "已分配辅导伙伴" },
      },
    ],
  },

  "withdraw-tutee-step-1": {
    route: "/student?view=requests",
    accountKey: "student",
    cropSelector: '#current-request section[data-tone="warning"]',
    readySelector: '#current-request section[data-tone="warning"] button.btn-danger',
    preCapture: [
      {
        kind: "scrollIntoView",
        selector: '#current-request section[data-tone="warning"]',
        block: "start",
      },
    ],
    callouts: [
      {
        selector: '#current-request section[data-tone="warning"] button.btn-danger',
        label: { en: "Request withdrawal", zh: "申请退出本学期" },
      },
    ],
  },

  "appeal-invalid-request-step-1": {
    route: "/student?view=requests",
    accountKey: "studentWithdrawn",
    cropSelector: "main",
    readySelector: "#request-history .card",
    preCapture: [
      {
        kind: "scrollIntoView",
        selector: "#current-request",
        block: "start",
      },
    ],
    callouts: [
      {
        selector: "#current-request",
        label: { en: "Current request & notices", zh: "当前申请与复核通知" },
      },
      {
        selector: "#request-history",
        label: { en: "Closed request history", zh: "已关闭申请记录" },
      },
    ],
  },

  "tutee-feedback-appeals-step-1": {
    route: "/student?view=attendance",
    accountKey: "student",
    cropSelector: "main section.card",
    readySelector: "main section.card details > summary",
    callouts: [
      {
        selector: "main section.card > p.muted",
        label: { en: "Feedback visibility", zh: "反馈可见范围" },
      },
      {
        selector: "main section.card details > summary",
        label: { en: "Expand Session Feedback", zh: "展开课程反馈" },
      },
    ],
  },

  "tutee-feedback-appeals-step-2": {
    route: "/student?view=attendance",
    accountKey: "student",
    cropSelector: "main section.card > div:has(details[open])",
    readySelector: "main section.card details > summary",
    preCapture: [
      {
        kind: "click",
        selector: "main section.card details > summary",
        waitFor: 'main section.card details[open] input[name="rating"]',
      },
      {
        kind: "scrollIntoView",
        selector: "main section.card > div:has(details[open])",
        block: "start",
      },
    ],
    callouts: [
      {
        selector: 'details[open] input[name="rating"]',
        label: { en: "Rating (1–5)", zh: "课程评分（1–5）" },
      },
      {
        selector: "details[open] button.btn-primary",
        label: { en: "Save feedback", zh: "保存反馈" },
      },
    ],
  },

  "tutee-feedback-appeals-step-3": {
    route: "/student?view=support",
    accountKey: "studentFrank",
    cropSelector: "main .space-y-6 > section.card:first-of-type",
    readySelector: "main .space-y-6 > section.card:first-of-type > div",
    preCapture: [
      {
        kind: "scrollIntoView",
        selector: "main .space-y-6 > section.card:first-of-type",
        block: "start",
      },
    ],
    callouts: [
      {
        selector: "main .space-y-6 > section.card:first-of-type > div:first-of-type",
        label: { en: "Issued card & appeal status", zh: "纪律牌与申诉状态" },
      },
      {
        selector: "main .space-y-6 > section.card:first-of-type button",
        label: { en: "Submit card appeal", zh: "提交记过牌申诉" },
      },
    ],
  },

  "continue-quarter-pairings-step-1": {
    route: "/student?view=requests",
    accountKey: "student",
    cropSelector: null,
    readySelector: "main p.badge-slate",
    preCapture: [
      {
        kind: "scrollIntoView",
        selector: "main h1",
        block: "start",
        optional: true,
      },
    ],
    callouts: [
      {
        selector: "main p.badge-slate",
        label: { en: "Current intake period", zh: "当前学期阶段" },
      },
      {
        selector: 'main nav a[href="/student?view=requests"]',
        label: { en: "Requests (continuation appears here)", zh: "申请页（开放续约时在此显示）" },
      },
    ],
  },

  "respond-session-plan-step-1": {
    route: "/student?view=schedule",
    accountKey: "student",
    cropSelector: '#sessions article[id^="session-"]:first-of-type',
    readySelector: '#sessions article[id^="session-"]',
    preCapture: [
      {
        kind: "scrollIntoView",
        selector: '#sessions article[id^="session-"]:first-of-type',
        block: "start",
      },
    ],
    callouts: [
      {
        selector:
          '#sessions article[id^="session-"]:first-of-type .border-t button:nth-of-type(1)',
        label: { en: "Message to coordinate", zh: "发消息联系" },
      },
      {
        selector:
          '#sessions article[id^="session-"]:first-of-type .border-t button:nth-of-type(2)',
        label: { en: "Suggest time change", zh: "建议调整时间" },
      },
    ],
  },

  // =========================================================================
  // TUTOR GUIDES
  // =========================================================================
  "start-tutoring-step-1": {
    route: "/dashboard",
    accountKey: "tutorEvan",
    cropSelector: "main",
    readySelector:
      '#tutor-activation, section[aria-labelledby="tutor-tasks-heading"]',
    callouts: [
      {
        selector: "#tutor-activation",
        label: { en: "Confirm participation", zh: "确认本学期参与" },
      },
      {
        selector: 'main [role="tablist"]',
        label: { en: "Workspace tabs", zh: "工作区标签页" },
      },
    ],
  },

  "tutor-availability-step-1": {
    route: "/dashboard#tutor-preferences",
    accountKey: "tutor",
    cropSelector: "dialog[open]",
    readySelector: "#tutor-preferences > section:nth-of-type(2) > button",
    preCapture: [
      {
        kind: "click",
        selector: "#tutor-preferences > section:nth-of-type(2) > button",
        waitFor: "dialog[open] button.choice-control",
      },
    ],
    callouts: [
      {
        selector: 'dialog[open] [role="group"]:first-of-type',
        label: { en: "Weekday time slots", zh: "工作日可用时段" },
      },
      {
        selector: "dialog[open] button.btn-primary",
        label: { en: "Save Availability", zh: "保存可用时间" },
      },
    ],
  },

  "tutor-subject-qualifications-step-1": {
    route: "/dashboard#tutor-preferences",
    accountKey: "tutor",
    cropSelector: "dialog[open]",
    readySelector: "#tutor-preferences > section:first-of-type > button",
    preCapture: [
      {
        kind: "click",
        selector: "#tutor-preferences > section:first-of-type > button",
        waitFor: 'dialog[open] article [role="group"] button[aria-pressed]',
      },
    ],
    callouts: [
      {
        selector: 'dialog[open] article:first-of-type [role="group"]',
        label: { en: "Willing / Unwilling toggle", zh: "愿意/暂不辅导切换" },
      },
      {
        selector: "dialog[open] input.input",
        label: { en: "Filter approved subjects", zh: "筛选已认证科目" },
      },
    ],
  },

  "tutor-pairing-time-step-1": {
    route: "/dashboard#tutor-pairings",
    accountKey: "tutor",
    cropSelector: "#tutor-pairings",
    readySelector: "#tutor-pairings select",
    preCapture: [
      { kind: "scrollIntoView", selector: "#tutor-pairings", block: "start" },
    ],
    callouts: [
      {
        selector: "#tutor-pairings select",
        label: { en: "Default weekly time slot", zh: "选择每周固定时段" },
      },
      {
        selector: "#tutor-pairings ul[aria-label] li:first-child button",
        label: { en: "Tutee Details", zh: "查看学生详情" },
      },
    ],
  },

  "combine-split-pairings-step-1": {
    route: "/dashboard#tutor-pairings",
    accountKey: "tutor",
    cropSelector: "#tutor-pairings",
    readySelector: "#tutor-pairings > ul > li",
    preCapture: [
      { kind: "scrollIntoView", selector: "#tutor-pairings", block: "start" },
    ],
    callouts: [
      {
        selector: "#tutor-pairings > ul > li:first-child .badge-slate",
        label: { en: "Combined pairing group", zh: "合并后的辅导小组" },
      },
      {
        selector:
          "#tutor-pairings > ul > li:first-child > div > div:first-child button",
        label: { en: "Split group", zh: "拆分小组" },
      },
    ],
  },

  "combine-split-pairings-step-2": {
    route: "/dashboard#tutor-pairings",
    accountKey: "tutorBob",
    cropSelector: "dialog[open]",
    readySelector: "#tutor-pairings > div.mb-3 button",
    preCapture: [
      {
        kind: "click",
        selector: "#tutor-pairings > div.mb-3 button",
        waitFor: '#tutor-pairings input[type="checkbox"]',
      },
      {
        kind: "click",
        selector: '#tutor-pairings > ul > li:nth-child(1) input[type="checkbox"]',
      },
      {
        kind: "click",
        selector: '#tutor-pairings > ul > li:nth-child(2) input[type="checkbox"]',
      },
      {
        kind: "click",
        selector: '#tutor-pairings [role="region"] button.btn-primary',
        waitFor: "dialog[open] label:has(select)",
      },
    ],
    callouts: [
      {
        selector: "dialog[open] label:has(select):nth-of-type(1) select",
        label: { en: "Primary member", zh: "主配对成员" },
      },
      {
        selector: "dialog[open] label:has(select):nth-of-type(2) select",
        label: { en: "Shared schedule slot", zh: "共同上课时间" },
      },
    ],
  },

  "record-attendance-step-1": {
    route: "/dashboard#sessions",
    accountKey: "tutor",
    cropSelector: '#sessions article[id^="session-"]:has(button.btn-primary)',
    readySelector: '#sessions article[id^="session-"] button.btn-primary',
    preCapture: [
      {
        kind: "scrollIntoView",
        selector: '#sessions article[id^="session-"]:has(button.btn-primary)',
        block: "center",
      },
    ],
    callouts: [
      {
        selector: '#sessions article[id^="session-"] button.btn-primary',
        label: { en: "Record attendance", zh: "填写考勤" },
      },
    ],
  },

  "record-attendance-step-2": {
    route: "/dashboard#sessions",
    accountKey: "tutor",
    cropSelector: "dialog[open]",
    readySelector: '#sessions article[id^="session-"] button.btn-primary',
    preCapture: [
      {
        kind: "click",
        selector: '#sessions article[id^="session-"] button.btn-primary',
        waitFor: "dialog[open] #attendance-start",
      },
    ],
    callouts: [
      {
        selector: "dialog[open] #attendance-start",
        label: { en: "Session time & duration", zh: "上课时间与时长" },
      },
      {
        selector: "dialog[open] #attendance-room-used",
        label: { en: "Room / Online", zh: "教室或线上" },
      },
    ],
  },

  "plan-dated-session-step-1": {
    route: "/dashboard#sessions",
    accountKey: "tutor",
    cropSelector:
      '#sessions article[id^="session-"]:has(.border-t button.btn-secondary:nth-of-type(2):not([disabled]))',
    readySelector:
      '#sessions article[id^="session-"] .border-t button.btn-secondary:nth-of-type(2):not([disabled])',
    preCapture: [
      {
        kind: "scrollIntoView",
        selector:
          '#sessions article[id^="session-"]:has(.border-t button.btn-secondary:nth-of-type(2):not([disabled]))',
        block: "center",
      },
    ],
    callouts: [
      {
        selector:
          '#sessions article[id^="session-"]:has(.border-t button.btn-secondary:nth-of-type(2):not([disabled])) .border-t button.btn-secondary:nth-of-type(1)',
        label: { en: "Message to coordinate", zh: "发消息联系" },
      },
      {
        selector:
          '#sessions article[id^="session-"]:has(.border-t button.btn-secondary:nth-of-type(2):not([disabled])) .border-t button.btn-secondary:nth-of-type(2)',
        label: { en: "Reschedule Session", zh: "调整单次课时间" },
      },
    ],
  },

  "plan-dated-session-step-2": {
    route: "/dashboard#sessions",
    accountKey: "tutor",
    cropSelector: "dialog[open]",
    readySelector:
      '#sessions article[id^="session-"] .border-t button.btn-secondary:nth-of-type(2):not([disabled])',
    preCapture: [
      {
        kind: "click",
        selector:
          '#sessions article[id^="session-"] .border-t button.btn-secondary:nth-of-type(2):not([disabled])',
        waitFor: 'dialog[open] input[type="date"]',
      },
    ],
    callouts: [
      {
        selector: "dialog[open] form fieldset:first-of-type",
        label: { en: "Included tutees", zh: "包含的学生范围" },
      },
      {
        selector: "dialog[open] form > label > select",
        label: { en: "In person or Online", zh: "线下自动分配教室或线上" },
      },
    ],
  },

  "cancel-extra-session-step-1": {
    route: "/dashboard#sessions",
    accountKey: "tutor",
    cropSelector: "#attendance",
    readySelector: "#sessions button.choice-control:nth-of-type(3)",
    preCapture: [
      {
        kind: "click",
        selector: "#sessions button.choice-control:nth-of-type(3)",
        waitFor: '#sessions button.choice-control:nth-of-type(3)[aria-pressed="true"]',
      },
      { kind: "scrollIntoView", selector: "#attendance", block: "start" },
    ],
    callouts: [
      {
        selector: "#sessions button.choice-control:nth-of-type(3)",
        label: { en: "Show All sessions", zh: "切换查看全部课程" },
      },
      {
        selector: "#attendance > div.mb-6 > div > button:nth-of-type(1)",
        label: { en: "Add Extra Session", zh: "安排加课" },
      },
    ],
  },

  "tutor-interviews-step-1": {
    route: "/dashboard#sessions",
    accountKey: "tutor",
    cropSelector: '#sessions article[id^="interview-"]',
    readySelector: '#sessions article[id^="interview-"]',
    preCapture: [
      {
        kind: "scrollIntoView",
        selector: '#sessions article[id^="interview-"]',
        block: "center",
      },
    ],
    callouts: [
      {
        selector: '#sessions article[id^="interview-"] .border-t button',
        label: { en: "Open Interview", zh: "打开面试详情" },
      },
    ],
  },

  "tutor-meetings-step-1": {
    route: "/dashboard#sessions",
    accountKey: "tutor",
    cropSelector: '#sessions article[id^="meeting-"]',
    readySelector: '#sessions article[id^="meeting-"]',
    preCapture: [
      {
        kind: "scrollIntoView",
        selector: '#sessions article[id^="meeting-"]',
        block: "center",
      },
    ],
    callouts: [
      {
        selector: '#sessions article[id^="meeting-"] .border-t button',
        label: { en: "Open Meeting", zh: "打开例会详情与请假" },
      },
    ],
  },

  "tutor-membership-hours-step-1": {
    route: "/my-account#tutor-membership",
    accountKey: "tutor",
    cropSelector: "#tutor-membership",
    readySelector: "#tutor-membership #tutor-opt-out-reason, #tutor-membership button",
    preCapture: [
      {
        kind: "click",
        selector: 'button[role="tab"][id$="-access"]',
        ifNotSelected: true,
        optional: true,
      },
      { kind: "scrollIntoView", selector: "#tutor-membership", block: "start" },
    ],
    callouts: [
      {
        selector: "#tutor-opt-out-reason",
        label: { en: "Optional reason", zh: "可选退出原因" },
      },
      {
        selector: "#tutor-membership button.btn-danger",
        label: { en: "Request Opt-Out", zh: "申请退出辅导伙伴身份" },
      },
    ],
  },

  "tutor-membership-hours-step-4": {
    route: "/dashboard#tutor-history",
    accountKey: "tutor",
    cropSelector: "main",
    readySelector: '#tutor-history table button[aria-haspopup="dialog"]',
    callouts: [
      {
        selector: "main > div > div > div:first-child section[aria-label]",
        label: { en: "Period, earned, extras & deductions", zh: "统计周期、已获/额外与扣除时数" },
      },
      {
        selector: '#tutor-history table button[aria-haspopup="dialog"]',
        label: { en: "View History details", zh: "查看历史明细" },
      },
    ],
  },

  "tutor-program-information-step-1": {
    route: "/dashboard",
    accountKey: "tutor",
    cropSelector: 'main [role="tabpanel"] > div > div:first-child > section',
    readySelector: 'main [role="tabpanel"] > div > div:first-child > section',
    preCapture: [
      {
        kind: "scrollIntoView",
        selector: 'main [role="tabpanel"] > div > div:first-child > section',
        block: "start",
      },
    ],
    callouts: [
      {
        selector:
          'main [role="tabpanel"] > div > div:first-child > section > div:first-of-type',
        label: { en: "Pinned announcement", zh: "置顶公告" },
      },
      {
        selector: 'main [role="tabpanel"] > div > div:first-child > section button',
        label: { en: "Dismiss ordinary post", zh: "隐藏普通公告" },
      },
    ],
  },

  "tutor-program-information-step-2": {
    route: "/dashboard#room-schedule",
    accountKey: "tutor",
    cropSelector: "#room-schedule",
    readySelector: "#room-schedule details > summary",
    preCapture: [
      {
        kind: "click",
        selector: "#room-schedule details > summary",
        waitFor:
          '#room-schedule details[open] table, #room-schedule details[open] [role="tablist"]',
      },
      { kind: "scrollIntoView", selector: "#room-schedule", block: "start" },
    ],
    callouts: [
      {
        selector: "#room-schedule details > summary",
        label: { en: "Expand / collapse Room Schedule", zh: "展开/收起教室排表" },
      },
    ],
  },

  // =========================================================================
  // CREW, OBSERVER, TRANSLATOR GUIDES
  // =========================================================================
  "record-patrol-step-1": {
    route: "/patrol",
    accountKey: "crew",
    cropSelector: "main div.grid > section",
    readySelector: 'main ol > li:first-child [role="group"] button',
    preCapture: [
      {
        kind: "click",
        selector: 'main ol > li:first-child [role="group"] button:nth-of-type(3)',
      },
      {
        kind: "scrollIntoView",
        selector: "main div.grid > section",
        block: "start",
      },
    ],
    callouts: [
      {
        selector: "main ol > li:first-child",
        label: { en: "Ordered room stop", zh: "按巡查顺序排列的教室" },
      },
      {
        selector: 'main ol > li:first-child [role="group"]',
        label: { en: "Headcount (0 / 1 / 2 / 3 / 4+)", zh: "实到人数选择（0–4+）" },
      },
    ],
  },

  "crew-membership-step-1": {
    route: "/patrol",
    accountKey: "crew",
    cropSelector: "main div.grid > div",
    readySelector: "main div.grid > div > section:last-of-type button",
    preCapture: [
      {
        kind: "scrollIntoView",
        selector: "main div.grid > div > section:last-of-type",
        block: "center",
      },
    ],
    callouts: [
      {
        selector: "main div.grid > div > section:last-of-type button",
        label: { en: "Crew membership opt-out", zh: "退出巡查组申请" },
      },
    ],
  },

  "observe-program-step-1": {
    route: "/admin",
    accountKey: "observer",
    cropSelector: null,
    readySelector: "#admin-content[data-readonly]",
    callouts: [
      {
        selector: ".admin-workspace aside nav, .admin-workspace > nav",
        label: { en: "Read-only navigation", zh: "只读功能导航" },
      },
      {
        selector: "#admin-content[data-readonly] > div:first-child",
        label: { en: "Read-only observer banner", zh: "只读观察员提示" },
      },
    ],
  },

  "translate-interface-website-step-1": {
    route: "/localization",
    accountKey: "translator",
    cropSelector: "main",
    readySelector: 'main [role="tabpanel"] select',
    callouts: [
      {
        selector: 'main [role="tablist"]',
        label: { en: "Interface, Website & Draft Review", zh: "界面文本、网站文本与草稿审核" },
      },
      {
        selector: 'main [role="tabpanel"] select',
        label: { en: "Target language", zh: "选择目标语言" },
      },
    ],
  },

  // =========================================================================
  // STAFF / ADMIN DAILY OPERATIONS GUIDES
  // =========================================================================
  "manage-daily-work-step-1": {
    route: "/admin",
    cropSelector: null,
    readySelector: 'section[aria-labelledby="dashboard-needs-attention-title"]',
    callouts: [
      {
        selector: ".admin-workspace aside nav",
        label: { en: "Grouped navigation", zh: "分组导航" },
      },
      {
        selector: 'section[aria-labelledby="dashboard-needs-attention-title"]',
        label: { en: "Needs Attention overview", zh: "待处理概览" },
      },
    ],
  },

  "match-tutoring-requests-step-1": {
    route: "/admin/requests",
    cropSelector: "main",
    readySelector: '[role="tabpanel"] article[id^="request-survey-"]',
    preCapture: [
      { kind: "click", selector: '[role="tablist"] [role="tab"]:nth-of-type(1)' },
      {
        kind: "click",
        selector:
          '[role="tabpanel"] article[id^="request-survey-"] header button[aria-expanded="false"]',
        optional: true,
      },
      { kind: "waitFor", selector: '[role="tabpanel"] [role="group"] select' },
    ],
    callouts: [
      {
        selector: '[role="tablist"] [role="tab"]:nth-of-type(1)',
        label: { en: "Needs matching tab", zh: "待匹配标签页" },
      },
      {
        selector: '[role="tabpanel"] [role="group"] select',
        label: { en: "Select tutor", zh: "选择辅导伙伴" },
      },
    ],
  },

  "review-signup-validity-step-1": {
    route: "/admin/requests",
    cropSelector: "main",
    readySelector:
      '[role="tabpanel"] article[id^="request-survey-"] header > div:last-child > button:first-child',
    preCapture: [
      { kind: "click", selector: '[role="tablist"] [role="tab"]:nth-of-type(1)' },
      {
        kind: "waitFor",
        selector: '[role="tabpanel"] article[id^="request-survey-"]',
      },
    ],
    callouts: [
      {
        selector: '[role="tabpanel"] > div > section:first-child',
        label: { en: "Request validity filter", zh: "报名有效性筛选" },
      },
      {
        selector:
          '[role="tabpanel"] article[id^="request-survey-"] header > div:last-child > button:first-child',
        label: { en: "Flag or review invalid", zh: "标记或审核无效" },
      },
    ],
  },

  "revise-student-signup-step-1": {
    route: "/admin/requests",
    cropSelector: '[role="tabpanel"] article[id^="request-survey-"]',
    readySelector: '[role="tablist"] [role="tab"]:nth-of-type(2)',
    preCapture: [
      { kind: "click", selector: '[role="tablist"] [role="tab"]:nth-of-type(2)' },
      {
        kind: "waitFor",
        selector: '[role="tabpanel"] article[id^="request-survey-"]',
      },
      {
        kind: "click",
        selector:
          '[role="tabpanel"] article[id^="request-survey-"] header button[aria-expanded="false"]',
        optional: true,
      },
      {
        kind: "waitFor",
        selector:
          '[role="tabpanel"] article[id^="request-survey-"] [role="group"] button.btn-secondary',
        optional: true,
      },
      {
        kind: "scrollIntoView",
        selector: '[role="tabpanel"] article[id^="request-survey-"]',
        block: "start",
      },
    ],
    callouts: [
      {
        selector:
          '[role="tabpanel"] article[id^="request-survey-"] [role="group"] button.btn-secondary',
        label: { en: "Release assignment", zh: "解除分配" },
      },
      {
        selector:
          '[role="tabpanel"] article[id^="request-survey-"] header > div:last-child button[aria-haspopup="dialog"]',
        label: { en: "Edit signup answers", zh: "编辑报名信息" },
      },
    ],
  },

  "review-tutor-applications-step-1": {
    route: "/admin/applications",
    cropSelector: "main",
    readySelector: 'main div[id^="application-"]',
    preCapture: [
      {
        kind: "select",
        selector: 'main select:has(option[value="INTERVIEW"])',
        value: "INTERVIEW",
        optional: true,
      },
    ],
    callouts: [
      {
        selector: 'main div.card:has(input[type="search"])',
        label: { en: "Search & status filters", zh: "搜索与状态筛选" },
      },
      {
        selector: 'main div[id^="application-"]',
        label: { en: "Application cards & votes", zh: "申请卡片与投票进度" },
      },
    ],
  },

  "manage-interview-panels-step-1": {
    route: "/admin/applications",
    cropSelector: "main",
    readySelector: 'main div[id^="application-"] button[aria-expanded="false"]',
    preCapture: [
      {
        kind: "click",
        selector: 'main div[id^="application-"] button[aria-expanded="false"]',
        waitFor: 'div[id^="application-panel-"] input[type="radio"][name^="head-"]',
      },
      {
        kind: "scrollIntoView",
        selector: 'div[id^="application-panel-"] > div:has(input[name^="head-"])',
        block: "center",
      },
    ],
    callouts: [
      {
        selector: 'div[id^="application-panel-"] > div:has(input[name^="head-"])',
        label: { en: "Panel assignment & chair", zh: "面试组成员与组长" },
      },
    ],
  },

  "decide-additional-qualification-applications-step-1": {
    route: "/admin/applications",
    cropSelector: "main",
    readySelector: 'main select:has(option[value="ADDITIONAL_SUBJECT"])',
    preCapture: [
      {
        kind: "select",
        selector: 'main select:has(option[value="ADDITIONAL_SUBJECT"])',
        value: "ADDITIONAL_SUBJECT",
      },
      {
        kind: "waitFor",
        selector: 'main div[id^="application-"]',
        optional: true,
      },
      {
        kind: "scrollIntoView",
        selector: 'main div.card:has(input[type="search"])',
        block: "start",
      },
    ],
    callouts: [
      {
        selector: 'main select:has(option[value="ADDITIONAL_SUBJECT"])',
        label: { en: "Filter additional requests", zh: "筛选增补学科申请" },
      },
      {
        selector: 'main div[id^="application-"]',
        label: { en: "Expand request to review", zh: "展开申请进行审核" },
      },
    ],
  },

  "inspect-subject-availability-step-1": {
    route: "/admin/subject-availability",
    cropSelector: "main",
    readySelector:
      'main > div > div > section.card button[aria-expanded="false"]',
    preCapture: [
      {
        kind: "click",
        selector:
          'main > div > div > section.card button[aria-expanded="false"]',
        waitFor: 'div[id^="subject-availability-"] article',
      },
    ],
    callouts: [
      {
        selector: 'div[id^="subject-availability-"] [role="group"]',
        label: { en: "Qualified / Pending / Willing", zh: "已认证 / 待审核 / 授课意愿" },
      },
      {
        selector: 'div[id^="subject-availability-"] article > div:nth-child(2)',
        label: { en: "Qualification & willingness badges", zh: "资格与授课意愿状态" },
      },
    ],
  },

  "decide-subject-qualifications-step-1": {
    route: "/admin/subject-availability",
    cropSelector: "dialog[open]",
    readySelector:
      'main > div > div > section.card button[aria-expanded="false"]',
    preCapture: [
      {
        kind: "click",
        selector:
          'main > div > div > section.card button[aria-expanded="false"]',
        waitFor:
          'div[id^="subject-availability-"] article button[aria-haspopup="dialog"]',
      },
      {
        kind: "click",
        selector:
          'div[id^="subject-availability-"] article button[aria-haspopup="dialog"]',
        waitFor: "dialog[open] div.space-y-4 > div.space-y-2 button",
      },
    ],
    callouts: [
      {
        selector: "dialog[open] div.space-y-4 > div.space-y-2:first-of-type button",
        label: { en: "Approve / remove qualification", zh: "批准 / 移除学科资格" },
      },
      {
        selector: "dialog[open] div.space-y-4 > div.space-y-2:nth-of-type(2) select",
        label: { en: "Independent teaching willingness", zh: "独立授课意愿设置" },
      },
    ],
  },

  "manage-tutor-roster-step-1": {
    route: "/admin/tutors",
    cropSelector: "main",
    readySelector: "main table tbody tr td.table-actions",
    callouts: [
      {
        selector: 'main section:has(input[type="search"])',
        label: { en: "Search & past tutors filter", zh: "搜索与历史辅导伙伴筛选" },
      },
      {
        selector: "main table tbody tr:first-child td.table-actions",
        label: { en: "View details & Edit profile", zh: "查看详情与编辑资料" },
      },
    ],
  },

  "manage-tutee-roster-step-1": {
    route: "/admin/tutees",
    cropSelector: "main",
    readySelector:
      'main [role="tabpanel"] table tbody tr td.table-actions button[aria-haspopup="dialog"]',
    callouts: [
      {
        selector: 'main [role="tabpanel"] [role="group"]',
        label: { en: "Current / History / All Records", zh: "当前 / 历史 / 全部记录" },
      },
      {
        selector:
          'main [role="tabpanel"] table tbody tr:first-child td.table-actions button[aria-haspopup="dialog"]',
        label: { en: "View details", zh: "查看详情" },
      },
    ],
  },

  "edit-pairings-step-1": {
    route: "/admin/pairings",
    cropSelector: "main > div > div.card:has(table)",
    readySelector: "main > div > div.card:has(table) tbody tr td.table-actions",
    preCapture: [
      {
        kind: "scrollIntoView",
        selector: "main > div > div.card:has(table)",
        block: "start",
      },
    ],
    callouts: [
      {
        selector:
          'main > div > div.card:has(table) tbody tr:first-child td.table-actions button[aria-haspopup="dialog"]',
        label: { en: "View details", zh: "查看详情" },
      },
      {
        selector:
          "main > div > div.card:has(table) tbody tr:first-child td.table-actions button.table-action-link:nth-of-type(2)",
        label: { en: "Edit pairing", zh: "编辑配对" },
      },
    ],
  },

  "allocate-planned-rooms-step-1": {
    route: "/admin/pairings",
    cropSelector: "main",
    readySelector:
      "main > div > section:nth-of-type(1) table",
    preCapture: [
      {
        kind: "waitFor",
        selector:
          "main > div > section:nth-of-type(2) button.choice-control:nth-of-type(3)",
      },
      {
        kind: "scrollIntoView",
        selector: "main > div > section:nth-of-type(2)",
        block: "center",
      },
    ],
    callouts: [
      {
        selector:
          "main > div > section:nth-of-type(2) button.choice-control:nth-of-type(3)",
        label: { en: "Needs room filter", zh: "待分配教室筛选" },
      },
      {
        selector:
          "main > div > section:nth-of-type(2) > div:nth-child(2) > div:last-child > button:first-child",
        label: { en: "Auto assign unassigned", zh: "自动分配未排教室" },
      },
    ],
  },

  "maintain-time-slots-step-1": {
    route: "/admin/time-slots",
    cropSelector: "main",
    readySelector: "main table tbody tr td.table-actions",
    callouts: [
      {
        selector: "main table tbody tr:first-child td:nth-child(4)",
        label: { en: "Active state", zh: "启用状态" },
      },
      {
        selector: "main table tbody tr:first-child td.table-actions",
        label: { en: "Edit & Delete slot", zh: "编辑与删除时段" },
      },
    ],
  },

  "maintain-rooms-step-1": {
    route: "/admin/rooms",
    cropSelector: 'main article.card:has(button[aria-expanded="true"])',
    readySelector: 'main article.card button[aria-expanded="false"]',
    preCapture: [
      {
        kind: "click",
        selector: 'main article.card button[aria-expanded="false"]',
        waitFor: 'main article.card button[aria-expanded="true"]',
      },
      {
        kind: "scrollIntoView",
        selector: 'main article.card:has(button[aria-expanded="true"])',
        block: "start",
      },
    ],
    callouts: [
      {
        selector:
          'main article.card:has(button[aria-expanded="true"]) > div:nth-child(2) > section:first-of-type',
        label: { en: "Available room time slots", zh: "教室可用时段设置" },
      },
      {
        selector:
          'main article.card:has(button[aria-expanded="true"]) > div:nth-child(2) > div:has(h3)',
        label: { en: "Unavailable periods", zh: "不可用时段列表" },
      },
    ],
  },

  "maintain-subject-catalogue-step-1": {
    route: "/admin/subjects",
    cropSelector: 'section[aria-labelledby="catalogue-heading"]',
    readySelector: 'section[aria-labelledby="catalogue-heading"] table tbody tr',
    preCapture: [
      {
        kind: "scrollIntoView",
        selector: 'section[aria-labelledby="catalogue-heading"]',
        block: "start",
      },
    ],
    callouts: [
      {
        selector:
          'section[aria-labelledby="catalogue-heading"] input[type="search"]',
        label: { en: "Search courses", zh: "搜索课程" },
      },
      {
        selector:
          'section[aria-labelledby="catalogue-heading"] > div.bg-slate-50 label:has(input[type="checkbox"])',
        label: { en: "Visible-row batch select", zh: "批量选择可见行" },
      },
    ],
  },

  "review-tutor-membership-step-1": {
    route: "/admin/tutor-requests",
    cropSelector: "main",
    readySelector: 'main div[id^="request-"]',
    callouts: [
      {
        selector: 'main div[id^="request-"] > div:first-child',
        label: { en: "Request type, reason & cooldown", zh: "申请类型、原因与冷静期" },
      },
      {
        selector: 'main div[id^="request-"] > div:last-child',
        label: { en: "Approve / Deny controls", zh: "批准 / 拒绝操作" },
      },
    ],
  },

  "review-tutee-withdrawals-step-1": {
    route: "/admin/tutee-requests",
    cropSelector: "main",
    readySelector: "main section.card article",
    callouts: [
      {
        selector: "main section.card:nth-of-type(1) article:first-of-type",
        label: { en: "Student self-withdrawal", zh: "学生自助退出申请" },
      },
      {
        selector: "main section.card:nth-of-type(2)",
        label: { en: "Tutor-relayed withdrawals", zh: "辅导伙伴转达退出申请" },
      },
    ],
  },

  "manage-crew-membership-step-1": {
    route: "/admin/crew-review",
    cropSelector: "main",
    readySelector: 'main div[id^="application-"]',
    callouts: [
      {
        selector: 'main div[id^="application-"] > div:first-child',
        label: { en: "Applicant identity & reason", zh: "申请人信息与理由" },
      },
      {
        selector: 'main div[id^="application-"] button.btn-primary',
        label: { en: "Approve application", zh: "批准申请" },
      },
    ],
  },

  "manage-meetings-step-1": {
    route: "/admin/meetings",
    cropSelector: "main",
    readySelector: "main ul li button[aria-expanded]",
    preCapture: [
      {
        kind: "scrollIntoView",
        selector: "main > div > div.space-y-5 > div:has(> button[aria-expanded])",
        block: "center",
        optional: true,
      },
    ],
    callouts: [
      {
        selector: "main ul li:first-child button[aria-expanded]",
        label: { en: "Open meeting attendance", zh: "展开会议考勤" },
      },
      {
        selector:
          "main > div > div.space-y-5 > div:has(> button[aria-expanded]) > button[aria-expanded]",
        label: { en: "Meeting History", zh: "历史会议记录" },
      },
    ],
  },

  "correct-attendance-step-1": {
    route: "/admin/attendance",
    cropSelector: "main",
    readySelector:
      'main table tbody tr td.table-actions button[aria-haspopup="dialog"]',
    callouts: [
      {
        selector: 'main section:has(input[type="month"])',
        label: { en: "Month & tutor filters", zh: "月份与辅导伙伴筛选" },
      },
      {
        selector: "main table tbody tr:first-child td.table-actions",
        label: { en: "View details & Edit attendance", zh: "查看详情与更正考勤" },
      },
    ],
  },

  "review-patrol-flags-step-1": {
    route: "/admin/session-flags",
    cropSelector: "main",
    readySelector: 'main section.card button[aria-haspopup="dialog"]',
    callouts: [
      {
        selector: "main section.card:first-of-type > div > div:first-child",
        label: { en: "Flagged lesson & warning", zh: "异常课程与巡查差异" },
      },
      {
        selector: "main section.card:first-of-type > div > div:last-child",
        label: { en: "Inspect details & resolve", zh: "查看详情与处理决定" },
      },
    ],
  },

  "review-discipline-and-appeals-step-1": {
    route: "/admin/discipline",
    cropSelector: "main",
    readySelector:
      'main section.card:nth-of-type(1) table tbody tr td.table-actions button[aria-haspopup="dialog"]',
    callouts: [
      {
        selector:
          'main section.card:nth-of-type(1) table tbody tr:first-child td.table-actions button[aria-haspopup="dialog"]',
        label: { en: "Review pending card", zh: "审核待审记过卡" },
      },
      {
        selector:
          'main section.card:nth-of-type(2) table tbody tr:first-child td.table-actions button[aria-haspopup="dialog"]',
        label: { en: "Check tutee standing", zh: "查看学生纪律状态" },
      },
    ],
  },

  "review-student-feedback-step-1": {
    route: "/admin/student-support",
    cropSelector: "main",
    readySelector: 'main [role="tabpanel"] section.card article',
    callouts: [
      {
        selector: 'main [role="tablist"]',
        label: { en: "Feedback & Appeals tabs", zh: "反馈与申诉标签页" },
      },
      {
        selector: 'main [role="tabpanel"] section.card article',
        label: { en: "Student feedback entries", zh: "学生反馈记录" },
      },
    ],
  },

  // =========================================================================
  // STAFF / ADMIN / HEAD DATA, PEOPLE & SETTINGS GUIDES
  // =========================================================================
  "inspect-service-hours-step-1": {
    route: "/admin/service-hours",
    cropSelector: "main",
    readySelector: "main section.card dl",
    callouts: [
      {
        selector: "#summary-month",
        label: { en: "Reporting period", zh: "统计周期" },
      },
      {
        selector: "main div.card select:first-of-type",
        label: { en: "Active / Inactive / All filter", zh: "活跃/非活跃/全部筛选" },
      },
    ],
  },

  "review-first-school-report-step-1": {
    route: "/admin/service-hours",
    cropSelector: "main > div > details[open] details[open]",
    readySelector: "main > div > details > summary",
    preCapture: [
      {
        kind: "click",
        selector: "main > div > details > summary",
        waitFor: "main > div > details[open] details > summary",
      },
      {
        kind: "click",
        selector: "main > div > details[open] details > summary",
        waitFor: "main > div > details[open] details[open] table",
      },
      {
        kind: "scrollIntoView",
        selector: "main > div > details[open] details[open]",
        block: "start",
      },
    ],
    callouts: [
      {
        selector: "main > div > details[open] details[open] > summary",
        label: { en: "Opening balance review", zh: "期初余额核对" },
      },
      {
        selector: "main > div > details[open] details[open] table tbody tr:first-child button[aria-haspopup='dialog']",
        label: { en: "Participant reconciliation details", zh: "参与者对账明细" },
      },
    ],
  },

  "issue-school-report-step-1": {
    route: "/admin/service-hours",
    cropSelector: "main > div > details[open] > div > div > section:nth-of-type(1)",
    readySelector: "main > div > details > summary",
    preCapture: [
      {
        kind: "click",
        selector: "main > div > details > summary",
        waitFor:
          "main > div > details[open] > div > div > section:nth-of-type(1) input[type='month']",
      },
      {
        kind: "click",
        selector:
          "main > div > details[open] > div > div > section:nth-of-type(1) button",
        waitFor:
          "main > div > details[open] > div > div > section:nth-of-type(1) table, main > div > details[open] > div > div > section:nth-of-type(1) button.btn-primary",
        optional: true,
      },
      {
        kind: "scrollIntoView",
        selector:
          "main > div > details[open] > div > div > section:nth-of-type(1)",
        block: "start",
      },
    ],
    callouts: [
      {
        selector:
          "main > div > details[open] > div > div > section:nth-of-type(1) input[type='month']",
        label: { en: "Report month", zh: "报告月份" },
      },
      {
        selector:
          "main > div > details[open] > div > div > section:nth-of-type(1) button",
        label: { en: "Preview report", zh: "预览报告" },
      },
    ],
  },

  "schedule-school-report-delivery-step-1": {
    route: "/admin/service-hours",
    cropSelector: "main > div > details[open] form",
    readySelector: "main > div > details > summary",
    preCapture: [
      {
        kind: "click",
        selector: "main > div > details > summary",
        waitFor:
          "main > div > details[open] form section button[aria-expanded]",
      },
      {
        kind: "scrollIntoView",
        selector: "main > div > details[open] form",
        block: "start",
      },
    ],
    callouts: [
      {
        selector: "main > div > details[open] form section button[aria-expanded]",
        label: { en: "Add recipient", zh: "添加收件人" },
      },
      {
        selector: "main > div > details[open] form div.flex:has(input[type='month'])",
        label: { en: "Delivery schedule & overrides", zh: "发送日程与日期覆盖" },
      },
    ],
  },

  "record-hour-adjustments-step-1": {
    route: "/admin/hour-adjustments",
    cropSelector: "dialog[open]",
    readySelector: "main button.btn-secondary",
    preCapture: [
      {
        kind: "click",
        selector: "main button.btn-secondary",
        waitFor: "dialog[open] input[type='checkbox']",
      },
      {
        kind: "click",
        selector: "dialog[open] input[type='checkbox']",
      },
      {
        kind: "click",
        selector: "dialog[open] button.btn-primary",
        waitFor: "dialog[open] form select",
      },
    ],
    callouts: [
      {
        selector: "dialog[open] button[aria-pressed]",
        label: { en: "Show past tutors", zh: "显示历史辅导伙伴" },
      },
      {
        selector: "dialog[open] form",
        label: { en: "Tutor, month, type & amount", zh: "辅导伙伴、月份、类型与时长" },
      },
    ],
  },

  "export-period-reports-step-1": {
    route: "/admin/history",
    cropSelector: "main",
    readySelector: "main .print-area",
    callouts: [
      {
        selector: "main .no-print select:nth-of-type(1)",
        label: { en: "School year & scope", zh: "学年与周期" },
      },
      {
        selector: "main .no-print label:has(input[type='checkbox'])",
        label: { en: "Mask personal details", zh: "隐藏个人信息" },
      },
    ],
  },

  "publish-announcements-step-1": {
    route: "/admin/announcements",
    cropSelector: "dialog[open]",
    readySelector: "main button.btn-primary",
    preCapture: [
      {
        kind: "click",
        selector: "main button.btn-primary",
        waitFor: "dialog[open] form div[role='group']",
      },
    ],
    callouts: [
      {
        selector: "dialog[open] form > div:nth-child(1)",
        label: { en: "Announcement title", zh: "公告标题" },
      },
      {
        selector: "dialog[open] form div[role='group']",
        label: { en: "Audience Include / Exclude", zh: "受众包含/排除设置" },
      },
    ],
  },

  "edit-website-content-step-1": {
    route: "/admin/landing",
    cropSelector: "main",
    readySelector: "main [role='tablist']",
    callouts: [
      {
        selector: "main [role='tablist']",
        label: { en: "Landing page editor tabs", zh: "主页编辑标签页" },
      },
      {
        selector: "main a[href='/landing-preview']",
        label: { en: "Preview draft", zh: "预览主页" },
      },
    ],
  },

  "publish-policy-revisions-step-1": {
    route: "/admin/policies",
    cropSelector: "main",
    readySelector: "main section.card textarea",
    callouts: [
      {
        selector: "main section.card:first-of-type select:first-of-type",
        label: { en: "Editing language", zh: "编辑语言" },
      },
      {
        selector: "main section.card:first-of-type form div.flex:has(input[id$='-title'])",
        label: { en: "Policy title & version", zh: "制度标题与版本" },
      },
    ],
  },

  "issue-account-invitations-step-1": {
    route: "/admin/registration-codes",
    cropSelector: "main",
    readySelector: "main section.warning-surface select",
    callouts: [
      {
        selector: "main section.warning-surface select",
        label: { en: "Invitation role kind", zh: "邀请角色类型" },
      },
      {
        selector: "main section:has(button[aria-pressed]) div:has(> button[aria-pressed])",
        label: { en: "Active / Used / Inactive filters", zh: "有效/已用/停用筛选" },
      },
    ],
  },

  "inspect-accounts-and-identities-step-1": {
    route: "/admin/users",
    cropSelector: "main",
    readySelector: "main div.card:not([hidden]) tbody tr",
    callouts: [
      {
        selector: "main fieldset",
        label: { en: "Search & role/account filters", zh: "搜索与角色/账号筛选" },
      },
      {
        selector: "main div.card:not([hidden]) thead",
        label: { en: "Identity, login, roles & actions", zh: "用户、登录状态、角色与操作" },
      },
    ],
  },

  "edit-account-profile-step-1": {
    route: "/admin/users",
    cropSelector: "dialog[open]",
    readySelector: "main div.card:not([hidden]) tbody tr",
    preCapture: [
      {
        kind: "fill",
        selector: "main fieldset input[type='search']",
        value: "carol",
      },
      {
        kind: "click",
        selector:
          "main div.card:not([hidden]) tbody tr:first-child td:last-child button:nth-of-type(2)",
        waitFor: "dialog[open] form button[type='submit']",
      },
      {
        kind: "scrollIntoView",
        selector: "dialog[open] form:first-of-type button[type='submit']",
        block: "center",
      },
    ],
    callouts: [
      {
        selector: 'dialog[open] form:first-of-type div.grid:has(input[name="firstName"])',
        label: { en: "Account profile fields", zh: "账号资料字段" },
      },
      {
        selector: "dialog[open] form:first-of-type button[type='submit']",
        label: { en: "Section Save action", zh: "分区保存按钮" },
      },
    ],
  },

  "manage-account-access-step-1": {
    route: "/admin/users",
    cropSelector: "dialog[open]",
    readySelector: "main div.card:not([hidden]) tbody tr",
    preCapture: [
      {
        kind: "fill",
        selector: "main fieldset input[type='search']",
        value: "carol",
      },
      {
        kind: "click",
        selector:
          "main div.card:not([hidden]) tbody tr:first-child button[aria-haspopup='dialog']",
        waitFor: "dialog[open] section:nth-of-type(2)",
      },
    ],
    callouts: [
      {
        selector: "dialog[open] section:nth-of-type(1)",
        label: { en: "Login & restriction status", zh: "登录与限制状态" },
      },
      {
        selector: "dialog[open] section:nth-of-type(2)",
        label: { en: "Roles & memberships", zh: "角色与成员身份" },
      },
    ],
  },

  "manage-usernames-step-1": {
    route: "/admin/users",
    cropSelector: "dialog[open] form.warning-surface",
    readySelector: "main div.card:not([hidden]) tbody tr",
    preCapture: [
      {
        kind: "fill",
        selector: "main fieldset input[type='search']",
        value: "carol",
      },
      {
        kind: "click",
        selector:
          "main div.card:not([hidden]) tbody tr:first-child td:last-child button:nth-of-type(2)",
        waitFor: "dialog[open] form.warning-surface input[pattern]",
      },
      {
        kind: "scrollIntoView",
        selector: "dialog[open] form.warning-surface",
        block: "center",
      },
    ],
    callouts: [
      {
        selector: "dialog[open] form.warning-surface input[pattern]",
        label: { en: "Username handle", zh: "用户名标识" },
      },
      {
        selector: "dialog[open] form.warning-surface button[type='submit']",
        label: { en: "Save username", zh: "保存用户名" },
      },
    ],
  },

  "combine-person-records-step-1": {
    route: "/admin/users",
    cropSelector: "main section.warning-surface",
    readySelector: "main section.warning-surface details > summary",
    preCapture: [
      {
        kind: "click",
        selector: "main section.warning-surface details > summary",
        waitFor: "main section.warning-surface button[aria-expanded='false']",
      },
      {
        kind: "click",
        selector: "main section.warning-surface button[aria-expanded='false']",
        waitFor: "main section.warning-surface table",
      },
      {
        kind: "scrollIntoView",
        selector: "main section.warning-surface",
        block: "start",
      },
    ],
    callouts: [
      {
        selector: "main section.warning-surface form input",
        label: { en: "Independent source search", zh: "独立记录来源搜索" },
      },
      {
        selector: "main section.warning-surface table tbody tr:first-child",
        label: { en: "Select records to combine", zh: "勾选待合并记录" },
      },
    ],
  },

  "link-historical-participant-records-step-1": {
    route: "/admin/users",
    cropSelector: "main",
    readySelector: "main fieldset button.choice-control:nth-of-type(2)",
    preCapture: [
      {
        kind: "click",
        selector: "main fieldset button.choice-control:nth-of-type(2)",
      },
      {
        kind: "fill",
        selector: "main fieldset input[type='search']",
        value: "adam frost",
      },
      {
        kind: "waitFor",
        selector: "main div.card:not([hidden]) tbody tr:first-child td.table-actions",
        optional: true,
      },
    ],
    callouts: [
      {
        selector: "main fieldset button.choice-control:nth-of-type(2)",
        label: { en: "Show historical records", zh: "显示历史记录" },
      },
      {
        selector: "main div.card:not([hidden]) tbody tr:first-child td.table-actions",
        label: { en: "Historical profile actions", zh: "历史档案操作" },
      },
    ],
  },

  "correct-combined-records-step-1": {
    route: "/admin/users",
    cropSelector: "dialog[open]",
    readySelector: "main div.card:not([hidden]) tbody tr",
    preCapture: [
      {
        kind: "fill",
        selector: "main fieldset input[type='search']",
        value: "carol",
      },
      {
        kind: "click",
        selector:
          "main div.card:not([hidden]) tbody tr:first-child button[aria-haspopup='dialog']",
        waitFor: "dialog[open] div.space-y-5 > section:nth-last-of-type(2)",
      },
      {
        kind: "waitFor",
        selector: "dialog[open] details > summary",
        optional: true,
      },
      {
        kind: "scrollIntoView",
        selector: "dialog[open] div.space-y-5 > section:last-of-type",
        block: "end",
      },
    ],
    callouts: [
      {
        selector: "dialog[open] div.space-y-5 > section:nth-last-of-type(2)",
        label: { en: "Attached & combined records", zh: "关联与合并记录" },
      },
      {
        selector: "dialog[open] div.space-y-5 > section:last-of-type",
        label: { en: "Historical ownership boundary", zh: "历史归属边界" },
      },
    ],
  },

  "transfer-head-leadership-step-1": {
    route: "/admin/users",
    cropSelector: "dialog[open]",
    readySelector: "main div.card:not([hidden]) tbody tr",
    preCapture: [
      {
        kind: "fill",
        selector: "main fieldset input[type='search']",
        value: "manager",
      },
      {
        kind: "click",
        selector:
          "main div.card:not([hidden]) tbody tr:first-child td:last-child button:nth-of-type(2)",
        waitFor: "dialog[open] section.warning-surface button.btn-secondary",
      },
      {
        kind: "click",
        selector: "dialog[open] section.warning-surface button.btn-secondary",
        waitFor: "dialog[open] div[data-tone='warning']",
      },
      {
        kind: "scrollIntoView",
        selector: "dialog[open] div[data-tone='warning']",
        block: "end",
      },
    ],
    callouts: [
      {
        selector: "dialog[open] section.warning-surface button.btn-secondary",
        label: { en: "Make Head action", zh: "移交负责人按钮" },
      },
      {
        selector: "dialog[open] div[data-tone='warning']",
        label: { en: "Dedicated transfer confirmation", zh: "专用交接确认区" },
      },
    ],
  },

  "correct-historical-academics-step-1": {
    route: "/admin/academic-corrections",
    cropSelector: "main section[aria-labelledby='historical-website-title']",
    readySelector:
      "main section[aria-labelledby='historical-website-title'] form select",
    preCapture: [
      {
        kind: "scrollIntoView",
        selector: "main section[aria-labelledby='historical-website-title']",
        block: "start",
      },
    ],
    callouts: [
      {
        selector:
          "main section[aria-labelledby='historical-website-title'] form select",
        label: { en: "Tutor / Tutee selector", zh: "辅导伙伴/学习伙伴切换" },
      },
      {
        selector:
          "main section[aria-labelledby='historical-website-title'] form input",
        label: { en: "Search historical participant", zh: "搜索历史参与者" },
      },
    ],
  },

  "submit-management-proposals-step-1": {
    route: "/admin/approvals",
    cropSelector: "main",
    readySelector: "main .card div[role='group']",
    callouts: [
      {
        selector: "main .card div[role='group']",
        label: { en: "Status filters", zh: "状态筛选" },
      },
      {
        selector: "main .card select",
        label: { en: "Requester filter", zh: "申请人筛选" },
      },
    ],
  },

  "decide-management-proposals-step-1": {
    route: "/admin/approvals",
    cropSelector: "main",
    readySelector: "main .card div[role='group']",
    preCapture: [
      {
        kind: "click",
        selector: "main .card div[role='group'] button:nth-of-type(1)",
        optional: true,
      },
      {
        kind: "click",
        selector: "main article.card details > summary",
        optional: true,
      },
      {
        kind: "scrollIntoView",
        selector: "main h1",
        block: "start",
        optional: true,
      },
    ],
    callouts: [
      {
        selector: "main .card div[role='group'] button:nth-of-type(1)",
        label: { en: "Pending requests", zh: "待审批请求" },
      },
      {
        selector: "main article.card, main .card:nth-of-type(2)",
        label: { en: "Review queue & evidence", zh: "审批队列与证据" },
      },
    ],
  },

  "inspect-audit-evidence-step-1": {
    route: "/admin/audit",
    cropSelector: "main",
    readySelector:
      "main div.card table tbody tr:first-child td.table-actions button[aria-haspopup='dialog']",
    callouts: [
      {
        selector: "main form.card",
        label: { en: "Actor, event & date filters", zh: "操作人、事件与日期筛选" },
      },
      {
        selector:
          "main div.card table tbody tr:first-child td.table-actions button[aria-haspopup='dialog']",
        label: { en: "Actions → Details", zh: "操作 → 详情" },
      },
    ],
  },

  "preview-admission-recovery-step-1": {
    route: "/admin/recovery",
    cropSelector: "main > div > div:first-of-type",
    readySelector: "#recovery-action",
    callouts: [
      {
        selector: "#recovery-action",
        label: { en: "Admission action ID lookup", zh: "录入记录 ID 查询" },
      },
      {
        selector: "main table",
        label: { en: "Captured admissions list", zh: "已记录录入列表" },
      },
    ],
  },

  "inspect-database-records-step-1": {
    route: "/admin/database",
    cropSelector: "main div.card",
    readySelector: "#record-table",
    preCapture: [
      { kind: "select", selector: "#record-table", value: "Tutor" },
      { kind: "waitFor", selector: "#record-key" },
    ],
    callouts: [
      {
        selector: "#record-table",
        label: { en: "Approved database table", zh: "已授权数据表" },
      },
      {
        selector: "#record-key",
        label: { en: "Exact JSON primary key", zh: "精确 JSON 主键" },
      },
    ],
  },

  "transfer-program-records-step-1": {
    route: "/admin/records",
    cropSelector: "main",
    readySelector: "section[aria-labelledby='export-heading']",
    callouts: [
      {
        selector: "section[aria-labelledby='export-heading'] div.flex",
        label: { en: "Export archive & CSV templates", zh: "导出归档与 CSV 模板" },
      },
      {
        selector: "section[aria-labelledby='import-heading'] input[type='file']",
        label: { en: "Select files for import preview", zh: "选择文件以预览导入" },
      },
    ],
  },

  "supervise-disclosed-messages-step-1": {
    route: "/admin/messages/supervision",
    cropSelector: "main",
    readySelector: "main div.card.warning-surface",
    callouts: [
      {
        selector: "main div.card.warning-surface",
        label: { en: "Search, visibility & review reason", zh: "搜索、可见性与审阅理由" },
      },
      {
        selector: "main a[href='/admin/messages']",
        label: { en: "Return to own inbox", zh: "返回个人收件箱" },
      },
    ],
  },

  "configure-recruitment-step-1": {
    route: "/admin/program",
    cropSelector: "section.card:has(input[type='url'])",
    readySelector: "[role='tab'][id$='-period']",
    preCapture: [
      {
        kind: "click",
        selector: "[role='tab'][id$='-period']",
        waitFor: "section.card:has(input[type='url'])",
      },
      {
        kind: "scrollIntoView",
        selector: "section.card:has(input[type='url'])",
        block: "start",
      },
    ],
    callouts: [
      {
        selector: "section.card:has(input[type='url']) label:has(> input[type='checkbox'])",
        label: { en: "Accept applications", zh: "开放报名开关" },
      },
      {
        selector: "section.card:has(input[type='url']) button.btn-primary",
        label: { en: "Save recruitment settings", zh: "保存招募设置" },
      },
    ],
  },

  "configure-school-calendar-step-1": {
    route: "/admin/program",
    cropSelector: "[role='tabpanel'] > div:not([hidden]) section.card:has(table)",
    readySelector: "[role='tab'][id$='-period']",
    preCapture: [
      {
        kind: "click",
        selector: "[role='tab'][id$='-period']",
        waitFor: "[role='tabpanel'] > div:not([hidden]) section.card:has(table)",
      },
      {
        kind: "scrollIntoView",
        selector: "[role='tabpanel'] > div:not([hidden]) section.card:has(table)",
        block: "start",
      },
    ],
    callouts: [
      {
        selector:
          "[role='tabpanel'] > div:not([hidden]) section.card:has(table) > div:first-of-type > div:last-child",
        label: { en: "Add school holiday / pause", zh: "添加假期或停课通知" },
      },
      {
        selector:
          "[role='tabpanel'] > div:not([hidden]) section.card:has(table) table thead",
        label: { en: "Holidays & tutoring pauses table", zh: "假期与停课列表" },
      },
    ],
  },

  "configure-mail-and-access-controls-step-1": {
    route: "/admin/program",
    cropSelector:
      "[role='tabpanel'] > div:not([hidden]) > section.card:first-of-type",
    readySelector: "[role='tab'][id$='-communication']",
    preCapture: [
      {
        kind: "click",
        selector: "[role='tab'][id$='-communication']",
        waitFor: "#email-delivery-title",
      },
      {
        kind: "scrollIntoView",
        selector:
          "[role='tabpanel'] > div:not([hidden]) > section.card:first-of-type",
        block: "start",
      },
    ],
    callouts: [
      {
        selector: "section[aria-labelledby='email-delivery-title']",
        label: { en: "Email delivery status", zh: "邮件发送状态" },
      },
      {
        selector:
          "[role='tabpanel'] > div:not([hidden]) > section.card:first-of-type [role='tablist']",
        label: { en: "Delivery & email requirements", zh: "发送状态与邮箱要求" },
      },
    ],
  },

  "stage-program-modules-step-1": {
    route: "/admin/program",
    cropSelector: "[role='tabpanel'] > div:not([hidden]) section.card",
    readySelector: "[role='tab'][id$='-access']",
    preCapture: [
      {
        kind: "click",
        selector: "[role='tab'][id$='-access']",
        waitFor: "[role='tabpanel'] > div:not([hidden]) section.card ul li",
      },
      {
        kind: "scrollIntoView",
        selector: "[role='tabpanel'] > div:not([hidden]) section.card",
        block: "start",
      },
    ],
    callouts: [
      {
        selector:
          "[role='tabpanel'] > div:not([hidden]) section.card ul li:first-child span[class*='badge-']",
        label: { en: "Effective module status", zh: "当前生效状态" },
      },
      {
        selector:
          "[role='tabpanel'] > div:not([hidden]) section.card ul li:first-child button[role='switch']",
        label: { en: "Stage next-refresh toggle", zh: "暂存至下次刷新" },
      },
    ],
  },

  "perform-official-refresh-step-1": {
    route: "/admin/program",
    cropSelector: "[role='tabpanel'] > div:not([hidden]) section.card:has(input[id$='-confirm'])",
    readySelector: "[role='tab'][id$='-period']",
    preCapture: [
      {
        kind: "click",
        selector: "[role='tab'][id$='-period']",
        ifNotSelected: true,
        waitFor: "[role='tabpanel'] > div:not([hidden]) section.card:has(input[id$='-confirm'])",
      },
      {
        kind: "scrollIntoView",
        selector: "[role='tabpanel'] > div:not([hidden]) section.card:has(input[id$='-confirm']) input[id$='-confirm']",
        block: "center",
      },
    ],
    callouts: [
      {
        selector: "[role='tabpanel'] > div:not([hidden]) section.card:has(input[id$='-confirm']) > div:first-of-type",
        label: { en: "Refresh transition & openings", zh: "刷新切换与下期开放" },
      },
      {
        selector: "[role='tabpanel'] > div:not([hidden]) section.card:has(input[id$='-confirm']) input[id$='-confirm']",
        label: { en: "Type REFRESH to confirm", zh: "输入 REFRESH 确认" },
      },
    ],
  },

  "change-program-timezone-step-1": {
    route: "/admin/program",
    cropSelector: "section:has(#program-time-zone-label)",
    readySelector: "[role='tab'][id$='-period']",
    preCapture: [
      {
        kind: "click",
        selector: "[role='tab'][id$='-period']",
        waitFor: "section:has(#program-time-zone-label)",
      },
      {
        kind: "scrollIntoView",
        selector: "section:has(#program-time-zone-label)",
        block: "start",
      },
    ],
    callouts: [
      {
        selector: "section:has(#program-time-zone-label) input[type='date']",
        label: { en: "Preview date", zh: "预览日期" },
      },
      {
        selector:
          "section:has(#program-time-zone-label) select[aria-describedby='program-time-zone-label']",
        label: { en: "Proposed IANA region", zh: "目标 IANA 时区" },
      },
    ],
  },

  "configure-signup-fields-step-1": {
    route: "/admin/signup-forms",
    cropSelector: "main",
    readySelector: "main [role='tablist']",
    callouts: [
      {
        selector: "main [role='tablist']",
        label: { en: "Tutee / Tutor signup form", zh: "学习伙伴/辅导伙伴报名表切换" },
      },
      {
        selector: "main [role='tabpanel'] ol li button.btn-secondary",
        label: { en: "Configure field requirement", zh: "配置字段必填要求" },
      },
    ],
  },

  "download-help-handbooks-step-1": {
    route: "/admin/help",
    cropSelector: "main",
    readySelector: "main section.card",
    callouts: [
      {
        selector: "main section.card:first-of-type",
        label: { en: "Handbook audience edition", zh: "按角色划分的手册版本" },
      },
      {
        selector: "main section.card:first-of-type div[role='group']",
        label: { en: "English & Chinese PDF downloads", zh: "中英文 PDF 下载" },
      },
    ],
  },

  "review-translations-and-languages-step-1": {
    route: "/localization?view=review",
    cropSelector: "main [role='tabpanel']",
    readySelector: "main [role='tabpanel'] article.card",
    callouts: [
      {
        selector: "main [role='tabpanel'] section:has(button[aria-pressed])",
        label: { en: "Draft status filter", zh: "草稿状态筛选" },
      },
      {
        selector: "main [role='tabpanel'] article.card",
        label: { en: "Draft comparison card", zh: "草稿对比卡片" },
      },
    ],
  },
};
