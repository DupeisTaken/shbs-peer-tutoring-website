// @vitest-environment jsdom
import { QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, expect, it, vi } from "vitest";
import en from "../../../../../messages/en.json";
import zh from "../../../../../messages/zh.json";
import { createTestQueryClient } from "~/test/query-client";

const defaultPolicies = [
  {
    id: "pol-1",
    slug: "tutor-policy",
    locale: "en",
    title: "Tutor Policy",
    body: "Follow program rules.",
    version: "v1",
    updatedAt: new Date("2026-09-10T00:00:00Z"),
    updatedBy: { name: "Head", email: "head@example.test" },
  },
];

const mocks = vi.hoisted(() => ({
  upsert: vi.fn(),
  upsertSuccess: false,
  upsertError: null as null | {
    message: string;
    data?: { approvalId?: string };
  },
  policies: [
    {
      id: "pol-1",
      slug: "tutor-policy",
      locale: "en",
      title: "Tutor Policy",
      body: "Follow program rules.",
      version: "v1",
      updatedAt: new Date("2026-09-10T00:00:00Z"),
      updatedBy: { name: "Head", email: "head@example.test" },
    },
  ] as Array<{
    id: string;
    slug: string;
    locale: string;
    title: string;
    body: string;
    version: string | null;
    updatedAt: Date;
    updatedBy: { name: string | null; email: string } | null;
  }>,
  archives: [] as Array<{
    id: string;
    slug: string;
    locale: string;
    title: string;
    body: string;
    version: string | null;
    archivedByName: string | null;
    archivedAt: Date;
  }>,
  languages: [{ code: "en", label: "English", enabled: true }],
  me: { role: "HEAD" },
}));

vi.mock("~/app/_components/read-only", () => ({
  useReadOnly: () => false,
}));
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      admin: {
        policies: { invalidate: vi.fn() },
        policyArchives: { invalidate: vi.fn() },
      },
    }),
    i18n: {
      languages: {
        useQuery: () => ({
          data: mocks.languages,
          error: null,
          isLoading: false,
          isFetching: false,
          isSuccess: true,
        }),
      },
    },
    account: {
      me: {
        useQuery: () => ({
          data: mocks.me,
          error: null,
          isFetching: false,
          isSuccess: true,
        }),
      },
    },
    admin: {
      policies: {
        useQuery: () => ({
          data: mocks.policies,
          error: null,
          isLoading: false,
          isFetching: false,
          isSuccess: true,
          refetch: vi.fn(),
        }),
      },
      policyArchives: {
        useQuery: () => ({
          data: mocks.archives,
          error: null,
          isLoading: false,
          isFetching: false,
          isSuccess: true,
          refetch: vi.fn(),
        }),
      },
      upsertPolicy: {
        useMutation: () => ({
          mutate: mocks.upsert,
          isPending: false,
          isSuccess: mocks.upsertSuccess,
          error: mocks.upsertError,
        }),
      },
      deletePolicyLocale: {
        useMutation: () => ({
          mutateAsync: vi.fn(),
          isPending: false,
          error: null,
        }),
      },
    },
  },
}));

import PoliciesPage from "./page";

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  vi.clearAllMocks();
  mocks.upsertSuccess = false;
  mocks.upsertError = null;
  mocks.policies = [...defaultPolicies];
  mocks.archives = [];
  mocks.languages = [{ code: "en", label: "English", enabled: true }];
});

function mount(locale: "en" | "zh" = "en") {
  return render(
    <QueryClientProvider client={createTestQueryClient()}>
      <NextIntlClientProvider
        locale={locale}
        timeZone="UTC"
        messages={locale === "zh" ? zh : en}
      >
        <PoliciesPage />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
}

it("keeps Save enabled on blank title/body with inline FieldError and routes feedback through StatusToast and QueuedApprovalNotice (#1044, #1043)", () => {
  const view = mount();
  const titleInput = screen.getByDisplayValue("Tutor Policy");
  const card = titleInput.closest("section")!;
  const bodyInput = within(card).getByDisplayValue("Follow program rules.");
  fireEvent.change(titleInput, { target: { value: "  " } });
  fireEvent.change(bodyInput, { target: { value: "  " } });

  const saveBtn = within(card).getByRole<HTMLButtonElement>("button", {
    name: en.admin.policies.editor.save,
  });
  expect(saveBtn.disabled).toBe(false);
  fireEvent.click(saveBtn);
  expect(mocks.upsert).not.toHaveBeenCalled();
  expect(titleInput.getAttribute("aria-invalid")).toBe("true");
  expect(bodyInput.getAttribute("aria-invalid")).toBe("true");
  expect(document.activeElement).toBe(titleInput);
  expect(within(card).getByText(en.formValidation.titleRequired)).toBeTruthy();
  expect(within(card).getByText(en.formValidation.requiredField)).toBeTruthy();

  // Restore clean fields to inspect StatusToast & QueuedApprovalNotice
  fireEvent.change(titleInput, { target: { value: "Tutor Policy" } });
  fireEvent.change(bodyInput, { target: { value: "Follow program rules." } });
  mocks.upsertSuccess = true;
  view.rerender(
    <QueryClientProvider client={createTestQueryClient()}>
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
        <PoliciesPage />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
  const status = within(card).getByRole("status");
  expect(status.getAttribute("data-toast-tone")).toBe("success");
  expect(status.textContent).toContain(en.admin.policies.editor.saved);

  mocks.upsertSuccess = false;
  mocks.upsertError = { message: "Policy save failed" };
  view.rerender(
    <QueryClientProvider client={createTestQueryClient()}>
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
        <PoliciesPage />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
  const alert = within(card).getByRole("alert");
  expect(alert.getAttribute("data-toast-tone")).toBe("error");
  expect(alert.textContent).toContain("Policy save failed");

  mocks.upsertError = {
    message: "Queued",
    data: { approvalId: "policy-req-9" },
  };
  view.rerender(
    <QueryClientProvider client={createTestQueryClient()}>
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
        <PoliciesPage />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
  expect(within(card).queryByRole("alert")).toBeNull();
  expect(
    within(card)
      .getByRole("link", { name: en.approvals.viewRequest })
      .getAttribute("href"),
  ).toBe("/admin/approvals?request=policy-req-9");
});

it("defaults PolicyCard to the active UI locale in zh and updates the heading when switching editor locale", () => {
  mocks.languages = [
    { code: "en", label: "English", enabled: true },
    { code: "zh", label: "中文", enabled: true },
  ];
  mocks.policies = [
    {
      id: "pol-en",
      slug: "tutor-policy",
      locale: "en",
      title: "Tutor Policy",
      body: "Follow program rules.",
      version: "v1",
      updatedAt: new Date("2026-09-10T00:00:00Z"),
      updatedBy: { name: "Head", email: "head@example.test" },
    },
    {
      id: "pol-zh",
      slug: "tutor-policy",
      locale: "zh",
      title: "辅导伙伴政策",
      body: "遵守项目规定。",
      version: "v1",
      updatedAt: new Date("2026-09-10T00:00:00Z"),
      updatedBy: { name: "Head", email: "head@example.test" },
    },
  ];

  mount("zh");

  // In Chinese UI locale, the tutor policy card defaults to zh and displays the Chinese heading.
  const heading = screen.getByRole("heading", {
    level: 2,
    name: "辅导伙伴政策",
  });
  const card = heading.closest("section")!;
  const localeSelect = within(card).getByRole<HTMLSelectElement>("combobox", {
    name: zh.admin.policies.languageLabel,
  });
  expect(localeSelect.value).toBe("zh");
  expect(within(card).getByDisplayValue("辅导伙伴政策")).toBeTruthy();

  // Switching the editor locale dropdown to English updates the card heading immediately.
  fireEvent.change(localeSelect, { target: { value: "en" } });
  expect(localeSelect.value).toBe("en");
  expect(
    within(card).getByRole("heading", { level: 2, name: "Tutor Policy" }),
  ).toBeTruthy();

  // Switching back to Chinese restores the Chinese heading.
  fireEvent.change(localeSelect, { target: { value: "zh" } });
  expect(
    within(card).getByRole("heading", { level: 2, name: "辅导伙伴政策" }),
  ).toBeTruthy();
});

it("gives Version History disclosure and archive View buttons 44px mobile / 32px desktop touch targets", () => {
  mocks.archives = [
    {
      id: "arch-1",
      slug: "tutor-policy",
      locale: "en",
      title: "Tutor Policy",
      body: "Previous rules.",
      version: "v0",
      archivedByName: "Head",
      archivedAt: new Date("2026-09-01T00:00:00Z"),
    },
  ];

  mount("en");
  const titleInput = screen.getByDisplayValue("Tutor Policy");
  const card = titleInput.closest("section")!;

  const historyButton = within(card).getByRole("button", {
    name: `${en.admin.policies.history} (1)`,
  });
  expect(historyButton.className).toContain("min-h-11");
  expect(historyButton.className).toContain("lg:min-h-8");

  fireEvent.click(historyButton);
  const viewButton = within(card).getByRole("button", {
    name: en.admin.policies.viewArchived,
  });
  expect(viewButton.className).toContain("min-h-11");
  expect(viewButton.className).toContain("lg:min-h-8");
});
