// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { NavLink } from "./nav-link";

vi.mock("next/navigation", () => ({
  usePathname: () => "/admin/users",
}));

vi.mock("next/link", () => ({
  default: ({
    children,
    prefetch,
    ...props
  }: React.ComponentProps<"a"> & { prefetch?: boolean }) => (
    <a {...props} data-prefetch={prefetch === false ? "false" : "default"}>
      {children}
    </a>
  ),
}));

afterEach(cleanup);

it("disables automatic Next.js Link prefetching while preserving active state and badge", () => {
  render(
    <>
      <NavLink href="/admin" label="Overview" exact />
      <NavLink
        href="/admin/users"
        label="Users"
        badgeCount={5}
        badgeLabel="5 pending"
      />
    </>,
  );

  const overview = screen.getByRole("link", { name: "Overview" });
  expect(overview.getAttribute("data-prefetch")).toBe("false");
  expect(overview.getAttribute("aria-current")).toBeNull();

  const users = screen.getByRole("link", { name: "Users (5 pending)" });
  expect(users.getAttribute("data-prefetch")).toBe("false");
  expect(users.getAttribute("aria-current")).toBe("page");
  expect(users.textContent).toBe("Users");
  expect(users.className).toContain("pe-12");

  const badge = screen.getByText("5");
  expect(users.contains(badge)).toBe(false);
  expect(badge.getAttribute("aria-hidden")).toBe("true");
  expect(badge.className).toContain("pointer-events-none");
  expect(badge.className).toContain("forced-colors:border-[CanvasText]");
});
