import type { StepCaptureOverride } from "./types";

export const TUTOR_STEP_CAPTURE_OVERRIDES: Record<
  string,
  StepCaptureOverride
> = {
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
};
