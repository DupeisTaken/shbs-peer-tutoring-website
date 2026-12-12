import { expect, it, vi } from "vitest";
vi.mock("~/server/db", () => ({ db: {} }));
vi.mock("next-intl/server", () => ({ getTranslations: vi.fn() }));
vi.mock("./admin-nav-counts", () => ({
  AdminMobileNavWithCounts: () => null,
  AdminNavSidebarWithCounts: () => null,
}));
import { buildNavSections, NAV_SECTIONS } from "./admin-nav";
import en from "../../../messages/en.json";
import type { Features } from "~/server/program/features";

const ALL_FEATURES: Features = {
  CREW: true,
  DISCIPLINE: true,
  MEETINGS: true,
  INTERVIEWS: true,
  SERVICE_HOURS: true,
  QUARTER_SYSTEM: true,
  VIEWER_SIGNUP: true,
  EMAIL_2FA: true,
  AUTO_ASSIGN_ROOMS: true,
};

function translateEn(key: string): string {
  let cur: unknown = en;
  for (const part of key.split(".")) {
    cur = (cur as Record<string, unknown>)[part];
  }
  return String(cur);
}
it("groups management navigation by task while keeping subject availability without an interview gate", () => {
  const sectionsByKey = Object.fromEntries(
    NAV_SECTIONS.map((section) => [
      section.titleKey,
      section.items.map((item) => item.href),
    ]),
  );

  expect(NAV_SECTIONS.map((section) => section.titleKey)).toEqual([
    "admin.nav.sections.home",
    "admin.nav.sections.toDo",
    "admin.nav.sections.people",
    "admin.nav.sections.sessions",
    "admin.nav.sections.setup",
    "admin.nav.sections.reportsData",
  ]);

  expect(sectionsByKey["admin.nav.sections.home"]).toEqual([
    "/admin",
    "/admin/messages",
    "/admin/announcements",
  ]);
  expect(sectionsByKey["admin.nav.sections.toDo"]).toEqual([
    "/admin/activity",
    "/admin/requests",
    "/admin/applications",
    "/admin/tutor-requests",
    "/admin/tutee-requests",
    "/admin/student-support",
    "/admin/session-flags",
    "/admin/crew-review",
    "/admin/approvals",
  ]);
  expect(sectionsByKey["admin.nav.sections.people"]).toEqual([
    "/admin/tutors",
    "/admin/tutees",
    "/admin/crew",
    "/admin/subject-availability",
    "/admin/registration-codes",
    "/admin/users",
  ]);
  expect(sectionsByKey["admin.nav.sections.sessions"]).toEqual([
    "/admin/pairings",
    "/admin/attendance",
    "/admin/service-hours",
    "/admin/hour-adjustments",
    "/admin/meetings",
    "/admin/discipline",
  ]);
  expect(sectionsByKey["admin.nav.sections.setup"]).toEqual([
    "/admin/program",
    "/admin/time-slots",
    "/admin/subjects",
    "/admin/rooms",
    "/admin/signup-forms",
    "/admin/landing",
    "/admin/policies",
  ]);
  expect(sectionsByKey["admin.nav.sections.reportsData"]).toEqual([
    "/admin/history",
    "/admin/audit",
    "/admin/messages/supervision",
    "/admin/records",
    "/admin/academic-corrections",
    "/admin/recovery",
    "/admin/database",
  ]);

  const items = NAV_SECTIONS.flatMap((section) => section.items);
  const subjectAvailability = items.find(
    (item) => item.href === "/admin/subject-availability",
  );
  expect(subjectAvailability).toMatchObject({
    href: "/admin/subject-availability",
    elevatedOnly: true,
  });
  expect(subjectAvailability?.feature).toBeUndefined();
  expect(items.some((item) => item.href === "/admin/interviews")).toBe(false);
  expect(items.some((item) => item.href === "/admin/applications")).toBe(true);

  const allHrefs = items.map((item) => item.href);
  expect(new Set(allHrefs).size).toBe(allHrefs.length);
  // Translations and Help Center live in the top-bar workspace switcher, not the management sidebar.
  expect(allHrefs).not.toContain("/help");
  expect(allHrefs).not.toContain("/admin/help");
  expect(allHrefs).not.toContain("/localization");
});

it("titles the queue group 'Action Queue' for staff and 'Requests' for read-only observers with the same collapse key", () => {
  const adminSections = buildNavSections({
    role: "ADMIN",
    readOnly: false,
    features: ALL_FEATURES,
    t: translateEn,
  });
  const viewerSections = buildNavSections({
    role: "VIEWER",
    readOnly: true,
    features: ALL_FEATURES,
    t: translateEn,
  });
  // Departure observers retain their original non-elevated role (e.g. USER) with managementReadOnly=true.
  const departureObserverSections = buildNavSections({
    role: "USER",
    readOnly: true,
    features: ALL_FEATURES,
    t: translateEn,
  });

  const adminToDo = adminSections.find(
    (section) => section.key === "admin.nav.sections.toDo",
  );
  const viewerToDo = viewerSections.find(
    (section) => section.key === "admin.nav.sections.toDo",
  );
  const departureToDo = departureObserverSections.find(
    (section) => section.key === "admin.nav.sections.toDo",
  );

  expect(adminToDo?.title).toBe("Action Queue");
  expect(viewerToDo?.title).toBe("Requests");
  expect(departureToDo?.title).toBe("Requests");
  expect(viewerToDo?.key).toBe("admin.nav.sections.toDo");
  expect(departureToDo?.key).toBe("admin.nav.sections.toDo");

  // Configuration keeps its label for both staff and read-only observers.
  expect(
    viewerSections.find((s) => s.key === "admin.nav.sections.setup")?.title,
  ).toBe("Configuration");

  // Read-only observers see only the non-elevated, non-admin links and no badge countKeys.
  expect(viewerSections.flatMap((s) => s.items)).toHaveLength(19);
  expect(
    viewerSections
      .flatMap((s) => s.items)
      .some((i) => i.href === "/admin/academic-corrections"),
  ).toBe(false);
  expect(viewerToDo?.items.map((i) => i.href)).toEqual([
    "/admin/activity",
    "/admin/requests",
    "/admin/applications",
  ]);
  expect(
    viewerSections
      .flatMap((s) => s.items)
      .every((i) => i.countKey === undefined),
  ).toBe(true);
  expect(
    departureObserverSections
      .flatMap((s) => s.items)
      .every((i) => i.countKey === undefined),
  ).toBe(true);
  expect(adminToDo?.items.map((i) => i.countKey)).toEqual([
    "activity",
    "signupRequests",
    "tutorApplications",
    "tutorRequests",
    "tuteeRequests",
    "studentSupport",
    "sessionFlags",
    "crewReview",
    "approvals",
  ]);
});

it("shows Program Settings (/admin/program) to Coordinators while keeping it hidden from Viewers and preserving admin-only gates (#928)", () => {
  const hrefsFor = (role: string, readOnly = false) =>
    buildNavSections({
      role,
      readOnly,
      features: ALL_FEATURES,
      t: translateEn,
    }).flatMap((section) => section.items.map((item) => item.href));

  for (const role of ["HEAD", "ADMIN", "COORDINATOR"]) {
    expect(hrefsFor(role)).toContain("/admin/program");
  }
  const coordinatorHrefs = hrefsFor("COORDINATOR");
  expect(coordinatorHrefs).not.toContain("/admin/messages/supervision");
  expect(coordinatorHrefs).not.toContain("/admin/records");
  expect(coordinatorHrefs).not.toContain("/admin/database");

  expect(hrefsFor("VIEWER", true)).not.toContain("/admin/program");
  expect(hrefsFor("USER", true)).not.toContain("/admin/program");
});

it("keeps /admin/session-flags visible for elevated staff when CREW is disabled while hiding crew-only links (#1030)", () => {
  const crewOff: Features = { ...ALL_FEATURES, CREW: false };
  for (const role of ["HEAD", "ADMIN", "COORDINATOR"]) {
    const items = buildNavSections({
      role,
      readOnly: false,
      features: crewOff,
      t: translateEn,
    }).flatMap((section) => section.items);
    const flags = items.find((item) => item.href === "/admin/session-flags");
    expect(flags).toMatchObject({
      href: "/admin/session-flags",
      countKey: "sessionFlags",
    });
    expect(items.some((item) => item.href === "/admin/crew")).toBe(false);
    expect(items.some((item) => item.href === "/admin/crew-review")).toBe(
      false,
    );
  }
  for (const role of ["VIEWER", "USER"]) {
    const items = buildNavSections({
      role,
      readOnly: true,
      features: crewOff,
      t: translateEn,
    }).flatMap((section) => section.items);
    expect(items.some((item) => item.href === "/admin/session-flags")).toBe(
      false,
    );
  }
});
