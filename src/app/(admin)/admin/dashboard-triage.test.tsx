/** @vitest-environment jsdom */
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../../messages/en.json";
import type { DashboardTriageSummary } from "~/server/admin/queue-counts";

function wrapper({ children }: { children: ReactNode }) {
  return (
    <NextIntlClientProvider locale="en" messages={en}>
      {children}
    </NextIntlClientProvider>
  );
}

const mocks = vi.hoisted((): {
  role: "ADMIN" | "COORDINATOR" | "VIEWER" | "STUDENT";
  managementReadOnly: boolean;
  emailVerifiedAt: Date | null;
  mustChangePassword: boolean;
  activeTutees: number;
  pendingSignupCount: number;
  crewEnabled: boolean;
  crewHours: number;
  sessions: {
    id: string;
    date: Date;
    tutor: { englishName: string };
    pairing: { subject: string };
    tutorStatus: string;
    shCount: number;
    tutees: { tuteeId: string; tutee: { englishName: string } }[];
  }[];
  periodRows: {
    tutorId: string;
    englishName: string;
    active: boolean;
    total: number;
    sessions: number;
  }[];
  periodTotals: {
    total: number;
    earned: number;
    extras: number;
    punishments: number;
    sessions: number;
    present: number;
    excused: number;
    unexcused: number;
  };
  barItems: { key: string; label: string; display?: string }[];
  segmentBars: { key: string; value: number; tone: string; label: string }[][];
  getDashboardTriage: ReturnType<
    typeof vi.fn<(...args: unknown[]) => Promise<DashboardTriageSummary>>
  >;
} => ({
  role: "ADMIN",
  managementReadOnly: false,
  emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
  mustChangePassword: false,
  activeTutees: 0,
  pendingSignupCount: 7,
  crewEnabled: false,
  crewHours: 0,
  sessions: [],
  periodRows: [],
  periodTotals: {
    total: 42.5,
    earned: 42.5,
    extras: 0,
    punishments: 0,
    sessions: 10,
    present: 10,
    excused: 0,
    unexcused: 0,
  },
  barItems: [],
  segmentBars: [],
  getDashboardTriage: vi.fn<(...args: unknown[]) => Promise<DashboardTriageSummary>>(),
}));

vi.mock("~/server/auth", () => ({
  auth: async () => ({
    user: { id: "user-1" },
    role: mocks.role,
  }),
}));

vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
}));

vi.mock("~/server/portal-access", () => ({
  accountPortalAccess: async () => ({
    canReadManagement: true,
    managementReadOnly: mocks.managementReadOnly,
  }),
}));

vi.mock("~/server/db", () => ({
  db: {
    user: {
      findUnique: async () => ({
        id: "user-1",
        role: mocks.role,
        emailVerifiedAt: mocks.emailVerifiedAt,
        mustChangePassword: mocks.mustChangePassword,
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
        tutorId: null,
        tutorAccessRevoked: false,
        tuteeMember: false,
        crewStatus: null,
        canTranslate: false,
        schoolDeparture: mocks.managementReadOnly && mocks.role !== "VIEWER"
          ? {
              reason: "GRADUATED",
              observerRevoked: false,
              tutorDerived: false,
            }
          : null,
      }),
    },
  },
}));

vi.mock("~/server/admin/queue-counts", () => ({
  getDashboardTriage: (...args: unknown[]) => mocks.getDashboardTriage(...args),
}));

vi.mock("~/server/program/features", () => ({
  getFeatures: async () => ({ SERVICE_HOURS: true, CREW: mocks.crewEnabled }),
}));

vi.mock("./email-quota-card", () => ({
  renderEmailQuotaCard: async () => null,
}));

vi.mock("~/app/_components/session-view-state", () => ({
  SessionPagePosition: () => null,
}));

vi.mock("~/app/_components/charts", () => ({
  BarList: ({ items }: { items: { key: string; label: string; display?: string }[] }) => {
    mocks.barItems = items;
    return null;
  },
  SegmentBar: ({
    segments,
  }: {
    segments: { key: string; value: number; tone: string; label: string }[];
  }) => {
    mocks.segmentBars.push(segments);
    return null;
  },
}));

vi.mock("next-intl/server", () => ({
  getFormatter: async () => ({
    dateTime: (date: Date) => date.toISOString().slice(0, 10),
  }),
  getTranslations: async () =>
    (key: string, values?: { count?: number; hours?: string | number }) => {
      if (key === "common.hoursCompact" && values?.hours !== undefined) {
        return `${values.hours} h`;
      }
      return values?.count !== undefined ? `${key}:${values.count}` : key;
    },
}));

vi.mock("~/trpc/server", () => ({
  api: {
    admin: {
      dashboardSummary: async () => ({
        pairingsCount: 0,
        activeTutees: mocks.activeTutees,
        pendingTutees: mocks.pendingSignupCount,
        recentSessions: mocks.sessions.slice(0, 8),
      }),
      pairings: async () => [],
      // Deliberately differs from pendingSignupCount (7) to prove Dashboard uses the shared rule.
      tutees: async () => [
        { id: "t-1", status: "PENDING" },
        { id: "t-2", status: "PENDING" },
      ],
      pendingSignupCount: async () => ({ count: mocks.pendingSignupCount }),
      sessions: async () => mocks.sessions,
      crewSummary: async () => ({
        patrols: 2,
        members: 1,
        openFlags: 0,
        hours: mocks.crewHours,
      }),
      periodSummary: async () => ({
        scope: { label: "26-27 S1", schoolYear: "26-27", quarters: ["Q1"] },
        rows: mocks.periodRows,
        totals: mocks.periodTotals,
      }),
    },
  },
}));

import AdminHome from "./page";

afterEach(() => {
  cleanup();
  mocks.role = "ADMIN";
  mocks.managementReadOnly = false;
  mocks.emailVerifiedAt = new Date("2026-01-01T00:00:00Z");
  mocks.mustChangePassword = false;
  mocks.activeTutees = 0;
  mocks.pendingSignupCount = 7;
  mocks.crewEnabled = false;
  mocks.crewHours = 0;
  mocks.sessions = [];
  mocks.periodRows = [];
  mocks.periodTotals = {
    total: 42.5,
    earned: 42.5,
    extras: 0,
    punishments: 0,
    sessions: 10,
    present: 10,
    excused: 0,
    unexcused: 0,
  };
  mocks.barItems = [];
  mocks.segmentBars = [];
  mocks.getDashboardTriage.mockReset();
});

describe("AdminHome triage ordering and shared Pending Signups rule", () => {
  it("renders Needs Attention before the hours hero for staff and uses the shared signup count", async () => {
    mocks.getDashboardTriage.mockResolvedValue({
      totalOpen: 10,
      activeQueues: 2,
      items: [
        {
          key: "matching",
          labelKey: "admin.activity.counters.unmatchedSignups",
          count: 7,
          href: "/admin/requests",
          tone: "teal",
        },
        {
          key: "apps",
          labelKey: "admin.activity.counters.openApplications",
          count: 3,
          href: "/admin/applications",
          tone: "teal",
        },
      ],
    });

    const { container } = render(await AdminHome(), { wrapper });
    expect(mocks.getDashboardTriage).toHaveBeenCalledWith(
      expect.anything(),
      "ADMIN",
    );

    const needsHeading = screen.getByRole("heading", {
      name: "admin.activity.hero.title",
    });
    const heroValue = screen.getByText("42.5", { selector: "p" });
    // Needs Attention appears before the hours hero in DOM order.
    expect(
      needsHeading.compareDocumentPosition(heroValue) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // Queue links and Activity link are present.
    expect(
      screen
        .getByRole("link", { name: /admin\.activity\.counters\.unmatchedSignups/ })
        .getAttribute("href"),
    ).toBe("/admin/requests");
    expect(
      screen
        .getByRole("link", { name: "admin.dashboard.needsAttention.viewActivity" })
        .getAttribute("href"),
    ).toBe("/admin/activity");

    // Duplicate pending banner is omitted when Needs Attention is shown.
    expect(container.textContent).not.toContain("admin.dashboard.pendingBanner");
    // Pending Signups KPI uses the shared count (7), not raw tutees.length (2).
    const pendingKpi = screen
      .getByText("admin.dashboard.stats.pendingSignups")
      .closest("a");
    expect(pendingKpi?.textContent).toContain("7");
  });

  it("omits Needs Attention and triage fetches for read-only observers while keeping the shared signup count", async () => {
    mocks.role = "VIEWER";
    mocks.managementReadOnly = true;

    const { container } = render(await AdminHome(), { wrapper });
    expect(mocks.getDashboardTriage).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("heading", { name: "admin.activity.hero.title" }),
    ).toBeNull();

    // Hours hero remains first after the page title.
    const heading = screen.getByRole("heading", {
      name: "admin.dashboard.title",
    });
    const heroValue = screen.getByText("42.5", { selector: "p" });
    expect(
      heading.compareDocumentPosition(heroValue) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // Shared Pending Signups count (7) drives both the pending banner and KPI tile.
    expect(container.textContent).toContain("admin.dashboard.pendingBanner:7");
    const pendingKpi = screen
      .getByText("admin.dashboard.stats.pendingSignups")
      .closest("a");
    expect(pendingKpi?.textContent).toContain("7");
  });

  it("applies the same read-only hero-first layout to departure observers", async () => {
    mocks.role = "STUDENT";
    mocks.managementReadOnly = true;

    render(await AdminHome(), { wrapper });
    expect(mocks.getDashboardTriage).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("heading", { name: "admin.activity.hero.title" }),
    ).toBeNull();
  });

  it("redirects incomplete onboarding (unverified email or mustChangePassword) away from AdminHome without running triage", async () => {
    mocks.emailVerifiedAt = null;
    await expect(AdminHome()).rejects.toThrow("redirect:/onboarding/email");
    expect(mocks.getDashboardTriage).not.toHaveBeenCalled();

    mocks.emailVerifiedAt = new Date("2026-01-01T00:00:00Z");
    mocks.mustChangePassword = true;
    await expect(AdminHome()).rejects.toThrow("redirect:/onboarding/email");
    expect(mocks.getDashboardTriage).not.toHaveBeenCalled();
  });

  it("preserves fractional quarter-hour values across hero, bars, breakdown, crew hours, and recent attendance (#1059)", async () => {
    mocks.crewEnabled = true;
    mocks.crewHours = 0.75;
    mocks.periodRows = [
      {
        tutorId: "tutor-1",
        englishName: "Quarter Tutor",
        active: true,
        total: 2.25,
        sessions: 2,
      },
    ];
    mocks.periodTotals = {
      total: 2.25,
      earned: 1.75,
      extras: 0.75,
      punishments: 0.25,
      sessions: 2,
      present: 2,
      excused: 0,
      unexcused: 0,
    };
    mocks.sessions = [
      {
        id: "sess-q",
        date: new Date("2026-10-12T00:00:00.000Z"),
        tutor: { englishName: "Quarter Tutor" },
        pairing: { subject: "Math" },
        tutorStatus: "PRESENT",
        shCount: 0.25,
        tutees: [{ tuteeId: "t-1", tutee: { englishName: "Emma" } }],
      },
    ];
    mocks.getDashboardTriage.mockResolvedValue({
      totalOpen: 0,
      activeQueues: 0,
      items: [],
    });

    const { container } = render(await AdminHome(), { wrapper });
    expect(screen.getByText("2.25", { selector: "p" })).toBeTruthy();
    expect(mocks.barItems).toEqual([
      expect.objectContaining({ label: "Quarter Tutor", display: "2.25 h" }),
    ]);
    expect(container.textContent).toContain("1.75");
    expect(container.textContent).toContain("+0.75");
    expect(container.textContent).toContain("−0.25");
    expect(container.textContent).toContain("0.75");
    expect(container.textContent).toContain("0.25");
    expect(container.textContent).not.toMatch(/\b(2\.3|1\.8|0\.8|0\.3)\b/);
  });

  it("formats repeating minute-derived hours cleanly on the admin overview hero and bar list", async () => {
    mocks.periodRows = [
      {
        tutorId: "tutor-repeat",
        englishName: "Interview Tutor",
        active: true,
        total: 6.583333333333333,
        sessions: 2,
      },
    ];
    mocks.periodTotals = {
      total: 72.08333333333334,
      earned: 65,
      extras: 7.333333333333333,
      punishments: 0.25,
      sessions: 10,
      present: 10,
      excused: 0,
      unexcused: 0,
    };
    mocks.getDashboardTriage.mockResolvedValue({
      totalOpen: 0,
      activeQueues: 0,
      items: [],
    });

    const { container } = render(await AdminHome(), { wrapper });
    expect(screen.getByText("72.0833", { selector: "p" })).toBeTruthy();
    expect(mocks.barItems).toEqual([
      expect.objectContaining({
        label: "Interview Tutor",
        display: "6.5833 h",
      }),
    ]);
    expect(container.textContent).toContain("+7.3333");
    expect(container.textContent).not.toContain("72.08333333333334");
    expect(container.textContent).not.toContain("7.333333333333333");
  });

  it("renders only current Active and Pending segments in the Current Tutees breakdown", async () => {
    mocks.activeTutees = 14;
    mocks.pendingSignupCount = 5;
    mocks.getDashboardTriage.mockResolvedValue({
      totalOpen: 0,
      activeQueues: 0,
      items: [],
    });

    const { container } = render(await AdminHome(), { wrapper });

    const heading = screen.getByRole("heading", {
      name: "admin.dashboard.pipeline.title",
    });
    const card = heading.closest("section");
    expect(card?.textContent).toContain("14");
    expect(card?.textContent).toContain("admin.dashboard.pipeline.active");
    expect(container.textContent).not.toContain(
      "admin.dashboard.pipeline.inactive",
    );
    expect(mocks.segmentBars).toHaveLength(2);
    expect(mocks.segmentBars[1]).toEqual([
      {
        key: "a",
        value: 14,
        tone: "accent",
        label: "admin.dashboard.pipeline.active",
      },
      {
        key: "p",
        value: 5,
        tone: "amber",
        label: "admin.dashboard.pipeline.pending",
      },
    ]);
  });

  it("renders a clean zero state for Current Tutees when active and pending counts are both 0", async () => {
    mocks.activeTutees = 0;
    mocks.pendingSignupCount = 0;
    mocks.getDashboardTriage.mockResolvedValue({
      totalOpen: 0,
      activeQueues: 0,
      items: [],
    });

    render(await AdminHome(), { wrapper });

    const heading = screen.getByRole("heading", {
      name: "admin.dashboard.pipeline.title",
    });
    const card = heading.closest("section");
    expect(card?.textContent).toContain("0");
    expect(mocks.segmentBars[1]).toEqual([
      {
        key: "a",
        value: 0,
        tone: "accent",
        label: "admin.dashboard.pipeline.active",
      },
      {
        key: "p",
        value: 0,
        tone: "amber",
        label: "admin.dashboard.pipeline.pending",
      },
    ]);
  });
});
