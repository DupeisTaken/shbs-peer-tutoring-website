/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import type { NavQueueCounts } from "~/lib/admin-nav-counts";

const mockUseQuery = vi.fn<
  (...args: unknown[]) => {
    data?: NavQueueCounts;
    isError?: boolean;
    isLoading?: boolean;
  }
>();

vi.mock("next/navigation", () => ({ usePathname: () => "/admin" }));
vi.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: { count?: number }) =>
    key === "pendingCount" ? `${values?.count ?? 0} pending` : key,
}));
vi.mock("~/trpc/react", () => ({
  api: {
    admin: {
      navQueueCounts: {
        useQuery: (...args: unknown[]) => mockUseQuery(...args),
      },
    },
  },
}));

import {
  AdminMobileNavWithCounts,
  AdminNavSidebarWithCounts,
} from "./admin-nav-counts";

const sections = [
  {
    key: "admin.nav.sections.toDo",
    title: "Action Queue",
    items: [
      {
        href: "/admin/requests",
        label: "Signup Requests",
        countKey: "signupRequests" as const,
      },
      {
        href: "/admin/approvals",
        label: "Management Actions",
        countKey: "approvals" as const,
      },
    ],
  },
];

afterEach(() => {
  cleanup();
  mockUseQuery.mockReset();
});

describe("AdminNavCounts bridges", () => {
  it("disables the count query completely and renders no badges for read-only observers", () => {
    mockUseQuery.mockReturnValue({
      isLoading: false,
      isError: false,
      data: { signupRequests: 5, approvals: 2 },
    });
    render(
      <AdminNavSidebarWithCounts
        sections={sections}
        navLabel="Admin Navigation"
        collapseAllLabel="Collapse All"
        expandAllLabel="Expand All"
        showCounts={false}
      />,
    );
    expect(mockUseQuery).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({ enabled: false }),
    );
    expect(
      screen.getByRole("link", { name: "Signup Requests" }).textContent,
    ).toBe("Signup Requests");
    expect(screen.queryByText(/pending/)).toBeNull();
  });

  it("shows no badges while loading or on error", () => {
    mockUseQuery.mockReturnValue({
      isLoading: true,
      isError: false,
      data: undefined,
    });
    const { rerender } = render(
      <AdminNavSidebarWithCounts
        sections={sections}
        navLabel="Admin Navigation"
        collapseAllLabel="Collapse All"
        expandAllLabel="Expand All"
        showCounts
      />,
    );
    expect(screen.queryByText(/pending/)).toBeNull();

    mockUseQuery.mockReturnValue({
      isLoading: false,
      isError: true,
      data: { signupRequests: 4 },
    });
    rerender(
      <AdminNavSidebarWithCounts
        sections={sections}
        navLabel="Admin Navigation"
        collapseAllLabel="Collapse All"
        expandAllLabel="Expand All"
        showCounts
      />,
    );
    expect(screen.queryByText(/pending/)).toBeNull();
  });

  it("renders pending badges in both desktop sidebar and mobile drawer for staff", () => {
    mockUseQuery.mockReturnValue({
      isLoading: false,
      isError: false,
      data: { signupRequests: 4, approvals: 0 },
    });
    render(
      <>
        <AdminNavSidebarWithCounts
          sections={sections}
          navLabel="Admin Navigation"
          collapseAllLabel="Collapse All"
          expandAllLabel="Expand All"
          showCounts
        />
        <AdminMobileNavWithCounts
          sections={sections}
          showCounts
          labels={{
            title: "Admin Navigation",
            open: "Menu",
            close: "Close",
            collapse: "Collapse All",
            expand: "Expand All",
          }}
        />
      </>,
    );
    expect(mockUseQuery).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({ enabled: true }),
    );
    expect(
      screen.getByRole("link", { name: "Signup Requests (4 pending)" }),
    ).toBeTruthy();
    // Open the mobile navigation drawer so both desktop sidebar and mobile drawer mount links.
    HTMLDialogElement.prototype.showModal = function () {
      this.setAttribute("open", "");
    };
    HTMLDialogElement.prototype.close = function () {
      this.removeAttribute("open");
    };
    fireEvent.click(screen.getByRole("button", { name: "Menu" }));
    const taggedLinks = document.querySelectorAll(
      'a[aria-label="Signup Requests (4 pending)"]',
    );
    expect(taggedLinks).toHaveLength(2);
    // Keep the decorative numeric count outside <a> so visible text ("Signup Requests")
    // remains a prefix of aria-label ("Signup Requests (4 pending)") under WCAG 2.1 SC 2.5.3.
    for (const link of taggedLinks) {
      expect(link.textContent?.trim()).toBe("Signup Requests");
      expect(link.querySelector(".bg-amber-100")).toBeNull();
    }
    expect(document.querySelectorAll(".bg-amber-100")).toHaveLength(2);
  });
});
