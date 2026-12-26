/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../../messages/en.json";
import { createTestQueryClient } from "~/test/query-client";

const mocks = vi.hoisted(() => ({
  meData: undefined as
    | undefined
    | {
        id: string;
        name: string;
        firstName: string;
        lastName: string;
        preferredName: string | null;
        alternateName: string | null;
        username: string;
        email: string;
        role: string;
        isTutor: boolean;
        isTutee: boolean;
        isTranslator: boolean;
        isCrew: boolean;
        crewStatus?: string | null;
        isViewer: boolean;
        tutorAccessRevoked: boolean;
        tutor: { id: string; status: string } | null;
        tutee: null;
        nameVersion: number;
      },
  emailSettingsData: undefined as Record<string, unknown> | undefined,
  notifPrefData: undefined as Record<string, unknown> | undefined,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
}));

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      account: {
        me: { invalidate: vi.fn().mockResolvedValue(undefined) },
        emailSettings: { invalidate: vi.fn().mockResolvedValue(undefined) },
        notificationPreferences: { invalidate: vi.fn().mockResolvedValue(undefined) },
      },
      admin: { accounts: { invalidate: vi.fn().mockResolvedValue(undefined) } },
      tutor: { myProfile: { invalidate: vi.fn().mockResolvedValue(undefined) } },
      notification: {
        list: { invalidate: vi.fn().mockResolvedValue(undefined) },
        unreadCount: { invalidate: vi.fn().mockResolvedValue(undefined) },
      },
    }),
    account: {
      me: {
        useQuery: () => ({
          data: mocks.meData,
          error: null,
          isLoading: !mocks.meData,
          isSuccess: !!mocks.meData,
          isFetching: false,
          refetch: vi.fn(),
        }),
      },
      emailSettings: {
        useQuery: () => ({
          data: mocks.emailSettingsData,
          error: null,
          isError: false,
          isLoading: !mocks.emailSettingsData,
          isSuccess: !!mocks.emailSettingsData,
          isFetching: false,
          refetch: vi.fn(),
        }),
      },
      notificationPreferences: {
        useQuery: () => ({
          data: mocks.notifPrefData,
          error: null,
          isLoading: !mocks.notifPrefData,
          isSuccess: !!mocks.notifPrefData,
          isFetching: false,
          refetch: vi.fn(),
        }),
      },
      updateName: { useMutation: () => ({ mutate: vi.fn(), isPending: false, reset: vi.fn() }) },
      changeUsername: { useMutation: () => ({ mutate: vi.fn(), isPending: false, reset: vi.fn() }) },
      requestPasswordChangeCode: { useMutation: () => ({ mutate: vi.fn(), isPending: false, reset: vi.fn() }) },
      changePassword: { useMutation: () => ({ mutate: vi.fn(), isPending: false, reset: vi.fn() }) },
      requestSecurityStepUpCode: { useMutation: () => ({ mutate: vi.fn(), isPending: false, reset: vi.fn() }) },
      requestSecondaryEmail: { useMutation: () => ({ mutate: vi.fn(), isPending: false, reset: vi.fn() }) },
      confirmSecondaryEmail: { useMutation: () => ({ mutate: vi.fn(), isPending: false, reset: vi.fn() }) },
      manageSecondaryEmail: { useMutation: () => ({ mutate: vi.fn(), isPending: false, reset: vi.fn() }) },
      requestEmailChange: { useMutation: () => ({ mutate: vi.fn(), isPending: false, reset: vi.fn() }) },
      confirmEmailChange: { useMutation: () => ({ mutate: vi.fn(), isPending: false, reset: vi.fn() }) },
      setNotificationPreferences: { useMutation: () => ({ mutate: vi.fn(), isPending: false, reset: vi.fn() }) },
      requestMemberships: { useMutation: () => ({ mutate: vi.fn(), isPending: false, reset: vi.fn() }) },
    },
    program: {
      features: {
        useQuery: () => ({
          data: { EMAIL_2FA: true, CREW: true },
          error: null,
          isSuccess: true,
          isFetching: false,
          refetch: vi.fn(),
        }),
      },
    },
    admin: {
      setMemberships: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
      transferHead: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
    },
  },
}));

vi.mock("~/app/_components/person-name-fields", () => ({
  ConfiguredPersonNameFields: () => <div data-testid="name-fields" />,
  hasPersonNameErrors: () => false,
  useNameFieldPresentation: () => ({
    ready: true,
    states: {},
    hasLatinFields: false,
    observe: vi.fn(),
  }),
}));

vi.mock("./academic-profile", () => ({
  AcademicPanel: () => <div id="academic-details" />,
}));
vi.mock("./school-departure", () => ({
  SchoolDepartureAction: () => <div />,
}));
vi.mock("./two-factor-settings", () => ({
  TwoFactorSettings: () => <section id="account-twofactor" />,
}));
vi.mock("./tutor-membership-section", () => ({
  TutorMembershipSection: ({ hidden }: { hidden?: boolean }) => (
    <section id="tutor-membership" hidden={hidden}>
      Tutor Membership
    </section>
  ),
}));
vi.mock("./crew-membership-section", () => ({
  CrewMembershipSection: ({ hidden }: { hidden?: boolean }) => (
    <section id="crew-membership" hidden={hidden}>
      Crew Membership
    </section>
  ),
}));

import { AccountSettings } from "./account-settings";

function participantMe(overrides: Partial<NonNullable<typeof mocks.meData>> = {}) {
  return {
    id: "user-1",
    name: "Alex Learner",
    firstName: "Alex",
    lastName: "Learner",
    preferredName: null,
    alternateName: null,
    username: "alex",
    email: "alex@example.edu",
    role: "TUTOR",
    isTutor: true,
    isTutee: false,
    isTranslator: false,
    isCrew: false,
    isViewer: false,
    tutorAccessRevoked: false,
    tutor: { id: "tutor-1", status: "ACTIVE" },
    tutee: null,
    nameVersion: 1,
    ...overrides,
  };
}

describe("AccountSettings hash deep-link navigation (#1086)", () => {
  const originalUrl = window.location.href;
  let scrollSpy: ReturnType<typeof vi.fn>;
  let frames: FrameRequestCallback[];
  let rafSpy: { mockRestore: () => void };
  let cafSpy: { mockRestore: () => void };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.meData = undefined;
    mocks.emailSettingsData = undefined;
    mocks.notifPrefData = undefined;
    scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy as unknown as typeof Element.prototype.scrollIntoView;
    frames = [];
    rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      frames.push(cb);
      return frames.length;
    });
    cafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);
  });

  afterEach(() => {
    cleanup();
    window.history.replaceState(null, "", originalUrl);
    rafSpy.mockRestore();
    cafSpy.mockRestore();
  });

  const flushFrames = () => {
    act(() => {
      for (const cb of frames.splice(0)) cb(0);
    });
  };

  it("scrolls to #account-roles and #tutor-membership once async me.data resolves", () => {
    const queryClient = createTestQueryClient();
    const renderTree = () => (
      <QueryClientProvider client={queryClient}>
        <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
          <AccountSettings />
        </NextIntlClientProvider>
      </QueryClientProvider>
    );

    // 1. Mount with #account-roles while me.data is still loading.
    window.history.replaceState(null, "", "#account-roles");
    const view = render(renderTree());
    flushFrames();
    expect(scrollSpy).not.toHaveBeenCalled();

    // Resolve me.data -> MembershipEditor mounts with id="account-roles" -> scrolls!
    mocks.meData = participantMe();
    view.rerender(renderTree());
    flushFrames();
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(scrollSpy.mock.instances[0]).toBe(
      document.getElementById("account-roles"),
    );

    // 2. Navigate to #tutor-membership via hashchange after async load.
    scrollSpy.mockClear();
    mocks.meData = undefined;
    view.rerender(renderTree());
    act(() => {
      window.history.replaceState(null, "", "#tutor-membership");
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    flushFrames();
    expect(scrollSpy).not.toHaveBeenCalled();

    mocks.meData = participantMe();
    view.rerender(renderTree());
    flushFrames();
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(scrollSpy.mock.instances[0]).toBe(
      document.getElementById("tutor-membership"),
    );
  });

  it("scrolls to #associated-emails and #notification-preferences even while their queries are loading", () => {
    const queryClient = createTestQueryClient();
    const renderTree = () => (
      <QueryClientProvider client={queryClient}>
        <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
          <AccountSettings />
        </NextIntlClientProvider>
      </QueryClientProvider>
    );

    window.history.replaceState(null, "", "#associated-emails");
    const view = render(renderTree());
    flushFrames();
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(scrollSpy.mock.instances[0]).toBe(
      document.getElementById("associated-emails"),
    );

    scrollSpy.mockClear();
    act(() => {
      window.history.replaceState(null, "", "#notification-preferences");
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    flushFrames();
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(scrollSpy.mock.instances[0]).toBe(
      document.getElementById("notification-preferences"),
    );
    view.unmount();
  });

  it("cancels pending async hash scroll when the user interacts or switches tabs manually", () => {
    const queryClient = createTestQueryClient();
    const renderTree = () => (
      <QueryClientProvider client={queryClient}>
        <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
          <AccountSettings />
        </NextIntlClientProvider>
      </QueryClientProvider>
    );

    window.history.replaceState(null, "", "#tutor-membership");
    const view = render(renderTree());
    flushFrames();

    // User scrolls manually before me.data resolves -> pending hash scroll cancels.
    fireEvent(window, new Event("wheel"));
    mocks.meData = participantMe();
    view.rerender(renderTree());
    flushFrames();
    expect(scrollSpy).not.toHaveBeenCalled();

    // Also cancels if user switches tabs manually before async resolution.
    mocks.meData = undefined;
    view.rerender(renderTree());
    act(() => {
      window.history.replaceState(null, "", "#account-roles");
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    fireEvent.click(screen.getByRole("tab", { name: en.account.sections.profile }));
    mocks.meData = participantMe();
    view.rerender(renderTree());
    flushFrames();
    expect(scrollSpy).not.toHaveBeenCalled();
  });

  it("deep-links #crew-membership to Access tab, marks @username translate=no, and preserves return context on Redeem Invitation Code", () => {
    const queryClient = createTestQueryClient();
    mocks.meData = participantMe({ isCrew: true, crewStatus: "ACTIVE" });
    window.history.replaceState(null, "", "#crew-membership");
    const view = render(
      <QueryClientProvider client={queryClient}>
        <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
          <AccountSettings />
        </NextIntlClientProvider>
      </QueryClientProvider>,
    );
    flushFrames();
    expect(
      screen.getByRole("tab", { name: en.account.sections.access }).getAttribute("aria-selected"),
    ).toBe("true");
    const crewSection = document.getElementById("crew-membership");
    expect(crewSection).toBeTruthy();
    expect(crewSection?.hidden).toBe(false);
    expect(scrollSpy).toHaveBeenCalled();
    const redeemLink = screen.getByRole("link", {
      name: /redeemCode|Redeem Invitation Code/i,
    });
    expect(redeemLink.getAttribute("href")).toBe(
      "/register?returnTo=%2Fmy-account",
    );
    const handleSpans = view.container.querySelectorAll('[translate="no"]');
    expect(handleSpans.length).toBeGreaterThan(0);
  });
});
