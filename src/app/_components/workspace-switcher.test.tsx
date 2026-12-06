// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { WorkspaceSwitcherItem } from "~/lib/workspace-navigation";
import { WorkspaceSwitcher } from "./workspace-switcher";

afterEach(cleanup);

const ALL_ITEMS: WorkspaceSwitcherItem[] = [
  { id: "management", href: "/admin", label: "Management", group: "workspaces" },
  { id: "tutor", href: "/dashboard", label: "Tutor", group: "workspaces" },
  { id: "tutee", href: "/student", label: "Tutee", group: "workspaces" },
  { id: "crew", href: "/patrol", label: "Crew", group: "workspaces" },
  {
    id: "translations",
    href: "/localization",
    label: "Translations",
    group: "workspaces",
  },
  { id: "home", href: "/", label: "Program Home", group: "general" },
  { id: "help", href: "/help", label: "Help Center", group: "general" },
];

describe("WorkspaceSwitcher", () => {
  it("renders a plain brand link when no alternate destinations exist", () => {
    const { container } = render(
      <WorkspaceSwitcher
        href="/student"
        title="Tutee"
        items={[]}
        menuLabel="Switch page"
        workspacesGroupLabel="Workspaces"
        generalGroupLabel="General"
      />,
    );

    expect(container.querySelector("details")).toBeNull();
    const link = screen.getByRole("link", { name: "Tutee" });
    expect(link.getAttribute("href")).toBe("/student");
    expect(link.querySelector("[data-brand-mark]")).toBeTruthy();
  });

  it("renders grouped workspace and general links inside a native details switcher", () => {
    const { container } = render(
      <WorkspaceSwitcher
        href="/dashboard"
        title="Tutor"
        items={ALL_ITEMS}
        menuLabel="Switch page"
        workspacesGroupLabel="Workspaces"
        generalGroupLabel="General"
      />,
    );

    const summary = container.querySelector("summary");
    expect(summary?.getAttribute("aria-label")).toBe("Tutor — Switch page");
    expect(summary?.textContent).toContain("Tutor");

    const nav = screen.getByRole("navigation", { name: "Switch page" });
    expect(within(nav).getByText("Workspaces")).toBeTruthy();
    expect(within(nav).getByText("General")).toBeTruthy();
    expect(
      within(nav).getByRole("link", { name: "Management" }).getAttribute("href"),
    ).toBe("/admin");
    expect(
      within(nav)
        .getByRole("link", { name: "Program Home" })
        .getAttribute("href"),
    ).toBe("/");
    expect(within(nav).getAllByRole("link")).toHaveLength(ALL_ITEMS.length);
  });

  it("omits group headings when only one group is present and supports hideTitle", () => {
    const { container } = render(
      <WorkspaceSwitcher
        href="/"
        title="SHBS Peer Tutoring"
        hideTitle
        items={[
          { id: "home", href: "/", label: "Program Home", group: "general" },
        ]}
        menuLabel="Switch page"
        workspacesGroupLabel="Workspaces"
        generalGroupLabel="General"
      />,
    );

    const summary = container.querySelector("summary");
    expect(summary?.getAttribute("aria-label")).toBe(
      "SHBS Peer Tutoring — Switch page",
    );
    expect(summary?.textContent?.trim()).toBe("");
    expect(screen.queryByText("General")).toBeNull();
    expect(screen.queryByText("Workspaces")).toBeNull();
  });
});
