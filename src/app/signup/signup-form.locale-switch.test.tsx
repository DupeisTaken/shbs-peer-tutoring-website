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
import type { PublicSignupTransition } from "~/lib/public-signup-transition";
import { createTestQueryClient } from "~/test/query-client";
import { SignupForm } from "./signup-form";

const transition: PublicSignupTransition = {
  serverNow: "2026-10-30T00:00:00.000Z",
  timeZone: "Asia/Shanghai",
  current: {
    termId: "term-q1",
    label: "2026–27 Q1",
    kind: "quarter",
    window: { enabled: true, opensAt: null, closesAt: null, previewUrl: null },
  },
  next: null,
};

function bootstrapFixture(locale: string) {
  return {
    subjects: [{ id: "math", name: locale === "zh" ? "数学" : "Mathematics" }],
    slots: [],
    fields: signupSettings({
      tutee: {
        gradeLevel: "hidden",
        phone: "hidden",
        preferredContact: "hidden",
        secondSubject: "hidden",
        availability: "hidden",
        signatureName: "hidden",
      },
    }).tutee,
    transition,
    recruitment: {
      ...transition.current!.window,
      serverNow: transition.serverNow,
    },
    policy: {
      revision: "rev-1",
      title: locale === "zh" ? "项目政策" : "Program Policy",
      body:
        locale === "zh"
          ? "请在报名前阅读项目政策。"
          : "Please read the program policy before signing up.",
      locale,
    },
    captcha: { enabled: false, version: 0, ready: true, config: null },
  };
}

const mocks = vi.hoisted(() => ({
  fetchBootstrap: vi.fn<(input: { locale: string }) => Promise<unknown>>(),
  submitSurvey: vi.fn(),
  receipt: vi.fn(),
}));

vi.mock("./signup-transition-notice", async () => {
  const actual = await vi.importActual<Record<string, unknown>>(
    "./signup-transition-notice",
  );
  return { ...actual, SignupTransitionNotice: () => null };
});

vi.mock("./survey-verification", () => ({
  SurveyVerification: ({ email }: { email: string }) => (
    <p data-testid="verified">{email}</p>
  ),
}));
vi.mock("./survey-resend", () => ({ SurveyResend: () => null }));

vi.mock("~/trpc/react", async () => ({
  api: {
    useUtils: () => ({
      tutee: {
        signupOptions: { setData: vi.fn() },
      },
    }),
    program: {
      ...(
        await import("~/test/name-field-policy-fixtures")
      ).nameFieldPolicyQueries(),
      captchaPublic: {
        useQuery: () => ({
          data: { enabled: false, version: 0, ready: true, config: null },
          refetch: async () => ({
            data: { enabled: false, version: 0, ready: true, config: null },
          }),
        }),
      },
      verifySignupCaptcha: {
        useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }),
      },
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
    tutee: {
      signupBootstrap: {
        useQuery: (
          input: { locale: string },
          options?: Record<string, unknown>,
        ) =>
          useQuery({
            queryKey: ["tutee", "signupBootstrap", input],
            queryFn: () => mocks.fetchBootstrap(input),
            staleTime: 60_000,
            ...options,
          }),
      },
      submitSurvey: {
        useMutation: () => ({
          mutateAsync: mocks.submitSurvey,
          reset: vi.fn(),
          error: null,
        }),
      },
      submitSignedInSurvey: {
        useMutation: () => ({
          mutateAsync: vi.fn(),
          reset: vi.fn(),
          error: null,
        }),
      },
      signupReceipt: {
        useMutation: () => ({
          mutateAsync: mocks.receipt,
          reset: vi.fn(),
        }),
      },
      signedInSignupReceipt: {
        useMutation: () => ({
          mutateAsync: vi.fn(),
          reset: vi.fn(),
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
  mocks.submitSurvey.mockResolvedValue({
    ok: true,
    emailSent: true,
    intentId: "intent-1",
  });
  mocks.receipt.mockResolvedValue(null);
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
          <SignupForm />
        </BrandingProvider>
      </NextIntlClientProvider>
    </QueryClientProvider>
  );
}

it("keeps SignupForm mounted across EN -> ZH -> EN locale switches without bricking on cached EN, preserves PolicyAgreement, and never drops the first keystroke", async () => {
  let resolveZh!: (value: unknown) => void;
  mocks.fetchBootstrap.mockImplementation(({ locale }) => {
    if (locale === "zh") {
      return new Promise((resolve) => {
        resolveZh = resolve;
      });
    }
    return Promise.resolve(bootstrapFixture(locale));
  });

  const view = render(renderForm("en"));

  // Initial mount loads EN bootstrap.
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

  // Bug C3 regression: very first keystroke via real native `input` event must NOT be swallowed.
  const valueDesc = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )!;
  const nativeValueSetter = Reflect.get(valueDesc, "set") as (
    this: HTMLInputElement,
    v: string,
  ) => void;
  const setNativeValue = (el: HTMLInputElement, value: string) => {
    Reflect.apply(nativeValueSetter, el, [value]);
  };
  act(() => {
    setNativeValue(firstNameInput, "A");
    firstNameInput.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(firstNameInput.value).toBe("A");
  act(() => {
    setNativeValue(firstNameInput, "Alice");
    firstNameInput.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(firstNameInput.value).toBe("Alice");

  fireEvent.change(
    view.container.querySelector<HTMLInputElement>('input[type="email"]')!,
    { target: { value: "alice@example.test" } },
  );
  fireEvent.change(screen.getByRole("combobox"), {
    target: { value: "math" },
  });

  // Read and agree to the real PolicyAgreement.
  const policyCheckbox = screen.getByRole<HTMLInputElement>("checkbox");
  expect(policyCheckbox.disabled).toBe(true);
  fireEvent.click(
    screen.getByRole("button", { name: /Policy/i }),
  );
  fireEvent.click(screen.getByRole("button", { name: en.public.policy.done }));
  expect(policyCheckbox.disabled).toBe(false);
  fireEvent.click(policyCheckbox);
  expect(policyCheckbox.checked).toBe(true);

  // Switch EN -> ZH while ZH bootstrap fetch is still pending.
  view.rerender(renderForm("zh"));
  expect(view.container.querySelector("form")).toBe(initialForm);
  expect(screen.queryByText(zh.workflows.loading)).toBeNull();
  expect(firstNameInput.value).toBe("Alice");
  expect(policyCheckbox.checked).toBe(true);
  expect(policyCheckbox.disabled).toBe(false);
  expect(screen.queryByText(zh.public.policy.mustRead)).toBeNull();
  // Submit is safely blocked while placeholderData / fetch is active.
  expect(
    screen
      .getByRole<HTMLButtonElement>("button", { name: zh.public.signup.submit })
      .disabled,
  ).toBe(true);

  // Resolve ZH bootstrap.
  await act(async () => {
    resolveZh(bootstrapFixture("zh"));
  });
  await waitFor(() =>
    expect(
      screen
        .getByRole<HTMLButtonElement>("button", {
          name: zh.public.signup.submit,
        })
        .disabled,
    ).toBe(false),
  );
  expect(view.container.querySelector("form")).toBe(initialForm);
  expect(screen.getByRole("option", { name: "数学" })).toBeTruthy();
  expect(policyCheckbox.checked).toBe(true);
  expect(policyCheckbox.disabled).toBe(false);

  // Switch BACK ZH -> EN (cached & fresh in TanStack Query v5 where isFetchedAfterMount === false).
  view.rerender(renderForm("en"));
  expect(view.container.querySelector("form")).toBe(initialForm);
  expect(screen.queryByText(en.workflows.loading)).toBeNull();
  expect(firstNameInput.value).toBe("Alice");
  expect(firstNameInput.matches(":disabled")).toBe(false);
  expect(policyCheckbox.checked).toBe(true);
  expect(policyCheckbox.disabled).toBe(false);
  expect(screen.queryByText(en.public.policy.mustRead)).toBeNull();

  const submitButton = screen.getByRole<HTMLButtonElement>("button", {
    name: en.public.signup.submit,
  });
  expect(submitButton.disabled).toBe(false);
  fireEvent.click(submitButton);
  await screen.findByTestId("verified");
  expect(mocks.submitSurvey).toHaveBeenCalledTimes(1);
  expect(mocks.submitSurvey.mock.calls[0]?.[0]).toMatchObject({
    firstName: "Alice",
    email: "alice@example.test",
    firstChoiceId: "math",
    agreed: true,
    policyRevision: "rev-1",
  });
});
