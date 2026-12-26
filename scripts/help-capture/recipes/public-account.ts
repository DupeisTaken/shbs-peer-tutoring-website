import type { StepCaptureOverride } from "./types";

export const PUBLIC_ACCOUNT_STEP_CAPTURE_OVERRIDES: Record<
  string,
  StepCaptureOverride
> = {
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
};
