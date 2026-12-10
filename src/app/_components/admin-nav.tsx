import { getTranslations } from "next-intl/server";

import {
  AdminMobileNavWithCounts,
  AdminNavSidebarWithCounts,
} from "~/app/_components/admin-nav-counts";
import type { NavCountKey } from "~/lib/admin-nav-counts";
import { db } from "~/server/db";
import {
  getFeatures,
  type Features,
  type FeatureKey,
} from "~/server/program/features";

export type NavItem = {
  href: string;
  labelKey: string;
  exact?: boolean;
  /** Admin tier only (ADMIN or HEAD). */
  adminOnly?: boolean;
  headOnly?: boolean;
  /** Elevated (HEAD/ADMIN/COORDINATOR) — hidden from the read-only VIEWER. */
  elevatedOnly?: boolean;
  /** Hidden when this optional module is switched off (see /admin/program). */
  feature?: FeatureKey;
  /** Optional pending-count badge key (shown to staff only in the To Do group). */
  countKey?: NavCountKey;
};

export type NavSectionDefinition = {
  titleKey: string;
  /** Alternative title shown to read-only management observers (Viewers and departure observers).
   *  The persisted collapse key stays `titleKey` so collapse state remains consistent. */
  readOnlyTitleKey?: string;
  items: NavItem[];
};

/** The shared admin navigation, used by the /admin shell, grouped by task. */
export const NAV_SECTIONS: NavSectionDefinition[] = [
  {
    titleKey: "admin.nav.sections.home",
    items: [
      { href: "/admin", labelKey: "admin.nav.links.dashboard", exact: true },
      {
        href: "/admin/messages",
        labelKey: "workflows.messages",
        elevatedOnly: true,
        exact: true,
      },
      {
        href: "/admin/announcements",
        labelKey: "admin.nav.links.announcements",
      },
    ],
  },
  {
    // Actionable decision and review queues across the program.
    titleKey: "admin.nav.sections.toDo",
    readOnlyTitleKey: "admin.nav.sections.toDoReadOnly",
    items: [
      {
        href: "/admin/activity",
        labelKey: "admin.nav.links.activity",
        countKey: "activity",
      },
      {
        href: "/admin/requests",
        labelKey: "admin.nav.links.signupRequests",
        countKey: "signupRequests",
      },
      {
        href: "/admin/applications",
        labelKey: "admin.nav.links.tutorApplications",
        countKey: "tutorApplications",
      },
      {
        href: "/admin/tutor-requests",
        labelKey: "admin.nav.links.tutorRequests",
        elevatedOnly: true,
        countKey: "tutorRequests",
      },
      {
        href: "/admin/tutee-requests",
        labelKey: "admin.nav.links.tuteeRequests",
        elevatedOnly: true,
        countKey: "tuteeRequests",
      },
      {
        href: "/admin/student-support",
        labelKey: "workflows.support",
        elevatedOnly: true,
        countKey: "studentSupport",
      },
      {
        href: "/admin/session-flags",
        labelKey: "admin.nav.links.sessionFlags",
        elevatedOnly: true,
        feature: "CREW",
        countKey: "sessionFlags",
      },
      {
        href: "/admin/crew-review",
        labelKey: "admin.nav.links.crewReview",
        elevatedOnly: true,
        feature: "CREW",
        countKey: "crewReview",
      },
      {
        href: "/admin/approvals",
        labelKey: "approvals.title",
        elevatedOnly: true,
        countKey: "approvals",
      },
    ],
  },
  {
    // Rosters, subject availability, invitation codes and accounts.
    titleKey: "admin.nav.sections.people",
    items: [
      { href: "/admin/tutors", labelKey: "admin.nav.links.tutorRoster" },
      { href: "/admin/tutees", labelKey: "admin.nav.links.tuteeRoster" },
      {
        href: "/admin/crew",
        labelKey: "admin.nav.links.crew",
        elevatedOnly: true,
        feature: "CREW",
      },
      {
        href: "/admin/subject-availability",
        labelKey: "subjectAvailability.title",
        elevatedOnly: true,
      },
      {
        href: "/admin/registration-codes",
        labelKey: "admin.nav.links.registrationCodes",
        elevatedOnly: true,
      },
      {
        href: "/admin/users",
        labelKey: "admin.nav.links.usersRoles",
        elevatedOnly: true,
      },
    ],
  },
  {
    // Recurring tutoring delivery, attendance, service hours, meetings and discipline.
    titleKey: "admin.nav.sections.sessions",
    items: [
      { href: "/admin/pairings", labelKey: "admin.nav.links.pairings" },
      { href: "/admin/attendance", labelKey: "admin.nav.links.attendance" },
      {
        href: "/admin/service-hours",
        labelKey: "admin.nav.links.serviceHours",
        feature: "SERVICE_HOURS",
      },
      {
        href: "/admin/hour-adjustments",
        labelKey: "admin.nav.links.hourAdjustments",
        feature: "SERVICE_HOURS",
      },
      {
        href: "/admin/meetings",
        labelKey: "admin.nav.links.tutorMeetings",
        feature: "MEETINGS",
      },
      {
        href: "/admin/discipline",
        labelKey: "admin.nav.links.tuteeDiscipline",
        feature: "DISCIPLINE",
      },
    ],
  },
  {
    // Program configuration, schedules, catalogues, forms, landing and policies.
    titleKey: "admin.nav.sections.setup",
    items: [
      {
        href: "/admin/program",
        labelKey: "admin.nav.links.program",
        elevatedOnly: true,
      },
      { href: "/admin/time-slots", labelKey: "admin.nav.links.timeSlots" },
      { href: "/admin/subjects", labelKey: "admin.nav.links.coursesLevels" },
      { href: "/admin/rooms", labelKey: "admin.nav.links.rooms" },
      {
        href: "/admin/signup-forms",
        labelKey: "signupFields.title",
        elevatedOnly: true,
      },
      {
        href: "/admin/landing",
        labelKey: "admin.nav.links.landing",
        elevatedOnly: true,
      },
      { href: "/admin/policies", labelKey: "admin.nav.links.policyDocuments" },
    ],
  },
  {
    // Reporting, audit, supervision, archival transfers, corrections and recovery tools.
    titleKey: "admin.nav.sections.reportsData",
    items: [
      { href: "/admin/history", labelKey: "admin.nav.links.reports" },
      { href: "/admin/audit", labelKey: "admin.nav.links.auditLog" },
      {
        href: "/admin/messages/supervision",
        labelKey: "messaging.supervision",
        adminOnly: true,
      },
      { href: "/admin/records", labelKey: "recordTransfer.title", adminOnly: true },
      {
        href: "/admin/academic-corrections",
        labelKey: "historicalAcademics.title",
        elevatedOnly: true,
      },
      { href: "/admin/recovery", labelKey: "recovery.title", elevatedOnly: true },
      { href: "/admin/database", labelKey: "recordInspector.nav", adminOnly: true },
    ],
  },
];

function makeVisible(role: string, features: Features) {
  const isAdminTier = role === "ADMIN" || role === "HEAD";
  const isElevated = isAdminTier || role === "COORDINATOR";
  return (item: NavItem) =>
    (!item.adminOnly || isAdminTier) &&
    (!item.headOnly || role === "HEAD") &&
    (!item.elevatedOnly || isElevated) &&
    (!item.feature || features[item.feature]);
}

export function buildNavSections({
  role,
  readOnly = false,
  features,
  t,
}: {
  role: string;
  readOnly?: boolean;
  features: Features;
  t: (key: string) => string;
}) {
  const visible = makeVisible(role, features);
  return NAV_SECTIONS.map((section) => ({
    key: section.titleKey,
    title: t(
      readOnly && section.readOnlyTitleKey
        ? section.readOnlyTitleKey
        : section.titleKey,
    ),
    items: section.items.filter(visible).map((item) => ({
      href: item.href,
      label: t(item.labelKey),
      exact: item.exact,
      countKey: readOnly ? undefined : item.countKey,
    })),
  })).filter((section) => section.items.length > 0);
}

/** Sticky left sidebar (lg+): collapsible nav groups + a collapse/expand-all toggle, filtered by
 *  role. Labels resolve server-side; the client component owns collapse state (persisted). */
export async function NavSidebar({
  role,
  readOnly = false,
}: {
  role: string;
  readOnly?: boolean;
}) {
  const [t, features] = await Promise.all([getTranslations(), getFeatures(db)]);
  const sections = buildNavSections({ role, readOnly, features, t });
  return (
    <aside
      className="hidden min-h-0 w-56 shrink-0 overflow-y-auto overscroll-contain pr-2 lg:block"
      aria-label={t("adminNavigation.title")}
    >
      <AdminNavSidebarWithCounts
        sections={sections}
        navLabel={t("adminNavigation.title")}
        collapseAllLabel={t("common.collapseAll")}
        expandAllLabel={t("common.expandAll")}
        showCounts={!readOnly}
      />
    </aside>
  );
}

/** Small screens use a bounded modal drawer with the same role-filtered sections. */
export async function NavMobileRow({
  role,
  readOnly = false,
  embedded = false,
}: {
  role: string;
  readOnly?: boolean;
  embedded?: boolean;
}) {
  const [t, features] = await Promise.all([getTranslations(), getFeatures(db)]);
  const sections = buildNavSections({ role, readOnly, features, t });
  return (
    <AdminMobileNavWithCounts
      embedded={embedded}
      sections={sections}
      showCounts={!readOnly}
      labels={{
        title: t("adminNavigation.title"),
        open: t("adminNavigation.open"),
        close: t("common.close"),
        collapse: t("common.collapseAll"),
        expand: t("common.expandAll"),
      }}
    />
  );
}
