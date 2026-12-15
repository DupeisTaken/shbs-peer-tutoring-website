import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

import en from "../../messages/en.json";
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

function resolveImport(fromFile: string, spec: string): string | null {
  let base: string;
  if (spec.startsWith("~/")) base = path.join(ROOT, "src", spec.slice(2));
  else if (spec.startsWith("."))
    base = path.join(ROOT, path.dirname(fromFile), spec);
  else return null;

  for (const ext of ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]) {
    const candidate = base + ext;
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return path.relative(ROOT, candidate).replaceAll("\\", "/");
    }
  }
  return null;
}

it("includes every client translation namespace reachable from unauthenticated public routes", () => {
  const topKeys = new Set(Object.keys(en));
  const required = new Set<string>();
  const visited = new Set<string>();
  const queue = PUBLIC_ENTRIES.filter((entry) =>
    fs.existsSync(path.join(ROOT, entry)),
  );

  while (queue.length > 0) {
    const file = queue.shift()!;
    if (visited.has(file) || SIGNED_IN_ONLY.has(file)) continue;
    visited.add(file);
    const src = fs.readFileSync(path.join(ROOT, file), "utf8");
    const isClient = /^["']use client["']/m.test(src.slice(0, 200));

    if (isClient) {
      for (const match of src.matchAll(
        /(\w+)\s*=\s*useTranslations\(([^)]*)\)/g,
      )) {
        const varName = match[1]!;
        const arg = match[2]!.trim().replace(/^["']|["']$/g, "");
        if (arg) {
          // academic-profile.tsx exports both AcademicDetails (public) and AcademicPanel (signed-in).
          if (
            file === "src/app/_components/academic-profile.tsx" &&
            arg === "approvals"
          )
            continue;
          required.add(arg.split(".")[0]!);
        } else {
          const literalRe = new RegExp(
            `\\b${varName}(?:\\.\\w+)?\\(\\s*["'\`]([^"'\`]+)["'\`]`,
            "g",
          );
          for (const call of src.matchAll(literalRe)) {
            const top = call[1]!.split(".")[0]!;
            if (topKeys.has(top)) required.add(top);
          }
          const dynamicRe = new RegExp(
            `\\b${varName}(?:\\.\\w+)?\\(([^)"'\`][^)]*)\\)`,
            "g",
          );
          for (const call of src.matchAll(dynamicRe)) {
            for (const lit of call[1]!.matchAll(
              /["'`]([a-zA-Z0-9_.-]+)["'`]/g,
            )) {
              const top = lit[1]!.split(".")[0]!;
              if (topKeys.has(top)) required.add(top);
            }
          }
        }
      }
    }

    for (const imp of src.matchAll(/(?:from|import)\s+["']([^"']+)["']/g)) {
      const target = resolveImport(file, imp[1]!);
      if (target && !visited.has(target) && !SIGNED_IN_ONLY.has(target)) {
        queue.push(target);
      }
    }
  }

  const configured = new Set<string>(PUBLIC_CLIENT_MESSAGE_NAMESPACES);
  const missing = [...required].filter((ns) => !configured.has(ns)).sort();
  expect(missing).toEqual([]);

  // Every configured namespace must exist in the canonical English catalog.
  const unknown = PUBLIC_CLIENT_MESSAGE_NAMESPACES.filter(
    (ns) => !topKeys.has(ns),
  );
  expect(unknown).toEqual([]);
});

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
) {
  const topKeys = new Set(Object.keys(en));
  const required = new Set<string>();
  const visited = new Set<string>();
  const queue = entries.filter((entry) =>
    fs.existsSync(path.join(ROOT, entry)),
  );

  while (queue.length > 0) {
    const file = queue.shift()!;
    if (visited.has(file) || skipFiles.has(file)) continue;
    visited.add(file);
    const src = fs.readFileSync(path.join(ROOT, file), "utf8");
    const isClient = /^["']use client["']/m.test(src.slice(0, 200));

    if (isClient) {
      for (const match of src.matchAll(
        /(\w+)\s*=\s*useTranslations\(([^)]*)\)/g,
      )) {
        const varName = match[1]!;
        const arg = match[2]!.trim().replace(/^["']|["']$/g, "");
        if (arg) {
          required.add(arg.split(".")[0]!);
        } else {
          const literalRe = new RegExp(
            `\\b${varName}(?:\\.\\w+)?\\(\\s*["'\`]([^"'\`]+)["'\`]`,
            "g",
          );
          for (const call of src.matchAll(literalRe)) {
            const top = call[1]!.split(".")[0]!;
            if (topKeys.has(top)) required.add(top);
          }
          const dynamicRe = new RegExp(
            `\\b${varName}(?:\\.\\w+)?\\(([^)"'\`][^)]*)\\)`,
            "g",
          );
          for (const call of src.matchAll(dynamicRe)) {
            for (const lit of call[1]!.matchAll(
              /["'`]([a-zA-Z0-9_.-]+)["'`]/g,
            )) {
              const top = lit[1]!.split(".")[0]!;
              if (topKeys.has(top)) required.add(top);
            }
          }
        }
      }
    }

    for (const imp of src.matchAll(/(?:from|import)\s+["']([^"']+)["']/g)) {
      const target = resolveImport(file, imp[1]!);
      if (target && !visited.has(target) && !skipFiles.has(target)) {
        queue.push(target);
      }
    }
  }
  return required;
}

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
    new Set(["(admin)", "my-account", "ui-gallery", "api"]),
  );
  // TuteePersonalView is wrapped in MergedIntlProvider(pickAccountReviewClientMessages) in student/layout.tsx.
  const required = collectClientNamespaces(
    nonAdminEntries,
    new Set([
      "src/app/student/personal-view.tsx",
      "src/app/_components/save-notifications.tsx",
    ]),
  );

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
});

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
  expect(JSON.stringify(semesterOverride).length).toBeLessThan(12_000);
});
