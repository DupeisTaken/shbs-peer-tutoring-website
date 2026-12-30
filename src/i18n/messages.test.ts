import {
  parse as parseIcu,
  TYPE as ICU_TYPE,
  type MessageFormatElement,
} from "@formatjs/icu-messageformat-parser";
import { createTranslator } from "next-intl";
import { describe, expect, it } from "vitest";

import de from "../../messages/de.json";
import el from "../../messages/el.json";
import en from "../../messages/en.json";
import es from "../../messages/es.json";
import fr from "../../messages/fr.json";
import ja from "../../messages/ja.json";
import ko from "../../messages/ko.json";
import zh from "../../messages/zh.json";
import { LOCALES, type Locale } from "./config";
import { translationMessageCompatibility } from "~/lib/translation-message-contract";
import { TutorStatus } from "../../generated/prisma";

const bundledMessages = {
  en,
  zh,
  es,
  ja,
  ko,
  el,
  de,
  fr,
} satisfies Record<
  Locale,
  { common: { language: string }; landing: { nav: { menu: string } } }
>;

it.each(LOCALES)("uses an unbracketed Edited badge label in %s", (locale) => {
  // Management, tutor and student badges share this catalog key (#444).
  const label = bundledMessages[locale].workflow.edited;
  expect(label.trim()).not.toBe("");
  expect(label).not.toContain("[");
  expect(label).not.toContain("]");
  if (locale === "en") expect(label).toBe("Edited");
  if (locale === "zh") expect(label).toBe("已修改");
});

it("uses the same Program Settings label in navigation and page titles in every bundled locale", () => {
  for (const messages of Object.values(bundledMessages)) {
    expect(messages.admin.nav.links.program).toBe(messages.admin.program.title);
    expect(messages.roomOrder.open.trim()).not.toBe("");
    expect(messages.nameFields.hiddenProfileHelp.trim()).not.toBe("");
    expect(messages.programCalendar.details.trim()).not.toBe("");
  }
});

describe("UI recovery and persistent field labels", () => {
  // Built-in locales do not inherit English. Every newly reachable recovery or
  // label state needs its own message, including states reached only on failure.
  const paths = [
    "common.goBack",
    "public.signupFormLoadFailed",
    "public.signup.help.removedUnavailableSlots",
    "public.signup.help.removedUnavailableSubjects",
    "participantRecovery.loading",
    "participantRecovery.loadFailed",
    "participantRecovery.refreshFailed",
    "participantRecovery.accessDenied",
    "participantRecovery.accessDeniedHelp",
    "participantRecovery.retry",
    "managementRecovery.loading",
    "managementRecovery.loadFailed",
    "managementRecovery.refreshFailed",
    "managementRecovery.retry",
    "managementRecovery.denied",
    "saveErrors.staleRecord",
    "corrections.patrolChanged",
    "corrections.patrolRooms",
    "corrections.reloadPatrol",
    "corrections.patrolReloadFailed",
    "corrections.patrolUnavailable",
    "corrections.patrolSaved",
    "corrections.patrolSavedRefreshFailed",
    "corrections.patrolQueuedRefreshFailed",
    "corrections.invalidPatrolTime",
    "corrections.patrolRoomUnavailable",
    "corrections.patrolRoomRequired",
    "courseGroups.retry",
    "courseGroups.loadFailed",
    "courseGroups.refreshFailed",
    "courseGroups.accessDenied",
    "courseGroups.savedRefreshing",
    "courseGroups.savedRefreshFailed",
    "auditFilters.filterOptions",
    "auditFilters.retryReads",
    "auditFilters.loadingReads",
    "auditFilters.loadFailed",
    "auditFilters.refreshFailed",
    "auditFilters.accessDenied",
    "workflows.feedbackVisibilityLoading",
    "workflows.feedbackVisibilityUnavailable",
    "tablePatterns.noRooms",
    "tablePatterns.noSlots",
    "admin.policies.editor.titleLabel",
    "admin.policies.editor.versionLabel",
    "admin.policies.editor.bodyLabel",
    "admin.policies.editor.unsaved",
    "admin.policies.editor.refreshFailed",
    "admin.policies.editor.retryRefresh",
    "admin.users.appeals.review",
    "admin.users.appeals.message",
    "admin.users.appeals.refreshFailed",
    "admin.submissions.monthLabel",
    "admin.meetings.refreshFailed",
    "admin.landing.translation.titleLabel",
    "admin.landing.translation.bodyLabel",
    "admin.landing.addressRefreshFailed",
    "admin.landing.refreshAddress",
    "translationEditor.refreshFailed",
    "translationEditor.pageTarget.missingRecovery",
    "admin.crew.originalApplication",
    "admin.crew.originalRequest",
    "programEmail.reviewUncertain",
    "programEmail.uncertainReviewTitle",
    "programEmail.uncertainReviewFailed",
    "programEmail.uncertainReviewRefreshFailed",
    "programEmail.uncertainReviewAckFailed",
    "actionReview.galleryRevokeScenario",
    "actionReview.galleryRevoke",
    "actionReview.galleryRevoked",
    "actionReview.galleryRestore",
    "legacySignupDecline.publishedSessionRecords",
    "legacySignupDecline.requestTitle",
    "legacySignupDecline.requestConsequence",
    "legacySignupDecline.requestConfirm",
    "legacySignupDecline.actorLoading",
    "legacySignupDecline.actorLoadFailed",
    "legacySignupDecline.actorRetry",
    "legacySignupDecline.actorUnavailable",
    "legacySignupDecline.actorChanged",
    "legacySignupDecline.actorDenied",
    "admin.announcements.messageLabel",
    "tutor.announcements.dismissedTitle",
    "crew.patrol.statusLabel",
    "crew.patrol.noteLabel",
    "crew.patrol.optOut.reasonLabel",
    "workflow.requestFilterLabel",
    "workflow.requestFilter.open",
    "workflow.requestFilter.unverified",
    "workflow.requestFilter.invalid",
    "workflow.requestFilter.all",
    "accountInvitation.setupPageTitle",
    "accountInvitation.backupCodeHelp",
    "accountInvitation.backupCodeModalHelp",
    "admin.landing.news.new.titleLabel",
    "admin.landing.news.new.bodyLabel",
    "admin.landing.images.upload.fileLabel",
    "admin.landing.images.upload.altLabel",
    "admin.landing.sections.new.titleLabel",
    "admin.landing.sections.new.bodyLabel",
    "admin.landing.layout.addBlockLabel",
    "admin.landing.layout.columns.addBlockLabel",
    "admin.landing.layout.buttons.style",
    "admin.landing.pages.new.titleLabel",
    "disciplineIndicators.standingSummary",
    "disciplineIndicators.redCard",
    "disciplineIndicators.yellowCard",
    "disciplineIndicators.cardCounts",
  ];
  function messageAt(messages: unknown, path: string): unknown {
    let value = messages;
    for (const part of path.split(".")) {
      if (!value || typeof value !== "object") return undefined;
      value = (value as Record<string, unknown>)[part];
    }
    return value;
  }

  it.each(LOCALES)("provides complete recovery copy in %s", (locale) => {
    for (const path of paths) {
      const message = messageAt(bundledMessages[locale], path);
      expect(message, `${locale}: ${path}`).toBeTypeOf("string");
      expect(message, `${locale}: ${path}`).toMatch(/\S/);
      if (path.startsWith("managementRecovery.")) {
        expect(message, `${locale}: contextual section`).toContain("{section}");
      }
      if (path === "tutor.announcements.dismissedTitle") {
        expect(message, `${locale}: dismissed count`).toContain("{count}");
      }
    }
  });
});

it("keeps Coordinator decline requests distinct from direct decisions in every bundled catalog", () => {
  for (const locale of LOCALES) {
    const copy = bundledMessages[locale].legacySignupDecline;
    expect(copy.requestTitle, `${locale}: named request`).toContain("{name}");
    expect(copy.requestTitle, `${locale}: request title`).not.toBe(copy.title);
    expect(copy.requestConfirm, `${locale}: request action`).not.toBe(
      copy.confirm,
    );
    if (locale === "en") {
      expect(copy.requestConsequence).toContain("Admin or Head review");
      expect(copy.requestConsequence).toContain(
        "stay unchanged until approval",
      );
      expect(copy.requestConsequence).toContain("permanently closes");
      expect(copy.requestConsequence).toContain("history are retained");
    } else if (locale === "zh") {
      expect(copy.requestConsequence).toContain("管理员或负责人审核");
      expect(copy.requestConsequence).toContain(
        "获批前，此次报名和当前分配均保持不变",
      );
      expect(copy.requestConsequence).toContain("永久关闭");
      expect(copy.requestConsequence).toContain("历史记录将保留");
    } else {
      expect(copy.requestConsequence.trim()).not.toBe("");
      expect(copy.requestConsequence).not.toBe(copy.consequence);
      expect(copy.requestConsequence).not.toContain("Admin or Head review");
    }
  }
});
describe("bundled header translations", () => {
  it("provides every creation-risk gate and gallery message in all bundled locales", () => {
    // Bundled locales have no English fallback: the gate's safeguards and the
    // separate account-setup explanation must remain readable in every locale.
    for (const locale of LOCALES) {
      const copy = bundledMessages[locale].admin.creationRisk;
      for (const key of [
        "warning",
        "acknowledgement",
        "opensOnly",
        "cancel",
        "continue",
        "galleryTitle",
        "galleryHelp",
        "galleryKind",
        "galleryOpen",
        "galleryEditor",
        "galleryDraft",
        "galleryClose",
        "galleryTutor",
        "galleryTutee",
        "galleryPairing",
      ] as const) {
        expect(copy[key], `${locale}: creationRisk.${key}`).toMatch(/\S/);
      }
      for (const kind of ["tutor", "tutee", "pairing"] as const) {
        for (const key of ["title", "normal", "risk"] as const) {
          expect(
            copy[kind][key],
            `${locale}: creationRisk.${kind}.${key}`,
          ).toMatch(/\S/);
        }
      }
    }
  });

  it("provides scoped search, panel and save-boundary copy in all locales", () => {
    for (const locale of LOCALES) {
      const messages = bundledMessages[locale];
      for (const copy of [
        messages.rosterSearch.label,
        messages.rosterSearch.placeholder,
        messages.rosterSearch.clear,
        messages.rosterSearch.noMatches,
        messages.admin.pairings.searchTutees,
        messages.admin.announcements.create,
        messages.admin.adjustments.create,
        messages.tutor.settings.profileSyncFailed,
        ...Object.values(messages.admin.crew.panels),
        ...Object.values(messages.admin.program.panels),
        ...Object.values(messages.saveBoundary),
      ]) {
        expect(copy, `${locale}: required workflow copy`).toMatch(/\S/);
      }
      expect(messages.rosterSearch.results).toContain("{count}");
      expect(messages.rosterSearch.results).toMatch(/\{total(?:\b|,)/);
      expect(messages.admin.pairings.selectedTutees).toContain("{count}");
      expect(messages.admin.pairings.removeSelected).toContain("{name}");
    }
  });

  it("names actionable work separately from dashboard destinations in every locale", () => {
    for (const locale of LOCALES) {
      const copy = bundledMessages[locale].tutor.tasks;
      for (const key of [
        "attention",
        "navigation",
        "emptyTasks",
        "interviewSection",
        "meetingSection",
        "qualificationSection",
      ] as const) {
        expect(copy[key], `${locale}: ${key}`).toMatch(/\S/);
      }
      expect(copy.unconfirmedCount).toContain("{count}");
      expect(copy.rosterCount).toContain("{count}");
      expect(copy.attention).not.toBe(copy.navigation);
    }
  });

  it("provides named pagination and current-page context in every locale", () => {
    for (const locale of LOCALES) {
      const copy = bundledMessages[locale].workflows;
      expect(copy.pagination, `${locale} pagination name`).toMatch(/\S/);
      expect(copy.page, `${locale} current-page argument`).toContain("{page}");
    }
  });

  it("keeps contextual field and request guidance discoverable in every locale", () => {
    for (const locale of LOCALES) {
      expect(bundledMessages[locale].signupFields.requirementsHelp).toMatch(
        /\S/,
      );
      expect(bundledMessages[locale].workflow.boardGuide).toMatch(/\S/);
      expect(bundledMessages[locale].workflow.sourceGuide).toMatch(/\S/);
    }
  });

  it("provides qualification direct-review and recovery copy in every bundled locale", () => {
    for (const locale of LOCALES) {
      const copy = bundledMessages[locale].qualificationRequests;
      for (const key of [
        "approveWithoutInterview",
        "reviewTitle",
        "reviewHelp",
        "reloadReview",
        "reloadHelp",
        "decisionSaved",
        "decisionRefreshFailed",
      ] as const) {
        expect(copy[key], `${locale}: ${key}`).toMatch(/\S/);
      }
    }
    expect(en.qualificationRequests.approveWithoutInterview).toBe(
      "Approve without Interview",
    );
    expect(en.qualificationRequests.approve).not.toBe(
      en.qualificationRequests.approveWithoutInterview,
    );
  });
  it("labels every persisted tutor status and the combine-account empty state", () => {
    // New historical states must render a readable label rather than a message key.
    for (const locale of LOCALES) {
      const messages = bundledMessages[locale];
      for (const status of Object.values(TutorStatus)) {
        expect(
          messages.admin.tutorStatus[status],
          `${locale}: ${status}`,
        ).toMatch(/\S/);
      }
      expect(
        messages.combineAccounts.noCandidates,
        `${locale}: empty combine list`,
      ).toMatch(/\S/);
    }
  });

  it("limits the viewer banner to permitted management summaries", () => {
    for (const locale of LOCALES) {
      expect(bundledMessages[locale].admin.readOnly.banner, locale).toMatch(
        /\S/,
      );
    }
    // Viewer accounts can still edit their own profile and exchange permitted messages.
    // The banner must describe the management area, not promise every page or ban every write.
    expect(en.admin.readOnly.banner).toContain("management access");
    expect(en.admin.readOnly.banner).toContain("permitted summaries");
    expect(en.admin.readOnly.banner).not.toMatch(
      /everything|can't make changes/,
    );
    expect(zh.admin.readOnly.banner).toContain("管理区域");
    expect(zh.admin.readOnly.banner).toContain("允许浏览");
    expect(zh.admin.readOnly.banner).not.toMatch(/全部内容|无法进行更改/);
  });

  it("keeps every configured locale aligned with the public mobile menu", () => {
    expect(Object.keys(bundledMessages).sort()).toEqual([...LOCALES].sort());

    for (const locale of LOCALES) {
      const messages = bundledMessages[locale];
      expect(messages.landing.nav.menu, `${locale} menu label`).toMatch(/\S/);
      expect(messages.common.language, `${locale} language label`).toMatch(
        /\S/,
      );
      expect(
        messages.workflow.policyScrollHint,
        `${locale} policy reading hint`,
      ).toMatch(/\S/);
    }
  });
});

describe("English heading and navigation capitalization", () => {
  it("capitalizes content words in title-style labels", () => {
    const minorWords = new Set([
      "a",
      "an",
      "and",
      "as",
      "at",
      "but",
      "by",
      "for",
      "from",
      "in",
      "into",
      "nor",
      "of",
      "on",
      "or",
      "over",
      "the",
      "to",
      "via",
      "with",
    ]);
    const errors: string[] = [];
    // These keys contain full sentences even though their names end in Title.
    const proseTitles = new Set([
      "landing.heroTitle",
      "admin.requests.banFlagTitle",
      "survey.savedTitle",
      "survey.reviewTitle",
    ]);
    // Some rendered h1–h4, tab, panel, nav, dialog and disclosure labels use
    // domain keys instead of *Title/*Heading.
    const sectionHeadings = new Set([
      "admin.activity.hero.triage",
      "admin.summary.programTotals",
      "admin.summary.filteredSubtotal",
      "admin.interventions.staffManualIssuance",
      "admin.interventions.staffCombineSection",
      "admin.tutees.addTutee",
      "nextRecruitment.tutor",
      "nextRecruitment.tutee",
      "courseGroups.import",
      "courseGroups.groups",
      "courseGroups.levels",
      "qualificationRequests.approved",
      "qualificationRequests.history",
      "qualificationRequests.submit",
      "workflow.current",
      "workflow.assignments",
      "workflow.participation",
      "workflow.navigation",
      "workflow.boardGuide",
      "workflow.reviewHistory",
      "workflow.sourceGuide",
      "tuteePortal.needHelp",
      "tuteePortal.navigation",
      "tuteePortal.weeklyArrangements",
      "messaging.rolePermissions",
      "messaging.userOverrides",
      "messaging.inbox",
      "messaging.supervision",
      "messaging.auditHistory",
      "messaging.privacyDetails",
      "workflows.send",
      "workflows.policy",
      "workflows.calendar",
      "workflows.support",
      "workflows.schedule",
      "workflows.interviewRecords",
      "corrections.patrolHistory",
      "tutor.workspace.label",
      "tutor.workspace.schedule",
      "tutor.workspace.pairings",
      "tutor.workspace.preferences",
      "tutor.workspace.history",
      "tutor.workspace.chair",
      "tutor.tasks.attention",
      "tutor.tasks.today",
      "tutor.schedulePage.preferences",
      "tutor.schedulePage.rooms",
      "tutor.schedulePage.interviews",
      "unifiedSchedule.agenda",
      "unifiedSchedule.interviewWork",
      "unifiedSchedule.meetingWork",
      "admin.crew.panels.review",
      "admin.crew.panels.roster",
      "admin.crew.panels.patrol",
      "admin.crew.originalApplication",
      "admin.crew.originalRequest",
      "admin.program.panels.period",
      "admin.program.panels.people",
      "admin.program.panels.communication",
      "admin.program.panels.access",
      "admin.program.features.name.CREW",
      "admin.program.features.name.DISCIPLINE",
      "admin.program.features.name.MEETINGS",
      "admin.program.features.name.INTERVIEWS",
      "admin.program.features.name.SERVICE_HOURS",
      "admin.program.features.name.QUARTER_SYSTEM",
      "admin.program.features.name.VIEWER_SIGNUP",
      "admin.program.features.name.EMAIL_2FA",
      "admin.program.features.name.AUTO_ASSIGN_ROOMS",
      "recordInspector.nav",
      "recordInspector.omitted",
      "recordInspector.persisted",
      "recordInspector.recordedEvidence",
      "recordInspector.reference",
      "recordInspector.schema",
      "notificationLocks.deliveryTab",
      "notificationLocks.requiredTab",
      "public.crewSignup.newApplication",
      "public.crewSignup.checkApplication",
      "roomSchedule.combined",
      "roomSchedule.individual",
      "sessionPlanning.week",
      "sessionPlanning.needsAttendance",
      "sessionPlanning.essentialNotices",
      "sessionPlanning.requests",
      "sessionPlanning.scheduleUnavailable",
      "sessionPlanning.suggestions",
      "sessionPlanning.arrangeException",
      "sessionPlanning.calendarSubscription",
      "sessionPlanning.review",
      "helpNav.downloads",
      "signupFields.form",
      "signupFields.requirementsHelp",
      "accountInvitation.addAccess",
      "accountProfile.editProfile",
      "meetingPeriods.outside",
      "meetingPeriods.history",
      "monthlyHours.deliveryHistory",
      "monthlyHours.history",
      "monthlyHours.recipients",
      "monthlyHours.settings",
      "schoolHours.history",
      "schoolHours.recipients",
      "schoolHours.settings",
      "recovery.preview",
      "recovery.receipt",
      "recovery.blockers",
      "recovery.effects",
      "recovery.technicalDetails",
      "recruitment.preview",
      "translationEditor.review",
      "tuteeHistory.tuteeHistory",
      "tuteeHistory.tutorHistory",
      "tuteeHistory.amendments",
      "tuteeHistory.meetings",
      "tuteeHistory.createAccount",
      "tutorDetails.subjects",
      "usersDirectory.attached",
      "usersDirectory.combinedPerson",
      "usersDirectory.historical",
      "usersDirectory.memberships",
      "usersDirectory.rolesParticipation",
      "usersDirectory.pathways",
    ]);

    // Audit all heading/title keys and navigation groups; prose and locale-specific
    // casing follow their own conventions. The supervision key is also an h1.
    function visit(messages: Record<string, unknown>, prefix = "") {
      for (const [key, value] of Object.entries(messages)) {
        const path = prefix ? `${prefix}.${key}` : key;
        if (value && typeof value === "object" && !Array.isArray(value)) {
          visit(value as Record<string, unknown>, path);
          continue;
        }
        if (
          typeof value !== "string" ||
          proseTitles.has(path) ||
          !(
            /(^|\.)(?:title|heading|[^.]+(?:Title|Heading))$/.test(path) ||
            path.includes(".nav.") ||
            /\.(?:tabs|panels)\.[^.]+$/.test(path) ||
            sectionHeadings.has(path)
          )
        )
          continue;

        // ICU arguments are data, not words to capitalize in the message text.
        // Parse the ICU AST so nested plural/select headings expand cleanly and
        // keep a placeholder token so minor words before trailing {args} are not misread as last words.
        const expandIcuBranches = (nodes: MessageFormatElement[]): string[] => {
          let results = [""];
          for (const node of nodes) {
            if (node.type === ICU_TYPE.literal) {
              results = results.map((r) => r + node.value);
            } else if (node.type === ICU_TYPE.tag) {
              const inner = expandIcuBranches(node.children);
              results = results.flatMap((r) => inner.map((part) => r + part));
            } else if (
              node.type === ICU_TYPE.plural ||
              node.type === ICU_TYPE.select
            ) {
              const branches = Object.values(node.options).flatMap((opt) =>
                expandIcuBranches(opt.value),
              );
              results = results.flatMap((r) => branches.map((b) => r + b));
            } else {
              results = results.map((r) => r + "PLACEHOLDER");
            }
          }
          return results;
        };
        const branches = /[{}]/.test(value)
          ? expandIcuBranches(parseIcu(value))
          : [value];
        const hasViolation = branches.some((branch) => {
          const words = [
            ...branch.matchAll(
              /(?:PLACEHOLDER(?:['’]s)?|[A-Za-z]+(?:['’][A-Za-z]+)?)/g,
            ),
          ].map(([word]) => word);
          return words.some(
            (word, index) =>
              !word.startsWith("PLACEHOLDER") &&
              (index === 0 ||
                index === words.length - 1 ||
                !minorWords.has(word.toLowerCase())) &&
              /^[a-z]/.test(word),
          );
        });
        if (hasViolation) errors.push(`${path}: ${value}`);
      }
    }

    visit(en);
    expect(errors).toEqual([]);
    expect(en.messaging.supervision).toBe("Message Supervision");
    expect(en.signupFields.title).toBe("Signup Forms");
    expect(en.tutor.workspace.history).toBe("History & Hours");
    expect(en.tutor.workspace.chair).toBe("Interviews");
    expect(zh.tutor.workspace.chair).toBe("面试");
    expect(en.unifiedSchedule.interviewHelp).toContain("Interviews tab");
    expect(zh.unifiedSchedule.interviewHelp).toContain("“面试”标签页");
    for (const locale of LOCALES) {
      const m = bundledMessages[locale];
      expect(
        m.tutor.interviews.workspaceHelp,
        `${locale}: tutor.interviews.workspaceHelp`,
      ).toMatch(/\S/);
      expect(
        m.interviewReview.noAssignedInterviews,
        `${locale}: interviewReview.noAssignedInterviews`,
      ).toMatch(/\S/);
    }
    expect(en.admin.crew.panels.patrol).toBe("Patrol Settings");
    expect(en.recordInspector.nav).toBe("Database Records");
  });
});

describe("copy quality and EN/ZH consistency regressions (#825-#828)", () => {
  it("contains no corrupted mojibake strings and fixes 2FA verifying punctuation", () => {
    function scan(obj: Record<string, unknown>, locale: string, prefix = "") {
      for (const [k, v] of Object.entries(obj)) {
        const p = prefix ? `${prefix}.${k}` : k;
        if (typeof v === "string") {
          expect(v, `${locale}:${p}`).not.toMatch(/\?{2,}|\uFFFD/);
        } else if (v && typeof v === "object" && !Array.isArray(v)) {
          scan(v as Record<string, unknown>, locale, p);
        }
      }
    }
    scan(en, "en");
    scan(zh, "zh");
    expect(en.auth.twoFactor.verifying).toBe("Verifying…");
    expect(zh.auth.twoFactor.title).toBe("验证码");
  });

  it("keeps attendance labels free of raw asterisks and provides new UI keys in every locale", () => {
    for (const locale of LOCALES) {
      const m = bundledMessages[locale];
      expect(m.tutor.attendance.comments).not.toMatch(/\*$/);
      expect(m.tutor.attendance.tutorAbsentReason).not.toMatch(/\*$/);
      expect(m.signupAppeal.action.trim()).not.toBe("");
      expect(m.messaging.privacyDetails.trim()).not.toBe("");
      for (const section of [
        m.admin.nav.sections.home,
        m.admin.nav.sections.toDo,
        m.admin.nav.sections.toDoReadOnly,
        m.admin.nav.sections.people,
        m.admin.nav.sections.sessions,
        m.admin.nav.sections.setup,
        m.admin.nav.sections.reportsData,
      ]) {
        expect(section.trim()).not.toBe("");
      }
      const t = createTranslator({
        locale,
        messages: { adminNavigation: m.adminNavigation },
      });
      expect(t("adminNavigation.pendingCount", { count: 3 })).toContain("3");
      expect(m.admin.dashboard.needsAttention.viewActivity.trim()).not.toBe("");
    }
  });

  it("keeps Chinese register and core vocabulary consistent", () => {
    const zhValues: string[] = [];
    const enValues: string[] = [];
    function collect(obj: Record<string, unknown>, out: string[]) {
      for (const v of Object.values(obj)) {
        if (typeof v === "string") out.push(v);
        else if (v && typeof v === "object" && !Array.isArray(v)) {
          collect(v as Record<string, unknown>, out);
        }
      }
    }
    collect(zh, zhValues);
    collect(en, enValues);
    for (const text of zhValues) {
      expect(text).not.toContain("您");
      expect(text).not.toContain("账户");
      expect(text).not.toContain("载入");
      expect(text).not.toContain("服务时长");
      expect(text).not.toContain("巡视");
      expect(text).not.toContain("结对");
      expect(text).not.toMatch(/（选填）|（可选）/);
      expect(text).not.toMatch(/\bHEAD\b/);
    }
    for (const text of enValues) {
      expect(text).not.toMatch(/\(optional\)/i);
      expect(text).not.toMatch(/\bHEAD\b/);
    }
    expect(en.admin.tuteeRequests.kind.VOLUNTARY).toBe("Withdrawal");
    expect(en.admin.tuteeRequests.removedHeading).toBe("Removed & Withdrawn");
    expect(en.admin.tuteeRequests.removedOptOut).toBe(
      "Withdrawn (via {tutor})",
    );
    for (const locale of LOCALES) {
      const m = bundledMessages[locale];
      expect(m.auth.twoFactor.resend.trim()).not.toBe("");
      expect(m.auth.twoFactor.resendCooldown).toContain("{seconds}");
      expect(m.auth.twoFactor.resent.trim()).not.toBe("");
      expect(m.auth.twoFactor.expired.trim()).not.toBe("");
      expect(m.auth.twoFactor.resendLimitReached.trim()).not.toBe("");
      expect(m.auth.twoFactor.resendCooldownError.trim()).not.toBe("");
      expect(m.auth.reset.errors.invalidLink.trim()).not.toBe("");
      expect(m.auth.reset.errors.mismatch.trim()).not.toBe("");
      expect(m.auth.reset.errors.rateLimited.trim()).not.toBe("");
      expect(m.auth.onboarding.rateLimited).toMatch(/\{seconds(?:\b|,)/);
    }
  });
});

describe("catalog regressions (#749, #769, #771, #774)", () => {
  it("pluralizes Service Hours hiddenInactive cleanly for singular and plural counts (#769)", () => {
    const tEn = createTranslator({
      locale: "en",
      messages: { admin: { summary: en.admin.summary } },
    });
    expect(tEn("admin.summary.hiddenInactive", { count: 1 })).toBe(
      "1 inactive tutor with records is hidden by the status filter.",
    );
    expect(tEn("admin.summary.hiddenInactive", { count: 2 })).toBe(
      "2 inactive tutors with records are hidden by the status filter.",
    );
    for (const locale of LOCALES) {
      const t = createTranslator({
        locale,
        messages: { admin: { summary: bundledMessages[locale].admin.summary } },
      });
      expect(t("admin.summary.hiddenInactive", { count: 1 })).toContain("1");
      expect(t("admin.summary.hiddenInactive", { count: 3 })).toContain("3");
    }
  });

  it("clarifies Tutor Status Requests reentry review vs approval effect and avoids hardcoded one-week cooldowns across all locales (#771, #1500)", () => {
    expect(en.admin.tutorRequests.help).toContain("cooldown");
    expect(en.admin.tutorRequests.help).not.toMatch(/one-week|one week/i);
    expect(en.admin.tutorRequests.help).toContain("review reentry");
    expect(en.admin.tutorRequests.help).toContain("after approval");
    expect(en.admin.tutorRequests.help).not.toContain("reentry is immediate");
    expect(zh.admin.tutorRequests.help).toContain("冷静期");
    expect(zh.admin.tutorRequests.help).not.toContain("一周");
    expect(zh.admin.tutorRequests.help).toContain("立即审核");
    expect(zh.admin.tutorRequests.help).toContain("审批通过后生效");
    expect(zh.admin.tutorRequests.help).not.toContain("立即生效");

    for (const locale of LOCALES) {
      const m = bundledMessages[locale];
      for (const fixed of [
        m.tutor.settings.optOutHelp,
        m.tutor.settings.optOutReviewHelp,
        m.tutor.pairings.removalHelp,
        m.tutor.tasks.confirmRemoval,
        m.tutor.tasks.removalSubmitted,
        m.admin.tutorRequests.help,
        m.admin.tutorRequests.notYet,
        m.admin.tuteeRequests.pendingHelp,
      ]) {
        expect(fixed.trim(), `${locale}: ${fixed}`).not.toBe("");
        expect(fixed, `${locale}: no hardcoded one-week or 7-day`).not.toMatch(
          /one-week|one week|seven-day|7-day|7 days|7 días|7 jours|7 Tage|7-tägig|7ήμερο|7 ημερών|7日間|7일|一周|七天|7 天|1週間|1주일|일주일|einwöchig|μίας εβδομάδας|una semana|une semaine/i,
        );
      }

      const t = createTranslator({
        locale,
        messages: { tutor: { settings: m.tutor.settings } },
      });
      for (const days of [0, 1, 2, 7] as const) {
        const help = t("tutor.settings.optOutHelpWithCooldown", { days });
        const review = t("tutor.settings.optOutReviewHelpWithCooldown", {
          days,
        });
        expect(help.trim(), `${locale} help (${days}d)`).not.toBe("");
        expect(review.trim(), `${locale} review (${days}d)`).not.toBe("");
        if (days > 0) {
          expect(help, `${locale} help (${days}d)`).toContain(String(days));
          expect(review, `${locale} review (${days}d)`).toContain(String(days));
        } else {
          expect(help, `${locale} help (0d)`).not.toContain("0");
          expect(review, `${locale} review (0d)`).not.toContain("0");
        }
      }
    }
  });

  it("provides distinct first-time calendar creation help and password-code delivery failure copy across all locales (#774, #749)", () => {
    for (const locale of LOCALES) {
      const m = bundledMessages[locale];
      expect(m.sessionPlanning.calendarCreateHelp.trim()).not.toBe("");
      expect(m.sessionPlanning.calendarCreateHelp).not.toBe(
        m.sessionPlanning.calendarRotateHelp,
      );
      expect(m.account.password.deliveryFailed.trim()).not.toBe("");
    }
    expect(zh.account.password.deliveryFailed).not.toMatch(/[A-Za-z]/);
  });

  it("keeps every management sidebar label aligned with its page H1 and standardized glossary terms (#927)", () => {
    const readKey = (obj: Record<string, unknown>, path: string): unknown =>
      path
        .split(".")
        .reduce<unknown>(
          (acc, key) =>
            acc && typeof acc === "object"
              ? (acc as Record<string, unknown>)[key]
              : undefined,
          obj,
        );

    const navToHeadingPairs: readonly [string, string][] = [
      ["admin.nav.links.dashboard", "admin.dashboard.title"],
      ["admin.nav.links.announcements", "admin.announcements.title"],
      ["admin.nav.links.activity", "admin.activity.title"],
      ["admin.nav.links.signupRequests", "admin.requests.title"],
      ["admin.nav.links.tutorApplications", "admin.applications.title"],
      ["admin.nav.links.tutorRequests", "admin.tutorRequests.title"],
      ["admin.nav.links.tuteeRequests", "admin.tuteeRequests.title"],
      ["admin.nav.links.sessionFlags", "admin.sessionFlags.title"],
      ["admin.nav.links.crewReview", "admin.crewReview.title"],
      ["admin.nav.links.tutorRoster", "admin.tutors.title"],
      ["admin.nav.links.tuteeRoster", "admin.tutees.title"],
      ["admin.nav.links.crew", "admin.crew.title"],
      ["admin.nav.links.usersRoles", "admin.users.title"],
      ["admin.nav.links.registrationCodes", "admin.registrationCodes.title"],
      ["admin.nav.links.pairings", "admin.pairings.title"],
      ["admin.nav.links.attendance", "admin.submissions.title"],
      ["admin.nav.links.serviceHours", "admin.summary.title"],
      ["admin.nav.links.hourAdjustments", "admin.adjustments.title"],
      ["admin.nav.links.tutorMeetings", "admin.meetings.title"],
      ["admin.nav.links.tuteeDiscipline", "admin.cards.title"],
      ["admin.nav.links.program", "admin.program.title"],
      ["admin.nav.links.timeSlots", "admin.timeslots.title"],
      ["admin.nav.links.coursesLevels", "courseGroups.title"],
      ["admin.nav.links.rooms", "admin.rooms.title"],
      ["admin.nav.links.landing", "admin.landing.title"],
      ["admin.nav.links.policyDocuments", "admin.policies.title"],
      ["admin.nav.links.reports", "admin.reports.title"],
      ["admin.nav.links.auditLog", "admin.audit.title"],
      ["recordInspector.nav", "recordInspector.title"],
    ];

    for (const locale of LOCALES) {
      const m = bundledMessages[locale] as unknown as Record<string, unknown>;
      for (const [navKey, headingKey] of navToHeadingPairs) {
        expect(
          readKey(m, navKey),
          `${locale}: ${navKey} === ${headingKey}`,
        ).toBe(readKey(m, headingKey));
      }
      expect(readKey(m, "admin.nav.links.history")).toBeUndefined();
    }

    // Concept glossary & concise Needs Attention summary label guards.
    expect(en.admin.activity.counters.unverifiedSignups).toBe(
      "Unverified Signups",
    );
    expect(en.admin.activity.counters.unmatchedSignups).toBe(
      "Unmatched Signups",
    );
    expect(en.admin.activity.counters.signupReviews).toBe("Signup Reviews");
    expect(en.admin.activity.counters.openApplications).toBe(
      "Tutor Applications",
    );
    expect(en.admin.nav.sections.home).toBe("Home");
    expect(en.admin.nav.sections.toDo).toBe("Action Queue");
    expect(en.admin.nav.sections.toDoReadOnly).toBe("Requests");
    expect(en.admin.nav.sections.people).toBe("Members");
    expect(en.admin.nav.sections.sessions).toBe("Sessions");
    expect(en.admin.nav.sections.setup).toBe("Configuration");
    expect(en.admin.nav.sections.reportsData).toBe("Reports & Data");
    expect(en.admin.activity.counters.tutorRequests).toBe("Tutor Status");
    expect(en.admin.activity.counters.tuteeRequests).toBe("Tutee Withdrawals");
    expect(en.admin.activity.counters.cardsToReview).toBe("Discipline Cards");
    expect(en.admin.activity.counters.crewRequests).toBe("Crew Status");
    expect(en.admin.activity.counters.accountAppeals).toBe("Account Appeals");
    expect(en.admin.activity.panels.tuteeRequests.title).toBe(
      "Pending Tutee Withdrawals",
    );
    expect(en.admin.activity.counters.recentSurveys).toBe("Recent Submissions");
    expect(en.admin.activity.panels.surveys.title).toBe(
      "Recent Attendance Submissions",
    );
    expect(zh.admin.activity.counters.recentSurveys).toBe("最近提交");
    expect(zh.admin.activity.panels.surveys.title).toBe("最近考勤提交");
    for (const [key, value] of Object.entries(en.admin.activity.counters)) {
      expect(value, `admin.activity.counters.${key} Title Case`).toMatch(
        /^[A-Z][A-Za-z]*(?: (?:[A-Z][A-Za-z]*|of|to|and|or))*$/,
      );
    }
    expect(en.admin.dashboard.pipeline).toEqual({
      title: "Current Tutees",
      active: "Active",
      pending: "Pending",
    });
    expect(zh.admin.dashboard.pipeline).toEqual({
      title: "当前学习伙伴",
      active: "活跃",
      pending: "待处理",
    });
    for (const locale of LOCALES) {
      const pipeline = bundledMessages[locale].admin.dashboard.pipeline as Record<
        string,
        unknown
      >;
      expect(Object.keys(pipeline).sort()).toEqual([
        "active",
        "pending",
        "title",
      ]);
      for (const field of ["title", "active", "pending"] as const) {
        expect(pipeline[field], `${locale}: admin.dashboard.pipeline.${field}`).toBeTypeOf("string");
        expect(
          String(pipeline[field]).trim(),
          `${locale}: admin.dashboard.pipeline.${field}`,
        ).not.toBe("");
      }
    }
  });

  it("provides required profile completion copy and Title Case headings across all locales", () => {
    expect(en.profileCompletion.title).toBe("Complete Required Information");
    expect(en.profileCompletion.sections).toEqual({
      username: "Username",
      name: "Name",
      academics: "Academic Details",
      availability: "Time Availability",
      preferredSessions: "Preferred Sessions",
    });
    for (const locale of LOCALES) {
      const m = bundledMessages[locale];
      const t = createTranslator({
        locale,
        messages: { profileCompletion: m.profileCompletion },
      });
      expect(m.profileCompletion.title.trim()).not.toBe("");
      expect(m.profileCompletion.proceed.trim()).not.toBe("");
      expect(m.profileCompletion.usernameHelp.trim()).not.toBe("");
      expect(m.profileCompletion.selectPreferredSessions.trim()).not.toBe("");
      expect(m.profileCompletion.refreshFailed.trim()).not.toBe("");
      expect(m.profileCompletion.retryRefresh.trim()).not.toBe("");
      expect(m.profileCompletion.loadError.trim()).not.toBe("");
      expect(t("profileCompletion.progress", { ready: 1, total: 3 })).toContain(
        "1",
      );
      expect(t("profileCompletion.slotsSelected", { count: 2 })).toContain("2");
      expect(
        t("profileCompletion.previousAcademics", {
          grade: 10,
          year: "25-26",
          currentYear: "26-27",
        }),
      ).toContain("26-27");
    }
  });

  it("uses Access & Membership as the 4th unified account section label across all bundled locales (#928)", () => {
    expect(en.account.sections.access).toBe("Access & Membership");
    expect(zh.account.sections.access).toBe("权限与成员资格");
    for (const locale of LOCALES) {
      const sections = bundledMessages[locale].account.sections;
      expect(sections.profile.trim()).not.toBe("");
      expect(sections.security.trim()).not.toBe("");
      expect(sections.notifications.trim()).not.toBe("");
      expect(sections.access.trim()).not.toBe("");
    }
  });

  it("keeps concise dropdown, status, heading, and policy-confirmation labels free of redundant dash suffixes", () => {
    expect(en.assignmentQualification.unqualified).toBe("Not qualified");
    expect(zh.assignmentQualification.unqualified).toBe("未具备资格");
    expect(en.scheduledRefresh.statusReady).toBe("Scheduled");
    expect(en.scheduledRefresh.statusDue).toBe("Scheduled time reached");
    expect(en.admin.requests.notSigned).toBe("Not signed");
    expect(en.approvals.effects.REJECTED).toBe("Not applied.");
    expect(en.approvals.effects.CANCELLED).toBe("Not applied.");
    expect(en.tutorUpcoming.title).toBe("Upcoming");
    expect(en.tutorUpcoming.interviewsTitle).toBe("Upcoming Interviews");
    expect(en.public.policy.done).toBe("I've read this");
    for (const locale of LOCALES) {
      const m = bundledMessages[locale];
      expect(m.admin.tutorRequests.cooldownDone).toBe(
        m.admin.crew.cooldownDone,
      );
      for (const value of [
        m.assignmentQualification.unqualified,
        m.scheduledRefresh.statusReady,
        m.scheduledRefresh.statusDue,
        m.admin.tutorRequests.cooldownDone,
        m.admin.requests.notSigned,
        m.approvals.effects.REJECTED,
        m.approvals.effects.CANCELLED,
        m.tutorUpcoming.title,
        m.tutorUpcoming.interviewsTitle,
        m.public.policy.done,
      ]) {
        expect(value.trim(), `${locale}: ${value}`).not.toBe("");
        expect(value, `${locale}: ${value}`).not.toContain("—");
      }
    }
  });

  it("keeps attendance reason labels free of parenthetical requirement markers and translates discipline indicators in every locale (#1041, #1054)", () => {
    expect(en.tutor.attendance.reasonRequired).toBe("Reason");
    expect(zh.tutor.attendance.reasonRequired).toBe("原因");
    for (const locale of LOCALES) {
      const m = bundledMessages[locale];
      const reason = m.tutor.attendance.reasonRequired;
      expect(reason.trim(), `${locale}: reasonRequired`).not.toBe("");
      expect(reason, `${locale}: no ASCII parens`).not.toContain("(");
      expect(reason, `${locale}: no fullwidth parens`).not.toContain("（");

      const t = createTranslator({
        locale,
        messages: { disciplineIndicators: m.disciplineIndicators },
      });
      const summary = t("disciplineIndicators.standingSummary", {
        red: 1,
        yellow: 2,
        filled: 5,
        total: 6,
      });
      expect(summary, `${locale}: standingSummary`).toContain("1");
      expect(summary, `${locale}: standingSummary`).toContain("2");
      expect(summary, `${locale}: standingSummary`).toContain("5");
      expect(summary, `${locale}: standingSummary`).toContain("6");

      const counts = t("disciplineIndicators.cardCounts", {
        red: 1,
        yellow: 2,
      });
      expect(counts, `${locale}: cardCounts`).toContain("1");
      expect(counts, `${locale}: cardCounts`).toContain("2");
      expect(
        m.disciplineIndicators.redCard.trim(),
        `${locale}: redCard`,
      ).not.toBe("");
      expect(
        m.disciplineIndicators.yellowCard.trim(),
        `${locale}: yellowCard`,
      ).not.toBe("");
    }
  });
});

describe("cross-locale ICU parity, untranslated-English guards, and R2 copy accuracy (#1144, #1145)", () => {
  function flattenMessages(
    obj: Record<string, unknown>,
    prefix = "",
    out: Record<string, string> = {},
  ): Record<string, string> {
    for (const [key, value] of Object.entries(obj)) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (value && typeof value === "object" && !Array.isArray(value)) {
        flattenMessages(value as Record<string, unknown>, path, out);
      } else if (typeof value === "string") {
        out[path] = value;
      }
    }
    return out;
  }

  const flatByLocale = Object.fromEntries(
    LOCALES.map((locale) => [
      locale,
      flattenMessages(
        bundledMessages[locale] as unknown as Record<string, unknown>,
      ),
    ]),
  ) as Record<Locale, Record<string, string>>;

  const enFlat = flatByLocale.en;
  const nonEnLocales = LOCALES.filter(
    (locale): locale is Exclude<Locale, "en"> => locale !== "en",
  );
  const extraLocales: readonly Locale[] = ["es", "fr", "de", "ja", "ko", "el"];
  const nonLatinLocales: readonly Locale[] = ["zh", "ja", "ko", "el"];

  it("enforces compatible ICU placeholders and argument kinds across all 8 bundled locales (#1144)", () => {
    const failures: string[] = [];
    for (const locale of nonEnLocales) {
      const catalog = flatByLocale[locale];
      for (const [key, source] of Object.entries(enFlat)) {
        const translated = catalog[key];
        if (translated === undefined) {
          failures.push(`${locale}:${key} missing`);
          continue;
        }
        const compat = translationMessageCompatibility(source, translated);
        if (!compat.compatible) {
          failures.push(`${locale}:${key} -> ${JSON.stringify(compat)}`);
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it("rejects untranslated English fallback strings in non-English bundled catalogs (#1144)", () => {
    // Explicit minimal allowlist for proper nouns, tokens, codes, email placeholders,
    // and genuine cross-script/Latin-script loanwords that intentionally match English.
    const globalTokenAllowlist = new Set([
      "admin.program.confirmPlaceholder", // literal "REFRESH"
      "admin.applications.qual.ap", // "AP {score}"
      "admin.reports.csv", // "CSV"
      "admin.rooms.timePlaceholder", // standard 24-hour "HH:MM" format token
    ]);

    const phraseAllowlistByLocale: Partial<Record<Locale, Set<string>>> = {
      zh: new Set([
        "auth.register.step.email.placeholder",
        "admin.registrationCodes.emailPlaceholder",
      ]),
      ja: new Set([
        "auth.register.step.email.placeholder",
        "admin.registrationCodes.emailPlaceholder",
        "admin.landing.sections.slug.placeholder",
      ]),
      ko: new Set([
        "auth.register.step.email.placeholder",
        "admin.registrationCodes.emailPlaceholder",
      ]),
      el: new Set([
        "auth.register.step.email.placeholder",
        "admin.registrationCodes.emailPlaceholder",
        "admin.program.features.name.EMAIL_2FA",
        "monthlyHours.emailHtmlTab",
        "schoolHours.emailHtml",
      ]),
      es: new Set(["schoolHours.rawChangeDuration"]),
      fr: new Set([
        "admin.activity.panels.tutorApplications.votes",
        "admin.applications.na",
        "schoolHours.rawChangeDuration",
        "helpNav.guideCount", // French cognate "guide" / "guides"
      ]),
      de: new Set(["admin.landing.layout.blockTypes.RICH_TEXT"]),
    };

    const nonLatinExactAllowlist: Record<
      "zh" | "ja" | "ko" | "el",
      Set<string>
    > = {
      zh: new Set([
        ...globalTokenAllowlist,
        "auth.register.step.email.placeholder",
        "admin.history.s1",
        "admin.history.s2",
        "admin.registrationCodes.emailPlaceholder",
        "emailPreferences.english",
      ]),
      ja: new Set([
        ...globalTokenAllowlist,
        "auth.register.step.email.placeholder",
        "admin.activity.panels.surveys.hours",
        "admin.registrationCodes.emailPlaceholder",
        "admin.landing.sections.slug.placeholder",
      ]),
      ko: new Set([
        ...globalTokenAllowlist,
        "auth.register.step.email.placeholder",
        "admin.activity.panels.surveys.hours",
        "admin.registrationCodes.emailPlaceholder",
      ]),
      el: new Set([
        ...globalTokenAllowlist,
        "auth.register.step.email.placeholder",
        "admin.tutors.phEmail",
        "admin.tutors.colEmail",
        "admin.requests.banField.email",
        "admin.program.features.name.EMAIL_2FA",
        "admin.users.columns.email",
        "admin.registrationCodes.emailPlaceholder",
        "admin.registrationCodes.colEmail",
        "public.signup.fields.email",
        "public.crewSignup.fields.email",
        "public.viewerSignup.fields.email",
        "profileCorrection.email",
        "workflows.email",
        "workflow.emailStatus",
        "auditEventDetails.presentation.fields.emailEnabled",
        "accountProfile.emailTitle",
        "notificationPreferences.email",
        "notificationPreferences.emailFor",
        "monthlyHours.emailHtmlTab",
        "schoolHours.emailHtml",
      ]),
    };

    // Extract rendered literal prose from the ICU AST (including nested plural/select
    // branches and rich-text tags) so placeholders and ICU keywords never mask or
    // distort untranslated English detection.
    const ICU_SYNTAX_RE = /[{<>'#]/;
    const collectLiterals = (
      nodes: MessageFormatElement[],
      parts: string[],
    ): void => {
      for (const node of nodes) {
        if (node.type === ICU_TYPE.literal) {
          parts.push(node.value);
        } else if (node.type === ICU_TYPE.tag) {
          collectLiterals(node.children, parts);
        } else if (
          node.type === ICU_TYPE.plural ||
          node.type === ICU_TYPE.select
        ) {
          for (const option of Object.values(node.options)) {
            collectLiterals(option.value, parts);
          }
        }
      }
    };
    const extractLiteralWords = (text: string) => {
      const raw = ICU_SYNTAX_RE.test(text)
        ? (() => {
            const parts: string[] = [];
            collectLiterals(parseIcu(text), parts);
            return parts.join(" ");
          })()
        : text;
      return raw.replace(/[^A-Za-z0-9]+/g, " ").trim();
    };

    // 1. No key with Latin text may stay verbatim-English across all 6 additional locales.
    const identicalInAllSix: string[] = [];
    for (const [key, enVal] of Object.entries(enFlat)) {
      const stripped = extractLiteralWords(enVal);
      if (!/[A-Za-z]/.test(stripped)) continue;
      if (globalTokenAllowlist.has(key)) continue;
      if (extraLocales.every((locale) => flatByLocale[locale][key] === enVal)) {
        identicalInAllSix.push(`${key} = ${JSON.stringify(enVal)}`);
      }
    }
    expect(identicalInAllSix).toEqual([]);

    // 2. Every non-English locale must translate multi-word / phrase-length strings.
    const untranslatedPhrases: string[] = [];
    for (const locale of nonEnLocales) {
      const allowed = phraseAllowlistByLocale[locale];
      for (const [key, enVal] of Object.entries(enFlat)) {
        if (flatByLocale[locale][key] !== enVal) continue;
        if (globalTokenAllowlist.has(key) || allowed?.has(key)) continue;
        const stripped = extractLiteralWords(enVal);
        const latinWords = stripped
          .split(/\s+/)
          .filter((token) => /[A-Za-z]/.test(token));
        if (latinWords.length >= 2 || stripped.length >= 15) {
          untranslatedPhrases.push(
            `${locale}:${key} = ${JSON.stringify(enVal)}`,
          );
        }
      }
    }
    expect(untranslatedPhrases).toEqual([]);

    // 3. Non-Latin locales (zh/ja/ko/el) must not leave even single-word Latin keys verbatim-English.
    const untranslatedNonLatin: string[] = [];
    for (const locale of nonLatinLocales) {
      const allowed =
        nonLatinExactAllowlist[locale as "zh" | "ja" | "ko" | "el"];
      for (const [key, enVal] of Object.entries(enFlat)) {
        if (flatByLocale[locale][key] !== enVal) continue;
        const stripped = extractLiteralWords(enVal);
        if (!/[A-Za-z]/.test(stripped)) continue;
        if (allowed.has(key)) continue;
        untranslatedNonLatin.push(
          `${locale}:${key} = ${JSON.stringify(enVal)}`,
        );
      }
    }
    expect(untranslatedNonLatin).toEqual([]);
  });

  it("keeps qualification reload, CAPTCHA scope, translation permissions, session-flag enums, and period/timezone copy accurate (#1145)", () => {
    // 1. Reload clears the typed note (qualification-review.tsx).
    expect(en.qualificationRequests.reloadHelp).not.toMatch(/note is kept/i);
    expect(en.qualificationRequests.reloadHelp).toMatch(/clears/i);
    expect(zh.qualificationRequests.reloadHelp).not.toContain("已保留");
    expect(zh.qualificationRequests.reloadHelp).toContain("清空");

    // 2. CAPTCHA protects Crew applications in addition to tutee and viewer signups.
    expect(en.captcha.scope).toMatch(/\bCrew\b/);
    expect(zh.captcha.scope).toContain("巡查队");

    // 3. Editing translations requires explicit Translator access even for management roles.
    expect(en.admin.users.translateDefaultHint).not.toMatch(/can always edit/i);
    expect(zh.admin.users.translateDefaultHint).not.toContain("始终可以编辑");

    // 4. Session flag enum badges and filter options agree across every bundled locale.
    for (const locale of LOCALES) {
      const m = bundledMessages[locale];
      for (const state of [
        "PENDING",
        "DISMISSED",
        "WARNED",
        "PENALIZED",
        "ESCALATED",
      ] as const) {
        expect(
          m.admin.sessionFlags.state[state],
          `${locale}: sessionFlags.state.${state} === states.${state}`,
        ).toBe(m.admin.sessionFlags.states[state]);
      }
    }

    // 5. Mode- and timezone-aware keys avoid hardcoded quarter / UTC+8 assumptions.
    const periodAndZoneKeys = [
      "sessionPlanning.refreshBoundary",
      "sessionPlanning.dateAfterQuarterEnd",
      "sessionPlanning.extraQuarterEndHelp",
      "unifiedSchedule.noExtraSource",
      "unifiedSchedule.noExtraAfterQuarterEnd",
      "tutorWorkload.staffHelp",
      "approvals.review.operations.program_setPeriodEndDate",
      "programEndDate.help",
      "programEndDate.loading",
      "programEndDate.extraCutoffHint",
      "programEndDate.clearedDate",
      "workflow.approveAbortConsequences",
      "admin.meetings.subtitle",
      "admin.meetings.autoSortHint",
      "admin.tuteeRequests.removedHelp",
      "admin.tuteeRequests.studentHelp",
      "admin.tuteeRequests.wholeProgram",
      "admin.requests.banFlagTitle",
      "corrections.schoolTime",
      "admin.program.signupWindow.timeZone",
      ...Object.keys(enFlat).filter(
        (k) =>
          k.startsWith("signupTransition.") || k.startsWith("signupBanner."),
      ),
    ];
    const hardcodedRe =
      /quarter|trimestre|quartal|四半期|분기|τρίμηνο|季度|学季|UTC\+8|China Standard|北京时间|中国标准/i;
    for (const locale of LOCALES) {
      for (const key of periodAndZoneKeys) {
        expect(
          flatByLocale[locale][key],
          `${locale}:${key} must stay period- and timezone-agnostic`,
        ).not.toMatch(hardcodedRe);
      }
    }

    // 6. Chinese service-hour keys use 时数 rather than 时长.
    expect(zh.admin.adjustments.subtitle).not.toContain("时长");
    expect(zh.admin.reports.sections.adjustments).toBe("时数调整");
    expect(zh.admin.reports.stat.total).toBe("总时数");
    expect(zh.approvals.review.fields.penaltyHours).toBe("扣除时数");
    expect(zh.auditEventDetails.presentation.fields.penaltyHours).toBe(
      "扣除时数",
    );
    expect(zh.tuteeHistory.amendments).toBe("时数调整");
    expect(zh.accountDeletion.counts.patrols).toBe("巡查记录");
    expect(zh.accountDeletion.counts.observations).toBe("巡查观察记录");
    expect(zh.accountDeletion.counts.creditWindows).toBe("巡查时数窗口");
  });
});

describe("UI copy regressions (#1056)", () => {
  const flattenMessages = (
    node: unknown,
    prefix = "",
  ): Array<[string, string]> => {
    if (typeof node === "string") return [[prefix, node]];
    if (!node || typeof node !== "object") return [];
    const entries: Array<[string, string]> = [];
    for (const [k, v] of Object.entries(node)) {
      const next = prefix ? `${prefix}.${k}` : k;
      entries.push(...flattenMessages(v, next));
    }
    return entries;
  };

  it("omits embedded (required) markers across all bundled locales on labelled fields", () => {
    const markerPattern =
      /\((?:required|obligatori[oa]|requise?|obligatoire|erforderlich|필수|απαιτείται|υποχρεωτική)\)|（(?:必填|必須)）/i;
    for (const locale of LOCALES) {
      const m = bundledMessages[locale];
      for (const [key, value] of [
        ["approvals.review.noteRequired", m.approvals.review.noteRequired],
        ["tutor.attendance.reasonRequired", m.tutor.attendance.reasonRequired],
        [
          "tutor.interviews.decisionCommentPlaceholder",
          m.tutor.interviews.decisionCommentPlaceholder,
        ],
      ] as const) {
        expect(value.trim(), `${locale}.${key}`).not.toBe("");
        expect(value, `${locale}.${key}`).not.toMatch(markerPattern);
      }
    }
    for (const [key, value] of flattenMessages(en)) {
      expect(value, `en.${key}`).not.toMatch(/\(required\)/i);
    }
    for (const [key, value] of flattenMessages(zh)) {
      expect(value, `zh.${key}`).not.toMatch(/（必填）|\(必填\)/);
    }
  });

  it("omits parenthetical (Last Resort) suffixes on warning-framed intervention headings across all bundled locales", () => {
    const markerPattern =
      /[(（]\s*(?:last[\s-]+resort|letzte[rs]?\s+(?:ausweg|mittel)|(?:έσχατη|τελευταία)\s+λύση|último\s+recurso|dernier\s+recours|최후(?:의)?\s*수단|最後(?:の)?手段|最終手段|最后(?:的)?手段)\s*[)）]/i;
    expect(en.admin.interventions.staffManualIssuance).toBe(
      "Manual Invitation Code",
    );
    expect(en.admin.interventions.staffCombineSection).toBe(
      "Combine Duplicate Records",
    );
    expect(zh.admin.interventions.staffManualIssuance).toBe("手动签发邀请码");
    expect(zh.admin.interventions.staffCombineSection).toBe("合并重复记录");
    for (const locale of LOCALES) {
      const m = bundledMessages[locale];
      for (const [key, value] of [
        [
          "admin.interventions.staffManualIssuance",
          m.admin.interventions.staffManualIssuance,
        ],
        [
          "admin.interventions.staffCombineSection",
          m.admin.interventions.staffCombineSection,
        ],
      ] as const) {
        expect(value.trim(), `${locale}.${key}`).not.toBe("");
        expect(value, `${locale}.${key}`).not.toMatch(markerPattern);
        expect(value, `${locale}.${key}`).not.toContain("(");
        expect(value, `${locale}.${key}`).not.toContain("（");
      }
      for (const [key, value] of flattenMessages(m)) {
        expect(value, `${locale}.${key}`).not.toMatch(markerPattern);
      }
    }
  });

  it("omits internal snapshot jargon from user-facing UI copy across all bundled locales", () => {
    const jargonPattern =
      /\bsnapshot\b|快照|instantánea|instantané|Momentaufnahme|スナップショット|스냅샷|στιγμιότυπο/i;
    for (const locale of LOCALES) {
      const m = bundledMessages[locale];
      for (const [key, value] of [
        [
          "translationEditor.pageTarget.currentHelp",
          m.translationEditor.pageTarget.currentHelp,
        ],
        ["approvals.review.updateHelp", m.approvals.review.updateHelp],
        ["approvals.review.noFieldChanges", m.approvals.review.noFieldChanges],
        ["schoolCalendar.currentCalendar", m.schoolCalendar.currentCalendar],
        ["monthlyHours.snapshot", m.monthlyHours.snapshot],
        ["monthlyHours.immutableHelp", m.monthlyHours.immutableHelp],
        [
          "legacySignupDecline.snapshotHelp",
          m.legacySignupDecline.snapshotHelp,
        ],
      ] as const) {
        expect(value.trim(), `${locale}.${key}`).not.toBe("");
        expect(value, `${locale}.${key}`).not.toMatch(jargonPattern);
      }
    }
    for (const [key, value] of flattenMessages(en)) {
      if (key.startsWith("auditEventDetails.presentation.")) continue;
      expect(value, `en.${key}`).not.toMatch(/\bsnapshot\b/i);
    }
    for (const [key, value] of flattenMessages(zh)) {
      if (key.startsWith("auditEventDetails.presentation.")) continue;
      expect(value, `zh.${key}`).not.toMatch(/快照/);
    }
  });

  it("provides localized copy across all bundled locales for new validation and review keys", () => {
    expect(en.translationEditor.rejectConfirmTitle).toBe(
      "Reject Translation Draft?",
    );
    for (const locale of LOCALES) {
      const m = bundledMessages[locale];
      for (const [key, value] of [
        [
          "translationEditor.rejectConfirmTitle",
          m.translationEditor.rejectConfirmTitle,
        ],
        [
          "translationEditor.rejectConfirmHelp",
          m.translationEditor.rejectConfirmHelp,
        ],
        [
          "tutor.interviews.decisionCommentLabel",
          m.tutor.interviews.decisionCommentLabel,
        ],
        ["monthlyHours.invalidDay", m.monthlyHours.invalidDay],
        [
          "workflow.subjectDropCooldownEnded",
          m.workflow.subjectDropCooldownEnded,
        ],
        [
          "workflow.subjectDropReopenBlockedByAbort",
          m.workflow.subjectDropReopenBlockedByAbort,
        ],
        [
          "admin.registrationCodes.expiredOn",
          m.admin.registrationCodes.expiredOn,
        ],
        ["admin.registrationCodes.usedOn", m.admin.registrationCodes.usedOn],
        ["workflows.appealDeadlinePassed", m.workflows.appealDeadlinePassed],
        ["landing.stage.signInCue", m.landing.stage.signInCue],
        ["landing.stage.programInfoLabel", m.landing.stage.programInfoLabel],
        ["landing.stage.viewerAudience", m.landing.stage.viewerAudience],
      ] as const) {
        expect(value.trim(), `${locale}.${key}`).not.toBe("");
      }
      expect(
        m.admin.registrationCodes.expiredOn,
        `${locale}: expiredOn`,
      ).toContain("{date}");
      expect(m.admin.registrationCodes.usedOn, `${locale}: usedOn`).toContain(
        "{date}",
      );
      expect(
        m.workflows.appealDeadlinePassed,
        `${locale}: appealDeadlinePassed`,
      ).toContain("{date}");
      const t = createTranslator({
        locale,
        messages: { sessionPlanning: m.sessionPlanning },
      });
      const noSessionIntro = t("sessionPlanning.warningPopupIntroNoSession", {
        subjects: "Math",
        date: "2026-10-26",
      });
      expect(noSessionIntro, `${locale}: warningPopupIntroNoSession`).toContain(
        "Math",
      );
      expect(noSessionIntro, `${locale}: warningPopupIntroNoSession`).toContain(
        "2026-10-26",
      );
      expect(
        m.sessionPlanning.warningPopupIntroNoSession,
        `${locale}: warningPopupIntroNoSession omits time placeholders`,
      ).not.toMatch(/\{start\}|\{end\}/);
    }
  });

  it("enforces glossary hygiene, punctuation, ellipsis, live EN plurals, and override compatibility", () => {
    const zhEntries = flattenMessages(zh);
    const enEntries = flattenMessages(en);

    // Zero banned Chinese glossary terms or adjacent-CJK halfwidth punctuation.
    for (const [key, value] of zhEntries) {
      expect(value, `zh.${key} must not contain 栏位`).not.toContain("栏位");
      expect(value, `zh.${key} must not contain 授课`).not.toContain("授课");
      expect(value, `zh.${key} must not contain 政策文档`).not.toContain("政策文档");
      expect(value, `zh.${key} must not contain 编辑档案`).not.toContain("编辑档案");
      expect(value, `zh.${key} must not contain 有故缺席`).not.toContain("有故缺席");
      expect(value, `zh.${key} must not have adjacent-CJK halfwidth punctuation`).not.toMatch(
        /[\u4e00-\u9fff][,:;!?()]|[,:;!?()][\u4e00-\u9fff]/,
      );
    }

    // Zero live EN "(s)" and zero tutee "opt-out" terminology.
    for (const [key, value] of enEntries) {
      expect(value, `en.${key} must not use (s)`).not.toMatch(/\(s\)/);
      if (
        key.startsWith("admin.tuteeRequests.") ||
        key.startsWith("tutor.pairings.removal") ||
        key.startsWith("workflow.")
      ) {
        expect(value, `en.${key} must use withdrawal instead of opt-out`).not.toMatch(
          /opt[- ]?out/i,
        );
      }
    }

    // Zero ASCII "..." across all 8 locales and proper trailing "…" on progress strings.
    for (const locale of LOCALES) {
      const m = bundledMessages[locale];
      for (const [key, value] of flattenMessages(m)) {
        expect(value, `${locale}.${key} must use … instead of ...`).not.toContain(
          "...",
        );
      }
      expect(m.schoolDeparture.refreshing).toMatch(/…$/);
      expect(m.legacyContinuation.loading).toMatch(/…$/);
      expect(m.assignmentQualification.checking).toMatch(/…$/);
      expect(m.assignmentQualification.checkingTitle).not.toMatch(/…$/);
      expect(m.workflow.semesterCopy.stateAborted.trim()).not.toBe("");
    }

    // Specific terminology checks.
    expect(en.tutor.pairings.removalSubmit).toBe("Relay Withdrawal");
    expect(en.sessionPlanning.warningPopupSubmit).toBe("Submit Anyway");
    expect(zh.sessionPlanning.warningPopupSubmit).toBe("仍然提交");
    expect(en.admin.policies.editor.slugLabel).toBe("Policy Identifier");
    expect(zh.admin.policies.editor.slugLabel).toBe("政策标识");
    expect(en.admin.activity.hero.triage).toBe("Where the Backlog Is");
    expect(en.admin.summary.programTotals).toBe("Selected-Period Program Totals");
    expect(zh.admin.crew.codeIssued).toBe("邀请码：{code}");

    // 0 / 1 / 2 English pluralization rendering checks.
    const tEn = createTranslator({ locale: "en", messages: en });
    const pluralCases: Array<{
      key: string;
      args: (n: number) => Record<string, string | number>;
      one: RegExp;
      zeroAndTwo: RegExp;
      oldOverride: string;
    }> = [
      {
        key: "admin.program.done",
        args: (n) => ({ name: "Fall", count: n }),
        one: /1 tutee\./,
        zeroAndTwo: /(0|2) tutees\./,
        oldOverride: "Refreshed to {name}. Archived {count} tutee(s).",
      },
      {
        key: "admin.program.doneGrad",
        args: (n) => ({ graduated: 1, aged: n }),
        one: /1 tutor a grade\./,
        zeroAndTwo: /(0|2) tutors a grade\./,
        oldOverride: "Graduated {graduated}; advanced {aged} tutor(s) a grade.",
      },
      {
        key: "admin.program.donePending",
        args: (n) => ({ count: n }),
        one: /^1 tutor set/,
        zeroAndTwo: /^(0|2) tutors set/,
        oldOverride: "{count} tutor(s) set to reactivate.",
      },
      {
        key: "programEndDate.savedWithClosedRequests",
        args: (n) => ({ date: "2027-01-10", count: n }),
        one: /1 pending request /,
        zeroAndTwo: /(0|2) pending requests /,
        oldOverride: "Saved end date {date} and closed {count} pending request(s).",
      },
      {
        key: "programEndDate.futureScheduledNotice",
        args: (n) => ({ date: "2027-01-10", count: n }),
        one: /^1 previously published session is /,
        zeroAndTwo: /^(0|2) previously published sessions are /,
        oldOverride: "{count} previously published session(s) are still scheduled after {date}.",
      },
      {
        key: "admin.activity.hero.across",
        args: (n) => ({ count: n }),
        one: /^across 1 queue$/,
        zeroAndTwo: /^across (0|2) queues$/,
        oldOverride: "across {count} queues",
      },
      {
        key: "admin.summary.filteredSubtotal",
        args: (n) => ({ count: n }),
        one: /^Filtered Subtotal · 1 Tutor$/,
        zeroAndTwo: /^Filtered Subtotal · (0|2) Tutors$/,
        oldOverride: "Filtered subtotal · {count} tutors",
      },
      {
        key: "admin.requests.tutorWorkload",
        args: (n) => ({ name: "Ada", pairings: n, tutees: n }),
        one: /1 pairing · 1 tutee$/,
        zeroAndTwo: /(0|2) pairings · (0|2) tutees$/,
        oldOverride: "{name} — {pairings} pairings · {tutees} tutees",
      },
      {
        key: "qualificationRequests.pendingAlwaysVisible",
        args: (n) => ({ count: n }),
        one: /^1 request is /,
        zeroAndTwo: /^(0|2) requests are /,
        oldOverride: "{count} requests are still awaiting a decision.",
      },
      {
        key: "auth.onboarding.rateLimited",
        args: (n) => ({ seconds: n }),
        one: /1 second /,
        zeroAndTwo: /(0|2) seconds /,
        oldOverride: "Please wait {seconds} seconds before requesting another setup link.",
      },
      {
        key: "signupProtection.retry",
        args: (n) => ({ seconds: n }),
        one: /1 second /,
        zeroAndTwo: /(0|2) seconds /,
        oldOverride: "Please wait {seconds} seconds and try again.",
      },
      {
        key: "tuteeHistory.sessionCount",
        args: (n) => ({ count: n }),
        one: /^1 recorded session$/,
        zeroAndTwo: /^(0|2) recorded sessions$/,
        oldOverride: "{count} recorded sessions",
      },
      {
        key: "tutorHistory.counts",
        args: (n) => ({ sessions: n, meetings: n, amendments: n }),
        one: /^1 session · 1 meeting attendance record · 1 hour amendment$/,
        zeroAndTwo: /^(0|2) sessions · (0|2) meeting attendance records · (0|2) hour amendments$/,
        oldOverride: "{sessions} sessions · {meetings} meeting attendance records · {amendments} hour amendments",
      },
      {
        key: "roomAllocation.needsRoomReservations",
        args: (n) => ({ count: n }),
        one: /\(1 reservation\)$/,
        zeroAndTwo: /\((0|2) reservations\)$/,
        oldOverride: "Needs room ({count} reservations)",
      },
      {
        key: "recovery.recordCount",
        args: (n) => ({ count: n }),
        one: /^1 record$/,
        zeroAndTwo: /^(0|2) records$/,
        oldOverride: "{count} records",
      },
      {
        key: "schoolHours.baselineIssues",
        args: (n) => ({ count: n }),
        one: /^1 issue to resolve$/,
        zeroAndTwo: /^(0|2) issues to resolve$/,
        oldOverride: "{count} issues to resolve",
      },
      {
        key: "requestAccount.standingSectionTitle",
        args: (n) => ({ cards: n, removals: n }),
        one: /\(1 Card · 1 Record\)$/,
        zeroAndTwo: /\((0|2) Cards · (0|2) Records\)$/,
        oldOverride: "Standing & Withdrawals ({cards} Cards · {removals} Records)",
      },
      {
        key: "assignmentQualification.mutualSlots",
        args: (n) => ({ count: n }),
        one: /^1 mutual slot$/,
        zeroAndTwo: /^(0|2) mutual slots$/,
        oldOverride: "{count} mutual slots",
      },
      {
        key: "assignmentQualification.matchingTimes",
        args: (n) => ({ count: n }),
        one: /^1 matching time$/,
        zeroAndTwo: /^(0|2) matching times$/,
        oldOverride: "{count} matching times",
      },
    ];

    const enMap = Object.fromEntries(enEntries);
    const formatEn = tEn as unknown as (
      key: string,
      values?: Record<string, string | number>,
    ) => string;
    for (const c of pluralCases) {
      expect(formatEn(c.key, c.args(0)), `${c.key} (0)`).toMatch(c.zeroAndTwo);
      expect(formatEn(c.key, c.args(1)), `${c.key} (1)`).toMatch(c.one);
      expect(formatEn(c.key, c.args(2)), `${c.key} (2)`).toMatch(c.zeroAndTwo);
      // Saved legacy DB overrides using simple {count} must stay compatible with pluralized EN source.
      expect(
        translationMessageCompatibility(enMap[c.key]!, c.oldOverride).compatible,
        `${c.key} override compatibility`,
      ).toBe(true);
    }
  });
});
