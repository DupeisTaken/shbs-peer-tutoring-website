/** @vitest-environment jsdom */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  type QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { BrandingProvider } from "~/app/_components/branding-provider";
import { resolveBranding } from "~/lib/branding-config";
import { signupSettings } from "~/lib/signup-fields";
import { createTestQueryClient } from "~/test/query-client";
import { TutorSignupForm } from "./tutor-signup-form";

function policyFixture(locale: string) {
  return {
    revision: "tutor-rev-1",
    title: locale === "zh" ? "辅导员政策" : "Tutor Policy",
    body:
      locale === "zh"
        ? "请阅读辅导员政策。"
        : "Please read the tutor policy before applying.",
    locale,
  };
}

const mocks = vi.hoisted(() => ({
  fetchPolicy: vi.fn<(input: { locale: string }) => Promise<unknown>>(),
  submit: vi.fn(),
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

vi.mock("~/trpc/react", async () => ({
  api: {
    program: {
      ...(
        await import("~/test/name-field-policy-fixtures")
      ).nameFieldPolicyQueries(),
      profilePolicy: {
        useQuery: () => ({
          data: {
            requireLatinNames: false,
            offeredGrades: [9, 10, 11, 12],
            currentSchoolYear: "26-27",
          },
          refetch: async () => ({ data: {} }),
        }),
      },
    },
    application: {
      options: {
        useQuery: () => ({
          data: {
            subjects: [{ id: "math", name: "Mathematics" }],
            fields: signupSettings({
              tutor: {
                preferredContact: "hidden",
                secondSubject: "hidden",
                thirdSubject: "hidden",
                taken: "hidden",
                grade: "hidden",
                hasApScore: "hidden",
                apScore: "hidden",
                selfStudied: "hidden",
                selfStudyNote: "hidden",
              },
            }).tutor,
          },
          isLoading: false,
          isFetching: false,
          isError: false,
          refetch: vi.fn(),
        }),
      },
      policy: {
        useQuery: (
          input: { locale: string },
          options?: Record<string, unknown>,
        ) =>
          useQuery({
            queryKey: ["application", "policy", input],
            queryFn: () => mocks.fetchPolicy(input),
            staleTime: 60_000,
            ...options,
          }),
      },
      submit: {
        useMutation: (opts?: { onSettled?: () => void }) => ({
          isPending: false,
          isSuccess: false,
          error: null,
          mutate: (input: unknown) => {
            mocks.submit(input);
            opts?.onSettled?.();
          },
        }),
      },
      submitSignedIn: {
        useMutation: () => ({
          isPending: false,
          isSuccess: false,
          error: null,
          mutate: vi.fn(),
        }),
      },
    },
  },
}));

let queryClient: QueryClient;

beforeEach(() => {
  vi.clearAllMocks();
  queryClient = createTestQueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.setAttribute("open", "");
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.removeAttribute("open");
    },
  });
});

afterEach(() => {
  cleanup();
  queryClient.clear();
});

function renderForm(locale: "en" | "zh") {
  return (
    <QueryClientProvider client={queryClient}>
      <NextIntlClientProvider
        locale={locale}
        messages={locale === "zh" ? zh : en}
        timeZone="Asia/Shanghai"
      >
        <BrandingProvider branding={resolveBranding({})}>
          <TutorSignupForm />
        </BrandingProvider>
      </NextIntlClientProvider>
    </QueryClientProvider>
  );
}

it("keeps TutorSignupForm and PolicyAgreement mounted across EN -> ZH -> EN locale switches while blocking submit during placeholder fetch", async () => {
  let resolveZh!: (value: unknown) => void;
  mocks.fetchPolicy.mockImplementation(({ locale }) => {
    if (locale === "zh") {
      return new Promise((resolve) => {
        resolveZh = resolve;
      });
    }
    return Promise.resolve(policyFixture(locale));
  });

  const view = render(renderForm("en"));

  await waitFor(() =>
    expect(
      view.container.querySelector<HTMLInputElement>('input[name="firstName"]'),
    ).toBeTruthy(),
  );
  const firstNameInput = view.container.querySelector<HTMLInputElement>(
    'input[name="firstName"]',
  )!;
  const initialForm = view.container.querySelector("form")!;
  expect(initialForm).toBeTruthy();

  fireEvent.change(firstNameInput, { target: { value: "Grace" } });
  fireEvent.change(
    view.container.querySelector<HTMLInputElement>('input[type="email"]')!,
    { target: { value: "grace@example.test" } },
  );
  fireEvent.change(screen.getByRole("combobox"), {
    target: { value: "math" },
  });

  // Read and agree to policy via real PolicyAgreement.
  const policyCheckbox = screen.getByRole<HTMLInputElement>("checkbox");
  expect(policyCheckbox.disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: /Policy/i }));
  fireEvent.click(screen.getByRole("button", { name: en.public.policy.done }));
  expect(policyCheckbox.disabled).toBe(false);
  fireEvent.click(policyCheckbox);
  expect(policyCheckbox.checked).toBe(true);

  // Switch EN -> ZH while ZH policy is still in flight.
  view.rerender(renderForm("zh"));
  expect(view.container.querySelector("form")).toBe(initialForm);
  expect(screen.queryByText(zh.workflows.loading)).toBeNull();
  expect(firstNameInput.value).toBe("Grace");
  expect(policyCheckbox.checked).toBe(true);
  expect(policyCheckbox.disabled).toBe(false);
  expect(screen.queryByText(zh.public.policy.mustRead)).toBeNull();
  expect(
    screen
      .getByRole<HTMLButtonElement>("button", {
        name: zh.public.tutorSignup.submit,
      })
      .disabled,
  ).toBe(true);

  // Resolve ZH policy -> submit re-enables.
  await act(async () => {
    resolveZh(policyFixture("zh"));
  });
  await waitFor(() =>
    expect(
      screen
        .getByRole<HTMLButtonElement>("button", {
          name: zh.public.tutorSignup.submit,
        })
        .disabled,
    ).toBe(false),
  );
  expect(view.container.querySelector("form")).toBe(initialForm);
  expect(policyCheckbox.checked).toBe(true);
  expect(policyCheckbox.disabled).toBe(false);

  // Switch BACK ZH -> EN (cached fresh EN policy).
  view.rerender(renderForm("en"));
  expect(view.container.querySelector("form")).toBe(initialForm);
  expect(screen.queryByText(en.workflows.loading)).toBeNull();
  expect(firstNameInput.value).toBe("Grace");
  expect(policyCheckbox.checked).toBe(true);
  expect(policyCheckbox.disabled).toBe(false);
  expect(screen.queryByText(en.public.policy.mustRead)).toBeNull();

  const submitButton = screen.getByRole<HTMLButtonElement>("button", {
    name: en.public.tutorSignup.submit,
  });
  expect(submitButton.disabled).toBe(false);
  fireEvent.click(submitButton);
  expect(mocks.submit).toHaveBeenCalledTimes(1);
  expect(mocks.submit.mock.calls[0]?.[0]).toMatchObject({
    firstName: "Grace",
    email: "grace@example.test",
    agreed: true,
    policyRevision: "tutor-rev-1",
  });
});
