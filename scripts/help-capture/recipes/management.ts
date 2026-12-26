import type { StepCaptureOverride } from "./types";

export const MANAGEMENT_STEP_CAPTURE_OVERRIDES: Record<
  string,
  StepCaptureOverride
> = {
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
