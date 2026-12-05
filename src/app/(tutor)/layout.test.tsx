import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const mocks = vi.hoisted(() => ({
  redirect: vi.fn((path: string): never => {
    throw new Error(`REDIRECT:${path}`);
  }),
  auth: vi.fn(),
  userFindUnique: vi.fn(),
  tutorFindUnique: vi.fn(),
  getFeatures: vi.fn(),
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
  db: {
    user: { findUnique: mocks.userFindUnique },
    tutor: { findUnique: mocks.tutorFindUnique },
  },
}));
vi.mock("~/server/program/features", () => ({
  getFeatures: mocks.getFeatures,
}));
vi.mock("~/app/_components/workspace-header", () => ({
  WorkspaceHeader: () => <header data-testid="workspace-header" />,
}));
vi.mock("~/app/_components/sign-out-button", () => ({
  SignOutButton: () => <button type="button">Sign out</button>,
}));
vi.mock("~/app/_components/user-avatar", () => ({
  UserAvatar: () => <span data-testid="user-avatar" />,
}));

import TutorLayout from "./layout";

const activeAccount = () => ({
  role: "TUTOR" as const,
  suspendedAt: null,
  mergedIntoId: null,
  recoveryVoidedAt: null,
  email: "tutor@example.test",
  emailVerifiedAt: new Date("2026-09-01T00:00:00Z"),
  mustChangePassword: false,
  canTranslate: false,
  crewStatus: null,
  tutorId: "tutor-1",
  tutorAccessRevoked: false,
  schoolDeparture: null,
  tutor: { username: "tutor1", status: "ACTIVE" as const },
});

describe("TutorLayout live access enforcement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auth.mockResolvedValue({
      user: { id: "user-1", name: "Active Tutor" },
      role: "TUTOR",
      tutorId: "tutor-1",
    });
    mocks.userFindUnique.mockResolvedValue(activeAccount());
    mocks.tutorFindUnique.mockResolvedValue({ id: "tutor-1", status: "ACTIVE" });
    mocks.getFeatures.mockResolvedValue({ CREW: false });
  });

  it("redirects revoked pure tutors to / even if JWT still carries tutorId", async () => {
    mocks.userFindUnique.mockResolvedValue({
      ...activeAccount(),
      tutorAccessRevoked: true,
    });

    await expect(
      TutorLayout({ children: <div>Tutor body</div> }),
    ).rejects.toThrow("REDIRECT:/");
    expect(mocks.tutorFindUnique).not.toHaveBeenCalled();
  });

  it("redirects revoked management tutors to /admin", async () => {
    mocks.userFindUnique.mockResolvedValue({
      ...activeAccount(),
      role: "HEAD",
      tutorAccessRevoked: true,
    });

    await expect(
      TutorLayout({ children: <div>Tutor body</div> }),
    ).rejects.toThrow("REDIRECT:/admin");
    expect(mocks.tutorFindUnique).not.toHaveBeenCalled();
  });

  it("blocks accounts whose live DB tutorId was cleared even when JWT has stale tutorId", async () => {
    mocks.userFindUnique.mockResolvedValue({
      ...activeAccount(),
      tutorId: null,
    });

    await expect(
      TutorLayout({ children: <div>Tutor body</div> }),
    ).rejects.toThrow("REDIRECT:/");
    expect(mocks.tutorFindUnique).not.toHaveBeenCalled();
  });

  it("redirects VIEWER accounts to /admin even when linked to a tutorId", async () => {
    mocks.userFindUnique.mockResolvedValue({
      ...activeAccount(),
      role: "VIEWER",
    });

    await expect(
      TutorLayout({ children: <div>Tutor body</div> }),
    ).rejects.toThrow("REDIRECT:/admin");
  });

  it("redirects merged or recovery-voided accounts to /signin", async () => {
    mocks.userFindUnique.mockResolvedValue({
      ...activeAccount(),
      recoveryVoidedAt: new Date("2026-10-01T00:00:00Z"),
    });

    await expect(
      TutorLayout({ children: <div>Tutor body</div> }),
    ).rejects.toThrow("REDIRECT:/signin");
  });

  it("renders children for an active non-revoked tutor", async () => {
    const html = renderToStaticMarkup(
      await TutorLayout({ children: <p>Tutor workspace</p> }),
    );
    expect(html).toContain("Tutor workspace");
    expect(mocks.tutorFindUnique).toHaveBeenCalledWith({
      where: { id: "tutor-1" },
      select: { id: true, status: true },
    });
  });
});
