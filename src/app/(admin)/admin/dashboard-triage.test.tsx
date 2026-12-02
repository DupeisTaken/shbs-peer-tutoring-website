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
  pendingSignupCount: number;
  getDashboardTriage: ReturnType<
    typeof vi.fn<(...args: unknown[]) => Promise<DashboardTriageSummary>>
  >;
} => ({
  role: "ADMIN",
  managementReadOnly: false,
  pendingSignupCount: 7,
  getDashboardTriage: vi.fn<(...args: unknown[]) => Promise<DashboardTriageSummary>>(),
}));

vi.mock("~/server/auth", () => ({
  auth: async () => ({
    user: { id: "user-1" },
    role: mocks.role,
  }),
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
      findUnique: async () => ({ role: mocks.role }),
    },
  },
}));

vi.mock("~/server/admin/queue-counts", () => ({
  getDashboardTriage: (...args: unknown[]) => mocks.getDashboardTriage(...args),
}));

vi.mock("~/server/program/features", () => ({
  getFeatures: async () => ({ SERVICE_HOURS: true, CREW: false }),
}));

vi.mock("./email-quota-card", () => ({
  renderEmailQuotaCard: async () => null,
}));

vi.mock("~/app/_components/session-view-state", () => ({
  SessionPagePosition: () => null,
}));

vi.mock("~/app/_components/charts", () => ({
  BarList: () => null,
  SegmentBar: () => null,
}));

vi.mock("next-intl/server", () => ({
  getFormatter: async () => ({
    dateTime: (date: Date) => date.toISOString().slice(0, 10),
  }),
  getTranslations: async () => (key: string, values?: { count?: number }) =>
    values?.count !== undefined ? `${key}:${values.count}` : key,
}));

vi.mock("~/trpc/server", () => ({
  api: {
    admin: {
      pairings: async () => [],
      // Deliberately differs from pendingSignupCount (7) to prove Dashboard uses the shared rule.
      tutees: async () => [
        { id: "t-1", status: "PENDING" },
        { id: "t-2", status: "PENDING" },
      ],
      pendingSignupCount: async () => ({ count: mocks.pendingSignupCount }),
      sessions: async () => [],
      crewSummary: async () => ({
        patrols: 0,
        members: 0,
        openFlags: 0,
        hours: 0,
      }),
      periodSummary: async () => ({
        scope: { label: "26-27 S1", schoolYear: "26-27", quarters: ["Q1"] },
        rows: [],
        totals: {
          total: 42.5,
          earned: 42.5,
          extras: 0,
          punishments: 0,
          sessions: 10,
          present: 10,
          excused: 0,
          unexcused: 0,
        },
      }),
    },
  },
}));

import AdminHome from "./page";

afterEach(() => {
  cleanup();
  mocks.role = "ADMIN";
  mocks.managementReadOnly = false;
  mocks.pendingSignupCount = 7;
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
});
