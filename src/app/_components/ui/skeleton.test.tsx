// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  CardListSkeleton,
  DashboardSkeleton,
  Skeleton,
  TableSkeleton,
} from "./skeleton";

afterEach(cleanup);

describe("accessible skeleton primitives", () => {
  it("renders Skeleton as aria-hidden with reduced-motion-safe pulse", () => {
    const { container } = render(
      <div>
        <Skeleton className="h-4 w-32" />
        <Skeleton tone="subtle" className="h-4 w-24" />
      </div>,
    );
    const shapes = container.querySelectorAll('[aria-hidden="true"]');
    expect(shapes).toHaveLength(2);
    expect(shapes[0]!.className).toContain("motion-safe:animate-pulse");
    expect(shapes[0]!.className).toContain("bg-slate-200");
    expect(shapes[1]!.className).toContain("bg-slate-100");
  });

  it("renders TableSkeleton with aria-busy, sr-only status label, and aria-hidden placeholders", () => {
    const { container } = render(
      <TableSkeleton
        label="Loading records…"
        rows={3}
        columns={4}
        showHeader
        showToolbar
      />,
    );
    const busyRoot = container.querySelector('[aria-busy="true"]');
    expect(busyRoot).toBeTruthy();

    const status = screen.getByRole("status");
    expect(status.textContent).toBe("Loading records…");
    expect(status.className).toContain("sr-only");

    const hiddenVisuals = container.querySelectorAll('[aria-hidden="true"]');
    expect(hiddenVisuals.length).toBeGreaterThan(0);
    expect(container.querySelector(".card")).toBeTruthy();
  });

  it("supports card={false} on TableSkeleton for frame-preserving in-card reloads", () => {
    const { container } = render(
      <TableSkeleton label="Loading rows…" rows={2} columns={3} card={false} />,
    );
    expect(screen.getByRole("status").textContent).toBe("Loading rows…");
    expect(container.querySelector(".card")).toBeNull();
  });

  it("renders CardListSkeleton with sr-only status and configurable columns", () => {
    const { container } = render(
      <CardListSkeleton
        label="Loading messages…"
        count={2}
        columns={2}
        showHeader
        showToolbar
      />,
    );
    expect(container.querySelector('[aria-busy="true"]')).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("Loading messages…");
    expect(container.querySelector(".md\\:grid-cols-2")).toBeTruthy();
  });

  it("renders DashboardSkeleton with optional masthead and KPI placeholders", () => {
    const { container } = render(
      <DashboardSkeleton
        label="Loading workspace…"
        showMasthead
        kpiCount={3}
        sectionCount={2}
      />,
    );
    expect(container.querySelector('[aria-busy="true"]')).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("Loading workspace…");
    expect(container.querySelector(".bg-slate-50")).toBeTruthy();
    expect(container.querySelectorAll(".card").length).toBeGreaterThanOrEqual(5);
  });
});
