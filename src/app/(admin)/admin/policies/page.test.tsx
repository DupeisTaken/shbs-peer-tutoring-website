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
import { createTestQueryClient } from "~/test/query-client";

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
  ],
  archives: [] as never[],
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
  vi.clearAllMocks();
  mocks.upsertSuccess = false;
  mocks.upsertError = null;
});

function mount() {
  return render(
    <QueryClientProvider client={createTestQueryClient()}>
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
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
