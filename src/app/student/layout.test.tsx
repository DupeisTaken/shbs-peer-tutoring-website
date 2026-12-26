// @vitest-environment jsdom
import {
  act,
  cleanup,
  render,
  screen,
  within,
} from "@testing-library/react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import TuteeLayout from "./layout";
import AdminLayout from "../(admin)/layout";
import TutorLayout from "../(tutor)/layout";
import LocalizationLayout from "../localization/layout";
import type { ReactNode } from "react";
import { CSP_NONCE_HEADER } from "~/server/security-headers";
import { resetCompiledClientI18nCacheForTest } from "~/server/i18n/client-bundle";
import { setMessageOverridesCacheEnabledForTest } from "~/server/i18n/message-overrides-cache";
const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  user: vi.fn(),
  tutor: vi.fn(),
  features: vi.fn(),
  locale: "en",
  nonce: "student-layout-nonce",
  messageOverrides: vi.fn(),
  messages: vi.fn(),
  currentPolicy: vi.fn(),
  acceptance: vi.fn(),
  pastAcceptance: vi.fn(),
  pathname: "/dashboard",
  search: "",
  routeVersion: 0,
  routeListeners: new Set<() => void>(),
  privateChild: vi.fn(),
  navigation: vi.fn(),
}));
vi.mock("~/server/auth", () => ({ auth: mocks.auth }));
vi.mock("~/server/db", () => ({
  db: {
    user: {
      findUnique: mocks.user,
      findUniqueOrThrow: async () => {
        const user = (await mocks.user()) as { role?: string } | null;
        const session = (await mocks.auth()) as { role?: string } | null;
        return { ...user, role: user?.role ?? session?.role };
      },
    },
    tutor: { findUnique: mocks.tutor },
    policyAcceptance: {
      findUnique: mocks.acceptance,
      findFirst: mocks.pastAcceptance,
    },
    messageOverride: {
      findMany: mocks.messageOverrides,
    },
  },
}));
vi.mock("~/server/policy-acceptance", () => ({
  currentPolicy: mocks.currentPolicy,
  // Layout tests exercise policy-gate rendering; merge-family evidence resolution is
  // covered by the database integration tests. Preserve current-versus-past fixtures.
  findAccountPolicy: async (
    _db: unknown,
    _userId: string,
    _slug: string,
    revision?: string,
  ) => {
    if (revision) return mocks.acceptance() as Promise<unknown>;
    return ((await mocks.pastAcceptance()) ??
      (await mocks.acceptance())) as unknown;
  },
}));
vi.mock("~/app/_components/school-departure", () => ({
  DepartureBanner: () => null,
}));
vi.mock("~/app/_components/admin-nav", () => ({
  NavSidebar: () => null,
  NavMobileRow: () => <nav aria-label="Mobile management navigation" />,
}));
vi.mock("~/app/_components/dismissible-notice", () => ({
  AdminPreferenceIdentity: () => null,
}));
vi.mock("~/app/_components/sign-out-button", () => ({
  SignOutButton: () => null,
}));
vi.mock("~/app/_components/translation-intent-recovery", () => ({
  TranslationIntentRecoveryEntry: () => <p>Own translation receipt recovery</p>,
}));
function subscribeRoute(listener: () => void) {
  mocks.routeListeners.add(listener);
  return () => {
    mocks.routeListeners.delete(listener);
  };
}
function getRouteVersion() {
  return mocks.routeVersion;
}
vi.mock("next/navigation", () => ({
  usePathname: () => {
    useSyncExternalStore(subscribeRoute, getRouteVersion, getRouteVersion);
    return mocks.pathname;
  },
  useSearchParams: () => {
    useSyncExternalStore(subscribeRoute, getRouteVersion, getRouteVersion);
    return new URLSearchParams(mocks.search);
  },
  redirect: (path: string) => {
    throw new Error(`redirect:${path}`);
  },
}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ [CSP_NONCE_HEADER]: mocks.nonce }),
}));
vi.mock("next-intl/server", () => ({
  getLocale: async () => mocks.locale,
  getTranslations: async () => (key: string) => key,
  getMessages: mocks.messages,
}));
vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
  NextIntlClientProvider: ({
    children,
    messages,
  }: {
    children: ReactNode;
    messages: unknown;
  }) => (
    <div data-testid="period-messages" data-messages={JSON.stringify(messages)}>
      {children}
    </div>
  ),
}));
vi.mock("~/server/program/features", () => ({ getFeatures: mocks.features }));
vi.mock("~/app/_components/help-link", () => ({
  HelpLink: () => null,
}));
vi.mock("~/app/_components/notification-bell", () => ({
  NotificationBell: () => null,
}));
vi.mock("~/app/_components/language-switcher", () => ({
  LanguageSwitcher: () => null,
}));
vi.mock("~/app/_components/theme-switcher", () => ({
  ThemeSwitcher: () => null,
}));
vi.mock("~/app/_components/user-avatar", () => ({
  UserAvatar: ({
    name,
    role,
    items,
  }: {
    name?: string;
    role?: string;
    items: { href: string; label: string }[];
  }) => (
    <div>
      {name ? <span>{name}</span> : null}
      {role ? <span>{`admin.users.roles.${role}`}</span> : null}
      <nav aria-label="Account destinations">
        {items.map((item) => (
          <a key={item.href} href={item.href}>
            {item.label}
          </a>
        ))}
      </nav>
    </div>
  ),
}));
vi.mock("./navigation", () => ({
  TuteeNavigation: () => {
    mocks.navigation();
    return <nav aria-label="Tutee navigation" />;
  },
}));
vi.mock("~/app/_components/account-settings", () => ({
  AccountSettings: ({ embedded }: { embedded?: boolean }) => (
    <section aria-label="Own account controls" data-embedded={embedded} />
  ),
}));
vi.mock("~/app/_components/message-inbox", () => ({
  MessageInbox: () => <section aria-label="Own messages" />,
}));
beforeEach(() => {
  vi.clearAllMocks();
  resetCompiledClientI18nCacheForTest();
  setMessageOverridesCacheEnabledForTest(false);
  mocks.locale = "en";
  mocks.nonce = "student-layout-nonce";
  mocks.messageOverrides.mockResolvedValue([]);
  mocks.pathname = "/dashboard";
  mocks.search = "";
  mocks.routeVersion = 0;
  mocks.routeListeners.clear();
  mocks.auth.mockResolvedValue({ user: { id: "account" } });
  // Navigation fixtures represent members with personal consent; gate cases override it.
  mocks.currentPolicy.mockResolvedValue({ revision: "published-policy" });
  mocks.acceptance.mockResolvedValue({ revision: "published-policy" });
  mocks.pastAcceptance.mockResolvedValue(null);
  mocks.features.mockResolvedValue({ QUARTER_SYSTEM: true });
  mocks.messages.mockResolvedValue({
    workflow: {
      noActive: "Quarter enrollment",
      semesterCopy: { noActive: "Semester enrollment" },
    },
  });
});
afterEach(cleanup);
it.each(["GRADUATED", "TRANSFERRED"])(
  "offers %s students a Program Overview entry without requiring new participation consent",
  async (reason) => {
    mocks.auth.mockResolvedValue({
      user: { id: "account" },
      role: "STUDENT",
      tutorId: null,
    });
    mocks.user.mockResolvedValue({
      role: "STUDENT",
      tutor: null,
      tuteeMember: false,
      schoolDeparture: { reason, observerRevoked: false, tutorDerived: false },
    });
    mocks.acceptance.mockResolvedValue(null);
    render(await TuteeLayout({ children: <p>Personal history</p> }));
    expect(screen.getByText("Personal history")).toBeTruthy();
    expect(
      screen
        .getByRole("link", { name: "components.workspaceTitles.viewer" })
        .getAttribute("href"),
    ).toBe("/admin");
  },
);
it("admits a departed tutor to read-only Program Overview and retains the Tutor switcher link", async () => {
  mocks.auth.mockResolvedValue({
    user: { id: "account" },
    role: "TUTOR",
    tutorId: "tutor",
  });
  mocks.user.mockResolvedValue({
    role: "TUTOR",
    tutor: { status: "TRANSFERRED" },
    schoolDeparture: {
      reason: "TRANSFERRED",
      observerRevoked: false,
      tutorDerived: true,
    },
  });
  render(await AdminLayout({ children: <p>Observer content</p> }));
  expect(screen.getByText("admin.readOnly.banner")).toBeTruthy();
  expect(screen.getByText("components.workspaceTitles.viewer")).toBeTruthy();
  expect(
    screen
      .getByRole("link", { name: "components.workspaceTitles.tutor" })
      .getAttribute("href"),
  ).toBe("/dashboard");
  navigateTo("/admin/account");
  expect(screen.queryByText("admin.readOnly.banner")).toBeNull();
});
// Management membership does not grant tutoring; tutee access stays independent.
it.each(["HEAD", "ADMIN", "COORDINATOR"])(
  "lets %s without a tutor profile enter tutee and return safely via workspace switcher",
  async (role) => {
    mocks.auth.mockResolvedValue({
      user: { id: "account" },
      role,
      tutorId: null,
    });
    mocks.user.mockResolvedValue({ role, tutor: null, tuteeMember: true });
    const management = render(
      await AdminLayout({ children: <p>Management</p> }),
    );
    expect(
      screen
        .getByRole("link", { name: "components.workspaceTitles.tutee" })
        .getAttribute("href"),
    ).toBe("/student");
    expect(
      screen.queryByRole("link", { name: "components.workspaceTitles.tutor" }),
    ).toBeNull();
    management.unmount();
    render(await TuteeLayout({ children: <p>Tutee content</p> }));
    expect(screen.getByText("Tutee content")).toBeTruthy();
    expect(
      screen
        .getByRole("link", { name: "components.workspaceTitles.management" })
        .getAttribute("href"),
    ).toBe("/admin");
    expect(
      screen.queryByRole("link", { name: "components.workspaceTitles.tutor" }),
    ).toBeNull();
    await expect(TutorLayout({ children: null })).rejects.toThrow("redirect:/");
  },
);
it.each(["HEAD", "ADMIN", "COORDINATOR"])(
  "keeps %s translation workspaces dedicated and free of management sidebar chrome",
  async (role) => {
    mocks.auth.mockResolvedValue({ user: { id: "account" }, role });
    mocks.user.mockResolvedValue({ role, canTranslate: true });
    render(await LocalizationLayout({ children: null }));
    expect(
      screen.queryByRole("navigation", { name: "Mobile management navigation" }),
    ).toBeNull();
    expect(
      screen
        .getByRole("link", { name: "components.workspaceTitles.management" })
        .getAttribute("href"),
    ).toBe("/admin");
    expect(screen.getByText(`admin.users.roles.${role}`)).toBeTruthy();
  },
);
// Review access follows the live management rank, while editing remains an explicit badge.
it.each(["HEAD", "ADMIN", "COORDINATOR"])(
  "admits %s reviewers without explicit Translator membership",
  async (role) => {
    mocks.auth.mockResolvedValue({ user: { id: "account" }, role: "STUDENT" });
    mocks.user.mockResolvedValue({ role, canTranslate: false });
    render(await LocalizationLayout({ children: <p>Translation review</p> }));
    expect(screen.getByText("Translation review")).toBeTruthy();
    expect(
      screen.queryByRole("navigation", { name: "Mobile management navigation" }),
    ).toBeNull();
    expect(screen.getByText(`admin.users.roles.${role}`)).toBeTruthy();
  },
);
it.each(["VIEWER", "STUDENT"])(
  "limits %s without Translator membership to own receipt recovery",
  async (role) => {
    mocks.auth.mockResolvedValue({ user: { id: "account" }, role });
    mocks.user.mockResolvedValue({ role, canTranslate: false });
    render(
      await LocalizationLayout({
        children: <p>Private translation workspace</p>,
      }),
    );
    expect(screen.getByText("Own translation receipt recovery")).toBeTruthy();
    expect(screen.queryByText("Private translation workspace")).toBeNull();
  },
);
it("keeps assigned translators focused and redirects suspended translators", async () => {
  mocks.auth.mockResolvedValue({ user: { id: "account" }, role: "STUDENT" });
  mocks.user.mockResolvedValue({ role: "STUDENT", canTranslate: true });
  render(await LocalizationLayout({ children: null }));
  expect(
    screen.queryByRole("navigation", { name: "Mobile management navigation" }),
  ).toBeNull();
  mocks.user.mockResolvedValue({ canTranslate: true, suspendedAt: new Date() });
  await expect(LocalizationLayout({ children: null })).rejects.toThrow(
    "redirect:/suspended",
  );
});
it.each([
  ["admin", AdminLayout, true],
  ["admin", AdminLayout, false],
  ["tutor", TutorLayout, true],
  ["tutor", TutorLayout, false],
] as const)(
  "%s switcher follows the effective crew flag (%s)",
  async (_area, Layout, enabled) => {
    mocks.auth.mockResolvedValue({
      user: { id: "account" },
      role: "HEAD",
      tutorId: "tutor",
    });
    mocks.user.mockResolvedValue({
      role: "HEAD",
      crewStatus: "ACTIVE",
      emailVerifiedAt: new Date(),
      mustChangePassword: false,
      tutorId: "tutor",
      tutor: { status: "ACTIVE", username: "alice" },
    });
    mocks.tutor.mockResolvedValue({ id: "tutor", status: "ACTIVE" });
    mocks.features.mockResolvedValue({ CREW: enabled });
    render(await Layout({ children: null }));
    expect(
      !!screen.queryByRole("link", { name: "components.workspaceTitles.patrol" }),
    ).toBe(enabled);
  },
);
it("preserves crew and translator return paths from the tutee workspace", async () => {
  mocks.features.mockResolvedValue({ QUARTER_SYSTEM: true, CREW: true });
  mocks.user.mockResolvedValue({
    name: "Crew Translator",
    role: "CREW",
    tuteeMember: true,
    crewStatus: "ACTIVE",
    canTranslate: true,
  });
  render(await TuteeLayout({ children: null }));
  expect(
    screen
      .getByRole("link", { name: "components.workspaceTitles.patrol" })
      .getAttribute("href"),
  ).toBe("/patrol");
  expect(
    screen
      .getByRole("link", { name: "components.workspaceTitles.translations" })
      .getAttribute("href"),
  ).toBe("/localization");
});
it("hides the crew return link when the module is disabled", async () => {
  mocks.features.mockResolvedValue({ QUARTER_SYSTEM: true, CREW: false });
  mocks.user.mockResolvedValue({
    name: "Crew",
    role: "CREW",
    tuteeMember: true,
    crewStatus: "ACTIVE",
  });
  render(await TuteeLayout({ children: null }));
  expect(
    screen.queryByRole("link", { name: "components.workspaceTitles.patrol" }),
  ).toBeNull();
});
it.each(["HEAD", "ADMIN", "COORDINATOR", "TUTOR", "CREW", "STUDENT"])(
  "allows %s tutee members without requiring a tutee profile or verification change",
  async (role) => {
    mocks.user.mockResolvedValue({
      name: "Current account name",
      username: "name",
      email: "name@example.test",
      role,
      tuteeMember: true,
      suspendedAt: null,
      tutor: null,
    });
    render(await TuteeLayout({ children: <p>My tutoring</p> }));
    expect(screen.getByText("My tutoring")).toBeTruthy();
    expect(screen.getByText("Current account name")).toBeTruthy();
  },
);
it("keeps Viewer participation unavailable and shows Program Overview instead of Management", async () => {
  mocks.auth.mockResolvedValue({
    user: { id: "account" },
    role: "VIEWER",
    tutorId: null,
  });
  mocks.user.mockResolvedValue({
    role: "VIEWER",
    tutor: null,
    tuteeMember: false,
    canTranslate: false,
  });
  render(await AdminLayout({ children: null }));
  expect(screen.getByText("components.workspaceTitles.viewer")).toBeTruthy();
  expect(
    screen.queryByRole("link", { name: "components.workspaceTitles.tutee" }),
  ).toBeNull();
  expect(
    screen.queryByRole("link", { name: "components.workspaceTitles.tutor" }),
  ).toBeNull();
  await expect(TuteeLayout({ children: null })).rejects.toThrow(
    "redirect:/my-account",
  );
  await expect(TutorLayout({ children: null })).rejects.toThrow("redirect:/");
  expect(mocks.currentPolicy).not.toHaveBeenCalled();
});
it.each(["HEAD", "TUTOR"])(
  "keeps %s tutee content gated until membership and personal consent exist",
  async (role) => {
    mocks.user.mockResolvedValue({
      role,
      tutor: { status: "ACTIVE" },
      tuteeMember: false,
    });
    const withoutMembership = render(
      await TuteeLayout({ children: <p>Private tutee content</p> }),
    );
    expect(screen.queryByText("Private tutee content")).toBeNull();
    expect(screen.getByText("workflow.policyTitle")).toBeTruthy();
    withoutMembership.unmount();

    mocks.user.mockResolvedValue({
      role,
      tutor: { status: "ACTIVE" },
      tuteeMember: true,
    });
    mocks.acceptance.mockResolvedValue(null);
    const withoutConsent = render(
      await TuteeLayout({ children: <p>Private tutee content</p> }),
    );
    expect(screen.queryByText("Private tutee content")).toBeNull();
    expect(screen.getByText("workflow.policyTitle")).toBeTruthy();
    withoutConsent.unmount();

    mocks.acceptance.mockResolvedValue({ revision: "published-policy" });
    render(await TuteeLayout({ children: <p>Private tutee content</p> }));
    expect(screen.getByText("Private tutee content")).toBeTruthy();
  },
);

function PrivateStudentContent() {
  mocks.privateChild();
  return <p>Private tutee content</p>;
}
function navigateTo(href: string) {
  const destination = new URL(href, "https://example.test");
  act(() => {
    mocks.pathname = destination.pathname;
    mocks.search = destination.search.slice(1);
    mocks.routeVersion += 1;
    for (const listener of mocks.routeListeners) listener();
  });
}
function expectParticipationBlocked() {
  expect(screen.queryByText("Private tutee content")).toBeNull();
  expect(
    screen.queryByRole("navigation", { name: "Tutee navigation" }),
  ).toBeNull();
  expect(mocks.privateChild).not.toHaveBeenCalled();
  expect(mocks.navigation).not.toHaveBeenCalled();
}
for (const view of ["account", "messages"] as const) {
  it.each([
    {
      label: "nonmember Head",
      role: "HEAD",
      tutor: null,
      tuteeMember: false,
    },
    {
      label: "nonmember tutor",
      role: "TUTOR",
      tutor: { status: "ACTIVE" },
      tuteeMember: false,
    },
    {
      label: "nonmember student",
      role: "STUDENT",
      tutor: null,
      tuteeMember: false,
    },
    {
      label: "tutor member without consent",
      role: "TUTOR",
      tutor: { status: "ACTIVE" },
      tuteeMember: true,
    },
  ])(
    `opens direct ${view} for $label without admitting the participation page`,
    async (account) => {
      mocks.pathname = "/student";
      mocks.search = `view=${view}`;
      mocks.user.mockResolvedValue(account);
      mocks.acceptance.mockResolvedValue(null);
      render(await TuteeLayout({ children: <PrivateStudentContent /> }));
      const reader =
        view === "account" ? "Own account controls" : "Own messages";
      expect(screen.getByRole("region", { name: reader })).toBeTruthy();
      if (view === "account")
        expect(
          screen
            .getByRole("region", { name: reader })
            .getAttribute("data-embedded"),
        ).toBe("true");
      expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
      expect(screen.queryByText("workflow.policyTitle")).toBeNull();
      expectParticipationBlocked();
    },
  );
  it(`hydrates a blocked direct ${view} link into its existing personal reader`, async () => {
    mocks.pathname = "/student";
    mocks.search = `view=${view}`;
    mocks.user.mockResolvedValue({
      role: "HEAD",
      tutor: null,
      tuteeMember: false,
    });
    mocks.acceptance.mockResolvedValue(null);
    const layout = await TuteeLayout({ children: <PrivateStudentContent /> });
    const container = document.createElement("div");
    container.innerHTML = renderToString(layout);
    document.body.append(container);
    let hydrated: ReturnType<typeof hydrateRoot> | undefined;
    const onRecoverableError = vi.fn();
    try {
      await act(async () => {
        hydrated = hydrateRoot(container, layout, { onRecoverableError });
      });
      expect(
        screen.getByRole("region", {
          name: view === "account" ? "Own account controls" : "Own messages",
        }),
      ).toBeTruthy();
      expectParticipationBlocked();
      expect(onRecoverableError).not.toHaveBeenCalled();
    } finally {
      await act(async () => hydrated?.unmount());
      container.remove();
    }
  });
}
it("links the tutee avatar menu to canonical Account and Messages destinations while preserving legacy personal URL fallback", async () => {
  mocks.pathname = "/student";
  mocks.user.mockResolvedValue({
    name: "Synthetic Head",
    role: "HEAD",
    tutor: null,
    tuteeMember: false,
  });
  mocks.acceptance.mockResolvedValue(null);
  const headView = render(
    await TuteeLayout({ children: <PrivateStudentContent /> }),
  );
  expect(screen.getByText("workflow.policyTitle")).toBeTruthy();
  expect(screen.getByText("Synthetic Head")).toBeTruthy();
  const menu = screen.getByRole("navigation", { name: "Account destinations" });
  const accountLink = within(menu).getByRole("link", {
    name: "tuteePortal.account",
  });
  expect(accountLink.getAttribute("href")).toBe("/my-account");
  const messages = within(menu).getByRole("link", {
    name: "tuteePortal.messages",
  });
  expect(messages.getAttribute("href")).toBe("/admin/messages");

  navigateTo("/student?view=account");
  expect(
    screen.getByRole("region", { name: "Own account controls" }),
  ).toBeTruthy();
  expectParticipationBlocked();

  navigateTo("/student?view=messages");
  expect(screen.getByRole("region", { name: "Own messages" })).toBeTruthy();
  expect(
    screen.queryByRole("region", { name: "Own account controls" }),
  ).toBeNull();
  expectParticipationBlocked();

  navigateTo("/student?view=requests");
  expect(screen.getByText("workflow.policyTitle")).toBeTruthy();
  expect(
    screen.queryByRole("region", { name: "Own account controls" }),
  ).toBeNull();
  expectParticipationBlocked();
  headView.unmount();

  mocks.pathname = "/student";
  mocks.search = "";
  mocks.user.mockResolvedValue({
    name: "Synthetic Student",
    role: "STUDENT",
    tutor: null,
    tuteeMember: true,
  });
  render(await TuteeLayout({ children: <PrivateStudentContent /> }));
  const studentMenu = screen.getByRole("navigation", {
    name: "Account destinations",
  });
  expect(
    within(studentMenu)
      .getByRole("link", { name: "tuteePortal.account" })
      .getAttribute("href"),
  ).toBe("/my-account");
  expect(
    within(studentMenu)
      .getByRole("link", { name: "tuteePortal.messages" })
      .getAttribute("href"),
  ).toBe("/messages");
});
it.each([
  "/student",
  "/student?view=dashboard",
  "/student?view=schedule",
  "/student?view=requests",
  "/student?view=attendance",
  "/student?view=support",
  "/student?view=unknown",
  "/student?view=Account",
  "/student?view=",
  "/student?view=account&view=messages",
  "/student?view=account&view=account",
  "/student/private?view=account",
])(
  "keeps blocked participation at %s behind the existing notice",
  async (href) => {
    mocks.user.mockResolvedValue({
      role: "HEAD",
      tutor: null,
      tuteeMember: false,
    });
    mocks.acceptance.mockResolvedValue(null);
    navigateTo(href);
    render(await TuteeLayout({ children: <PrivateStudentContent /> }));
    expect(screen.getByText("workflow.policyTitle")).toBeTruthy();
    expect(
      screen.queryByRole("region", { name: "Own account controls" }),
    ).toBeNull();
    expect(screen.queryByRole("region", { name: "Own messages" })).toBeNull();
    expectParticipationBlocked();
  },
);
it("retains personal access when no policy is published without opening participation views", async () => {
  mocks.pathname = "/student";
  mocks.search = "view=account";
  mocks.user.mockResolvedValue({
    role: "TUTOR",
    tutor: { status: "ACTIVE" },
    tuteeMember: false,
  });
  mocks.currentPolicy.mockResolvedValue(null);
  mocks.acceptance.mockResolvedValue(null);
  render(await TuteeLayout({ children: <PrivateStudentContent /> }));
  expect(
    screen.getByRole("region", { name: "Own account controls" }),
  ).toBeTruthy();
  navigateTo("/student?view=schedule");
  expect(screen.getByText("workflow.policyLoadError")).toBeTruthy();
  expectParticipationBlocked();
});
it.each([
  {
    label: "member",
    role: "STUDENT",
    tutor: null,
    tuteeMember: true,
    schoolDeparture: null,
  },
  {
    label: "tutor with retained consent",
    role: "TUTOR",
    tutor: { status: "ACTIVE" },
    tuteeMember: true,
    schoolDeparture: null,
  },
  {
    label: "departed nonmember",
    role: "STUDENT",
    tutor: null,
    tuteeMember: false,
    schoolDeparture: {
      reason: "GRADUATED",
      observerRevoked: false,
      tutorDerived: false,
    },
  },
])(
  "keeps the existing page and navigation branch for $label on a personal URL",
  async (account) => {
    mocks.pathname = "/student";
    mocks.search = "view=account";
    mocks.user.mockResolvedValue(account);
    mocks.acceptance.mockResolvedValue(null);
    mocks.pastAcceptance.mockResolvedValue({ revision: "retained-policy" });
    render(await TuteeLayout({ children: <PrivateStudentContent /> }));
    expect(screen.getByText("Private tutee content")).toBeTruthy();
    expect(
      screen.queryByRole("region", { name: "Own account controls" }),
    ).toBeNull();
    expect(mocks.privateChild).toHaveBeenCalled();
    navigateTo("/student?view=messages");
    expect(screen.getByText("Private tutee content")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Own messages" })).toBeNull();
  },
);

it.each(["account", "messages"])(
  "redirects a missing database account away from direct %s",
  async (view) => {
    mocks.pathname = "/student";
    mocks.search = `view=${view}`;
    mocks.user.mockResolvedValue(null);
    await expect(
      TuteeLayout({ children: <PrivateStudentContent /> }),
    ).rejects.toThrow("redirect:/signin");
    expect(mocks.currentPolicy).not.toHaveBeenCalled();
    expect(mocks.privateChild).not.toHaveBeenCalled();
  },
);
it("keeps unauthenticated access behind sign-in", async () => {
  mocks.auth.mockResolvedValue(null);
  await expect(TuteeLayout({ children: null })).rejects.toThrow(
    "redirect:/signin",
  );
});
it("preserves account suspension enforcement", async () => {
  mocks.user.mockResolvedValue({ suspendedAt: new Date() });
  await expect(TuteeLayout({ children: null })).rejects.toThrow(
    "redirect:/suspended",
  );
});

it("uses applied semester wording only within the tutee workspace", async () => {
  mocks.features.mockResolvedValue({ QUARTER_SYSTEM: false });
  mocks.user.mockResolvedValue({
    name: "Sam",
    username: "sam",
    email: "sam@example.test",
    role: "ADMIN",
    tuteeMember: true,
    suspendedAt: null,
    tutor: null,
  });
  render(await TuteeLayout({ children: <p>Requests</p> }));
  expect(
    screen.getByTestId("period-messages").getAttribute("data-messages"),
  ).toContain('"noActive":"Semester enrollment"');
});
it("keeps the inherited quarter messages when quarter mode is applied", async () => {
  mocks.user.mockResolvedValue({
    name: "Sam",
    username: "sam",
    email: "sam@example.test",
    role: "TUTOR",
    tuteeMember: true,
    suspendedAt: null,
    tutor: null,
  });
  render(await TuteeLayout({ children: <p>Requests</p> }));
  expect(screen.queryByTestId("period-messages")).toBeNull();
});

// Exercise the real layouts: workspace switcher exposes authorized destinations and omits the active area.
it.each(["HEAD", "ADMIN", "COORDINATOR"])(
  "keeps authorized tutor/tutee switcher destinations ordered for %s",
  async (role) => {
    mocks.auth.mockResolvedValue({ user: { id: "account" }, role });
    mocks.user.mockResolvedValue({ role, tutor: { status: "ACTIVE" } });
    const { container } = render(await AdminLayout({ children: null }));
    const switcher = container.querySelector("header details nav");
    expect(switcher).toBeTruthy();
    const switcherLinks = within(switcher as HTMLElement).getAllByRole("link");
    expect(
      switcherLinks.slice(0, 2).map((link) => link.getAttribute("href")),
    ).toEqual(["/dashboard", "/student"]);
    expect(
      switcherLinks.slice(0, 2).map((link) => link.textContent),
    ).toEqual([
      "components.workspaceTitles.tutor",
      "components.workspaceTitles.tutee",
    ]);
  },
);
it.each([null, { status: "ARCHIVED" }])(
  "hides ineligible tutor entry in management switcher (%j)",
  async (tutor) => {
    mocks.auth.mockResolvedValue({ user: { id: "account" }, role: "ADMIN" });
    mocks.user.mockResolvedValue({ role: "ADMIN", tutor });
    render(await AdminLayout({ children: null }));
    expect(
      screen.queryByRole("link", { name: "components.workspaceTitles.tutor" }),
    ).toBeNull();
    expect(
      screen
        .getByRole("link", { name: "components.workspaceTitles.tutee" })
        .getAttribute("href"),
    ).toBe("/student");
  },
);
for (const [area, Layout] of [
  ["tutor", TutorLayout],
  ["tutee", TuteeLayout],
] as const) {
  it.each(["HEAD", "ADMIN", "COORDINATOR", "TUTOR", "CREW", "STUDENT"])(
    `${area} exposes a management return only to authorized %s accounts`,
    async (role) => {
      mocks.auth.mockResolvedValue({
        user: { id: "account" },
        role,
        tutorId: "tutor",
      });
      mocks.user.mockResolvedValue({
        role,
        tuteeMember: true,
        emailVerifiedAt: new Date(),
        tutorId: "tutor",
        tutor: { status: "ACTIVE" },
      });
      mocks.tutor.mockResolvedValue({ id: "tutor", status: "ACTIVE" });
      const { container } = render(await Layout({ children: null }));
      const links = screen.queryAllByRole("link", {
        name: "components.workspaceTitles.management",
      });
      const allowed = ["HEAD", "ADMIN", "COORDINATOR"].includes(role);
      expect(links).toHaveLength(allowed ? 1 : 0);
      if (allowed) {
        expect(links[0]!.getAttribute("href")).toBe("/admin");
        expect(container.querySelector("header details nav")!.contains(links[0]!)).toBe(
          true,
        );
      }
      if (area === "tutor" && !allowed) {
        expect(
          screen
            .getByRole("link", { name: "workflows.messages" })
            .getAttribute("href"),
        ).toBe("/messages");
      }
    },
  );
}
it.each([null, { id: "tutor", status: "ARCHIVED" }])(
  "returns a viewer with an unavailable tutor profile to management (%j)",
  async (tutor) => {
    mocks.user.mockResolvedValue({ role: "VIEWER" });
    mocks.auth.mockResolvedValue({
      user: { id: "account" },
      role: "VIEWER",
      tutorId: "tutor",
    });
    mocks.tutor.mockResolvedValue(tutor);
    await expect(TutorLayout({ children: null })).rejects.toThrow(
      "redirect:/admin",
    );
  },
);
it("keeps archived pure-tutor history accessible without management access", async () => {
  mocks.auth.mockResolvedValue({
    user: { id: "account" },
    role: "TUTOR",
    tutorId: "tutor",
  });
  mocks.tutor.mockResolvedValue({ id: "tutor", status: "ARCHIVED" });
  mocks.user.mockResolvedValue({
    emailVerifiedAt: new Date(),
    role: "TUTOR",
    tutorId: "tutor",
  });
  render(await TutorLayout({ children: <p>Tutor history</p> }));
  expect(screen.getByText("Tutor history")).toBeTruthy();
  expect(screen.getByText("components.workspaceTitles.tutor")).toBeTruthy();
  expect(
    screen.queryByRole("navigation", { name: "tutor.navigation.label" }),
  ).toBeNull();
  expect(
    screen.queryByRole("link", {
      name: "components.workspaceTitles.management",
    }),
  ).toBeNull();
});
it.each([null, { status: "ARCHIVED" }])(
  "tutee workspace omits unavailable tutor entry (%j)",
  async (tutor) => {
    mocks.user.mockResolvedValue({ role: "ADMIN", tutor, tuteeMember: true });
    render(await TuteeLayout({ children: null }));
    expect(
      screen.queryByRole("link", { name: "components.workspaceTitles.tutor" }),
    ).toBeNull();
    expect(
      screen
        .getByRole("link", { name: "components.workspaceTitles.management" })
        .getAttribute("href"),
    ).toBe("/admin");
  },
);

it.each(["en", "zh"] as const)(
  "externalizes the %s account-review bundle with CSP nonce and scoped overrides for un-enrolled students and omits it for enrolled students",
  async (locale) => {
    mocks.locale = locale;
    mocks.nonce = `nonce-student-${locale}`;
    mocks.messageOverrides.mockResolvedValue([
      { key: "approvals.queued", value: "Queued override" },
      { key: "notificationLocks.reload", value: "Reload override" },
      { key: "admin.rooms.addRoom", value: "Admin-only excluded" },
      { key: "common.save", value: "Root-only excluded" },
    ]);
    mocks.user.mockResolvedValue({
      role: "STUDENT",
      tutor: null,
      tuteeMember: false,
    });
    mocks.acceptance.mockResolvedValue(null);

    const unenrolled = render(
      await TuteeLayout({ children: <p>Private tutee content</p> }),
    );
    const script = unenrolled.container.querySelector("script");
    expect(script).toBeTruthy();
    expect(script?.getAttribute("src")).toMatch(
      new RegExp(`^/api/i18n/bundle/${locale}/account-review/[0-9a-f]{16}\\.js$`),
    );
    expect(script?.getAttribute("nonce")).toBe(`nonce-student-${locale}`);
    // MergedIntlProvider merges the externalized bundle + scoped overrides (approvals.queued,
    // notificationLocks.reload) without leaking admin-only or root-only override leaves.
    const providerMessages = JSON.parse(
      screen.getByTestId("period-messages").getAttribute("data-messages") ??
        "{}",
    ) as {
      approvals?: { queued?: string };
      notificationLocks?: { reload?: string };
      admin?: { rooms?: { addRoom?: string } };
      common?: { save?: string };
    };
    expect(providerMessages.approvals?.queued).toBe("Queued override");
    expect(providerMessages.notificationLocks?.reload).toBe("Reload override");
    expect(providerMessages.admin?.rooms?.addRoom).toBeUndefined();
    expect(providerMessages.common?.save).toBeUndefined();
    unenrolled.unmount();

    // Enrolled student (hasAccess === true) must NOT load the account-review script.
    mocks.user.mockResolvedValue({
      role: "STUDENT",
      tutor: null,
      tuteeMember: true,
    });
    const enrolled = render(
      await TuteeLayout({ children: <p>Enrolled tutee content</p> }),
    );
    expect(enrolled.container.querySelector("script")).toBeNull();
    expect(screen.getByText("Enrolled tutee content")).toBeTruthy();
  },
);
