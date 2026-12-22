import type { HelpAudience } from "../src/lib/help/types";

export type DemoAccountKey =
  | "guest"
  | "student"
  | "studentFrank"
  | "studentWithdrawn"
  | "tutor"
  | "tutorBob"
  | "tutorChair"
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
  tutorChair: {
    identifier: "chair@example.test",
    password: "Password123!",
    role: "ADMIN",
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
  },

  "use-help-catalogue-step-2": {
    route: "/help/use-help-catalogue",
    cropSelector: null,
    readySelector: "#guide-title",
  },

  "choose-registration-step-1": {
    route: "/",
    cropSelector: null,
    readySelector: 'main a[href="/tutee"]',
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
  },

  "request-tutoring-step-3": {
    route: "/register-account",
    cropSelector: "main .public-form-card",
    readySelector: 'main form button[type="submit"]',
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
        label: { en: "Check Existing Application", zh: "查询已有申请" },
      },
    ],
  },

  "register-viewer-step-1": {
    route: "/viewer-signup",
    cropSelector: null,
    readySelector: "#obs-aff",
    preCapture: [
      {
        kind: "scrollIntoView",
        selector: "main form",
        block: "center",
        optional: true,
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
    ],
  },

  "sign-in-recover-step-1": {
    route: "/signin",
    cropSelector: "main .public-form-card",
    readySelector: "#signin-identifier",
  },

  "sign-in-recover-step-3": {
    route: "/forgot-password",
    cropSelector: "main .public-form-card",
    readySelector: 'main form input[name="identifier"]',
  },

  "report-problem-step-1": {
    route: "/help",
    cropSelector: "main > section.card:first-of-type",
    readySelector: 'main a[href^="/signin"]',
  },

  "appeal-signup-from-email-step-1": {
    route: "/request-appeal",
    cropSelector: "main",
    readySelector: "main form textarea",
  },

  "use-school-report-link-step-1": {
    route: "/reports/service-hours/[private-link]",
    cropSelector: null,
    readySelector: "section.report-card.report-content, main h1",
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
        selector:
          'header[data-sticky-header] details:has(a[href="/history"]) > summary',
        label: { en: "Account menu", zh: "账号菜单" },
      },
    ],
  },

  "read-recover-save-step-1": {
    route: "/my-account",
    cropSelector: null,
    readySelector:
      'main [role="tabpanel"] form button[type="submit"]:not([disabled])',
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
    ],
  },

  "account-profile-step-1": {
    route: "/my-account",
    cropSelector:
      'main [role="tabpanel"] > div:not([hidden]) > section.card:first-of-type',
    readySelector: 'main [role="tabpanel"] form input[name="firstName"]',
    preCapture: [
      {
        kind: "click",
        selector: 'button[role="tab"][id$="-profile"]',
        ifNotSelected: true,
      },
      {
        kind: "scrollIntoView",
        selector:
          'main [role="tabpanel"] > div:not([hidden]) > section.card:first-of-type',
        block: "start",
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
      {
        kind: "scrollIntoView",
        selector: "#account-twofactor",
        block: "start",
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
      {
        kind: "scrollIntoView",
        selector: "#associated-emails",
        block: "start",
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
  },

  "read-accept-policy-step-1": {
    route: "/student?view=dashboard",
    accountKey: "tutor",
    cropSelector: "dialog[open]",
    readySelector: 'dialog[open] [role="region"]',
  },

  "send-private-messages-step-1": {
    route: "/messages",
    cropSelector: "main form",
    readySelector: 'main form input[aria-describedby="allowed-contacts"]',
    preCapture: [
      { kind: "scrollIntoView", selector: "main form", block: "start" },
    ],
  },

  "find-own-history-step-1": {
    route: "/history",
    cropSelector: "main",
    readySelector:
      'section[aria-labelledby="tutor-history-title"] button[aria-haspopup="dialog"]',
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
  },

  // =========================================================================
  // STUDENT / TUTEE GUIDES
  // =========================================================================
  "tutee-workspace-step-1": {
    route: "/student?view=dashboard",
    accountKey: "student",
    cropSelector: "main",
    readySelector: 'main a[href="/student?view=schedule"]',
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
  },

  "withdraw-tutee-step-1": {
    route: "/student?view=requests",
    accountKey: "student",
    cropSelector: '#current-request section[data-tone="warning"]',
    readySelector:
      '#current-request section[data-tone="warning"] button.btn-danger',
    preCapture: [
      {
        kind: "scrollIntoView",
        selector: '#current-request section[data-tone="warning"]',
        block: "start",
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
        label: { en: "Message to coordinate", zh: "发消息协商" },
      },
      {
        selector:
          '#sessions article[id^="session-"]:first-of-type .border-t button:nth-of-type(2)',
        label: { en: "Suggest time change", zh: "建议时间" },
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
  },

  "start-tutoring-step-2": {
    route: "/dashboard#chair-interviews",
    accountKey: "tutor",
    cropSelector: "main",
    readySelector: "#chair-interviews [data-interview-id]",
    preCapture: [{ kind: "scrollIntoView", selector: "main", block: "start" }],
    callouts: [
      {
        selector: 'button[role="tab"][id$="-chair"]',
        label: { en: "Interviews tab", zh: "面试页签" },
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
        label: { en: "Willing / Unwilling toggle", zh: "愿意辅导/不愿辅导" },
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
  },

  "combine-split-pairings-step-1": {
    route: "/dashboard#tutor-pairings",
    accountKey: "tutor",
    cropSelector: "#tutor-pairings",
    readySelector: "#tutor-pairings > ul > li",
    preCapture: [
      { kind: "scrollIntoView", selector: "#tutor-pairings", block: "start" },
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
        selector:
          '#tutor-pairings > ul > li:nth-child(1) input[type="checkbox"]',
      },
      {
        kind: "click",
        selector:
          '#tutor-pairings > ul > li:nth-child(2) input[type="checkbox"]',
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
        label: { en: "Message to coordinate", zh: "发送协调消息" },
      },
      {
        selector:
          '#sessions article[id^="session-"]:has(.border-t button.btn-secondary:nth-of-type(2):not([disabled])) .border-t button.btn-secondary:nth-of-type(2)',
        label: { en: "Reschedule Session", zh: "更改本次辅导时间" },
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
        selector:
          'dialog[open] form fieldset:first-of-type label:has(> input[type="checkbox"])',
        label: { en: "Include all tutees", zh: "包含所有学习伙伴" },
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
        waitFor:
          '#sessions button.choice-control:nth-of-type(3)[aria-pressed="true"]',
      },
      { kind: "scrollIntoView", selector: "#attendance", block: "start" },
    ],
    callouts: [
      {
        selector: "#sessions button.choice-control:nth-of-type(3)",
        label: { en: "Show All sessions", zh: "切换查看全部课程" },
      },
    ],
  },

  "tutor-interviews-step-1": {
    route: "/dashboard#chair-interviews",
    accountKey: "tutor",
    cropSelector: "#chair-interviews",
    readySelector: "#chair-interviews [data-interview-id]",
    preCapture: [
      { kind: "scrollIntoView", selector: "#chair-interviews", block: "start" },
    ],
    callouts: [
      {
        selector:
          '#interview-section-content button[aria-controls*="completed-interview-"]',
        label: { en: "Completed interviews", zh: "已结束面试" },
      },
    ],
  },

  "tutor-interviews-step-2": {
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
  },

  "tutor-interviews-step-3": {
    route: "/dashboard#chair-interviews",
    accountKey: "tutorChair",
    cropSelector: "#chair-interviews",
    readySelector: '#chair-interviews input[type="datetime-local"]',
    preCapture: [
      { kind: "scrollIntoView", selector: "#chair-interviews", block: "start" },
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
  },

  "tutor-membership-hours-step-1": {
    route: "/my-account#tutor-membership",
    accountKey: "tutor",
    cropSelector: "#tutor-membership",
    readySelector:
      "#tutor-membership #tutor-opt-out-reason, #tutor-membership button",
    preCapture: [
      {
        kind: "click",
        selector: 'button[role="tab"][id$="-access"]',
        ifNotSelected: true,
        optional: true,
      },
      { kind: "scrollIntoView", selector: "#tutor-membership", block: "start" },
    ],
  },

  "tutor-membership-hours-step-4": {
    route: "/dashboard#tutor-history",
    accountKey: "tutor",
    cropSelector: "main",
    readySelector: '#tutor-history table button[aria-haspopup="dialog"]',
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
          'main [role="tabpanel"] > div > div:first-child > section > div:first-of-type p:first-of-type',
        label: { en: "Pinned announcement", zh: "置顶公告" },
      },
      {
        selector:
          'main [role="tabpanel"] > div > div:first-child > section button',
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
        label: {
          en: "Expand / collapse Room Schedule",
          zh: "展开/收起教室课表",
        },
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
        selector:
          'main ol > li:first-child [role="group"] button:nth-of-type(3)',
      },
      {
        kind: "scrollIntoView",
        selector: "main div.grid > section",
        block: "start",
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
  },

  "observe-program-step-1": {
    route: "/admin",
    accountKey: "observer",
    cropSelector: null,
    readySelector: "#admin-content[data-readonly]",
  },

  "translate-interface-website-step-1": {
    route: "/localization",
    accountKey: "translator",
    cropSelector: "main",
    readySelector: 'main [role="tabpanel"] select',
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
        selector: "header[data-sticky-header] details:has(> nav) > summary",
        label: { en: "Workspace switcher", zh: "工作区切换器" },
      },
    ],
  },

  "match-tutoring-requests-step-1": {
    route: "/admin/requests",
    cropSelector: "main",
    readySelector: '[role="tabpanel"] article[id^="request-survey-"]',
    preCapture: [
      {
        kind: "click",
        selector: '[role="tablist"] [role="tab"]:nth-of-type(1)',
      },
      {
        kind: "click",
        selector:
          '[role="tabpanel"] article[id^="request-survey-"] header button[aria-expanded="false"]:not([aria-haspopup])',
        optional: true,
      },
      { kind: "waitFor", selector: '[role="tabpanel"] [role="group"] select' },
    ],
  },

  "review-signup-validity-step-1": {
    route: "/admin/requests",
    cropSelector: "main",
    readySelector:
      '[role="tabpanel"] article[id^="request-survey-"] header > div:last-child button[aria-haspopup="menu"]',
    preCapture: [
      {
        kind: "click",
        selector: '[role="tablist"] [role="tab"]:nth-of-type(1)',
      },
      {
        kind: "waitFor",
        selector: '[role="tabpanel"] article[id^="request-survey-"]',
      },
    ],
  },

  "revise-student-signup-step-1": {
    route: "/admin/requests",
    cropSelector: '[role="tabpanel"] article[id^="request-survey-"]',
    readySelector: '[role="tablist"] [role="tab"]:nth-of-type(2)',
    preCapture: [
      {
        kind: "click",
        selector: '[role="tablist"] [role="tab"]:nth-of-type(2)',
      },
      {
        kind: "waitFor",
        selector: '[role="tabpanel"] article[id^="request-survey-"]',
      },
      {
        kind: "click",
        selector:
          '[role="tabpanel"] article[id^="request-survey-"] header button[aria-expanded="false"]:not([aria-haspopup])',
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
      {
        kind: "click",
        selector:
          '[role="tabpanel"] article[id^="request-survey-"] header > div:last-child button[aria-haspopup="menu"]',
        waitFor: '[role="menu"] button[role="menuitem"]',
      },
    ],
    callouts: [
      {
        selector:
          '[role="tabpanel"] article[id^="request-survey-"] [role="group"] button.btn-secondary',
        label: { en: "Release assignment", zh: "解除安排" },
      },
      {
        selector:
          '[role="menu"] div:has(+ div.border-t) > button[role="menuitem"]',
        label: { en: "Edit signup answers", zh: "编辑报名回答" },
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
  },

  "manage-interview-panels-step-1": {
    route: "/admin/applications",
    cropSelector: "main",
    readySelector: 'main div[id^="application-"] button[aria-expanded="false"]',
    preCapture: [
      {
        kind: "click",
        selector: 'main div[id^="application-"] button[aria-expanded="false"]',
        waitFor:
          'div[id^="application-panel-"] input[type="radio"][name^="head-"]',
      },
      {
        kind: "scrollIntoView",
        selector:
          'div[id^="application-panel-"] > div:has(input[name^="head-"])',
        block: "center",
      },
    ],
    callouts: [
      {
        selector:
          'div[id^="application-panel-"] label:has(input[type="radio"][name^="head-"])',
        label: {
          en: "Select chair (Admin/Head)",
          zh: "指定组长（管理员/负责人）",
        },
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
        selector:
          "dialog[open] div.space-y-4 > div.space-y-2:first-of-type button",
        label: {
          en: "Approve / remove qualification",
          zh: "批准 / 移除学科资格",
        },
      },
      {
        selector:
          "dialog[open] div.space-y-4 > div.space-y-2:nth-of-type(2) select",
        label: {
          en: "Independent teaching willingness",
          zh: "独立授课意愿设置",
        },
      },
    ],
  },

  "manage-tutor-roster-step-1": {
    route: "/admin/tutors",
    cropSelector: "main",
    readySelector: "main table tbody tr td.table-actions",
    callouts: [
      {
        selector:
          'main section:has(input[type="search"]) button.choice-control',
        label: { en: "Show Past Tutors", zh: "显示往届辅导伙伴" },
      },
    ],
  },

  "manage-tutee-roster-step-1": {
    route: "/admin/tutees",
    cropSelector: "main",
    readySelector:
      'main [role="tabpanel"] table tbody tr td.table-actions button[aria-haspopup="dialog"]',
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
  },

  "allocate-planned-rooms-step-1": {
    route: "/admin/pairings",
    cropSelector: "main",
    readySelector: "main > div > section:nth-of-type(1) table",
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
    ],
  },

  "maintain-time-slots-step-1": {
    route: "/admin/time-slots",
    cropSelector: "main",
    readySelector: "main table tbody tr td.table-actions",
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
  },

  "maintain-subject-catalogue-step-1": {
    route: "/admin/subjects",
    cropSelector: 'section[aria-labelledby="catalogue-heading"]',
    readySelector:
      'section[aria-labelledby="catalogue-heading"] table tbody tr',
    preCapture: [
      {
        kind: "scrollIntoView",
        selector: 'section[aria-labelledby="catalogue-heading"]',
        block: "start",
      },
    ],
  },

  "review-tutor-membership-step-1": {
    route: "/admin/tutor-requests",
    cropSelector: "main",
    readySelector: 'main div[id^="request-"]',
  },

  "review-tutee-withdrawals-step-1": {
    route: "/admin/tutee-requests",
    cropSelector: "main",
    readySelector: "main section.card article",
  },

  "manage-crew-membership-step-1": {
    route: "/admin/crew-review",
    cropSelector: "main",
    readySelector: 'main div[id^="application-"]',
  },

  "manage-meetings-step-1": {
    route: "/admin/meetings",
    cropSelector: "main",
    readySelector: "main ul li button[aria-expanded]",
    preCapture: [
      {
        kind: "scrollIntoView",
        selector:
          "main > div > div.space-y-5 > div:has(> button[aria-expanded])",
        block: "center",
        optional: true,
      },
    ],
    callouts: [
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
  },

  "review-patrol-flags-step-1": {
    route: "/admin/session-flags",
    cropSelector: "main",
    readySelector: 'main section.card button[aria-haspopup="dialog"]',
  },

  "review-discipline-and-appeals-step-1": {
    route: "/admin/discipline",
    cropSelector: "main",
    readySelector:
      'main section.card:nth-of-type(1) table tbody tr td.table-actions button[aria-haspopup="dialog"]',
  },

  "review-student-feedback-step-1": {
    route: "/admin/student-support",
    cropSelector: "main",
    readySelector: 'main [role="tabpanel"] section.card article',
  },

  // =========================================================================
  // STAFF / ADMIN / HEAD DATA, PEOPLE & SETTINGS GUIDES
  // =========================================================================
  "inspect-service-hours-step-1": {
    route: "/admin/service-hours",
    cropSelector: "main",
    readySelector: "main section.card dl",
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
  },

  "issue-school-report-step-1": {
    route: "/admin/service-hours",
    cropSelector:
      "main > div > details[open] > div > div > section:nth-of-type(1)",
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
        label: { en: "Show Past Tutors", zh: "显示往届辅导伙伴" },
      },
    ],
  },

  "export-period-reports-step-1": {
    route: "/admin/history",
    cropSelector: "main",
    readySelector: "main .print-area",
    callouts: [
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
  },

  "edit-website-content-step-1": {
    route: "/admin/landing",
    cropSelector: "main",
    readySelector: "main [role='tablist']",
  },

  "publish-policy-revisions-step-1": {
    route: "/admin/policies",
    cropSelector: "main",
    readySelector: "main section.card textarea",
  },

  "issue-account-invitations-step-1": {
    route: "/admin/registration-codes",
    cropSelector: "main",
    readySelector: "main section.warning-surface select",
  },

  "inspect-accounts-and-identities-step-1": {
    route: "/admin/users",
    cropSelector: "main",
    readySelector: "main div.card:not([hidden]) tbody tr",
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
        selector:
          "main div.card:not([hidden]) tbody tr:first-child td.table-actions",
        optional: true,
      },
    ],
    callouts: [
      {
        selector: "main fieldset button.choice-control:nth-of-type(2)",
        label: { en: "Show historical records", zh: "显示历史记录" },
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
        label: { en: "Make Head action", zh: "设为负责人" },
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
  },

  "submit-management-proposals-step-1": {
    route: "/admin/approvals",
    cropSelector: "main",
    readySelector: "main .card div[role='group']",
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
  },

  "inspect-audit-evidence-step-1": {
    route: "/admin/audit",
    cropSelector: "main",
    readySelector:
      "main div.card table tbody tr:first-child td.table-actions button[aria-haspopup='dialog']",
  },

  "preview-admission-recovery-step-1": {
    route: "/admin/recovery",
    cropSelector: "main > div > div:first-of-type",
    readySelector: "#recovery-action",
  },

  "inspect-database-records-step-1": {
    route: "/admin/database",
    cropSelector: "main div.card",
    readySelector: "#record-table",
    preCapture: [
      { kind: "select", selector: "#record-table", value: "Tutor" },
      { kind: "waitFor", selector: "#record-key" },
    ],
  },

  "transfer-program-records-step-1": {
    route: "/admin/records",
    cropSelector: "main",
    readySelector: "section[aria-labelledby='export-heading']",
  },

  "supervise-disclosed-messages-step-1": {
    route: "/admin/messages/supervision",
    cropSelector: "main",
    readySelector: "main div.card.warning-surface",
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
  },

  "configure-school-calendar-step-1": {
    route: "/admin/program",
    cropSelector:
      "[role='tabpanel'] > div:not([hidden]) section.card:has(table)",
    readySelector: "[role='tab'][id$='-period']",
    preCapture: [
      {
        kind: "click",
        selector: "[role='tab'][id$='-period']",
        waitFor:
          "[role='tabpanel'] > div:not([hidden]) section.card:has(table)",
      },
      {
        kind: "scrollIntoView",
        selector:
          "[role='tabpanel'] > div:not([hidden]) section.card:has(table)",
        block: "start",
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
        label: { en: "Stage next-refresh toggle", zh: "暂存至下次换期" },
      },
    ],
  },

  "perform-official-refresh-step-1": {
    route: "/admin/program",
    cropSelector:
      "[role='tabpanel'] > div:not([hidden]) section.card:has(input[id$='-confirm'])",
    readySelector: "[role='tab'][id$='-period']",
    preCapture: [
      {
        kind: "click",
        selector: "[role='tab'][id$='-period']",
        ifNotSelected: true,
        waitFor:
          "[role='tabpanel'] > div:not([hidden]) section.card:has(input[id$='-confirm'])",
      },
      {
        kind: "scrollIntoView",
        selector:
          "[role='tabpanel'] > div:not([hidden]) section.card:has(input[id$='-confirm']) input[id$='-confirm']",
        block: "center",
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
    ],
  },

  "configure-signup-fields-step-1": {
    route: "/admin/signup-forms",
    cropSelector: "main",
    readySelector: "main [role='tablist']",
  },

  "download-help-handbooks-step-1": {
    route: "/admin/help",
    cropSelector: "main",
    readySelector: "main section.card",
  },

  "review-translations-and-languages-step-1": {
    route: "/localization?view=review",
    cropSelector: "main [role='tabpanel']",
    readySelector: "main [role='tabpanel'] article.card",
  },
};
