// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Session } from "next-auth";

const mocks = vi.hoisted(() => ({
  session: null as Session | null,
  account: null as Record<string, unknown> | null,
  features: { CREW: true },
}));

vi.mock("~/server/auth", () => ({ auth: async () => mocks.session }));
vi.mock("~/server/auth/request-user", () => ({
  getRequestUser: async () => mocks.account,
}));
vi.mock("~/server/db", () => ({ db: {} }));
vi.mock("~/server/program/features", () => ({
  getFeatures: async () => mocks.features,
}));
vi.mock("next-intl/server", () => ({
  getTranslations: async () => (key: string) => key,
}));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error(`redirect:${path}`);
  },
}));
vi.mock("~/trpc/react", () => ({
  TRPCReactProvider: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
}));
vi.mock("~/app/_components/workspace-header", () => ({
  WorkspaceHeader: ({
    title,
    switcherItems = [],
  }: {
    title: string;
    switcherItems?: { id: string; href: string }[];
  }) => (
    <header data-testid="patrol-header" data-title={title}>
      {switcherItems.map((item) => (
        <a key={item.id} href={item.href}>
          {item.id}
        </a>
      ))}
    </header>
  ),
}));
vi.mock("~/app/_components/user-avatar", () => ({
  UserAvatar: () => null,
}));

import PatrolLayout from "./layout";

beforeEach(() => {
  mocks.features = { CREW: true };
  mocks.session = {
    user: { id: "u1", name: "Alex", email: "alex@example.test" },
    role: "STUDENT",
    tutorId: null,
    expires: "2099-01-01",
  };
  mocks.account = {
    id: "u1",
    name: "Alex",
    email: "alex@example.test",
    username: "alex",
    role: "STUDENT",
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    crewStatus: "OPTED_OUT",
    tutorAccessRevoked: false,
    canTranslate: false,
    schoolDeparture: null,
    tutor: null,
  };
});

afterEach(cleanup);

it("allows non-departed opted-out dual-role and standalone Crew members into /patrol for reentry (#1301)", async () => {
  for (const role of ["STUDENT", "TUTOR", "CREW"] as const) {
    mocks.session!.role = role;
    mocks.account!.role = role;
    mocks.account!.crewStatus = "OPTED_OUT";
    const { unmount } = render(
      await PatrolLayout({ children: <p>Patrol workspace</p> }),
    );
    expect(screen.getByText("Patrol workspace")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "crew" })).toBeNull();
    unmount();
  }
});

it("redirects departed Crew, departed dual-role, VIEWER, and crewStatus=null CREW accounts away from /patrol (#1301)", async () => {
  // Departed standalone CREW (both INACTIVE and OPTED_OUT)
  for (const crewStatus of ["INACTIVE", "OPTED_OUT", "ACTIVE"]) {
    mocks.session!.role = "CREW";
    mocks.account!.role = "CREW";
    mocks.account!.crewStatus = crewStatus;
    mocks.account!.schoolDeparture = {
      reason: "GRADUATED",
      observerRevoked: false,
      tutorDerived: false,
    };
    await expect(PatrolLayout({ children: null })).rejects.toThrow("redirect:/");
  }

  // Departed dual-role opted-out Crew
  mocks.session!.role = "TUTOR";
  mocks.account!.role = "TUTOR";
  mocks.account!.crewStatus = "OPTED_OUT";
  mocks.account!.schoolDeparture = {
    reason: "TRANSFERRED",
    observerRevoked: false,
    tutorDerived: true,
  };
  await expect(PatrolLayout({ children: null })).rejects.toThrow("redirect:/");

  // VIEWER even with synthetic crewStatus
  mocks.session!.role = "VIEWER";
  mocks.account!.role = "VIEWER";
  mocks.account!.crewStatus = "ACTIVE";
  mocks.account!.schoolDeparture = null;
  await expect(PatrolLayout({ children: null })).rejects.toThrow("redirect:/");

  // Non-elevated role=CREW with null crewStatus cannot enter /patrol
  mocks.session!.role = "CREW";
  mocks.account!.role = "CREW";
  mocks.account!.crewStatus = null;
  mocks.account!.schoolDeparture = null;
  await expect(PatrolLayout({ children: null })).rejects.toThrow("redirect:/");
});

it("keeps suspended redirect ahead of CREW feature gating and allows non-departed elevated oversight", async () => {
  mocks.features = { CREW: false };
  mocks.account!.suspendedAt = new Date();
  await expect(PatrolLayout({ children: null })).rejects.toThrow(
    "redirect:/suspended",
  );

  mocks.features = { CREW: true };
  mocks.account!.suspendedAt = null;
  mocks.session!.role = "ADMIN";
  mocks.account!.role = "ADMIN";
  mocks.account!.crewStatus = null;
  render(await PatrolLayout({ children: <p>Admin oversight</p> }));
  expect(screen.getByText("Admin oversight")).toBeTruthy();
});
