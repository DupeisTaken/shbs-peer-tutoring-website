import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const mocks = vi.hoisted(() => ({
  redirect: vi.fn((path: string): never => {
    throw new Error(`REDIRECT:${path}`);
  }),
  auth: vi.fn(),
  userFindUnique: vi.fn(),
  getFeatures: vi.fn(),
  avatarProps: null as Record<string, unknown> | null,
  switcherItems: [] as { id: string; href: string }[],
  childRender: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  redirect: mocks.redirect,
}));
vi.mock("next-intl/server", () => ({
  getTranslations: async () => (key: string) => key,
}));
vi.mock("~/server/auth", () => ({
  auth: mocks.auth,
}));
vi.mock("~/server/db", () => ({
  db: { user: { findUnique: mocks.userFindUnique } },
}));
vi.mock("~/server/program/features", () => ({
  getFeatures: mocks.getFeatures,
}));
vi.mock("~/trpc/react", () => ({
  TRPCReactProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("~/app/_components/workspace-header", () => ({
  WorkspaceHeader: ({
    account,
    switcherItems = [],
  }: {
    account?: ReactNode;
    switcherItems?: { id: string; href: string }[];
  }) => {
    mocks.switcherItems = switcherItems;
    return <header data-testid="workspace-header">{account}</header>;
  },
}));
vi.mock("~/app/_components/user-avatar", () => ({
  UserAvatar: (props: Record<string, unknown>) => {
    mocks.avatarProps = props;
    return <span data-testid="user-avatar" />;
  },
}));

import PatrolLayout from "./layout";

const activeCrewAccount = () => ({
  id: "user-1",
  name: "Live Crew Member",
  email: "live-crew@example.test",
  username: "crew1",
  role: "CREW" as const,
  emailVerifiedAt: new Date("2026-09-01T00:00:00Z"),
  mustChangePassword: false,
  tuteeMember: false,
  studentId: null,
  tutorId: null,
  tutorAccessRevoked: false,
  crewStatus: "ACTIVE" as const,
  canTranslate: false,
  suspendedAt: null,
  mergedIntoId: null,
  recoveryVoidedAt: null,
  schoolDeparture: null,
  tutor: null,
});

function PatrolChild() {
  mocks.childRender();
  return <p>Patrol workspace body</p>;
}

describe("PatrolLayout SSR access gates", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.avatarProps = null;
    mocks.switcherItems = [];
    mocks.auth.mockResolvedValue({
      user: { id: "user-1", name: "Stale Name", email: "stale@example.test" },
      role: "CREW",
    });
    mocks.userFindUnique.mockResolvedValue(activeCrewAccount());
    mocks.getFeatures.mockResolvedValue({ CREW: true });
  });

  it("redirects unauthenticated visitors to /signin without querying the user record", async () => {
    mocks.auth.mockResolvedValue(null);

    await expect(
      PatrolLayout({ children: <PatrolChild /> }),
    ).rejects.toThrow("REDIRECT:/signin");
    expect(mocks.userFindUnique).not.toHaveBeenCalled();
    expect(mocks.childRender).not.toHaveBeenCalled();
  });

  it("redirects to /signin when the live user row is missing even if the JWT carries CREW", async () => {
    mocks.userFindUnique.mockResolvedValue(null);

    await expect(
      PatrolLayout({ children: <PatrolChild /> }),
    ).rejects.toThrow("REDIRECT:/signin");
    expect(mocks.childRender).not.toHaveBeenCalled();
  });

  it("redirects merged accounts to /signin before suspension or onboarding checks", async () => {
    mocks.userFindUnique.mockResolvedValue({
      ...activeCrewAccount(),
      mergedIntoId: "survivor-1",
      suspendedAt: new Date("2026-09-02T00:00:00Z"),
      emailVerifiedAt: null,
      mustChangePassword: true,
    });

    await expect(
      PatrolLayout({ children: <PatrolChild /> }),
    ).rejects.toThrow("REDIRECT:/signin");
    expect(mocks.childRender).not.toHaveBeenCalled();
  });

  it("redirects recovery-voided accounts to /signin before suspension or onboarding checks", async () => {
    mocks.userFindUnique.mockResolvedValue({
      ...activeCrewAccount(),
      recoveryVoidedAt: new Date("2026-09-03T00:00:00Z"),
      suspendedAt: new Date("2026-09-02T00:00:00Z"),
      emailVerifiedAt: null,
    });

    await expect(
      PatrolLayout({ children: <PatrolChild /> }),
    ).rejects.toThrow("REDIRECT:/signin");
    expect(mocks.childRender).not.toHaveBeenCalled();
  });

  it("redirects suspended accounts to /suspended before onboarding or crew module checks", async () => {
    mocks.getFeatures.mockResolvedValue({ CREW: false });
    mocks.userFindUnique.mockResolvedValue({
      ...activeCrewAccount(),
      suspendedAt: new Date("2026-09-02T00:00:00Z"),
      emailVerifiedAt: null,
      mustChangePassword: true,
    });

    await expect(
      PatrolLayout({ children: <PatrolChild /> }),
    ).rejects.toThrow("REDIRECT:/suspended");
    expect(mocks.childRender).not.toHaveBeenCalled();
  });

  it("redirects unverified accounts to /onboarding/email before crew checks", async () => {
    mocks.getFeatures.mockResolvedValue({ CREW: false });
    mocks.userFindUnique.mockResolvedValue({
      ...activeCrewAccount(),
      emailVerifiedAt: null,
    });

    await expect(
      PatrolLayout({ children: <PatrolChild /> }),
    ).rejects.toThrow("REDIRECT:/onboarding/email");
    expect(mocks.childRender).not.toHaveBeenCalled();
  });

  it("redirects mustChangePassword accounts to /onboarding/email", async () => {
    mocks.userFindUnique.mockResolvedValue({
      ...activeCrewAccount(),
      mustChangePassword: true,
    });

    await expect(
      PatrolLayout({ children: <PatrolChild /> }),
    ).rejects.toThrow("REDIRECT:/onboarding/email");
    expect(mocks.childRender).not.toHaveBeenCalled();
  });

  it("redirects active verified crew to / when the crew module is disabled", async () => {
    mocks.getFeatures.mockResolvedValue({ CREW: false });

    await expect(
      PatrolLayout({ children: <PatrolChild /> }),
    ).rejects.toThrow("REDIRECT:/");
    expect(mocks.childRender).not.toHaveBeenCalled();
  });

  it.each(["STUDENT", "TUTOR", "VIEWER"] as const)(
    "redirects unauthorized live %s accounts to / even when JWT role is stale CREW or ADMIN",
    async (liveRole) => {
      mocks.auth.mockResolvedValue({
        user: { id: "user-1", name: "Demoted User" },
        role: "ADMIN",
      });
      mocks.userFindUnique.mockResolvedValue({
        ...activeCrewAccount(),
        role: liveRole,
        crewStatus: null,
      });

      await expect(
        PatrolLayout({ children: <PatrolChild /> }),
      ).rejects.toThrow("REDIRECT:/");
      expect(mocks.childRender).not.toHaveBeenCalled();
    },
  );

  it("redirects departed Crew, departed dual-role, VIEWER with synthetic crewStatus, and crewStatus=null CREW accounts away from /patrol (#1301)", async () => {
    for (const crewStatus of ["INACTIVE", "OPTED_OUT", "ACTIVE"] as const) {
      mocks.userFindUnique.mockResolvedValue({
        ...activeCrewAccount(),
        role: "CREW",
        crewStatus,
        schoolDeparture: {
          reason: "GRADUATED",
          observerRevoked: false,
          tutorDerived: false,
        },
      });
      await expect(
        PatrolLayout({ children: <PatrolChild /> }),
      ).rejects.toThrow("REDIRECT:/");
    }

    mocks.userFindUnique.mockResolvedValue({
      ...activeCrewAccount(),
      role: "TUTOR",
      crewStatus: "OPTED_OUT",
      schoolDeparture: {
        reason: "TRANSFERRED",
        observerRevoked: false,
        tutorDerived: true,
      },
    });
    await expect(
      PatrolLayout({ children: <PatrolChild /> }),
    ).rejects.toThrow("REDIRECT:/");

    mocks.userFindUnique.mockResolvedValue({
      ...activeCrewAccount(),
      role: "VIEWER",
      crewStatus: "ACTIVE",
      schoolDeparture: null,
    });
    await expect(
      PatrolLayout({ children: <PatrolChild /> }),
    ).rejects.toThrow("REDIRECT:/");

    mocks.userFindUnique.mockResolvedValue({
      ...activeCrewAccount(),
      role: "CREW",
      crewStatus: null,
      schoolDeparture: null,
    });
    await expect(
      PatrolLayout({ children: <PatrolChild /> }),
    ).rejects.toThrow("REDIRECT:/");
    expect(mocks.childRender).not.toHaveBeenCalled();
  });

  it("renders children for an active verified crew account using live DB identity", async () => {
    const html = renderToStaticMarkup(
      await PatrolLayout({ children: <PatrolChild /> }),
    );

    expect(html).toContain("Patrol workspace body");
    expect(mocks.avatarProps).toMatchObject({
      name: "Live Crew Member",
      email: "live-crew@example.test",
      username: "crew1",
      role: "CREW",
    });
  });

  it.each(["STUDENT", "TUTOR", "CREW"] as const)(
    "renders children for non-departed opted-out %s crew members for reentry without duplicating the current crew switcher link (#1301)",
    async (role) => {
      mocks.userFindUnique.mockResolvedValue({
        ...activeCrewAccount(),
        role,
        crewStatus: "OPTED_OUT",
      });

      const html = renderToStaticMarkup(
        await PatrolLayout({ children: <PatrolChild /> }),
      );
      expect(html).toContain("Patrol workspace body");
      expect(mocks.avatarProps).toMatchObject({ role });
      expect(mocks.switcherItems.some((item) => item.id === "crew")).toBe(
        false,
      );
    },
  );

  it.each(["HEAD", "ADMIN", "COORDINATOR"] as const)(
    "renders children for live %s overseeing the crew without crewStatus",
    async (role) => {
      mocks.userFindUnique.mockResolvedValue({
        ...activeCrewAccount(),
        role,
        crewStatus: null,
      });

      const html = renderToStaticMarkup(
        await PatrolLayout({ children: <PatrolChild /> }),
      );
      expect(html).toContain("Patrol workspace body");
      expect(mocks.avatarProps).toMatchObject({ role });
      const items = mocks.avatarProps?.items as
        | { href: string; label: string }[]
        | undefined;
      expect(items?.some((item) => item.href === "/admin/messages")).toBe(true);
    },
  );
});
