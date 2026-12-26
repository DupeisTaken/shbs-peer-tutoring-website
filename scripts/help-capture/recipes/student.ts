import type { StepCaptureOverride } from "./types";

export const STUDENT_STEP_CAPTURE_OVERRIDES: Record<
  string,
  StepCaptureOverride
> = {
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
};
