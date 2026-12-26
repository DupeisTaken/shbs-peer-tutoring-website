// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import messages from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { notificationCategories } from "~/lib/notification-categories";
import type { NotificationPreferenceAvailability } from "./notification-preference-fields";

const mocks = vi.hoisted(() => ({
  data: undefined as Record<string, unknown> | undefined,
  meData: undefined as { twoFactorEnabled: boolean } | undefined,
  meError: null as { message: string; data?: { code?: string } } | null,
  meFetching: false,
  meRefetch: vi.fn(),
  featuresData: undefined as { EMAIL_2FA: boolean } | undefined,
  featuresError: null as { message: string; data?: { code?: string } } | null,
  featuresFetching: false,
  featuresRefetch: vi.fn(),
  emailError: null as { message: string; data?: { code?: string } } | null,
  emailFetching: false,
  emailRefetch: vi.fn(),
  preferenceData: {
    categories: [] as NotificationPreferenceAvailability[],
    emailEnabled: true,
    emailSecondaryRecipients: false,
    emailLocale: "en",
  },
  preferenceRefetch: vi.fn(),
  preferenceError: null as { message: string; data?: { code?: string } } | null,
  preferenceReset: vi.fn(),
  stepUpMutate: vi.fn(),
  stepUpReset: vi.fn(),
  stepUpPending: false,
  stepUpOnSuccess: null as null | ((result: { sent: true; email: string }) => void),
  request: vi.fn(),
  requestReset: vi.fn(),
  requestPending: false,
  requestSuccess: null as null | ((_: unknown, input: { email: string }) => Promise<void>),
  confirm: vi.fn(),
  manage: vi.fn(),
  manageReset: vi.fn(),
  managePending: false,
  manageSuccess: null as null | (() => Promise<void>),
  requestEmailChange: vi.fn(),
  confirmEmailChange: vi.fn(),
  routerRefresh: vi.fn(),
  preferences: vi.fn(),
  program: vi.fn(),
  binding: vi.fn(),
  canEdit: true,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: mocks.routerRefresh }),
}));
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      account: {
        emailSettings: { invalidate: vi.fn() },
        me: { invalidate: vi.fn() },
      },
      tutor: { myProfile: { invalidate: vi.fn() } },
      notification: {
        list: { invalidate: vi.fn() },
        unreadCount: { invalidate: vi.fn() },
      },
    }),
    account: {
      me: {
        useQuery: () => ({
          data: mocks.meData,
          error: mocks.meError,
          isError: Boolean(mocks.meError),
          isSuccess: Boolean(mocks.meData) && !mocks.meError,
          isFetching: mocks.meFetching,
          refetch: mocks.meRefetch,
        }),
      },
      emailSettings: {
        useQuery: () => ({
          data: mocks.data,
          error: mocks.emailError,
          isError: Boolean(mocks.emailError),
          isSuccess: Boolean(mocks.data) && !mocks.emailError,
          isFetching: mocks.emailFetching,
          refetch: mocks.emailRefetch,
        }),
      },
      notificationPreferences: {
        useQuery: () => ({
          data: mocks.preferenceData,
          refetch: mocks.preferenceRefetch,
        }),
      },
      requestSecurityStepUpCode: {
        useMutation: (opts?: {
          onSuccess?: (result: { sent: true; email: string }) => void;
          onSettled?: () => void;
        }) => {
          mocks.stepUpOnSuccess = opts?.onSuccess ?? null;
          return {
            mutate: (...args: unknown[]) => {
              mocks.stepUpMutate(...args);
              opts?.onSettled?.();
            },
            reset: mocks.stepUpReset,
            isPending: mocks.stepUpPending,
            error: null,
          };
        },
      },
      requestSecondaryEmail: {
        useMutation: (opts?: {
          onSuccess?: (_: unknown, input: { email: string }) => Promise<void>;
          onSettled?: () => void;
        }) => {
          mocks.requestSuccess = opts?.onSuccess ?? null;
          return {
            mutate: (...args: unknown[]) => {
              mocks.request(...args);
              opts?.onSettled?.();
            },
            reset: mocks.requestReset,
            isPending: mocks.requestPending,
          };
        },
      },
      confirmSecondaryEmail: {
        useMutation: (opts?: { onSettled?: () => void }) => ({
          mutate: (...args: unknown[]) => {
            mocks.confirm(...args);
            opts?.onSettled?.();
          },
          reset: vi.fn(),
        }),
      },
      manageSecondaryEmail: {
        useMutation: (opts?: {
          onSuccess?: () => Promise<void>;
          onSettled?: () => void;
        }) => {
          mocks.manageSuccess = opts?.onSuccess ?? null;
          return {
            mutate: (...args: unknown[]) => {
              mocks.manage(...args);
              opts?.onSettled?.();
            },
            reset: mocks.manageReset,
            isPending: mocks.managePending,
          };
        },
      },
      requestEmailChange: {
        useMutation: () => ({ mutate: mocks.requestEmailChange, reset: vi.fn(), isPending: false }),
      },
      confirmEmailChange: {
        useMutation: () => ({ mutate: mocks.confirmEmailChange, reset: vi.fn(), isPending: false }),
      },
      setNotificationPreferences: {
        useMutation: () => ({
          mutate: mocks.preferences,
          error: mocks.preferenceError,
          reset: mocks.preferenceReset,
        }),
      },
    },
    program: {
      features: {
        useQuery: () => ({
          data: mocks.featuresData,
          error: mocks.featuresError,
          isError: Boolean(mocks.featuresError),
          isSuccess: Boolean(mocks.featuresData) && !mocks.featuresError,
          isFetching: mocks.featuresFetching,
          refetch: mocks.featuresRefetch,
        }),
      },
      resendStuckEmails: {
        useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }),
      },
      emailDeliveryStatus: {
        useQuery: () => ({
          data: {
            channels: ["SECURITY", "PROGRAM"].map((category) => ({
              category,
              state: "LOCAL",
              checkedAt: new Date("2026-10-09T03:00:00Z"),
            })),
            retrying: 0,
            failed: 0,
          },
          isFetching: false,
          refetch: vi.fn(),
        }),
      },
      emailNotificationSettings: {
        useQuery: () => ({
          data: {
            enabled: false,
            canEdit: mocks.canEdit,
            secondaryEmailBindingEnabled: true,
            deliveryAvailable: true,
            failed: 0,
          },
        }),
      },
      setEmailNotifications: { useMutation: () => ({ mutate: mocks.program }) },
      setSecondaryEmailBinding: {
        useMutation: () => ({ mutate: mocks.binding }),
      },
    },
  },
}));
import { AccountEmails, EmailPreferences } from "./account-emails";
import { ProgramEmailSettings } from "./program-email-settings";
const view = (component: React.ReactNode) =>
  render(
    <NextIntlClientProvider
      locale="en"
      messages={messages}
      timeZone="Asia/Shanghai"
    >
      {component}
    </NextIntlClientProvider>,
  );
beforeEach(() => {
  vi.clearAllMocks();
  mocks.canEdit = true;
  mocks.stepUpPending = false;
  mocks.requestPending = false;
  mocks.managePending = false;
  mocks.meData = { twoFactorEnabled: false };
  mocks.meError = null;
  mocks.meFetching = false;
  mocks.meRefetch.mockReset().mockImplementation(async () => ({
    isSuccess: Boolean(mocks.meData) && !mocks.meError,
    data: mocks.meData,
  }));
  mocks.featuresData = { EMAIL_2FA: true };
  mocks.featuresError = null;
  mocks.featuresFetching = false;
  mocks.featuresRefetch.mockReset().mockImplementation(async () => ({
    isSuccess: Boolean(mocks.featuresData) && !mocks.featuresError,
    data: mocks.featuresData,
  }));
  mocks.stepUpPending = false;
  mocks.emailError = null;
  mocks.emailFetching = false;
  mocks.emailRefetch.mockReset().mockImplementation(async () => ({
    isSuccess: true,
    data: mocks.data,
  }));
  mocks.preferenceError = null;
  mocks.preferenceReset.mockReset();
  mocks.preferenceRefetch.mockReset().mockImplementation(async () => ({
    isSuccess: true,
    data: mocks.preferenceData,
  }));
  mocks.preferenceData = {
    categories: notificationCategories.map((category) => ({
      category,
      badgeEnabled: true,
      emailEnabled: false,
      badgeAvailable: category !== "reminders",
      emailEditable: true,
    })),
    emailEnabled: true,
    emailSecondaryRecipients: false,
    emailLocale: "en",
  };
  mocks.data = {
    email: "primary@example.test",
    emails: [
      { email: "primary@example.test", verifiedAt: new Date() },
      { email: "secondary@example.test", verifiedAt: new Date() },
      { email: "pending@example.test", verifiedAt: null },
    ],
    enabled: true,
    secondaryEmailBindingEnabled: true,
    deliveryAvailable: true,
    emailSecurity: true,
    canReceiveReviewRequests: true,
    emailMessages: false,
    emailInfo: false,
    emailReviewRequests: false,
    emailEventReminders: false,
    emailSecondaryRecipients: false,
  };
});
afterEach(cleanup);

it("requires a password to promote/remove/add while leaving code entry available", () => {
  view(<AccountEmails />);
  expect(
    screen.getByRole("button", { name: "Remove" }).className,
  ).toContain("btn-danger");
  expect(
    screen.getByRole("button", { name: "Cancel pending" }).className,
  ).toContain("btn-danger");
  expect(
    screen
      .getByRole("button", { name: "Make primary" })
      .hasAttribute("disabled"),
  ).toBe(true);
  fireEvent.change(screen.getByLabelText("Current password"), {
    target: { value: "synthetic-password" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Make primary" }));
  expect(mocks.manage).toHaveBeenCalledWith({
    email: "secondary@example.test",
    currentPassword: "synthetic-password",
    action: "primary",
  });
  fireEvent.change(screen.getByLabelText("Add a secondary email"), {
    target: { value: "new@example.test" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: "Send verification code" }),
  );
  expect(mocks.request).toHaveBeenCalledWith({
    email: "new@example.test",
    currentPassword: "synthetic-password",
  });
});

it.each([
  ["00-12", "0012"],
  ["abcde", "ABCDE"],
])(
  "verifies code %s for the selected pending address and scopes cancellation to it",
  (draft, code) => {
    view(<AccountEmails />);
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));
    fireEvent.change(
      screen.getByRole("textbox", {
        name: (name) => name.startsWith(messages.codes.emailLabel),
      }),
      { target: { value: draft } },
    );
    fireEvent.click(screen.getAllByRole("button", { name: "Verify" })[1]!);
    expect(mocks.confirm).toHaveBeenCalledWith({
      email: "pending@example.test",
      code,
    });
    fireEvent.change(screen.getByLabelText("Current password"), {
      target: { value: "synthetic-password" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel pending" }));
    expect(mocks.manage).toHaveBeenCalledWith({
      email: "pending@example.test",
      currentPassword: "synthetic-password",
      action: "remove",
    });
  },
);

it("saves badge and email categories independently", () => {
  view(<EmailPreferences />);
  const t = messages.notificationPreferences;
  fireEvent.click(
    screen.getByRole("checkbox", {
      name: t.badgeFor.replace("{category}", t.categories.tutoring),
    }),
  );
  fireEvent.click(
    screen.getByRole("checkbox", {
      name: t.emailFor.replace("{category}", t.categories.attendance),
    }),
  );
  fireEvent.click(screen.getByRole("checkbox", { name: /Include verified/ }));
  fireEvent.click(screen.getByRole("button", { name: "Save preferences" }));
  expect(mocks.preferences).toHaveBeenCalledWith({
    expectedLocks: notificationCategories.map((category) => ({
      category,
      badgeLocked: false,
      emailLocked: false,
    })),
    categories: [
      {
        category: "tutoring",
        badgeEnabled: false,
        expectedBadgeEnabled: true,
      },
      {
        category: "attendance",
        emailEnabled: true,
        expectedEmailEnabled: false,
      },
    ],
    emailSecondaryRecipients: true,
    expectedEmailSecondaryRecipients: false,
  });
});

it.each(["en", "zh"] as const)(
  "labels every available channel and group heading in %s",
  (locale) => {
    const catalog = locale === "zh" ? zh : messages;
    render(
      <NextIntlClientProvider
        locale={locale}
        messages={catalog}
        timeZone="Asia/Shanghai"
      >
        <EmailPreferences />
      </NextIntlClientProvider>,
    );
    for (const group of Object.values(catalog.notificationPreferences.groups)) {
      expect(screen.getByRole("heading", { name: group.title })).toBeTruthy();
    }
    for (const category of notificationCategories) {
      const label = catalog.notificationPreferences.categories[category];
      expect(
        screen.getByRole("checkbox", {
          name: catalog.notificationPreferences.emailFor.replace(
            "{category}",
            label,
          ),
        }),
      ).toBeTruthy();
      if (category !== "reminders")
        expect(
          screen.getByRole("checkbox", {
            name: catalog.notificationPreferences.badgeFor.replace(
              "{category}",
              label,
            ),
          }),
        ).toBeTruthy();
    }
    expect(
      screen.getByText(catalog.notificationPreferences.emailOnly),
    ).toBeTruthy();
    expect(
      screen.getByText(catalog.notificationPreferences.essential),
    ).toBeTruthy();
  },
);

it.each(["en", "zh"] as const)(
  "keeps required choices ticked in gray and disabled with screen-reader reasons in %s",
  (locale) => {
    const catalog = locale === "zh" ? zh : messages;
    mocks.preferenceData.categories = mocks.preferenceData.categories.map(
      (row) =>
        row.category === "messages"
          ? { ...row, badgeLocked: true, emailLocked: true }
          : row,
    );
    render(
      <NextIntlClientProvider locale={locale} messages={catalog}>
        <EmailPreferences />
      </NextIntlClientProvider>,
    );
    expect(
      screen.queryByText(catalog.notificationPreferences.lockedShort),
    ).toBeNull();
    for (const pattern of [
      catalog.notificationPreferences.badgeFor,
      catalog.notificationPreferences.emailFor,
    ]) {
      const field = screen.getByRole<HTMLInputElement>("checkbox", {
        name: pattern.replace(
          "{category}",
          catalog.notificationPreferences.categories.messages,
        ),
      });
      expect(field.disabled).toBe(true);
      expect(field.checked).toBe(true);
      expect(field.classList.contains("checkbox-required")).toBe(true);
      const reason = document.getElementById(
        field.getAttribute("aria-describedby")!,
      );
      expect(reason?.textContent).toBe(catalog.notificationPreferences.locked);
      expect(reason?.classList.contains("sr-only")).toBe(true);
    }
  },
);

it("stages global and per-group bulk toggles without altering locked or unpermitted channels", () => {
  const t = messages.notificationPreferences;
  mocks.preferenceData.categories = mocks.preferenceData.categories.map(
    (row) =>
      row.category === "messages"
        ? { ...row, badgeLocked: true, emailLocked: true, emailEnabled: true }
        : row.category === "reviews" || row.category === "management"
          ? { ...row, emailEditable: false, permitted: false }
          : row,
  );
  view(<EmailPreferences />);
  // Unpermitted staff categories and their empty group are hidden rather than teased.
  expect(
    screen.queryByRole("heading", { name: t.groups.staffManagement.title }),
  ).toBeNull();
  expect(
    screen.queryByRole("checkbox", {
      name: t.emailFor.replace("{category}", t.categories.reviews),
    }),
  ).toBeNull();
  // Global mute optional badges keeps locked messages badge ON and mutes others.
  fireEvent.click(screen.getByRole("button", { name: t.allBadgesOff }));
  expect(
    screen.getByRole<HTMLInputElement>("checkbox", {
      name: t.badgeFor.replace("{category}", t.categories.messages),
    }).checked,
  ).toBe(true);
  expect(
    screen.getByRole<HTMLInputElement>("checkbox", {
      name: t.badgeFor.replace("{category}", t.categories.announcements),
    }).checked,
  ).toBe(false);
  // Global enable all emails turns on every visible editable email while leaving hidden staff categories untouched.
  fireEvent.click(screen.getByRole("button", { name: t.allEmailsOn }));
  expect(
    screen.getByRole<HTMLInputElement>("checkbox", {
      name: t.emailFor.replace("{category}", t.categories.tutoring),
    }).checked,
  ).toBe(true);
  expect(mocks.preferences).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: t.save }));
  expect(mocks.preferences).toHaveBeenCalledWith(
    expect.objectContaining({
      categories: notificationCategories
        .filter((category) => category !== "reviews" && category !== "management")
        .filter((category) => category !== "messages")
        .map((category) => ({
          category,
          ...(category !== "reminders"
            ? { badgeEnabled: false, expectedBadgeEnabled: true }
            : {}),
          emailEnabled: true,
          expectedEmailEnabled: false,
        })),
    }),
  );
});

it("binds a personal draft to its original locks when an admin unlocks a category", () => {
  const t = messages.notificationPreferences;
  mocks.preferenceData.categories = mocks.preferenceData.categories.map(
    (row) =>
      row.category === "messages"
        ? { ...row, emailLocked: true, emailEnabled: true }
        : row,
  );
  const rendered = view(<EmailPreferences />);
  fireEvent.click(
    screen.getByRole("checkbox", {
      name: t.badgeFor.replace("{category}", t.categories.tutoring),
    }),
  );
  mocks.preferenceData.categories = mocks.preferenceData.categories.map(
    (row) =>
      row.category === "messages"
        ? { ...row, emailLocked: false, emailEnabled: false }
        : row,
  );
  rendered.rerender(
    <NextIntlClientProvider locale="en" messages={messages}>
      <EmailPreferences />
    </NextIntlClientProvider>,
  );
  fireEvent.click(
    screen.getByRole("button", { name: messages.notificationPreferences.save }),
  );
  expect(mocks.preferences).toHaveBeenCalledWith(
    expect.objectContaining({
      expectedLocks: notificationCategories.map((category) => ({
        category,
        badgeLocked: false,
        emailLocked: category === "messages",
      })),
    }),
  );
});

it("keeps badge preferences editable when optional email is disabled", () => {
  const t = messages.notificationPreferences;
  mocks.preferenceData.emailEnabled = false;
  mocks.preferenceData.categories = mocks.preferenceData.categories.map(
    (row) => ({ ...row, emailEditable: false }),
  );
  view(<EmailPreferences />);
  expect(
    screen.getByText(messages.notificationPreferences.disabled),
  ).toBeTruthy();
  expect(
    screen
      .getByRole("checkbox", {
        name: t.emailFor.replace("{category}", t.categories.tutoring),
      })
      .matches(":disabled"),
  ).toBe(true);
  expect(
    screen.getByRole("button", { name: t.allEmailsOn }).matches(":disabled"),
  ).toBe(true);
  expect(screen.queryByText(t.reviewersOnly)).toBeNull();
  fireEvent.click(
    screen.getByRole("checkbox", {
      name: t.badgeFor.replace("{category}", t.categories.tutoring),
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Save preferences" }));
  expect(mocks.preferences).toHaveBeenCalledWith({
    expectedLocks: notificationCategories.map((category) => ({
      category,
      badgeLocked: false,
      emailLocked: false,
    })),
    categories: [
      {
        category: "tutoring",
        badgeEnabled: false,
        expectedBadgeEnabled: true,
      },
    ],
  });
});

it("hides unpermitted staff categories instead of teasing them with disabled controls", () => {
  const t = messages.notificationPreferences;
  mocks.preferenceData.categories = mocks.preferenceData.categories.map(
    (row) =>
      row.category === "reviews"
        ? { ...row, emailEditable: false, permitted: false }
        : row.category === "management"
          ? { ...row, permitted: false }
          : row,
  );
  view(<EmailPreferences />);
  expect(
    screen.queryByRole("heading", { name: t.groups.staffManagement.title }),
  ).toBeNull();
  expect(
    screen.queryByRole("checkbox", {
      name: t.emailFor.replace("{category}", t.categories.reviews),
    }),
  ).toBeNull();
  expect(
    screen.queryByRole("checkbox", {
      name: t.badgeFor.replace("{category}", t.categories.reviews),
    }),
  ).toBeNull();
  expect(
    screen.queryByRole("checkbox", {
      name: t.badgeFor.replace("{category}", t.categories.management),
    }),
  ).toBeNull();
  expect(
    screen.queryByRole("checkbox", {
      name: t.badgeFor.replace("{category}", t.categories.reminders),
    }),
  ).toBeNull();
});

it("does not submit a stale email enabling draft after the global gate closes", () => {
  const t = messages.notificationPreferences;
  const rendered = view(<EmailPreferences />);
  fireEvent.click(
    screen.getByRole("checkbox", {
      name: t.emailFor.replace("{category}", t.categories.reviews),
    }),
  );
  mocks.preferenceData = {
    ...mocks.preferenceData,
    emailEnabled: false,
    categories: mocks.preferenceData.categories.map((row) => ({
      ...row,
      emailEditable: false,
    })),
  };
  rendered.rerender(
    <NextIntlClientProvider
      locale="en"
      messages={messages}
      timeZone="Asia/Shanghai"
    >
      <EmailPreferences />
    </NextIntlClientProvider>,
  );
  fireEvent.click(
    screen.getByRole("checkbox", {
      name: t.badgeFor.replace("{category}", t.categories.reviews),
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Save preferences" }));
  expect(mocks.preferences).toHaveBeenCalledWith({
    expectedLocks: notificationCategories.map((category) => ({
      category,
      badgeLocked: false,
      emailLocked: false,
    })),
    categories: [
      {
        category: "reviews",
        badgeEnabled: false,
        expectedBadgeEnabled: true,
      },
    ],
  });
});
it.each(["en", "zh"] as const)(
  "saves the selected email language independently from the %s website language",
  (locale) => {
    const catalog = locale === "zh" ? zh : messages;
    render(
      <NextIntlClientProvider
        locale={locale}
        messages={catalog}
        timeZone="Asia/Shanghai"
      >
        <EmailPreferences />
      </NextIntlClientProvider>,
    );
    const language = screen.getByRole<HTMLSelectElement>("combobox", {
      name: catalog.emailPreferences.language,
    });
    expect(language.value).toBe("en");
    fireEvent.change(language, { target: { value: "zh" } });
    expect(mocks.preferences).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", {
        name: catalog.notificationPreferences.save,
      }),
    );
    expect(mocks.preferences).toHaveBeenCalledWith(
      expect.objectContaining({ emailLocale: "zh" }),
    );
  },
);

it("keeps email language editable when optional email is off and Cancel restores the saved choice", () => {
  mocks.preferenceData.emailEnabled = false;
  mocks.preferenceData.categories = mocks.preferenceData.categories.map(
    (row) => ({ ...row, emailEditable: false }),
  );
  view(<EmailPreferences />);
  const language = screen.getByRole<HTMLSelectElement>("combobox", {
    name: messages.emailPreferences.language,
  });
  expect(language.matches(":disabled")).toBe(false);
  fireEvent.change(language, { target: { value: "zh" } });
  fireEvent.click(
    screen.getByRole("button", { name: messages.uiPatterns.cancel }),
  );
  expect(language.value).toBe("en");
  expect(mocks.preferences).not.toHaveBeenCalled();
  fireEvent.change(language, { target: { value: "zh" } });
  fireEvent.click(
    screen.getByRole("button", { name: messages.notificationPreferences.save }),
  );
  expect(mocks.preferences).toHaveBeenCalledWith(
    expect.objectContaining({ emailLocale: "zh" }),
  );
  expect(mocks.preferences.mock.calls[0]![0]).not.toHaveProperty(
    "emailSecondaryRecipients",
  );
});

it.each([true, false])(
  "keeps the language choice available under all channel locks with global email=%s",
  (emailEnabled) => {
    mocks.preferenceData.emailEnabled = emailEnabled;
    mocks.preferenceData.categories = mocks.preferenceData.categories.map(
      (row) => ({
        ...row,
        badgeLocked: row.badgeAvailable,
        emailLocked: true,
        emailEditable: false,
      }),
    );
    view(<EmailPreferences />);
    const language = screen.getByRole<HTMLSelectElement>("combobox", {
      name: messages.emailPreferences.language,
    });
    expect(language.matches(":disabled")).toBe(false);
    expect(
      screen.getByRole<HTMLInputElement>("checkbox", {
        name: "Private messages: email",
      }).checked,
    ).toBe(true);
    expect(
      screen
        .getByRole("checkbox", { name: "Private messages: email" })
        .matches(":disabled"),
    ).toBe(true);
    fireEvent.change(language, { target: { value: "zh" } });
    fireEvent.click(
      screen.getByRole("button", {
        name: messages.notificationPreferences.save,
      }),
    );
    expect(mocks.preferences).toHaveBeenCalledWith(
      expect.objectContaining({
        emailLocale: "zh",
        expectedLocks: notificationCategories.map((category) => ({
          category,
          badgeLocked: category !== "reminders",
          emailLocked: true,
        })),
      }),
    );
    if (!emailEnabled)
      expect(mocks.preferences.mock.calls[0]![0]).not.toHaveProperty(
        "emailSecondaryRecipients",
      );
  },
);

it("binds a language-only draft to the original locks through an administrative unlock", () => {
  mocks.preferenceData.categories = mocks.preferenceData.categories.map(
    (row) =>
      row.category === "messages"
        ? { ...row, emailLocked: true, emailEnabled: true }
        : row,
  );
  const rendered = view(<EmailPreferences />);
  fireEvent.change(
    screen.getByRole("combobox", { name: messages.emailPreferences.language }),
    { target: { value: "zh" } },
  );
  mocks.preferenceData.categories = mocks.preferenceData.categories.map(
    (row) =>
      row.category === "messages"
        ? { ...row, emailLocked: false, emailEnabled: false }
        : row,
  );
  rendered.rerender(
    <NextIntlClientProvider locale="en" messages={messages}>
      <EmailPreferences />
    </NextIntlClientProvider>,
  );
  fireEvent.click(
    screen.getByRole("button", { name: messages.notificationPreferences.save }),
  );
  expect(mocks.preferences).toHaveBeenCalledWith(
    expect.objectContaining({
      emailLocale: "zh",
      expectedEmailLocale: "en",
      categories: [],
      expectedLocks: notificationCategories.map((category) => ({
        category,
        badgeLocked: false,
        emailLocked: category === "messages",
      })),
    }),
  );
  expect(mocks.preferences.mock.calls[0]![0]).not.toHaveProperty(
    "emailSecondaryRecipients",
  );
});

it("submits only language changes from a language-only draft so another tab's opt-out or secondary-delivery edit survives (#1485)", () => {
  mocks.preferenceData = {
    ...mocks.preferenceData,
    emailSecondaryRecipients: true,
    categories: mocks.preferenceData.categories.map((row) =>
      row.category === "messages" ? { ...row, emailEnabled: true } : row,
    ),
  };
  const rendered = view(<EmailPreferences />);
  const language = screen.getByRole<HTMLSelectElement>("combobox", {
    name: messages.emailPreferences.language,
  });
  fireEvent.change(language, { target: { value: "zh" } });
  fireEvent.click(
    screen.getByRole("button", { name: messages.notificationPreferences.save }),
  );
  const payload = mocks.preferences.mock.calls[0]![0] as Record<
    string,
    unknown
  >;
  expect(payload).toEqual({
    expectedLocks: notificationCategories.map((category) => ({
      category,
      badgeLocked: false,
      emailLocked: false,
    })),
    categories: [],
    emailLocale: "zh",
    expectedEmailLocale: "en",
  });
  expect(payload).not.toHaveProperty("emailSecondaryRecipients");

  // Live background refetch from another tab updates untouched channels while keeping the language draft.
  mocks.preferenceData = {
    ...mocks.preferenceData,
    emailSecondaryRecipients: false,
    categories: mocks.preferenceData.categories.map((row) =>
      row.category === "messages" ? { ...row, emailEnabled: false } : row,
    ),
  };
  rendered.rerender(
    <NextIntlClientProvider
      locale="en"
      messages={messages}
      timeZone="Asia/Shanghai"
    >
      <EmailPreferences />
    </NextIntlClientProvider>,
  );
  expect(language.value).toBe("zh");
  expect(
    screen.getByRole<HTMLInputElement>("checkbox", {
      name: "Private messages: email",
    }).checked,
  ).toBe(false);
  expect(
    screen.getByRole<HTMLInputElement>("checkbox", {
      name: /Include verified/,
    }).checked,
  ).toBe(false);
});

it("submits only touched opt-out or secondary-delivery edits without overwriting concurrent language changes (#1485)", () => {
  mocks.preferenceData = {
    ...mocks.preferenceData,
    emailLocale: "en",
    emailSecondaryRecipients: true,
    categories: mocks.preferenceData.categories.map((row) =>
      row.category === "messages" ? { ...row, emailEnabled: true } : row,
    ),
  };
  view(<EmailPreferences />);
  fireEvent.click(
    screen.getByRole("checkbox", { name: "Private messages: email" }),
  );
  fireEvent.click(screen.getByRole("checkbox", { name: /Include verified/ }));
  fireEvent.click(
    screen.getByRole("button", { name: messages.notificationPreferences.save }),
  );
  const payload = mocks.preferences.mock.calls[0]![0] as Record<
    string,
    unknown
  >;
  expect(payload).toEqual({
    expectedLocks: notificationCategories.map((category) => ({
      category,
      badgeLocked: false,
      emailLocked: false,
    })),
    categories: [
      {
        category: "messages",
        emailEnabled: false,
        expectedEmailEnabled: true,
      },
    ],
    emailSecondaryRecipients: false,
    expectedEmailSecondaryRecipients: true,
  });
  expect(payload).not.toHaveProperty("emailLocale");
});

it("avoids snap-back when re-enabling a field after a mid-draft background refetch matches the draft, and clears CONFLICT on Retry recovery (#1485)", async () => {
  mocks.preferenceData = {
    ...mocks.preferenceData,
    categories: mocks.preferenceData.categories.map((row) =>
      row.category === "messages" ? { ...row, emailEnabled: true } : row,
    ),
  };
  const rendered = view(<EmailPreferences />);
  const checkbox = screen.getByRole<HTMLInputElement>("checkbox", {
    name: "Private messages: email",
  });
  // Uncheck in Tab A -> draft records { value: false, baseline: true }.
  fireEvent.click(checkbox);
  expect(checkbox.checked).toBe(false);

  // Tab B also disables messages email and saves; Tab A receives a background refetch.
  mocks.preferenceData = {
    ...mocks.preferenceData,
    categories: mocks.preferenceData.categories.map((row) =>
      row.category === "messages" ? { ...row, emailEnabled: false } : row,
    ),
  };
  rendered.rerender(
    <NextIntlClientProvider
      locale="en"
      messages={messages}
      timeZone="Asia/Shanghai"
    >
      <EmailPreferences />
    </NextIntlClientProvider>,
  );

  // Clicking the checkbox to opt back in must immediately check it (no snap-back) and rebase expectedEmailEnabled to false.
  fireEvent.click(checkbox);
  expect(checkbox.checked).toBe(true);
  fireEvent.click(
    screen.getByRole("button", { name: messages.notificationPreferences.save }),
  );
  expect(mocks.preferences).toHaveBeenCalledWith(
    expect.objectContaining({
      categories: [
        {
          category: "messages",
          emailEnabled: true,
          expectedEmailEnabled: false,
        },
      ],
    }),
  );

  // Simulate a personal-settings CONFLICT -> Reload fails once -> Retry succeeds and resets the mutation error.
  mocks.preferenceError = {
    message:
      "Your notification settings changed in another session. Reload your settings before saving.",
    data: { code: "CONFLICT" },
  };
  mocks.preferenceRefetch
    .mockRejectedValueOnce(new Error("Offline"))
    .mockResolvedValueOnce({ isSuccess: true, data: mocks.preferenceData });
  rendered.rerender(
    <NextIntlClientProvider
      locale="en"
      messages={messages}
      timeZone="Asia/Shanghai"
    >
      <EmailPreferences />
    </NextIntlClientProvider>,
  );
  const reloadBtn = screen.getByRole("button", {
    name: messages.notificationPreferences.reload,
  });
  fireEvent.click(reloadBtn);
  expect(
    await screen.findByText(messages.notificationPreferences.reloadFailed),
  ).toBeTruthy();
  expect(mocks.preferenceReset).not.toHaveBeenCalled();

  fireEvent.click(
    screen.getByRole("button", { name: messages.uiPatterns.retry }),
  );
  await vi.waitFor(() =>
    expect(mocks.preferenceReset).toHaveBeenCalledTimes(1),
  );
});
it("blocks additions and pending verification while keeping existing addresses manageable", () => {
  mocks.data = { ...mocks.data, secondaryEmailBindingEnabled: false };
  view(<AccountEmails />);
  expect(screen.getByText(/binding is disabled/)).toBeTruthy();
  expect(screen.queryByLabelText("Add a secondary email")).toBeNull();
  expect(
    screen.getByRole("button", { name: "Verify" }).hasAttribute("disabled"),
  ).toBe(true);
  fireEvent.change(screen.getByLabelText("Current password"), {
    target: { value: "synthetic-password" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  expect(mocks.manage).toHaveBeenCalledWith({
    email: "secondary@example.test",
    currentPassword: "synthetic-password",
    action: "remove",
  });
  expect(screen.getByText(/Secondary emails are optional/)).toBeTruthy();
  expect(screen.getByText(messages.emailChange.title)).toBeTruthy();
});

it("refreshes the server shell after promoting a verified secondary email to primary", async () => {
  mocks.routerRefresh.mockClear();
  view(<AccountEmails />);
  fireEvent.change(screen.getByLabelText("Current password"), {
    target: { value: "synthetic-password" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Make primary" }));
  expect(mocks.manage).toHaveBeenCalledWith({
    email: "secondary@example.test",
    currentPassword: "synthetic-password",
    action: "primary",
  });
  await act(async () => {
    await mocks.manageSuccess?.();
  });
  expect(mocks.routerRefresh).toHaveBeenCalledOnce();
});

it("renders denied state, load/refresh Retry, and post-save refresh recovery in AccountEmails without replaying writes", async () => {
  // 1. Authoritative denial -> StatePanel kind="denied" with Retry.
  mocks.data = undefined;
  mocks.emailError = { message: "Forbidden", data: { code: "FORBIDDEN" } };
  const first = view(<AccountEmails />);
  expect(screen.getByText(messages.participantRecovery.accessDenied)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: messages.uiPatterns.retry }));
  expect(mocks.emailRefetch).toHaveBeenCalledTimes(1);
  first.unmount();

  // 2. Initial load error -> QueryFeedback with Retry.
  mocks.emailError = { message: "Network offline" };
  const second = view(<AccountEmails />);
  expect(screen.getByText(messages.participantRecovery.loadFailed)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: messages.uiPatterns.retry }));
  expect(mocks.emailRefetch).toHaveBeenCalledTimes(2);
  second.unmount();

  // 3. Post-save refresh failure -> warning notice + Retry without replaying manage.mutate.
  mocks.emailError = null;
  mocks.data = {
    email: "primary@example.test",
    emails: [
      { email: "primary@example.test", verifiedAt: new Date() },
      { email: "secondary@example.test", verifiedAt: new Date() },
    ],
    enabled: true,
    secondaryEmailBindingEnabled: true,
    deliveryAvailable: true,
  };
  mocks.emailRefetch
    .mockRejectedValueOnce(new Error("Refresh timeout"))
    .mockResolvedValueOnce({ isSuccess: true, data: mocks.data });
  view(<AccountEmails />);
  fireEvent.change(screen.getByLabelText("Current password"), {
    target: { value: "synthetic-password" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Make primary" }));
  expect(mocks.manage).toHaveBeenCalledTimes(1);
  await act(async () => {
    await mocks.manageSuccess?.();
  });
  expect(await screen.findByText(messages.participantRecovery.refreshFailed)).toBeTruthy();
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Make primary" }).disabled,
  ).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: messages.uiPatterns.retry }));
  await vi.waitFor(() =>
    expect(screen.queryByText(messages.participantRecovery.refreshFailed)).toBeNull(),
  );
  expect(mocks.manage).toHaveBeenCalledTimes(1);
});

it("supports accounts without secondary addresses and does not offer a security opt-out", () => {
  mocks.data = {
    ...mocks.data,
    emails: [{ email: "primary@example.test", verifiedAt: new Date() }],
  };
  view(
    <>
      <AccountEmails />
      <EmailPreferences />
    </>,
  );
  expect(screen.getByText("primary@example.test")).toBeTruthy();
  expect(screen.queryByRole("checkbox", { name: /Security/ })).toBeNull();
  expect(
    screen
      .getByRole("checkbox", { name: "Private messages: email" })
      .hasAttribute("disabled"),
  ).toBe(false);
});

it("saves binding availability independently of the notification gate", () => {
  view(<ProgramEmailSettings />);
  fireEvent.click(
    screen.getByRole("checkbox", { name: "Allow secondary-email binding" }),
  );
  expect(mocks.binding).toHaveBeenCalledWith({
    enabled: false,
    expectedEnabled: true,
  });
  expect(mocks.program).not.toHaveBeenCalled();
});

it("shows read-only program availability without admin controls", () => {
  mocks.canEdit = false;
  view(<ProgramEmailSettings />);
  expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
  expect(screen.getByText("Secondary-Email Binding")).toBeTruthy();
});

it("lets admins enable immediately with the current value for conflict checking", () => {
  view(<ProgramEmailSettings />);
  fireEvent.click(
    screen.getByRole("checkbox", { name: "Enable email notifications" }),
  );
  expect(mocks.program).toHaveBeenCalledWith({
    enabled: true,
    expectedEnabled: false,
  });
});

it("keeps #associated-emails and #notification-preferences section anchors mounted during loading and denial (#1086)", () => {
  mocks.data = undefined;
  mocks.emailError = null;
  const origPref = mocks.preferenceData;
  (mocks as { preferenceData: unknown }).preferenceData = undefined;
  try {
    const rendered = view(
      <>
        <AccountEmails />
        <EmailPreferences />
      </>,
    );
    const emailsSection = document.getElementById("associated-emails");
    const prefsSection = document.getElementById("notification-preferences");
    expect(emailsSection?.tagName).toBe("SECTION");
    expect(emailsSection?.className).toContain("scroll-mt-24");
    expect(prefsSection?.tagName).toBe("SECTION");
    expect(prefsSection?.className).toContain("scroll-mt-24");

    mocks.emailError = { message: "Denied", data: { code: "FORBIDDEN" } };
    rendered.rerender(
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={messages}>
        <AccountEmails />
        <EmailPreferences />
      </NextIntlClientProvider>,
    );
    expect(document.getElementById("associated-emails")).not.toBeNull();
    expect(document.getElementById("notification-preferences")).not.toBeNull();
  } finally {
    (mocks as { preferenceData: unknown }).preferenceData = origPref;
  }
});

it("focuses the detached Current password input when add-email submits with a valid email and empty password (#1119)", () => {
  view(<AccountEmails />);
  const emailInput = screen.getByLabelText<HTMLInputElement>(
    messages.accountEmails.addLabel,
  );
  const passwordInput = screen.getByLabelText<HTMLInputElement>(
    messages.accountEmails.password,
  );
  fireEvent.change(emailInput, { target: { value: "new@example.test" } });
  fireEvent.click(
    screen.getByRole("button", { name: messages.accountEmails.add }),
  );
  expect(mocks.request).not.toHaveBeenCalled();
  expect(passwordInput.getAttribute("aria-invalid")).toBe("true");
  expect(screen.getByText(messages.formValidation.enterPassword)).toBeTruthy();
  expect(document.activeElement).toBe(passwordInput);
});

it("focuses the add-email input when password is provided and email is invalid (#1119)", () => {
  view(<AccountEmails />);
  const emailInput = screen.getByLabelText<HTMLInputElement>(
    messages.accountEmails.addLabel,
  );
  const passwordInput = screen.getByLabelText<HTMLInputElement>(
    messages.accountEmails.password,
  );
  fireEvent.change(passwordInput, { target: { value: "synthetic-password" } });
  fireEvent.change(emailInput, { target: { value: "not-an-email" } });
  fireEvent.click(
    screen.getByRole("button", { name: messages.accountEmails.add }),
  );
  expect(mocks.request).not.toHaveBeenCalled();
  expect(emailInput.getAttribute("aria-invalid")).toBe("true");
  expect(screen.getByText(messages.formValidation.enterValidEmail)).toBeTruthy();
  expect(document.activeElement).toBe(emailInput);
});

it("wires security step-up with resend and cancel for adding, promoting, and removing secondary emails when login 2FA is active", async () => {
  mocks.meData = { twoFactorEnabled: true };
  mocks.featuresData = { EMAIL_2FA: true };
  view(<AccountEmails />);

  const passwordInput = screen.getByLabelText<HTMLInputElement>(
    messages.accountEmails.password,
  );
  fireEvent.change(passwordInput, { target: { value: "synthetic-password" } });

  // 1. Adding a secondary email triggers request_secondary_email step-up.
  fireEvent.change(screen.getByLabelText(messages.accountEmails.addLabel), {
    target: { value: "added2fa@example.test" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: messages.accountEmails.add }),
  );
  expect(mocks.stepUpMutate).toHaveBeenCalledWith({
    operation: "request_secondary_email",
    currentPassword: "synthetic-password",
  });
  expect(mocks.request).not.toHaveBeenCalled();

  await act(async () => {
    mocks.stepUpOnSuccess?.({ sent: true, email: "p***@example.test" });
  });
  expect(screen.getByText(/p\*\*\*@example\.test/)).toBeTruthy();

  // Resend triggers a fresh step-up code.
  fireEvent.click(
    screen.getByRole("button", { name: messages.accountEmails.resend }),
  );
  expect(mocks.stepUpMutate).toHaveBeenCalledTimes(2);

  // Cancel dismisses the step-up prompt.
  fireEvent.click(
    screen.getByRole("button", { name: messages.uiPatterns.cancel }),
  );
  expect(screen.queryByText(/p\*\*\*@example\.test/)).toBeNull();

  // Re-submit Add, enter 6-digit code, and confirm requestSecondaryEmail receives stepUpCode.
  fireEvent.click(
    screen.getByRole("button", { name: messages.accountEmails.add }),
  );
  await act(async () => {
    mocks.stepUpOnSuccess?.({ sent: true, email: "p***@example.test" });
  });
  const stepUpBox = screen.getByRole<HTMLInputElement>("textbox", {
    name: (name) => name.startsWith(messages.codes.emailLabel),
  });
  fireEvent.change(stepUpBox, { target: { value: "112233" } });
  fireEvent.click(
    screen.getByRole("button", { name: messages.accountEmails.stepUpConfirm }),
  );
  expect(mocks.request).toHaveBeenCalledWith({
    email: "added2fa@example.test",
    currentPassword: "synthetic-password",
    stepUpCode: "112233",
  });
  await act(async () => {
    await mocks.requestSuccess?.({ ok: true }, { email: "added2fa@example.test" });
  });

  // 2. Promoting a secondary email triggers manage_secondary_email step-up.
  fireEvent.change(passwordInput, { target: { value: "synthetic-password" } });
  fireEvent.click(
    screen.getByRole("button", { name: messages.accountEmails.makePrimary }),
  );
  expect(mocks.stepUpMutate).toHaveBeenLastCalledWith({
    operation: "manage_secondary_email",
    currentPassword: "synthetic-password",
  });
  expect(mocks.manage).not.toHaveBeenCalled();
  await act(async () => {
    mocks.stepUpOnSuccess?.({ sent: true, email: "p***@example.test" });
  });
  const promoteStepUpBoxes = screen.getAllByRole<HTMLInputElement>("textbox", {
    name: (name) => name.startsWith(messages.codes.emailLabel),
  });
  expect(promoteStepUpBoxes).toHaveLength(1);
  fireEvent.change(promoteStepUpBoxes[0]!, { target: { value: "445566" } });
  fireEvent.click(
    screen.getByRole("button", { name: messages.accountEmails.stepUpConfirm }),
  );
  expect(mocks.manage).toHaveBeenCalledWith({
    email: "secondary@example.test",
    currentPassword: "synthetic-password",
    action: "primary",
    stepUpCode: "445566",
  });
  await act(async () => {
    await mocks.manageSuccess?.();
  });

  // 3. Removing a secondary email triggers manage_secondary_email step-up.
  fireEvent.change(passwordInput, { target: { value: "synthetic-password" } });
  fireEvent.click(
    screen.getByRole("button", { name: messages.accountEmails.remove }),
  );
  expect(mocks.stepUpMutate).toHaveBeenLastCalledWith({
    operation: "manage_secondary_email",
    currentPassword: "synthetic-password",
  });
  await act(async () => {
    mocks.stepUpOnSuccess?.({ sent: true, email: "p***@example.test" });
  });
  const removeStepUpBox = screen.getByRole<HTMLInputElement>("textbox", {
    name: (name) => name.startsWith(messages.codes.emailLabel),
  });
  fireEvent.change(removeStepUpBox, { target: { value: "778899" } });
  fireEvent.click(
    screen.getByRole("button", { name: messages.accountEmails.stepUpConfirm }),
  );
  expect(mocks.manage).toHaveBeenLastCalledWith({
    email: "secondary@example.test",
    currentPassword: "synthetic-password",
    action: "remove",
    stepUpCode: "778899",
  });
});

it("freezes initiating controls, shows pending action/target, and hides mailbox verification during secondary-address resend step-up until cancelled", async () => {
  mocks.meData = { twoFactorEnabled: true };
  mocks.featuresData = { EMAIL_2FA: true };
  view(<AccountEmails />);

  const passwordInput = screen.getByLabelText<HTMLInputElement>(
    messages.accountEmails.password,
  );
  const addInput = screen.getByLabelText<HTMLInputElement>(
    messages.accountEmails.addLabel,
  );
  fireEvent.change(passwordInput, { target: { value: "synthetic-password" } });

  // Open the mailbox-verification form for the pending secondary address.
  fireEvent.click(
    screen.getByRole("button", { name: messages.accountEmails.verify }),
  );
  expect(
    screen.getByText(
      messages.accountEmails.verifyAddress.replace(
        "{email}",
        "pending@example.test",
      ),
    ),
  ).toBeTruthy();

  // Click Resend code inside the mailbox-verification form -> triggers step-up.
  fireEvent.click(
    screen.getByRole("button", { name: messages.accountEmails.resend }),
  );
  expect(mocks.stepUpMutate).toHaveBeenCalledWith({
    operation: "request_secondary_email",
    currentPassword: "synthetic-password",
  });

  await act(async () => {
    mocks.stepUpOnSuccess?.({ sent: true, email: "p***@example.test" });
  });

  // 1. Mailbox-verification form is hidden so only ONE code input and ONE Resend button exist.
  expect(
    screen.queryByText(
      messages.accountEmails.verifyAddress.replace(
        "{email}",
        "pending@example.test",
      ),
    ),
  ).toBeNull();
  expect(
    screen.getAllByRole("textbox", {
      name: (name) => name.startsWith(messages.codes.emailLabel),
    }),
  ).toHaveLength(1);
  expect(
    screen.getAllByRole("button", { name: messages.accountEmails.resend }),
  ).toHaveLength(1);

  // 2. Step-up prompt displays the pending action and target email clearly.
  expect(screen.getByText(/p\*\*\*@example\.test/)).toBeTruthy();
  expect(
    screen.getByText(
      (_, element) =>
        element?.tagName === "P" &&
        element.textContent ===
          `${messages.accountEmails.resend}: pending@example.test`,
    ),
  ).toBeTruthy();

  // 3. Initiating controls are frozen so the user cannot mutate drafts to diverge from pending step-up.
  expect(passwordInput.disabled).toBe(true);
  expect(addInput.disabled).toBe(true);
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: messages.accountEmails.add,
    }).disabled,
  ).toBe(true);
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: messages.accountEmails.makePrimary,
    }).disabled,
  ).toBe(true);
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: messages.accountEmails.verify,
    }).disabled,
  ).toBe(true);
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: messages.accountEmails.remove,
    }).disabled,
  ).toBe(true);
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: messages.accountEmails.cancel,
    }).disabled,
  ).toBe(true);

  // 4. Cancelling step-up unfreezes controls and restores the mailbox-verification form.
  fireEvent.click(
    screen.getByRole("button", { name: messages.uiPatterns.cancel }),
  );
  expect(passwordInput.disabled).toBe(false);
  expect(addInput.disabled).toBe(false);
  expect(
    screen.getByText(
      messages.accountEmails.verifyAddress.replace(
        "{email}",
        "pending@example.test",
      ),
    ),
  ).toBeTruthy();
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: messages.accountEmails.makePrimary,
    }).disabled,
  ).toBe(false);
});

it("gates AccountEmails actions until me and features resolve and shows retry feedback when either fails", () => {
  // 1. Unresolved me query blocks writes instead of assuming 2FA is disabled.
  mocks.meData = undefined;
  mocks.meFetching = true;
  const rendered = view(<AccountEmails />);
  expect(
    screen.getAllByText(messages.participantRecovery.loading).length,
  ).toBeGreaterThanOrEqual(1);
  expect(
    screen.getByLabelText<HTMLInputElement>(messages.accountEmails.password)
      .disabled,
  ).toBe(true);
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: messages.accountEmails.add,
    }).disabled,
  ).toBe(true);

  // 2. Failed features query keeps controls disabled and offers Retry that refetches prerequisites.
  mocks.meData = { twoFactorEnabled: true };
  mocks.meFetching = false;
  mocks.featuresData = undefined;
  mocks.featuresError = { message: "Feature flags failed" };
  rendered.rerender(
    <NextIntlClientProvider
      locale="en"
      messages={messages}
      timeZone="Asia/Shanghai"
    >
      <AccountEmails />
    </NextIntlClientProvider>,
  );
  expect(
    screen.getAllByText(messages.participantRecovery.loadFailed).length,
  ).toBeGreaterThanOrEqual(1);
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: messages.accountEmails.add,
    }).disabled,
  ).toBe(true);
  fireEvent.click(
    screen.getAllByRole("button", { name: messages.uiPatterns.retry })[0]!,
  );
  expect(mocks.emailRefetch).toHaveBeenCalled();
  expect(mocks.meRefetch).toHaveBeenCalled();
  expect(mocks.featuresRefetch).toHaveBeenCalled();
});

it("disables the step-up code input and ignores edits while a secondary-email write is pending", () => {
  mocks.meData = { twoFactorEnabled: true };
  mocks.featuresData = { EMAIL_2FA: true };
  const rendered = view(<AccountEmails />);

  fireEvent.change(screen.getByLabelText(messages.accountEmails.password), {
    target: { value: "correct-horse-battery" },
  });
  fireEvent.change(screen.getByLabelText(messages.accountEmails.addLabel), {
    target: { value: "busy@example.test" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: messages.accountEmails.add }),
  );
  act(() => {
    mocks.stepUpOnSuccess?.({ sent: true, email: "primary@example.test" });
  });

  const codeInput = screen.getByPlaceholderText<HTMLInputElement>("XXXXXX");
  expect(codeInput.disabled).toBe(false);
  fireEvent.change(codeInput, { target: { value: "123456" } });
  expect(codeInput.value).toBe("123456");

  // Simulate an in-flight secondary-email write: input must become disabled and
  // programmatic changes must not call reset() or mutate the draft.
  mocks.requestPending = true;
  mocks.stepUpReset.mockClear();
  mocks.requestReset.mockClear();
  mocks.manageReset.mockClear();
  rendered.rerender(
    <NextIntlClientProvider
      locale="en"
      messages={messages}
      timeZone="Asia/Shanghai"
    >
      <AccountEmails />
    </NextIntlClientProvider>,
  );

  const disabledInput = screen.getByPlaceholderText<HTMLInputElement>("XXXXXX");
  expect(disabledInput.disabled).toBe(true);
  fireEvent.change(disabledInput, { target: { value: "999999" } });
  expect(disabledInput.value).toBe("123456");
  expect(mocks.stepUpReset).not.toHaveBeenCalled();
  expect(mocks.requestReset).not.toHaveBeenCalled();
  expect(mocks.manageReset).not.toHaveBeenCalled();
});
