/** @vitest-environment jsdom */
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Role } from "~/server/auth/config";

class RedirectError extends Error {
  constructor(readonly url: string) {
    super(`REDIRECT:${url}`);
  }
}

type MockSession = {
  user?: { id: string; name?: string | null };
  role: Role;
} | null;

type MockActor = {
  id: string;
  role: Role;
  emailVerifiedAt: Date | null;
  mustChangePassword: boolean;
  suspendedAt: Date | null;
  mergedIntoId: string | null;
  recoveryVoidedAt: Date | null;
  tutorAccessRevoked: boolean;
  schoolDeparture: {
    reason: string | null;
    observerRevoked: boolean;
    tutorDerived: boolean;
  } | null;
} | null;

const mocks = vi.hoisted(() => ({
  auth: vi.fn<() => Promise<MockSession>>(),
  findUnique: vi.fn<(args: unknown) => Promise<MockActor>>(),
  redirect: vi.fn<(url: string) => void>(),
  dashboardSummary: vi.fn(),
  periodSummary: vi.fn(),
  crewSummary: vi.fn(),
  needsAttention: vi.fn(),
  emailQuota: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  redirect: (url: string): never => {
    mocks.redirect(url);
    throw new RedirectError(url);
  },
}));

vi.mock("~/server/auth", () => ({
  auth: mocks.auth,
}));

vi.mock("~/server/db", () => ({
  db: {
    user: {
      findUnique: mocks.findUnique,
    },
  },
}));

vi.mock("~/server/program/features", () => ({
  getFeatures: async () => ({ SERVICE_HOURS: true, CREW: true }),
}));

vi.mock("next-intl/server", () => ({
  getFormatter: async () => ({
    dateTime: (date: Date) => date.toISOString().slice(0, 10),
  }),
  getTranslations: async () => (key: string) => key,
}));

vi.mock("./dashboard-triage", () => ({
  renderDashboardNeedsAttention: (...args: unknown[]): unknown =>
    mocks.needsAttention(...args),
}));

vi.mock("./email-quota-card", () => ({
  renderEmailQuotaCard: (...args: unknown[]): unknown =>
    mocks.emailQuota(...args),
}));

vi.mock("~/app/_components/session-view-state", () => ({
  SessionPagePosition: () => null,
}));

vi.mock("~/app/_components/charts", () => ({
  BarList: () => null,
  SegmentBar: () => null,
}));

vi.mock("~/trpc/server", () => ({
  api: {
    admin: {
      dashboardSummary: (...args: unknown[]): unknown =>
        mocks.dashboardSummary(...args),
      periodSummary: (...args: unknown[]): unknown =>
        mocks.periodSummary(...args),
      crewSummary: (...args: unknown[]): unknown => mocks.crewSummary(...args),
    },
  },
}));

import AdminHome from "./page";

function actor(
  role: Role,
  overrides: Partial<NonNullable<MockActor>> = {},
): NonNullable<MockActor> {
  return {
    id: "user-1",
    role,
    emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
    mustChangePassword: false,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    tutorAccessRevoked: false,
    schoolDeparture: null,
    ...overrides,
  };
}

beforeEach(() => {
  mocks.auth.mockReset().mockResolvedValue(null);
  mocks.findUnique.mockReset().mockResolvedValue(null);
  mocks.redirect.mockReset();
  mocks.dashboardSummary.mockReset().mockResolvedValue({
    pairingsCount: 0,
    activeTutees: 0,
    inactiveTutees: 0,
    pendingTutees: 0,
    recentSessions: [],
  });
  mocks.periodSummary.mockReset().mockResolvedValue({
    scope: { label: "26-27 S1", schoolYear: "26-27", quarters: ["Q1"] },
    rows: [],
    totals: {
      total: 0,
      earned: 0,
      extras: 0,
      punishments: 0,
      sessions: 0,
      present: 0,
      excused: 0,
      unexcused: 0,
    },
  });
  mocks.crewSummary.mockReset().mockResolvedValue({
    patrols: 0,
    members: 0,
    openFlags: 0,
    hours: 0,
  });
  mocks.needsAttention.mockReset().mockResolvedValue(null);
  mocks.emailQuota.mockReset().mockResolvedValue(null);
});

afterEach(cleanup);

describe("AdminHome SSR actor guard", () => {
  it("redirects unauthenticated visitors to /signin before calling protected admin queries", async () => {
    await expect(AdminHome()).rejects.toThrow("REDIRECT:/signin");
    expect(mocks.redirect).toHaveBeenCalledExactlyOnceWith("/signin");
    expect(mocks.dashboardSummary).not.toHaveBeenCalled();
    expect(mocks.periodSummary).not.toHaveBeenCalled();
    expect(mocks.crewSummary).not.toHaveBeenCalled();
  });

  it("redirects suspended accounts to /suspended before invoking parallel SSR tRPC queries", async () => {
    mocks.auth.mockResolvedValue({ user: { id: "user-1" }, role: "ADMIN" });
    mocks.findUnique.mockResolvedValue(
      actor("ADMIN", { suspendedAt: new Date("2026-02-01T00:00:00Z") }),
    );

    await expect(AdminHome()).rejects.toThrow("REDIRECT:/suspended");
    expect(mocks.redirect).toHaveBeenCalledExactlyOnceWith("/suspended");
    expect(mocks.dashboardSummary).not.toHaveBeenCalled();
    expect(mocks.periodSummary).not.toHaveBeenCalled();
    expect(mocks.crewSummary).not.toHaveBeenCalled();
  });

  it.each([
    ["missing user", null],
    ["merged user", actor("ADMIN", { mergedIntoId: "survivor-1" })],
    [
      "recovery-voided user",
      actor("HEAD", { recoveryVoidedAt: new Date("2026-02-01T00:00:00Z") }),
    ],
  ] as const)(
    "redirects %s to /signin before invoking admin queries",
    async (_label, account) => {
      mocks.auth.mockResolvedValue({ user: { id: "user-1" }, role: "ADMIN" });
      mocks.findUnique.mockResolvedValue(account);

      await expect(AdminHome()).rejects.toThrow("REDIRECT:/signin");
      expect(mocks.dashboardSummary).not.toHaveBeenCalled();
      expect(mocks.periodSummary).not.toHaveBeenCalled();
      expect(mocks.crewSummary).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["unverified email", actor("ADMIN", { emailVerifiedAt: null })],
    ["mustChangePassword", actor("ADMIN", { mustChangePassword: true })],
  ] as const)(
    "redirects %s to /onboarding/email before invoking admin queries",
    async (_label, account) => {
      mocks.auth.mockResolvedValue({ user: { id: "user-1" }, role: "ADMIN" });
      mocks.findUnique.mockResolvedValue(account);

      await expect(AdminHome()).rejects.toThrow("REDIRECT:/onboarding/email");
      expect(mocks.dashboardSummary).not.toHaveBeenCalled();
      expect(mocks.periodSummary).not.toHaveBeenCalled();
      expect(mocks.crewSummary).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["TUTOR", actor("TUTOR")],
    ["STUDENT", actor("STUDENT")],
    ["CREW", actor("CREW")],
    [
      "revoked departure observer",
      actor("STUDENT", {
        schoolDeparture: {
          reason: "GRADUATED",
          observerRevoked: true,
          tutorDerived: false,
        },
      }),
    ],
  ] as const)(
    "redirects non-management actor (%s) to / before invoking admin queries",
    async (_label, account) => {
      mocks.auth.mockResolvedValue({
        user: { id: "user-1" },
        role: account.role,
      });
      mocks.findUnique.mockResolvedValue(account);

      await expect(AdminHome()).rejects.toThrow("REDIRECT:/");
      expect(mocks.dashboardSummary).not.toHaveBeenCalled();
      expect(mocks.periodSummary).not.toHaveBeenCalled();
      expect(mocks.crewSummary).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["HEAD", actor("HEAD")],
    ["ADMIN", actor("ADMIN")],
    ["COORDINATOR", actor("COORDINATOR")],
    ["VIEWER", actor("VIEWER")],
    [
      "departure observer",
      actor("STUDENT", {
        schoolDeparture: {
          reason: "GRADUATED",
          observerRevoked: false,
          tutorDerived: false,
        },
      }),
    ],
  ] as const)(
    "allows authorized management reader (%s) through to load dashboard summaries",
    async (_label, account) => {
      mocks.auth.mockResolvedValue({
        user: { id: "user-1" },
        role: account.role,
      });
      mocks.findUnique.mockResolvedValue(account);

      await expect(AdminHome()).resolves.toBeTruthy();
      expect(mocks.redirect).not.toHaveBeenCalled();
      expect(mocks.dashboardSummary).toHaveBeenCalledOnce();
      expect(mocks.periodSummary).toHaveBeenCalledOnce();
      expect(mocks.crewSummary).toHaveBeenCalledOnce();
    },
  );
});
