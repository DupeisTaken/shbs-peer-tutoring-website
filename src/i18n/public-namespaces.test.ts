import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import {
  getCachedModuleGraph,
  type ModuleGraphCache,
} from "~/test/module-graph";

import type { AbstractIntlMessages } from "next-intl";
import de from "../../messages/de.json";
import el from "../../messages/el.json";
import en from "../../messages/en.json";
import es from "../../messages/es.json";
import fr from "../../messages/fr.json";
import ja from "../../messages/ja.json";
import ko from "../../messages/ko.json";
import zh from "../../messages/zh.json";
import { tuteePeriodMessages } from "~/app/student/period-messages";
import {
  ACCOUNT_REVIEW_CLIENT_MESSAGE_NAMESPACES,
  ADMIN_ONLY_CLIENT_MESSAGE_NAMESPACES,
  PUBLIC_CLIENT_MESSAGE_NAMESPACES,
  pickAccountReviewClientMessages,
  pickAdminClientMessages,
  pickClientMessages,
  pickSignedInClientMessages,
} from "./public-namespaces";

const ROOT = path.resolve(import.meta.dirname, "../..");

const PUBLIC_ENTRIES = [
  "src/app/layout.tsx",
  "src/app/error.tsx",
  "src/app/not-found.tsx",
  "src/app/page.tsx",
  "src/app/about/page.tsx",
  "src/app/privacy/page.tsx",
  "src/app/help/layout.tsx",
  "src/app/help/page.tsx",
  "src/app/help/[slug]/page.tsx",
  "src/app/help/[slug]/screenshots/[step]/page.tsx",
  "src/app/signin/page.tsx",
  "src/app/signup/page.tsx",
  "src/app/signup/account/page.tsx",
  "src/app/tutee-signup/page.tsx",
  "src/app/tutee-signup/account/page.tsx",
  "src/app/tutee-signup/appeal/page.tsx",
  "src/app/tutor-signup/page.tsx",
  "src/app/crew-signup/page.tsx",
  "src/app/viewer-signup/page.tsx",
  "src/app/forgot-password/page.tsx",
  "src/app/reset-password/page.tsx",
  "src/app/unsubscribe/page.tsx",
  "src/app/request-appeal/page.tsx",
  "src/app/register/page.tsx",
  "src/app/register-account/page.tsx",
  "src/app/history/claim/page.tsx",
  "src/app/p/[slug]/page.tsx",
];

// Components mounted only when an authenticated session is present.
const SIGNED_IN_ONLY = new Set([
  "src/app/_components/signed-in-workspace-header.tsx",
  "src/app/_components/workspace-header.tsx",
  "src/app/_components/lazy-notification-bell.tsx",
  "src/app/_components/notification-bell-with-trpc.tsx",
  "src/app/_components/translation-intent-recovery-link.tsx",
  "src/app/_components/student-policy-gate.tsx",
  "src/app/_components/signed-in-gates.tsx",
  "src/app/_components/signed-in-gates-inner.tsx",
  "src/app/_components/profile-completion-gate.tsx",
  "src/app/_components/approval-notice.tsx",
  "src/app/_components/save-notifications.tsx",
]);

const USE_TRANSLATIONS_RE =
  /(?:(\w+)\s*=\s*)?(?:\b\w+\.)?\buseTranslations\(([^)]*)\)/g;

function parseTranslationNamespaceArg(raw: string): {
  arg: string;
  isStaticLiteral: boolean;
} {
  const trimmed = raw.trim().replace(/,\s*$/, "").trim();
  const literalMatch = /^["']([^"']+)["']$/.exec(trimmed);
  if (literalMatch) {
    return { arg: literalMatch[1]!, isStaticLiteral: true };
  }
  return {
    arg: trimmed.replace(/^["']|["']$/g, ""),
    isStaticLiteral: false,
  };
}

function collectReachableClientModules(
  entries: readonly string[],
  skipFiles: ReadonlySet<string>,
  rootDir = ROOT,
): { clientFiles: Set<string>; cache: ModuleGraphCache } {
  const cache = getCachedModuleGraph(rootDir);
  const visitedServer = new Set<string>();
  const visitedClient = new Set<string>();
  const queuedServer = new Set<string>();
  const queuedClient = new Set<string>();
  const queue: { file: string; inClient: boolean }[] = [];

  for (const entry of entries) {
    if (skipFiles.has(entry) || queuedServer.has(entry)) continue;
    if (cache.isFile(path.join(rootDir, entry))) {
      queuedServer.add(entry);
      queue.push({ file: entry, inClient: false });
    }
  }

  // `for...of` walks appended BFS entries in FIFO order without O(n) `shift()`.
  for (const { file, inClient } of queue) {
    if (skipFiles.has(file)) continue;
    if (inClient ? visitedClient.has(file) : visitedServer.has(file)) continue;

    const mod = cache.getModule(file);
    // `"use server"` modules form a Server Action RPC boundary; client imports
    // must not propagate client context into server-only backend code.
    const isClient =
      mod.directive === "use server"
        ? false
        : inClient || mod.directive === "use client";

    if (isClient) {
      if (visitedClient.has(file)) continue;
      visitedClient.add(file);
    } else {
      if (visitedServer.has(file)) continue;
      visitedServer.add(file);
    }

    const visitedNext = isClient ? visitedClient : visitedServer;
    const queuedNext = isClient ? queuedClient : queuedServer;
    for (const target of mod.runtimeTargets) {
      if (
        !skipFiles.has(target) &&
        !visitedNext.has(target) &&
        !queuedNext.has(target)
      ) {
        queuedNext.add(target);
        queue.push({ file: target, inClient: isClient });
      }
    }
  }

  return { clientFiles: visitedClient, cache };
}

it("includes every client translation namespace reachable from unauthenticated public routes", () => {
  const topKeys = new Set(Object.keys(en));
  const required = collectClientNamespaces(
    PUBLIC_ENTRIES,
    SIGNED_IN_ONLY,
    ROOT,
    (file, arg) =>
      // academic-profile.tsx exports both AcademicDetails (public) and AcademicPanel (signed-in).
      file === "src/app/_components/academic-profile.tsx" &&
      (arg === "approvals" || arg === "errorRecovery"),
  );

  expect(required.has("formPosition")).toBe(true);
  const configured = new Set<string>(PUBLIC_CLIENT_MESSAGE_NAMESPACES);
  const missing = [...required].filter((ns) => !configured.has(ns)).sort();
  expect(missing).toEqual([]);

  // Every configured namespace must exist in the canonical English catalog.
  const unknown = PUBLIC_CLIENT_MESSAGE_NAMESPACES.filter(
    (ns) => !topKeys.has(ns),
  );
  expect(unknown).toEqual([]);
}, 15_000);

it("excludes heavy staff-only namespaces from the unauthenticated client bundle", () => {
  const picked = pickClientMessages(en, PUBLIC_CLIENT_MESSAGE_NAMESPACES);
  for (const staffOnly of [
    "admin",
    "auditEventDetails",
    "approvals",
    "notificationEvents",
    "schoolHours",
    "sessionPlanning",
    "tutor",
  ]) {
    expect(Object.hasOwn(picked, staffOnly)).toBe(false);
  }
  expect(Object.hasOwn(picked, "auth")).toBe(true);
  expect(Object.hasOwn(picked, "common")).toBe(true);
  expect(Object.hasOwn(picked, "errorRecovery")).toBe(true);
  expect(JSON.stringify(picked).length).toBeLessThan(
    JSON.stringify(en).length * 0.35,
  );
});

function walkAppEntries(dir: string, skipDirs: Set<string>): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    const rel = path.relative(ROOT, abs).replaceAll("\\", "/");
    if (entry.isDirectory()) {
      if (skipDirs.has(entry.name)) continue;
      results.push(...walkAppEntries(abs, skipDirs));
    } else if (/^(page|layout|error|not-found)\.tsx$/.test(entry.name)) {
      results.push(rel);
    }
  }
  return results;
}

function collectClientNamespaces(
  entries: readonly string[],
  skipFiles: ReadonlySet<string>,
  rootDir = ROOT,
  ignoreNamespace?: (file: string, arg: string) => boolean,
) {
  const topKeys = new Set(Object.keys(en));
  const required = new Set<string>();
  const { clientFiles, cache } = collectReachableClientModules(
    entries,
    skipFiles,
    rootDir,
  );

  for (const file of clientFiles) {
    const code = cache.getStrippedCode(file);
    for (const match of code.matchAll(USE_TRANSLATIONS_RE)) {
      const varName = match[1];
      const { arg, isStaticLiteral } = parseTranslationNamespaceArg(match[2]!);
      if (arg) {
        // For standalone calls like `nextIntl.useTranslations("formPosition")`,
        // accept only quoted static namespace literals.
        if (!varName && !isStaticLiteral) continue;
        if (ignoreNamespace?.(file, arg)) continue;
        required.add(arg.split(".")[0]!);
      } else if (varName) {
        const literalRe = new RegExp(
          `\\b${varName}(?:\\.\\w+)?\\(\\s*["'\`]([^"'\`]+)["'\`]`,
          "g",
        );
        for (const call of code.matchAll(literalRe)) {
          const top = call[1]!.split(".")[0]!;
          if (topKeys.has(top)) required.add(top);
        }
        const dynamicRe = new RegExp(
          `\\b${varName}(?:\\.\\w+)?\\(([^)"'\`][^)]*)\\)`,
          "g",
        );
        for (const call of code.matchAll(dynamicRe)) {
          for (const lit of call[1]!.matchAll(/["'`]([a-zA-Z0-9_.-]+)["'`]/g)) {
            const top = lit[1]!.split(".")[0]!;
            if (topKeys.has(top)) required.add(top);
          }
        }
      }
    }
  }
  return required;
}

const NON_ADMIN_SKIP_DIRS = new Set([
  "(admin)",
  "my-account",
  "ui-gallery",
  "api",
]);
const NON_ADMIN_SKIP_FILES = new Set([
  "src/app/student/personal-view.tsx",
  "src/app/_components/save-notifications.tsx",
  "src/app/_components/management-actions.tsx",
]);

it("includes every client translation namespace reachable from signed-in non-admin routes", () => {
  const topKeys = new Set(Object.keys(en));
  // Every admin-only namespace must exist in en.json.
  expect(
    ADMIN_ONLY_CLIENT_MESSAGE_NAMESPACES.filter((ns) => !topKeys.has(ns)),
  ).toEqual([]);
  expect(
    ACCOUNT_REVIEW_CLIENT_MESSAGE_NAMESPACES.filter((ns) => !topKeys.has(ns)),
  ).toEqual([]);

  // Routes outside `(admin)`, `/my-account`, and dev-only `/ui-gallery` (all merge their own admin/review namespaces).
  const nonAdminEntries = walkAppEntries(
    path.join(ROOT, "src/app"),
    NON_ADMIN_SKIP_DIRS,
  );
  // TuteePersonalView is wrapped in MergedIntlProvider(pickAccountReviewClientMessages) in student/layout.tsx.
  // ManagementActions is only mounted by SchoolDepartureEditor on /my-account, un-enrolled /student, and /admin
  // (never by DepartureBanner on /dashboard or enrolled /student).
  const required = collectClientNamespaces(
    nonAdminEntries,
    NON_ADMIN_SKIP_FILES,
  );

  expect(required.has("formPosition")).toBe(true);
  const signedIn = pickSignedInClientMessages(en);
  const missing = [...required]
    .filter((ns) => !Object.hasOwn(signedIn, ns))
    .sort();
  expect(missing).toEqual([]);

  // Signed-in RootLayout excludes heavy admin catalogs and cuts serialized JSON substantially.
  expect(JSON.stringify(signedIn).length).toBeLessThan(
    JSON.stringify(en).length * 0.55,
  );

  // Retain the tiny admin.interventions keys used by /student-support when staff role is acquired live.
  const signedInInterventions = (
    signedIn.admin as Record<string, Record<string, unknown>> | undefined
  )?.interventions;
  expect(signedInInterventions).toMatchObject({
    confirmOverturnTitle: en.admin.interventions.confirmOverturnTitle,
    confirmOverturn: en.admin.interventions.confirmOverturn,
    confirmRejectAppealTitle: en.admin.interventions.confirmRejectAppealTitle,
    confirmRejectAppeal: en.admin.interventions.confirmRejectAppeal,
  });

  // Retain the tiny admin.requests contact labels used in tutor tutee-details modals.
  const signedInRequests = (
    signedIn.admin as Record<string, Record<string, unknown>> | undefined
  )?.requests;
  expect(signedInRequests).toMatchObject({
    contactHeading: en.admin.requests.contactHeading,
    phone: en.admin.requests.phone,
    reach: en.admin.requests.reach,
    missingPhoneHint: en.admin.requests.missingPhoneHint,
  });

  // Retain the tiny admin.meetings status leaves used by TutorMeetings on /dashboard and /schedule (#1363).
  const signedInMeetings = (
    signedIn.admin as Record<string, Record<string, unknown>> | undefined
  )?.meetings;
  expect(signedInMeetings).toEqual({
    exempt: en.admin.meetings.exempt,
    status: en.admin.meetings.status,
  });
}, 15_000);

it("retains all admin.meetings and sibling non-admin signed-in admin.* leaves across all 8 bundled catalogs while stripping admin-only meeting keys (#1363)", () => {
  const requiredSignedInAdminPaths = [
    "admin.meetings.exempt",
    "admin.meetings.status.present",
    "admin.meetings.status.excusedAbsent",
    "admin.meetings.status.unexcusedAbsent",
    "admin.meetings.status.exempt",
    "admin.users.roles.ADMIN",
    "admin.cards.reviewStatus.VALID",
    "admin.adjustments.typeLabel.EXTRA",
    "admin.interventions.confirmOverturnTitle",
    "admin.interventions.confirmOverturn",
    "admin.interventions.confirmRejectAppealTitle",
    "admin.interventions.confirmRejectAppeal",
    "admin.requests.contactHeading",
    "admin.requests.phone",
    "admin.requests.reach",
    "admin.requests.missingPhoneHint",
  ] as const;

  const strippedMeetingPaths = [
    "admin.meetings.title",
    "admin.meetings.create",
    "admin.meetings.delete",
    "admin.meetings.saveAttendance",
    "admin.meetings.correctAttendance",
    "admin.meetings.markAllPresent",
  ] as const;

  for (const [locale, catalog] of ALL_BUNDLED_CATALOGS) {
    const full = catalog as unknown as AbstractIntlMessages;
    const signedIn = pickSignedInClientMessages(full);

    for (const keyPath of requiredSignedInAdminPaths) {
      const expected = getNestedMessage(full, keyPath);
      expect(
        expected,
        `${locale}: expected ${keyPath} in catalog`,
      ).toBeDefined();
      expect(
        getNestedMessage(signedIn, keyPath),
        `${locale}: missing ${keyPath} in signed-in bundle`,
      ).toEqual(expected);
    }

    for (const strippedPath of strippedMeetingPaths) {
      expect(
        getNestedMessage(signedIn, strippedPath),
        `${locale}: ${strippedPath} must stay stripped`,
      ).toBeUndefined();
    }
  }

  // Static import-graph check: every `admin.*` leaf or scoped prefix referenced by a non-admin
  // signed-in client component must resolve inside `pickSignedInClientMessages(en)`.
  const nonAdminEntries = walkAppEntries(
    path.join(ROOT, "src/app"),
    NON_ADMIN_SKIP_DIRS,
  );
  const { clientFiles, cache } = collectReachableClientModules(
    nonAdminEntries,
    NON_ADMIN_SKIP_FILES,
  );
  const referencedAdminPaths = new Set<string>();

  for (const file of clientFiles) {
    const code = cache.getStrippedCode(file);
    for (const match of code.matchAll(USE_TRANSLATIONS_RE)) {
      const varName = match[1];
      const { arg, isStaticLiteral } = parseTranslationNamespaceArg(match[2]!);
      if (arg === "admin" || arg.startsWith("admin.")) {
        if (!varName && !isStaticLiteral) continue;
        referencedAdminPaths.add(arg);
        if (varName) {
          const callRe = new RegExp(
            `\\b${varName}(?:\\.\\w+)?\\(\\s*([^)]+)\\)`,
            "g",
          );
          for (const call of code.matchAll(callRe)) {
            for (const lit of call[1]!.matchAll(
              /["'`]([a-zA-Z0-9_.-]+)["'`]/g,
            )) {
              const candidate = `${arg}.${lit[1]!}`;
              if (getNestedMessage(en, candidate) !== undefined) {
                referencedAdminPaths.add(candidate);
              }
            }
          }
        }
      } else if (!arg && varName) {
        const callRe = new RegExp(
          `\\b${varName}(?:\\.\\w+)?\\(\\s*([^)]+)\\)`,
          "g",
        );
        for (const call of code.matchAll(callRe)) {
          for (const lit of call[1]!.matchAll(
            /["'`](admin\.[a-zA-Z0-9_.-]+)["'`]/g,
          )) {
            referencedAdminPaths.add(lit[1]!);
          }
        }
      }
    }
  }

  const signedInEn = pickSignedInClientMessages(en);
  const missingAdminPaths = [...referencedAdminPaths]
    .filter((keyPath) => getNestedMessage(signedInEn, keyPath) === undefined)
    .sort();
  expect(missingAdminPaths).toEqual([]);
}, 15_000);

it("reconstructs the full catalog in AdminLayout and keeps TuteeLayout semester override tiny", () => {
  const signedIn = pickSignedInClientMessages(en);
  const adminDelta = pickAdminClientMessages(en);
  const combined = { ...signedIn, ...adminDelta };
  expect(Object.keys(combined).sort()).toEqual(Object.keys(en).sort());

  const accountReviewDelta = pickAccountReviewClientMessages(en);
  expect(Object.hasOwn(accountReviewDelta, "auditEventDetails")).toBe(true);
  expect(Object.hasOwn(accountReviewDelta, "approvals")).toBe(true);

  const semesterOverride = pickClientMessages(tuteePeriodMessages(en, false), [
    "workflow",
  ]);
  expect(Object.keys(semesterOverride)).toEqual(["workflow"]);
  expect(JSON.stringify(semesterOverride).length).toBeLessThan(13_000);
});

function mergeMessageMaps(
  parent: AbstractIntlMessages,
  overrides: AbstractIntlMessages,
): AbstractIntlMessages {
  const merged: AbstractIntlMessages = { ...parent };
  for (const [key, value] of Object.entries(overrides)) {
    const existing = merged[key];
    if (
      existing &&
      typeof existing === "object" &&
      !Array.isArray(existing) &&
      value &&
      typeof value === "object" &&
      !Array.isArray(value)
    ) {
      merged[key] = mergeMessageMaps(existing, value);
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

function getNestedMessage(
  messages: AbstractIntlMessages,
  keyPath: string,
): unknown {
  let current: unknown = messages;
  for (const segment of keyPath.split(".")) {
    if (
      !current ||
      typeof current !== "object" ||
      Array.isArray(current) ||
      !Object.hasOwn(current, segment)
    ) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

const ALL_BUNDLED_CATALOGS = [
  ["en", en],
  ["zh", zh],
  ["es", es],
  ["ja", ja],
  ["ko", ko],
  ["el", el],
  ["de", de],
  ["fr", fr],
] as const;

const REQUIRED_ACCOUNT_REVIEW_KEYS = [
  // EmailPreferences (AccountSettings)
  "notificationLocks.reload",
  "notificationLocks.loadFailed",
  // RoomBlockReview (ApprovalReviewDetails)
  "admin.rooms.noReason",
  "admin.rooms.reviewUnavailable",
  "admin.rooms.reviewSummary",
  "admin.rooms.reviewRoom",
  "admin.rooms.reviewRoomUnavailable",
  "admin.rooms.reviewRemove",
  "admin.rooms.reviewCurrent",
  "admin.rooms.reviewProposed",
  // ProgramRefreshEffects & NextRecruitmentReview (ApprovalReviewDetails)
  "admin.program.features.on",
  "admin.program.features.off",
  "admin.program.effectTutees",
  "admin.program.effectPairings",
  "admin.program.effectReactivate",
  "admin.program.effectHoursReset",
  "admin.program.effectHoursKeep",
  // AnnouncementAudience review (ApprovalReviewDetails)
  "admin.announcements.recipients.button",
  "admin.announcements.recipients.include",
  "admin.announcements.recipients.exclude",
  "admin.announcements.recipients.mode",
  "admin.announcements.recipients.grades",
  "admin.announcements.recipients.statuses",
  "admin.announcements.recipients.subjects",
  "admin.announcements.recipients.assignment",
  "admin.announcements.recipients.all",
  "admin.announcements.recipients.filtered",
  "admin.announcements.recipients.specific",
  "admin.announcements.recipients.any",
  "admin.announcements.recipients.with",
  "admin.announcements.recipients.without",
  // Signed-in admin leaves preserved across deep merge
  "admin.users.roles.ADMIN",
  "admin.cards.reviewStatus.VALID",
  "admin.adjustments.typeLabel.EXTRA",
] as const;

it("includes all EmailPreferences and ApprovalReviewDetails keys in /my-account and un-enrolled /student bundles across all catalogs while keeping admin-only keys stripped (#1296)", () => {
  for (const [locale, catalog] of ALL_BUNDLED_CATALOGS) {
    const full = catalog as unknown as AbstractIntlMessages;
    const signedIn = pickSignedInClientMessages(full);
    const accountReview = pickAccountReviewClientMessages(full);
    const merged = mergeMessageMaps(signedIn, accountReview);

    for (const keyPath of REQUIRED_ACCOUNT_REVIEW_KEYS) {
      const expected = getNestedMessage(full, keyPath);
      expect(
        expected,
        `${locale}: expected ${keyPath} in catalog`,
      ).toBeDefined();
      expect(
        getNestedMessage(merged, keyPath),
        `${locale}: missing ${keyPath} in account-review merged bundle`,
      ).toEqual(expected);
    }

    // Unrelated admin-only namespaces must stay excluded from /my-account and /student.
    for (const strippedNamespace of [
      "accountDeletion",
      "adminNavigation",
      "applicationAccountSetup",
      "applicationIdentity",
      "auditFilters",
      "checkpointRecovery",
      "combineAccounts",
      "corrections",
      "courseCatalogue",
      "courseGroups",
      "legacySignupDecline",
      "monthlyHours",
      "pastTutors",
      "personHistoryCorrection",
      "personPartition",
      "personParticipation",
      "personParticipationTransfer",
      "policyHistory",
      "profileCorrection",
      "programEmail",
      "programTimeZone",
      "recordInspector",
      "recordTransfer",
      "recovery",
      "requestAccount",
      "rosterSearch",
      "saveErrors",
      "saveNotifications",
      "schoolHours",
      "tuteeDetails",
      "tutorDetails",
      "tutorHistory",
      "userMultiFilters",
      "usersDirectory",
    ]) {
      expect(
        Object.hasOwn(accountReview, strippedNamespace),
        `${locale}: ${strippedNamespace} must not leak in accountReview`,
      ).toBe(false);
      expect(
        Object.hasOwn(merged, strippedNamespace),
        `${locale}: ${strippedNamespace} must not leak in merged /my-account bundle`,
      ).toBe(false);
    }

    // Unrelated admin-only leaves inside partially shared namespaces must also stay stripped.
    for (const strippedPath of [
      "notificationLocks.deliveryTab",
      "notificationLocks.requiredTab",
      "notificationLocks.readOnly",
      "notificationLocks.save",
      "admin.rooms.addRoom",
      "admin.rooms.deleteRoom",
      "admin.rooms.bulkAddTitle",
      "admin.rooms.adminHelp",
      "admin.program.refreshButton",
      "admin.program.modalTitle",
      "admin.program.publicQr",
      "admin.program.signupWindow",
      "admin.announcements.recipients.overrideHelp",
      "admin.announcements.recipients.search",
      "admin.announcements.recipients.frozenCount",
      "admin.announcements.recipients.legacy",
      "admin.audit",
      "admin.tutors",
      "admin.policies",
      "admin.reports",
      "admin.landing",
    ]) {
      expect(
        getNestedMessage(merged, strippedPath),
        `${locale}: ${strippedPath} must stay stripped`,
      ).toBeUndefined();
    }

    // Standard signed-in routes (/dashboard, /schedule) still avoid shipping account-review leaves.
    expect(Object.hasOwn(signedIn, "notificationLocks")).toBe(false);
    expect(getNestedMessage(signedIn, "admin.rooms")).toBeUndefined();
    expect(getNestedMessage(signedIn, "admin.program")).toBeUndefined();
    expect(getNestedMessage(signedIn, "admin.announcements")).toBeUndefined();
  }

  // Empty/partial catalogs must not synthesize empty namespace shells.
  expect(pickAccountReviewClientMessages({})).toEqual({});

  // Static import-graph check for /my-account and un-enrolled /student (including dynamic imports).
  const accountReviewRequired = collectClientNamespaces(
    ["src/app/my-account/page.tsx", "src/app/student/personal-view.tsx"],
    new Set(["src/app/_components/save-notifications.tsx"]),
  );
  const enMerged = mergeMessageMaps(
    pickSignedInClientMessages(en),
    pickAccountReviewClientMessages(en),
  );
  const missingNamespaces = [...accountReviewRequired]
    .filter((ns) => !Object.hasOwn(enMerged, ns))
    .sort();
  expect(missingNamespaces).toEqual([]);
}, 15_000);

it("propagates client boundary context into directive-free children while isolating inline type imports and use-server actions", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shbs-i18n-client-"));
  try {
    fs.mkdirSync(path.join(dir, "src/app/_components/sub"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(dir, "src/app/page.tsx"),
      [
        'import { shared } from "./_components/sub/shared";',
        'import { Entry } from "./_components/entry";',
        "export default function Page() { void shared; return <Entry />; }",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(dir, "src/app/_components/entry.tsx"),
      [
        '"use client";',
        'import { Child } from "./sub/child";',
        'import { shared } from "./sub/shared";',
        'import { type ServerOnlyType } from "./sub/type-only";',
        'export { type ReexportedType } from "./sub/type-only-reexport";',
        'import { runAction } from "./sub/actions";',
        'export const lazyChild = () => import /* comment */ ("./sub/lazy");',
        "export type KeptType = ServerOnlyType;",
        "export function Entry() { void shared; void runAction; return <Child />; }",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(dir, "src/app/_components/sub/shared.tsx"),
      'import { useTranslations } from "next-intl";\nexport function shared() { return useTranslations("auth"); }\n',
    );
    fs.writeFileSync(
      path.join(dir, "src/app/_components/sub/child.tsx"),
      'import { useTranslations } from "next-intl";\nexport function Child() { const t = useTranslations("messages"); return <span>{t("title")}</span>; }\n',
    );
    fs.writeFileSync(
      path.join(dir, "src/app/_components/sub/lazy.tsx"),
      'import { useTranslations } from "next-intl";\nexport function Lazy() { const t = useTranslations("common"); return <span>{t("save")}</span>; }\n',
    );
    fs.writeFileSync(
      path.join(dir, "src/app/_components/sub/type-only.ts"),
      'import { useTranslations } from "next-intl";\nexport type ServerOnlyType = string;\nexport function unused() { return useTranslations("admin"); }\n',
    );
    fs.writeFileSync(
      path.join(dir, "src/app/_components/sub/type-only-reexport.ts"),
      'import { useTranslations } from "next-intl";\nexport type ReexportedType = string;\nexport function unusedReexport() { return useTranslations("approvals"); }\n',
    );
    fs.writeFileSync(
      path.join(dir, "src/app/_components/sub/actions.ts"),
      '"use server";\nimport { helper } from "./server-helper";\nexport async function runAction() { return helper(); }\n',
    );
    fs.writeFileSync(
      path.join(dir, "src/app/_components/sub/server-helper.ts"),
      'import { useTranslations } from "next-intl";\nexport function helper() { return useTranslations("schoolHours"); }\n',
    );
    const collected = collectClientNamespaces(
      ["src/app/page.tsx"],
      new Set(),
      dir,
    );
    expect(collected.has("auth")).toBe(true);
    expect(collected.has("messages")).toBe(true);
    expect(collected.has("common")).toBe(true);
    expect(collected.has("admin")).toBe(false);
    expect(collected.has("approvals")).toBe(false);
    expect(collected.has("schoolHours")).toBe(false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
