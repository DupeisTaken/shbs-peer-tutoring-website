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
  recoveryRender: vi.fn(),
  editorRender: vi.fn(),
  avatarProps: null as Record<string, unknown> | null,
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
  WorkspaceHeader: ({ account }: { account?: ReactNode }) => (
    <header data-testid="workspace-header">{account}</header>
  ),
}));
vi.mock("~/app/_components/user-avatar", () => ({
  UserAvatar: (props: Record<string, unknown>) => {
    mocks.avatarProps = props;
    return <span data-testid="user-avatar" />;
  },
}));
vi.mock("~/app/_components/translation-intent-recovery", () => ({
  TranslationIntentRecoveryEntry: () => {
    mocks.recoveryRender();
    return <section>Receipt recovery</section>;
  },
}));

import LocalizationLayout from "./layout";

const activeTranslatorAccount = () => ({
  id: "user-1",
  name: "Live Translator",
  email: "translator@example.test",
  username: "translator1",
  role: "STUDENT" as const,
  emailVerifiedAt: new Date("2026-09-01T00:00:00Z"),
  mustChangePassword: false,
  tuteeMember: true,
  studentId: null,
  tutorId: null,
  tutorAccessRevoked: false,
  crewStatus: null,
  canTranslate: true,
  suspendedAt: null,
  mergedIntoId: null,
  recoveryVoidedAt: null,
  schoolDeparture: null,
  tutor: null,
});

function EditorChild() {
  mocks.editorRender();
  return <p>Private localization editor</p>;
}

describe("LocalizationLayout SSR access gates", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.avatarProps = null;
    mocks.auth.mockResolvedValue({
      user: { id: "user-1", name: "Stale Name", email: "stale@example.test" },
      role: "ADMIN",
    });
    mocks.userFindUnique.mockResolvedValue(activeTranslatorAccount());
    mocks.getFeatures.mockResolvedValue({ CREW: true });
  });

  it("redirects unauthenticated visitors to /signin without querying the user record", async () => {
    mocks.auth.mockResolvedValue(null);

    await expect(
      LocalizationLayout({ children: <EditorChild /> }),
    ).rejects.toThrow("REDIRECT:/signin");
    expect(mocks.userFindUnique).not.toHaveBeenCalled();
    expect(mocks.editorRender).not.toHaveBeenCalled();
    expect(mocks.recoveryRender).not.toHaveBeenCalled();
  });

  it("redirects to /signin when the live user row is missing", async () => {
    mocks.userFindUnique.mockResolvedValue(null);

    await expect(
      LocalizationLayout({ children: <EditorChild /> }),
    ).rejects.toThrow("REDIRECT:/signin");
    expect(mocks.editorRender).not.toHaveBeenCalled();
    expect(mocks.recoveryRender).not.toHaveBeenCalled();
  });

  it("redirects merged accounts to /signin before suspension or onboarding checks", async () => {
    mocks.userFindUnique.mockResolvedValue({
      ...activeTranslatorAccount(),
      mergedIntoId: "survivor-1",
      suspendedAt: new Date("2026-09-02T00:00:00Z"),
      emailVerifiedAt: null,
      mustChangePassword: true,
    });

    await expect(
      LocalizationLayout({ children: <EditorChild /> }),
    ).rejects.toThrow("REDIRECT:/signin");
    expect(mocks.editorRender).not.toHaveBeenCalled();
    expect(mocks.recoveryRender).not.toHaveBeenCalled();
  });

  it("redirects recovery-voided accounts to /signin before suspension or onboarding checks", async () => {
    mocks.userFindUnique.mockResolvedValue({
      ...activeTranslatorAccount(),
      recoveryVoidedAt: new Date("2026-09-03T00:00:00Z"),
      suspendedAt: new Date("2026-09-02T00:00:00Z"),
      emailVerifiedAt: null,
    });

    await expect(
      LocalizationLayout({ children: <EditorChild /> }),
    ).rejects.toThrow("REDIRECT:/signin");
    expect(mocks.editorRender).not.toHaveBeenCalled();
    expect(mocks.recoveryRender).not.toHaveBeenCalled();
  });

  it("redirects suspended accounts to /suspended before onboarding checks", async () => {
    mocks.userFindUnique.mockResolvedValue({
      ...activeTranslatorAccount(),
      suspendedAt: new Date("2026-09-02T00:00:00Z"),
      emailVerifiedAt: null,
      mustChangePassword: true,
    });

    await expect(
      LocalizationLayout({ children: <EditorChild /> }),
    ).rejects.toThrow("REDIRECT:/suspended");
    expect(mocks.editorRender).not.toHaveBeenCalled();
    expect(mocks.recoveryRender).not.toHaveBeenCalled();
  });

  it.each([
    { label: "assigned translator", role: "STUDENT", canTranslate: true },
    { label: "management reviewer", role: "ADMIN", canTranslate: false },
    { label: "unprivileged account", role: "STUDENT", canTranslate: false },
  ] as const)(
    "redirects unverified $label to /onboarding/email without mounting editor or recovery",
    async ({ role, canTranslate }) => {
      mocks.userFindUnique.mockResolvedValue({
        ...activeTranslatorAccount(),
        role,
        canTranslate,
        emailVerifiedAt: null,
      });

      await expect(
        LocalizationLayout({ children: <EditorChild /> }),
      ).rejects.toThrow("REDIRECT:/onboarding/email");
      expect(mocks.editorRender).not.toHaveBeenCalled();
      expect(mocks.recoveryRender).not.toHaveBeenCalled();
    },
  );

  it("redirects mustChangePassword accounts to /onboarding/email without mounting editor or recovery", async () => {
    mocks.userFindUnique.mockResolvedValue({
      ...activeTranslatorAccount(),
      mustChangePassword: true,
    });

    await expect(
      LocalizationLayout({ children: <EditorChild /> }),
    ).rejects.toThrow("REDIRECT:/onboarding/email");
    expect(mocks.editorRender).not.toHaveBeenCalled();
    expect(mocks.recoveryRender).not.toHaveBeenCalled();
  });

  it("renders the private editor for an active verified assigned translator", async () => {
    const html = renderToStaticMarkup(
      await LocalizationLayout({ children: <EditorChild /> }),
    );

    expect(html).toContain("Private localization editor");
    expect(mocks.recoveryRender).not.toHaveBeenCalled();
    expect(mocks.avatarProps).toMatchObject({
      name: "Live Translator",
      email: "translator@example.test",
      role: "STUDENT",
    });
  });

  it.each(["HEAD", "ADMIN", "COORDINATOR"] as const)(
    "renders the private editor for an active verified %s reviewer",
    async (role) => {
      mocks.userFindUnique.mockResolvedValue({
        ...activeTranslatorAccount(),
        role,
        canTranslate: false,
      });

      const html = renderToStaticMarkup(
        await LocalizationLayout({ children: <EditorChild /> }),
      );

      expect(html).toContain("Private localization editor");
      expect(mocks.recoveryRender).not.toHaveBeenCalled();
      expect(mocks.avatarProps).toMatchObject({ role });
    },
  );

  it("renders receipt recovery instead of the private editor for an unauthorized live role even when JWT is stale ADMIN", async () => {
    mocks.userFindUnique.mockResolvedValue({
      ...activeTranslatorAccount(),
      role: "STUDENT",
      canTranslate: false,
    });

    const html = renderToStaticMarkup(
      await LocalizationLayout({ children: <EditorChild /> }),
    );

    expect(html).toContain("Receipt recovery");
    expect(html).not.toContain("Private localization editor");
    expect(mocks.editorRender).not.toHaveBeenCalled();
    expect(mocks.recoveryRender).toHaveBeenCalledTimes(1);
  });
});
