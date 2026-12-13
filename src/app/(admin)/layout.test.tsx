import { beforeEach, expect, it, vi } from "vitest";
import type { ReactElement } from "react";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  access: vi.fn(),
  findUser: vi.fn(),
  features: vi.fn(),
  avatarProps: null as Record<string, unknown> | null,
}));

vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "x-nonce": "admin-test-nonce" }),
}));
vi.mock("next/navigation", () => ({
  redirect: vi.fn((path: string) => {
    throw new Error(`REDIRECT:${path}`);
  }),
}));
vi.mock("next-intl/server", () => ({
  getLocale: async () => "en",
  getTranslations: async () => (key: string) => key,
  getMessages: async () => ({}),
}));
vi.mock("~/server/i18n/client-bundle", () => ({
  prepareAdminClientI18nBundle: async () => ({
    bundleId: "en.admin.0000000000000000",
    scriptUrl: "/api/i18n/bundle/en/admin/0000000000000000.js",
    overrides: [],
  }),
}));
vi.mock("~/trpc/react", () => ({
  TRPCReactProvider: ({ children }: { children: unknown }) => children,
}));
vi.mock("~/server/auth", () => ({ auth: mocks.auth }));
vi.mock("~/server/portal-access", () => ({ accountPortalAccess: mocks.access }));
vi.mock("~/server/db", () => ({
  db: { user: { findUnique: mocks.findUser } },
}));
vi.mock("~/server/program/features", () => ({ getFeatures: mocks.features }));
vi.mock("~/app/_components/user-avatar", () => ({
  UserAvatar: (props: Record<string, unknown>) => {
    mocks.avatarProps = props;
    return null;
  },
}));
vi.mock("~/app/_components/workspace-header", () => ({
  WorkspaceHeader: ({ account }: { account: ReactElement }) => account,
}));
vi.mock("~/app/_components/admin-nav", () => ({
  NavSidebar: () => null,
  NavMobileRow: () => null,
}));
vi.mock("~/app/_components/read-only", () => ({
  ReadOnlyProvider: ({ children }: { children: unknown }) => children,
}));
vi.mock("~/app/_components/dismissible-notice", () => ({
  AdminPreferenceIdentity: ({ children }: { children: unknown }) => children,
}));

import AdminLayout from "./layout";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.avatarProps = null;
  mocks.auth.mockResolvedValue({
    user: { id: "admin-1", name: "Old Name", email: "old@example.test" },
    role: "ADMIN",
  });
  mocks.access.mockResolvedValue({
    canReadManagement: true,
    managementReadOnly: false,
    departed: false,
  });
  mocks.findUser.mockResolvedValue({
    role: "ADMIN",
    name: "New Name",
    email: "new@example.test",
    username: "admin1",
    emailVerifiedAt: new Date("2026-09-01T00:00:00Z"),
    mustChangePassword: false,
    crewStatus: null,
    tutorAccessRevoked: false,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    schoolDeparture: null,
    tutor: null,
  });
  mocks.features.mockResolvedValue({ CREW: false });
});

it("passes live database primary email and name to UserAvatar even when session claims are stale", async () => {
  const tree = (await AdminLayout({ children: null })) as ReactElement<{
    children: [
      ReactElement<{ src?: string; nonce?: string }>,
      ReactElement<{ children: [ReactElement, ReactElement<{ children: ReactElement[] }>] }>,
    ];
  }>;
  const script = tree.props.children[0];
  expect(script.props.src).toBe("/api/i18n/bundle/en/admin/0000000000000000.js");
  expect(script.props.nonce).toBe("admin-test-nonce");
  const intl = tree.props.children[1];
  const shell = intl.props.children[1];
  const header = shell.props.children[0] as ReactElement<{
    account: ReactElement<{ email?: string; name?: string }>;
  }>;
  expect(header.props.account.props.email).toBe("new@example.test");
  expect(header.props.account.props.name).toBe("New Name");
});

it("redirects unverified management accounts to /onboarding/email before rendering the admin shell", async () => {
  mocks.findUser.mockResolvedValue({
    role: "HEAD",
    name: "Unverified Head",
    email: "head@example.test",
    username: "head1",
    emailVerifiedAt: null,
    mustChangePassword: false,
    crewStatus: null,
    tutorAccessRevoked: false,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    schoolDeparture: null,
    tutor: null,
  });
  await expect(AdminLayout({ children: null })).rejects.toThrow(
    "REDIRECT:/onboarding/email",
  );
});

it("redirects mustChangePassword management accounts to /onboarding/email before rendering the admin shell", async () => {
  mocks.findUser.mockResolvedValue({
    role: "ADMIN",
    name: "Temporary Password Admin",
    email: "admin@example.test",
    username: "admin1",
    emailVerifiedAt: new Date("2026-09-01T00:00:00Z"),
    mustChangePassword: true,
    crewStatus: null,
    tutorAccessRevoked: false,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    schoolDeparture: null,
    tutor: null,
  });
  await expect(AdminLayout({ children: null })).rejects.toThrow(
    "REDIRECT:/onboarding/email",
  );
});

it("routes suspended unverified accounts to /suspended before /onboarding/email", async () => {
  mocks.findUser.mockResolvedValue({
    role: "HEAD",
    name: "Suspended Unverified Head",
    email: "head@example.test",
    username: "head1",
    emailVerifiedAt: null,
    mustChangePassword: true,
    crewStatus: null,
    tutorAccessRevoked: false,
    suspendedAt: new Date("2026-09-02T00:00:00Z"),
    mergedIntoId: null,
    recoveryVoidedAt: null,
    schoolDeparture: null,
    tutor: null,
  });
  await expect(AdminLayout({ children: null })).rejects.toThrow(
    "REDIRECT:/suspended",
  );
});
