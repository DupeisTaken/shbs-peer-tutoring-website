// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BrandingProvider } from "~/app/_components/branding-provider";
import { resolveBranding } from "~/lib/branding-config";
import { signupSettings } from "~/lib/signup-fields";
import type * as SignupTransitionNoticeModule from "./signup-transition-notice";
import { SignupForm } from "./signup-form";
import { SignupIntro } from "./signup-intro";
import type { PublicSignupTransition } from "~/lib/public-signup-transition";
import type { RouterOutputs } from "~/trpc/react";
import type { RecoverySignupDraft } from "~/lib/recovery-workflow";
import { createTestQueryClient } from "~/test/query-client";

type OptionsMockResult = {
  data?: Partial<RouterOutputs["tutee"]["signupOptions"]>;
  [key: string]: unknown;
};

function transitionFixture(termId = "q1"): PublicSignupTransition {
  return {
    serverNow: new Date().toISOString(),
    timeZone: "Asia/Shanghai",
    current: {
      termId,
      label: termId === "q1" ? "2026–27 Q1" : "2026–27 Q2",
      kind: "quarter",
      window: {
        enabled: true,
        opensAt: null,
        closesAt: null,
        previewUrl: null,
      },
    },
    next: null,
  };
}
const mocks = vi.hoisted(() => ({
  locale: "en",
  options: vi.fn(),
  policy: vi.fn(),
  retry: vi.fn(),
  mutate: vi.fn(),
  submitError: null as { message: string } | null,
  submitReset: vi.fn(),
  submitSignedIn: vi.fn(),
  submitSignedInReset: vi.fn(),
  receipt: vi.fn(),
  receiptReset: vi.fn(),
  signedInReceipt: vi.fn(),
  signedInReceiptReset: vi.fn(),
  captchaRun: vi.fn(),
  captchaPending: false,
  translationParams: new Map<string, Record<string, unknown>>(),
}));
vi.mock("next-intl", () => ({
  useLocale: () => mocks.locale,
  useTimeZone: () => "Asia/Shanghai",
  useTranslations:
    () => (key: string, params?: Record<string, unknown>) => {
      if (params) mocks.translationParams.set(key, params);
      return key;
    },
}));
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
      profilePolicy: {
        useQuery: () => ({
          data: {
            requireLatinNames: false,
            offeredGrades: Array.from({ length: 12 }, (_, i) => i + 1),
            currentSchoolYear: "26-27",
          },
          refetch: async () => ({ data: {} }),
        }),
      },
    },
    tutee: {
      signupReceipt: {
        useMutation: () => ({
          mutateAsync: mocks.receipt,
          reset: mocks.receiptReset,
        }),
      },
      signedInSignupReceipt: {
        useMutation: () => ({
          mutateAsync: mocks.signedInReceipt,
          reset: mocks.signedInReceiptReset,
        }),
      },
      signupBootstrap: {
        useQuery: (...args: unknown[]) => {
          const optResult = mocks.options(...args) as OptionsMockResult;
          const polResult = mocks.policy(...args) as {
            data?: unknown;
            isError?: boolean;
            isFetching?: boolean;
            isLoading?: boolean;
            refetch?: () => Promise<unknown>;
          };
          const optRefetch = optResult.refetch as
            | (() => Promise<{ data?: Record<string, unknown>; error?: unknown }>)
            | undefined;
          const polRefetch = polResult?.refetch as
            | (() => Promise<{ data?: unknown; error?: unknown }>)
            | undefined;
          return {
            ...optResult,
            isError: Boolean(optResult.isError) || Boolean(polResult?.isError),
            isFetching:
              Boolean(optResult.isFetching) || Boolean(polResult?.isFetching),
            isLoading:
              Boolean(optResult.isLoading) || Boolean(polResult?.isLoading),
            refetch: async () => {
              const [optRes, polRes] = await Promise.all([
                optRefetch?.(),
                polRefetch?.(),
              ]);
              return {
                error: optRes?.error ?? polRes?.error,
                data: optRes?.data
                  ? {
                      ...optRes.data,
                      transition:
                        (optRes.data.transition as PublicSignupTransition | undefined) ??
                        transitionFixture(),
                      policy: polRes?.data ?? polResult?.data,
                    }
                  : undefined,
              };
            },
            data:
              optResult.data &&
              !(polResult?.isError && !polResult.data)
                ? {
                    ...optResult.data,
                    transition: optResult.data.transition ?? transitionFixture(),
                    policy: polResult?.data,
                    captcha: {
                      enabled: false,
                      version: 0,
                      ready: true,
                      config: null,
                    },
                  }
                : undefined,
          };
        },
      },
      signupOptions: {
        useQuery: (...args: unknown[]) => {
          const result = mocks.options(...args) as OptionsMockResult;
          return {
            ...result,
            data: result.data
              ? {
                  ...result.data,
                  transition: result.data.transition ?? transitionFixture(),
                }
              : undefined,
          };
        },
      },
      surveyPolicy: { useQuery: mocks.policy },
      submitSurvey: {
        useMutation: () => ({
          mutateAsync: mocks.mutate,
          mutate: mocks.mutate,
          error: mocks.submitError,
          reset: mocks.submitReset,
        }),
      },
      submitSignedInSurvey: {
        useMutation: () => ({
          mutateAsync: mocks.submitSignedIn,
          mutate: mocks.submitSignedIn,
          reset: mocks.submitSignedInReset,
        }),
      },
    },
  },
}));
vi.mock("~/app/_components/policy-agreement", () => ({
  PolicyAgreement: ({
    appTitle,
    checked,
    onChange,
  }: {
    appTitle: string;
    checked: boolean;
    onChange: (value: boolean) => void;
  }) => (
    <input
      type="checkbox"
      aria-label="Accept policy"
      data-app-title={appTitle}
      checked={checked}
      onChange={(event) => onChange(event.target.checked)}
    />
  ),
}));
vi.mock("./signin-access", () => ({ SigninAccess: () => null }));
// Countdown/period rendering has dedicated real-provider tests; these cases own form draft/retry behavior.
vi.mock("./signup-transition-notice", async () => ({
  ...(await vi.importActual<typeof SignupTransitionNoticeModule>(
    "./signup-transition-notice",
  )),
  SignupTransitionNotice: () => null,
}));
vi.mock("./survey-verification", () => ({
  SurveyVerification: ({
    email,
    intentId,
  }: {
    email: string;
    intentId?: string;
  }) => (
    <p data-testid="verification-source">
      {email} / {intentId}
    </p>
  ),
}));
vi.mock("./survey-resend", () => ({ SurveyResend: () => null }));
beforeEach(() => {
  mocks.locale = "en";
  mocks.submitError = null;
  mocks.translationParams.clear();
  vi.clearAllMocks();
  mocks.retry.mockReset();
  mocks.mutate.mockResolvedValue({
    ok: true,
    emailSent: true,
    intentId: "saved-intent",
  });
  mocks.receipt.mockResolvedValue(null);
  mocks.captchaPending = false;
  mocks.captchaRun.mockImplementation((work: () => Promise<unknown>) => work());
  mocks.options.mockReturnValue({
    isFetchedAfterMount: true,
    data: {
      subjects: [{ id: "math", name: "Math" }],
      slots: [{ id: "slot", dayOfWeek: 1, startMin: 900, endMin: 960 }],
    },
    refetch: mocks.retry,
  });
  mocks.policy.mockReturnValue({
    data: { revision: "r1", title: "Policy", body: "Rules" },
    refetch: mocks.retry,
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("prefills only recovery answers and requires fresh mailbox and policy input before adoption", async () => {
  mocks.options.mockReturnValue({
    isFetchedAfterMount: true,
    data: {
      subjects: [{ id: "math", name: "Math" }],
      slots: [],
      fields: signupSettings({
        tutee: {
          preferredContact: "hidden",
          availability: "hidden",
          signatureName: "hidden",
          phone: "hidden",
          secondSubject: "hidden",
        },
      }).tutee,
    },
    refetch: mocks.retry,
  });
  render(
    <SignupForm
      recoveryDraft={{
        draftId: "recovery-draft",
        version: 1,
        answers: {
          firstName: "Recovered",
          lastName: "Student",
          englishName: "Recovered Student",
          firstChoiceId: "math",
          slotIds: [],
          preferredContact: "",
        },
      }}
    />,
  );
  expect(
    screen.getByLabelText<HTMLInputElement>("firstName signupFields.required")
      .value,
  ).toBe("Recovered");
  expect(
    screen.getByLabelText<HTMLInputElement>(/survey.emailLabel/).value,
  ).toBe("");
  expect(screen.getByLabelText<HTMLInputElement>("Accept policy").checked).toBe(
    false,
  );
  expect(screen.getByText("recoveryWorkflow.review")).toBeTruthy();
  expect(mocks.mutate).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText(/survey.emailLabel/), {
    target: { value: "owned@example.test" },
  });
  fireEvent.click(screen.getByLabelText("Accept policy"));
  fireEvent.click(screen.getByRole("button", { name: "public.signup.submit" }));
  await waitFor(() => expect(mocks.mutate).toHaveBeenCalledTimes(1));
  expect(mocks.mutate.mock.calls[0]?.[0]).toMatchObject({
    email: "owned@example.test",
    agreed: true,
    policyRevision: "r1",
    recoveryDraft: { draftId: "recovery-draft", expectedVersion: 1 },
  });
});

/** Minimal configured intake makes retry/receipt behavior independent of unrelated fields. */
function completeMinimalSubmission(recoveryDraft?: RecoverySignupDraft) {
  mocks.options.mockReturnValue({
    isFetchedAfterMount: true,
    data: {
      subjects: [{ id: "math", name: "Math" }],
      slots: [],
      fields: signupSettings({
        tutee: {
          preferredContact: "hidden",
          availability: "hidden",
          signatureName: "hidden",
          phone: "hidden",
          secondSubject: "hidden",
        },
      }).tutee,
    },
    refetch: mocks.retry,
  });
  const mounted = render(<SignupForm recoveryDraft={recoveryDraft} />);
  fireEvent.change(screen.getByLabelText("firstName signupFields.required"), {
    target: { value: "Student" },
  });
  fireEvent.change(screen.getByLabelText(/survey.emailLabel/), {
    target: { value: "student@example.test" },
  });
  fireEvent.change(
    screen.getByRole("combobox", {
      name: "public.signup.fields.firstChoice signupFields.required",
    }),
    { target: { value: "math" } },
  );
  fireEvent.click(screen.getByLabelText("Accept policy"));
  return mounted;
}
/** Isolate subject changes from unrelated configured intake requirements. */
function prepareSubjectChoices(
  secondSubject: "optional" | "required" | "hidden",
) {
  mocks.options.mockReturnValue({
    isFetchedAfterMount: true,
    data: {
      subjects: [
        { id: "math", name: "Math" },
        { id: "physics", name: "Physics" },
        { id: "chemistry", name: "Chemistry" },
      ],
      slots: [],
      fields: signupSettings({
        tutee: {
          preferredContact: "hidden",
          availability: "hidden",
          signatureName: "hidden",
          phone: "hidden",
          secondSubject,
        },
      }).tutee,
    },
    refetch: mocks.retry,
  });
  const mounted = render(<SignupForm />);
  fireEvent.change(screen.getByLabelText("firstName signupFields.required"), {
    target: { value: "Student" },
  });
  fireEvent.change(screen.getByLabelText(/survey.emailLabel/), {
    target: { value: "student@example.test" },
  });
  const first = screen.getByRole("combobox", {
    name: "public.signup.fields.firstChoice signupFields.required",
  });
  const second = screen.queryByRole<HTMLSelectElement>("combobox", {
    name: /signupFields.labels.secondSubject/,
  });
  fireEvent.change(first, { target: { value: "math" } });
  fireEvent.click(screen.getByLabelText("Accept policy"));
  return { mounted, first, second };
}
it("clears an optional second choice when it becomes the first choice before submitting", async () => {
  const { first, second } = prepareSubjectChoices("optional");
  expect(second).not.toBeNull();
  fireEvent.change(second!, { target: { value: "physics" } });
  fireEvent.change(first, { target: { value: "physics" } });
  // The unavailable option disappears visually; the serialized draft must agree
  // with the displayed None choice instead of silently retaining Physics twice.
  expect(second!.value).toBe("");
  fireEvent.click(screen.getByRole("button", { name: "public.signup.submit" }));
  await waitFor(() => expect(mocks.mutate).toHaveBeenCalledTimes(1));
  expect(mocks.mutate.mock.calls[0]?.[0]).toMatchObject({
    firstChoiceId: "physics",
    secondChoiceId: undefined,
  });
});
it("requires a fresh secondary selection after a required choice collides", async () => {
  const { mounted, first, second } = prepareSubjectChoices("required");
  fireEvent.change(second!, { target: { value: "physics" } });
  fireEvent.change(first, { target: { value: "physics" } });
  expect(second!.value).toBe("");
  expect(second!.checkValidity()).toBe(false);
  // Submit stays enabled so attempting submission highlights the missing secondary choice.
  const submitButton = screen.getByRole("button", {
    name: "public.signup.submit",
  });
  expect(submitButton.hasAttribute("disabled")).toBe(false);
  fireEvent.submit(mounted.container.querySelector("form")!);
  expect(mocks.mutate).not.toHaveBeenCalled();
  expect(second!.getAttribute("aria-invalid")).toBe("true");
  fireEvent.change(second!, { target: { value: "math" } });
  expect(second!.getAttribute("aria-invalid")).toBeNull();
  fireEvent.click(submitButton);
  await waitFor(() => expect(mocks.mutate).toHaveBeenCalledTimes(1));
  expect(mocks.mutate.mock.calls[0]?.[0]).toMatchObject({
    firstChoiceId: "physics",
    secondChoiceId: "math",
  });
});
it("retains a distinct secondary choice when the primary changes", async () => {
  const { first, second } = prepareSubjectChoices("optional");
  fireEvent.change(second!, { target: { value: "physics" } });
  fireEvent.change(first, { target: { value: "chemistry" } });
  expect(second!.value).toBe("physics");
  fireEvent.click(screen.getByRole("button", { name: "public.signup.submit" }));
  await waitFor(() => expect(mocks.mutate).toHaveBeenCalledTimes(1));
  expect(mocks.mutate.mock.calls[0]?.[0]).toMatchObject({
    firstChoiceId: "chemistry",
    secondChoiceId: "physics",
  });
});
it("keeps hidden secondary choices omitted while changing the primary", async () => {
  const { first, second } = prepareSubjectChoices("hidden");
  expect(second).toBeNull();
  fireEvent.change(first, { target: { value: "physics" } });
  fireEvent.click(screen.getByRole("button", { name: "public.signup.submit" }));
  await waitFor(() => expect(mocks.mutate).toHaveBeenCalledTimes(1));
  expect(mocks.mutate.mock.calls[0]?.[0]).toMatchObject({
    firstChoiceId: "physics",
    secondChoiceId: undefined,
  });
});
it("recovers a lost committed response through POST receipt without another submit, preserving the captured answers", async () => {
  mocks.mutate.mockRejectedValueOnce(new Error("Response lost"));
  completeMinimalSubmission();
  fireEvent.click(screen.getByRole("button", { name: "public.signup.submit" }));
  await waitFor(() =>
    expect(
      screen
        .getByRole("button", { name: "recoverSubmission" })
        .hasAttribute("disabled"),
    ).toBe(false),
  );
  const posted = mocks.mutate.mock.calls[0]?.[0] as Record<string, unknown>;
  expect(screen.getByDisplayValue("Student").matches(":disabled")).toBe(true);
  mocks.receipt.mockResolvedValueOnce({
    ok: true,
    emailSent: true,
    intentId: "recovered-intent",
  });
  fireEvent.click(screen.getByRole("button", { name: "recoverSubmission" }));
  await screen.findByTestId("verification-source");
  expect(mocks.mutate).toHaveBeenCalledTimes(1);
  expect(mocks.receipt).toHaveBeenCalledWith({
    clientKey: posted.clientKey,
    answers: expect.objectContaining({
      email: "student@example.test",
      englishName: "Student",
    }) as unknown,
  });
  expect(screen.getByTestId("verification-source").textContent).toContain(
    "recovered-intent",
  );
});
it("retries an unsaved submission using exactly the same intent and snapshot, with one same-tick admission", async () => {
  let reject!: (error: Error) => void;
  mocks.mutate.mockReturnValueOnce(
    new Promise((_resolve, fail) => {
      reject = fail;
    }),
  );
  const mounted = completeMinimalSubmission();
  fireEvent.submit(mounted.container.querySelector("form")!);
  fireEvent.submit(mounted.container.querySelector("form")!);
  expect(mocks.mutate).toHaveBeenCalledTimes(1);
  const first = mocks.mutate.mock.calls[0]?.[0] as Record<string, unknown>;
  await act(async () => reject(new Error("Offline")));
  mocks.receipt.mockResolvedValueOnce(null);
  fireEvent.click(screen.getByRole("button", { name: "recoverSubmission" }));
  await waitFor(() => expect(mocks.mutate).toHaveBeenCalledTimes(2));
  expect(mocks.mutate.mock.calls[1]?.[0]).toEqual(first);
});
it("releases the draft immediately on deterministic 4xx rejection and starts a fresh corrected intent", async () => {
  mocks.mutate.mockRejectedValueOnce(
    Object.assign(new Error("Policy changed"), { data: { code: "CONFLICT" } }),
  );
  completeMinimalSubmission();
  fireEvent.click(screen.getByRole("button", { name: "public.signup.submit" }));
  await waitFor(() => expect(mocks.mutate).toHaveBeenCalledTimes(1));
  await waitFor(() =>
    expect(screen.getByDisplayValue("Student").matches(":disabled")).toBe(
      false,
    ),
  );
  expect(screen.queryByRole("button", { name: "returnToEditing" })).toBeNull();
  const first = mocks.mutate.mock.calls[0]?.[0] as Record<string, unknown>;
  fireEvent.change(screen.getByLabelText("firstName signupFields.required"), {
    target: { value: "Corrected" },
  });
  fireEvent.click(screen.getByRole("button", { name: "public.signup.submit" }));
  await waitFor(() => expect(mocks.mutate).toHaveBeenCalledTimes(2));
  expect(mocks.mutate.mock.calls[1]?.[0]).toMatchObject({
    englishName: "Corrected",
  });
  const second = mocks.mutate.mock.calls[1]?.[0] as Record<string, unknown>;
  expect(second.clientKey).not.toBe(first.clientKey);
});

it("resets mutation errors in returnToEditing, renders submitError outside the disabled fieldset with red-700, and disables Retry while fetching", async () => {
  mocks.mutate.mockRejectedValueOnce(new Error("Response lost"));
  mocks.submitError = { message: "Temporary failure" };
  const mounted = completeMinimalSubmission();
  fireEvent.click(screen.getByRole("button", { name: "public.signup.submit" }));
  await waitFor(() =>
    expect(
      screen
        .getByRole("button", { name: "returnToEditing" })
        .hasAttribute("disabled"),
    ).toBe(false),
  );
  const alert = screen.getByRole("alert");
  expect(alert.textContent).toBe("Temporary failure");
  expect(alert.className).toContain("text-red-700");
  expect(alert.closest("fieldset")).toBeNull();

  mocks.receipt.mockResolvedValueOnce(null);
  fireEvent.click(screen.getByRole("button", { name: "returnToEditing" }));
  await waitFor(() =>
    expect(screen.getByDisplayValue("Student").matches(":disabled")).toBe(
      false,
    ),
  );
  expect(mocks.submitReset).toHaveBeenCalledOnce();
  expect(mocks.receiptReset).toHaveBeenCalledOnce();

  // Disable Retry button while prerequisite refetch is in flight.
  const current = mocks.options() as OptionsMockResult;
  mocks.options.mockReturnValue({
    ...current,
    isError: true,
    isFetching: true,
  });
  mounted.rerender(<SignupForm />);
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "survey.retry" })
      .disabled,
  ).toBe(true);
});
it("a cancelled initial CAPTCHA reopens editing immediately without a receipt read or clearing the form", async () => {
  mocks.captchaRun.mockImplementationOnce(async () => {
    mocks.captchaPending = true;
  });
  const mounted = completeMinimalSubmission();
  fireEvent.click(screen.getByRole("button", { name: "public.signup.submit" }));
  await act(() => Promise.resolve());
  expect(mocks.mutate).not.toHaveBeenCalled();
  expect(
    screen
      .getByRole("button", { name: "returnToEditing" })
      .hasAttribute("disabled"),
  ).toBe(true);
  mocks.captchaPending = false;
  mounted.rerender(<SignupForm />);
  await waitFor(() =>
    expect(screen.getByDisplayValue("Student").matches(":disabled")).toBe(
      false,
    ),
  );
  expect(screen.getByDisplayValue("student@example.test")).toBeTruthy();
  expect(mocks.receipt).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "returnToEditing" })).toBeNull();
});
it("cancelling a retry challenge never abandons an earlier ambiguous dispatched intent", async () => {
  mocks.mutate.mockRejectedValueOnce(new Error("Response lost"));
  const mounted = completeMinimalSubmission();
  fireEvent.click(screen.getByRole("button", { name: "public.signup.submit" }));
  await waitFor(() =>
    expect(
      screen
        .getByRole("button", { name: "recoverSubmission" })
        .hasAttribute("disabled"),
    ).toBe(false),
  );
  const first: unknown = mocks.mutate.mock.calls[0]?.[0];
  mocks.captchaRun.mockImplementationOnce(async () => {
    mocks.captchaPending = true;
  });
  fireEvent.click(screen.getByRole("button", { name: "recoverSubmission" }));
  await act(() => Promise.resolve());
  mocks.captchaPending = false;
  mounted.rerender(<SignupForm />);
  expect(screen.getByDisplayValue("Student").matches(":disabled")).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "recoverSubmission" }));
  await waitFor(() => expect(mocks.mutate).toHaveBeenCalledTimes(2));
  expect(mocks.mutate.mock.calls[1]?.[0]).toEqual(first);
});
it("keeps a loading request from pretending no time slots exist", () => {
  mocks.options.mockReturnValue({ isLoading: true });
  render(<SignupForm />);
  expect(screen.getByRole("status").textContent).toContain("loading");
  expect(screen.queryByRole("textbox")).toBeNull();
});
it("formats availability weekdays in the active locale while retaining numeric slot selection", () => {
  mocks.locale = "zh";
  render(<SignupForm />);
  expect(screen.getByText("周一")).toBeTruthy();
  const slot = screen.getByRole<HTMLInputElement>("checkbox", {
    name: /15:00–16:00/,
  });
  fireEvent.click(slot);
  expect(slot.checked).toBe(true);
  expect(mocks.mutate).not.toHaveBeenCalled();
});
it("offers retry when prerequisites fail", () => {
  mocks.policy.mockReturnValue({ isError: true, refetch: mocks.retry });
  render(<SignupForm />);
  fireEvent.click(screen.getByRole("button", { name: "survey.retry" }));
  expect(mocks.retry).toHaveBeenCalledTimes(2);
});
it.each(["subjects", "slots", "policy"])(
  "explains missing %s before asking for personal details",
  (missing) => {
    if (missing === "policy") mocks.policy.mockReturnValue({ data: null });
    else
      mocks.options.mockReturnValue({
        isFetchedAfterMount: true,
        data: {
          subjects:
            missing === "subjects" ? [] : [{ id: "math", name: "Math" }],
          slots: missing === "slots" ? [] : [{ id: "slot", dayOfWeek: 1 }],
        },
      });
    render(<SignupForm />);
    expect(screen.getByRole("status").textContent).toContain("setup");
    expect(
      screen
        .getAllByRole("textbox")
        .every((input) => input.matches(":disabled")),
    ).toBe(true);
  },
);
it("shows a ready request form with submission enabled and highlights missing fields on click", () => {
  const view = render(<SignupForm />);
  expect(screen.getAllByRole("textbox").length).toBeGreaterThan(0);
  const submitButton = screen.getByRole("button", {
    name: "public.signup.submit",
  });
  expect(submitButton.hasAttribute("disabled")).toBe(false);
  fireEvent.click(submitButton);
  expect(mocks.mutate).not.toHaveBeenCalled();
  expect(
    view.container.querySelectorAll('[aria-invalid="true"]').length,
  ).toBeGreaterThan(0);
});

it("hides configured tutee fields and allows submission without hidden required defaults", async () => {
  mocks.options.mockReturnValue({
    isFetchedAfterMount: true,
    data: {
      subjects: [{ id: "math", name: "Math" }],
      slots: [],
      fields: signupSettings({
        tutee: {
          preferredContact: "hidden",
          availability: "hidden",
          signatureName: "hidden",
          phone: "hidden",
          secondSubject: "hidden",
        },
      }).tutee,
    },
  });
  render(<SignupForm />);
  expect(
    screen.queryByLabelText(/signupFields.labels.preferredContact/),
  ).toBeNull();
  expect(
    screen.queryByLabelText(/signupFields.labels.signatureName/),
  ).toBeNull();
  fireEvent.change(screen.getByLabelText("firstName signupFields.required"), {
    target: { value: "Student" },
  });
  fireEvent.change(screen.getByLabelText(/survey.emailLabel/), {
    target: { value: "student@example.test" },
  });
  fireEvent.change(
    screen.getByRole("combobox", {
      name: "public.signup.fields.firstChoice signupFields.required",
    }),
    { target: { value: "math" } },
  );
  fireEvent.click(screen.getByLabelText("Accept policy"));
  fireEvent.click(screen.getByRole("button", { name: "public.signup.submit" }));
  expect(mocks.mutate).toHaveBeenCalledWith(
    expect.objectContaining({
      preferredContact: "",
      signatureName: "",
      slotIds: [],
      agreed: true,
      policyRevision: "r1",
    }),
  );
  expect((await screen.findByTestId("verification-source")).textContent).toBe(
    "student@example.test / saved-intent",
  );
});
it("marks configured optional fields required and resets consent when the policy changes", () => {
  const data = {
    subjects: [{ id: "math", name: "Math" }],
    slots: [],
    fields: signupSettings({
      tutee: {
        gradeLevel: "required",
        phone: "required",
        secondSubject: "required",
        availability: "optional",
      },
    }).tutee,
  };
  mocks.options.mockReturnValue({ data, isFetchedAfterMount: true });
  const view = render(<SignupForm />);
  for (const field of [
    "public.signup.fields.gradeLevel",
    "public.signup.fields.phone",
    "signupFields.labels.secondSubject",
  ])
    expect(
      screen.getByLabelText(new RegExp(field)).hasAttribute("required"),
    ).toBe(true);
  fireEvent.click(screen.getByLabelText("Accept policy"));
  mocks.policy.mockReturnValue({
    data: { revision: "r2", title: "Changed", body: "Changed policy" },
  });
  view.rerender(<SignupForm />);
  expect(
    screen.getByRole<HTMLInputElement>("checkbox", { name: "Accept policy" })
      .checked,
  ).toBe(false);
});

it("uses the server's runtime title in policy consent", () => {
  render(
    <BrandingProvider
      branding={resolveBranding({ APP_TITLE: "Runtime Campus" })}
    >
      <SignupForm />
    </BrandingProvider>,
  );
  expect(
    screen.getByLabelText("Accept policy").getAttribute("data-app-title"),
  ).toBe("Runtime Campus");
});

it.each(["paused", "scheduled", "ended"])(
  "keeps %s recruitment visible but prevents every response edit and direct form submit",
  (state) => {
    const existing = mocks.options() as { data: Record<string, unknown> };
    mocks.options.mockReturnValue({
      ...existing,
      data: {
        ...existing.data,
        recruitment: {
          enabled: state !== "paused",
          opensAt: state === "scheduled" ? new Date(Date.now() + 60000) : null,
          closesAt: state === "ended" ? new Date(Date.now() - 60000) : null,
          previewUrl: null,
          serverNow: new Date().toISOString(),
        },
      },
    });
    const { container } = render(<SignupForm />);
    expect(screen.getByRole("status").textContent).toContain(state);
    expect(
      container.querySelectorAll("form input, form select, form textarea")
        .length,
    ).toBeGreaterThan(0);
    for (const input of container.querySelectorAll(
      "form input, form select, form textarea",
    ))
      expect(input.matches(":disabled")).toBe(true);
    fireEvent.submit(container.querySelector("form")!);
    expect(mocks.mutate).not.toHaveBeenCalled();
    expect(screen.getByText("Policy").closest("details")).toBeTruthy();
  },
);

it("labels fixed and configurable requirements consistently", () => {
  render(<SignupForm />);
  for (const name of ["firstName", "survey.emailLabel"])
    expect(
      screen
        .getByLabelText(new RegExp(name + " signupFields.required"))
        .hasAttribute("required"),
    ).toBe(true);
  expect(
    screen
      .getByLabelText("public.signup.fields.phone signupFields.optional")
      .hasAttribute("required"),
  ).toBe(false);
  expect(
    screen
      .getByLabelText(
        /signupFields.labels.preferredContact signupFields.required/,
      )
      .hasAttribute("required"),
  ).toBe(true);
});

vi.mock("~/app/_components/signup-captcha", () => ({
  useSignupCaptcha: () => ({
    run: mocks.captchaRun,
    panel: null,
    pending: mocks.captchaPending,
  }),
  CaptchaError: ({ error }: { error: { message: string } }) => (
    <>{error.message}</>
  ),
}));

it("retains entered identity and groups when cached prerequisites fail", () => {
  const view = render(<SignupForm />);
  const name = screen.getByLabelText<HTMLInputElement>(
    "firstName signupFields.required",
  );
  fireEvent.change(name, { target: { value: "Retained draft" } });
  const cached = mocks.options.mock.results[0]?.value as object;
  mocks.options.mockReturnValue({
    ...cached,
    isError: true,
    error: { message: "Offline" },
  });
  view.rerender(<SignupForm />);
  expect(screen.getByRole("alert")).toBeTruthy();
  expect(
    screen.getByLabelText<HTMLInputElement>("firstName signupFields.required")
      .value,
  ).toBe("Retained draft");
  expect(
    screen.getByRole("group", { name: "signupSections.identityTitle" }),
  ).toBeTruthy();
  expect(
    screen.getByRole("group", { name: "signupSections.agreementTitle" }),
  ).toBeTruthy();
  expect(
    screen
      .getByRole("button", { name: "public.signup.submit" })
      .matches(":disabled"),
  ).toBe(true);
  expect(name.matches(":disabled")).toBe(true);
});

it("opens and closes a mounted form on server time while retaining its draft", async () => {
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "performance",
      "Date",
    ],
  });
  vi.setSystemTime(new Date("1990-01-01"));
  const cached = mocks.options() as { data: object };
  mocks.options.mockReturnValue({
    ...cached,
    isFetchedAfterMount: true,
    data: {
      ...cached.data,
      recruitment: {
        enabled: true,
        opensAt: "2030-09-01T08:00:01Z",
        closesAt: "2030-09-01T08:00:03Z",
        previewUrl: null,
        serverNow: "2030-09-01T08:00:00Z",
      },
    },
  });
  render(<SignupForm />);
  const name = screen.getByLabelText<HTMLInputElement>(
    "firstName signupFields.required",
  );
  expect(name.matches(":disabled")).toBe(true);
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(name.matches(":disabled")).toBe(false);
  fireEvent.change(name, { target: { value: "Retained at closing" } });
  await act(async () => vi.advanceTimersByTimeAsync(2000));
  expect(screen.getByRole("status").textContent).toContain("ended");
  expect(name.matches(":disabled")).toBe(true);
  expect(name.value).toBe("Retained at closing");
});

// Use the actual query observer: a mocked isLoading flag misses a fresh cached
// result that is immediately reused on workspace -> signup navigation.
it.each(["scheduled", "ended"])(
  "rechecks a cached open window before enabling the form when it is now %s",
  async (state) => {
    const cached = (mocks.options() as { data: object }).data;
    const client = createTestQueryClient({
      defaultOptions: { queries: { staleTime: 30_000, retry: false } },
    });
    const recruitment = {
      enabled: true,
      opensAt: null as Date | null,
      closesAt: null as Date | null,
      previewUrl: null,
      serverNow: new Date().toISOString(),
    };
    client.setQueryData(["signup-options"], { ...cached, recruitment });
    let finish!: (value: object) => void;
    const fetchOptions = vi.fn(
      () =>
        new Promise<object>((resolve) => {
          finish = resolve;
        }),
    );
    mocks.options.mockImplementation(function useOptions(
      _input,
      options: object,
    ) {
      return useQuery({
        queryKey: ["signup-options"],
        queryFn: fetchOptions,
        ...options,
      });
    });
    const view = render(
      <QueryClientProvider client={client}>
        <SignupForm />
      </QueryClientProvider>,
    );
    try {
      expect(screen.getByRole("status").textContent).toContain("loading");
      expect(screen.queryByRole("textbox")).toBeNull();
      await waitFor(() => expect(fetchOptions).toHaveBeenCalledOnce());
      await act(async () =>
        finish({
          ...cached,
          recruitment: {
            ...recruitment,
            opensAt:
              state === "scheduled" ? new Date(Date.now() + 60_000) : null,
            closesAt: state === "ended" ? new Date(Date.now() - 60_000) : null,
          },
        }),
      );
      await waitFor(() =>
        expect(screen.getByRole("status").textContent).toContain(state),
      );
      expect(
        screen
          .getAllByRole("textbox")
          .every((input) => input.matches(":disabled")),
      ).toBe(true);
      fireEvent.submit(view.container.querySelector("form")!);
      expect(mocks.mutate).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      client.clear();
    }
  },
);

it("does not unlock cached fields after a failed entry check, then recovers without discarding drafts", async () => {
  const cached = (mocks.options() as { data: object }).data;
  const client = createTestQueryClient({
    defaultOptions: { queries: { staleTime: 30_000, retry: false } },
  });
  client.setQueryData(["signup-options"], cached);
  const fetchOptions = vi
    .fn()
    .mockRejectedValueOnce(new Error("Offline"))
    .mockResolvedValue(cached);
  mocks.options.mockImplementation(function useOptions(
    _input,
    options: object,
  ) {
    return useQuery({
      queryKey: ["signup-options"],
      queryFn: fetchOptions,
      ...options,
    });
  });
  const view = render(
    <QueryClientProvider client={client}>
      <SignupForm />
    </QueryClientProvider>,
  );
  try {
    await screen.findByRole("alert");
    expect(
      screen
        .getAllByRole("textbox")
        .every((input) => input.matches(":disabled")),
    ).toBe(true);
    fireEvent.submit(view.container.querySelector("form")!);
    expect(mocks.mutate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "survey.retry" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    const name = screen.getByLabelText<HTMLInputElement>(
      "firstName signupFields.required",
    );
    expect(name.matches(":disabled")).toBe(false);
    fireEvent.change(name, { target: { value: "Retained draft" } });
    fetchOptions.mockRejectedValueOnce(new Error("Offline again"));
    await act(async () => {
      await client.refetchQueries({ queryKey: ["signup-options"] });
    });
    await screen.findByRole("alert");
    expect(name.value).toBe("Retained draft");
    expect(name.matches(":disabled")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "survey.retry" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(name.value).toBe("Retained draft");
    expect(name.matches(":disabled")).toBe(false);
  } finally {
    view.unmount();
    client.clear();
  }
});

it("keeps a draft bound to its original term until explicit successful review of the new period", async () => {
  const view = completeMinimalSubmission();
  const name = screen.getByLabelText<HTMLInputElement>(
    "firstName signupFields.required",
  );
  expect(screen.getByLabelText<HTMLInputElement>("Accept policy").checked).toBe(
    true,
  );
  const current = mocks.options() as OptionsMockResult;
  const latest = { ...current.data, transition: transitionFixture("q2") };
  mocks.options.mockReturnValue({ ...current, data: latest });
  mocks.retry.mockResolvedValue({ data: latest });
  view.rerender(<SignupForm />);
  expect(name.value).toBe("Student");
  expect(name.matches(":disabled")).toBe(true);
  fireEvent.submit(view.container.querySelector("form")!);
  expect(mocks.mutate).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "reviewPeriod" }));
  await waitFor(() => expect(name.matches(":disabled")).toBe(false));
  expect(name.value).toBe("Student");
  expect(screen.getByLabelText<HTMLInputElement>("Accept policy").checked).toBe(
    false,
  );
  fireEvent.click(screen.getByLabelText("Accept policy"));
  fireEvent.submit(view.container.querySelector("form")!);
  await waitFor(() => expect(mocks.mutate).toHaveBeenCalledOnce());
  expect(mocks.mutate.mock.calls[0]?.[0]).toMatchObject({
    expectedTermId: "q2",
  });
});

it.each([false, true])(
  "retains an open draft and blocks further submission after approval (recovery=%s)",
  (recovery) => {
    const recoveryDraft: RecoverySignupDraft | undefined = recovery
      ? {
          draftId: "synthetic-recovery",
          version: 1,
          answers: {
            englishName: "Recovered Student",
            firstName: "Recovered",
            lastName: "Student",
            firstChoiceId: "math",
            slotIds: [],
            preferredContact: "",
          },
        }
      : undefined;
    const mounted = completeMinimalSubmission(recoveryDraft);
    const name = screen.getByLabelText<HTMLInputElement>(
      "firstName signupFields.required",
    );
    const current = mocks.options() as OptionsMockResult;
    mocks.options.mockReturnValue({
      ...current,
      data: {
        ...current.data,
        signupRestriction: { blocked: true, canOpenWorkspace: true },
      },
    });
    mounted.rerender(<SignupForm recoveryDraft={recoveryDraft} />);
    expect(screen.getByText("workflow.abortFinal")).toBeTruthy();
    expect(
      screen
        .getByRole("link", { name: "tuteePortal.viewMyRequests" })
        .getAttribute("href"),
    ).toBe("/student?view=requests");
    expect(name.value).toBe("Student");
    expect(name.matches(":disabled")).toBe(true);
    fireEvent.submit(mounted.container.querySelector("form")!);
    expect(mocks.mutate).not.toHaveBeenCalled();
  },
);

it("keeps an accepted response available when a fresh restriction arrives during its pending write", async () => {
  let finish!: (result: {
    ok: boolean;
    emailSent: boolean;
    intentId: string;
  }) => void;
  mocks.mutate.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const mounted = completeMinimalSubmission();
  fireEvent.submit(mounted.container.querySelector("form")!);
  await waitFor(() => expect(mocks.mutate).toHaveBeenCalledOnce());
  const current = mocks.options() as OptionsMockResult;
  mocks.options.mockReturnValue({
    ...current,
    isError: true,
    data: {
      ...current.data,
      signupRestriction: { blocked: true, canOpenWorkspace: true },
    },
  });
  mounted.rerender(<SignupForm />);
  await act(async () =>
    finish({ ok: true, emailSent: true, intentId: "accepted-before-block" }),
  );
  expect(
    (await screen.findByTestId("verification-source")).textContent,
  ).toContain("accepted-before-block");
  expect(screen.queryByText("workflow.abortFinal")).toBeNull();
  expect(mocks.mutate).toHaveBeenCalledOnce();
});

it("recovers an ambiguous receipt after a new restriction without redispatching an absent receipt", async () => {
  mocks.mutate.mockRejectedValueOnce(new Error("Response lost"));
  const mounted = completeMinimalSubmission();
  fireEvent.submit(mounted.container.querySelector("form")!);
  await waitFor(() =>
    expect(
      screen.getByRole<HTMLButtonElement>("button", {
        name: "recoverSubmission",
      }).disabled,
    ).toBe(false),
  );
  const current = mocks.options() as OptionsMockResult;
  mocks.options.mockReturnValue({
    ...current,
    data: {
      ...current.data,
      signupRestriction: { blocked: true, canOpenWorkspace: false },
    },
  });
  mounted.rerender(<SignupForm />);
  mocks.receipt.mockResolvedValueOnce(null);
  fireEvent.click(screen.getByRole("button", { name: "recoverSubmission" }));
  await waitFor(() => expect(mocks.receipt).toHaveBeenCalledOnce());
  await waitFor(() =>
    expect(
      screen.getByRole<HTMLButtonElement>("button", {
        name: "recoverSubmission",
      }).disabled,
    ).toBe(false),
  );
  expect(mocks.mutate).toHaveBeenCalledOnce();
  expect(screen.getByDisplayValue("Student").matches(":disabled")).toBe(true);
  mocks.receipt.mockResolvedValueOnce({
    ok: true,
    emailSent: true,
    intentId: "late-recovered",
  });
  fireEvent.click(screen.getByRole("button", { name: "recoverSubmission" }));
  expect(
    (await screen.findByTestId("verification-source")).textContent,
  ).toContain("late-recovered");
  expect(mocks.mutate).toHaveBeenCalledOnce();
});

it("requires explicit new-period review after a same-period restriction clears on actual rollover", async () => {
  const mounted = completeMinimalSubmission();
  const current = mocks.options() as OptionsMockResult;
  mocks.options.mockReturnValue({
    ...current,
    data: {
      ...current.data,
      signupRestriction: { blocked: true, canOpenWorkspace: true },
    },
  });
  mounted.rerender(<SignupForm />);
  const latest = {
    ...current.data,
    transition: transitionFixture("q2"),
    signupRestriction: { blocked: false, canOpenWorkspace: true },
  };
  mocks.options.mockReturnValue({ ...current, data: latest });
  mocks.retry.mockResolvedValue({ data: latest });
  mounted.rerender(<SignupForm />);
  expect(screen.getByDisplayValue("Student").matches(":disabled")).toBe(true);
  fireEvent.submit(mounted.container.querySelector("form")!);
  expect(mocks.mutate).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "reviewPeriod" }));
  await waitFor(() =>
    expect(screen.getByDisplayValue("Student").matches(":disabled")).toBe(
      false,
    ),
  );
  expect(screen.getByLabelText<HTMLInputElement>("Accept policy").checked).toBe(
    false,
  );
  fireEvent.click(screen.getByLabelText("Accept policy"));
  fireEvent.submit(mounted.container.querySelector("form")!);
  await waitFor(() => expect(mocks.mutate).toHaveBeenCalledOnce());
  expect(mocks.mutate.mock.calls[0]?.[0]).toMatchObject({
    expectedTermId: "q2",
  });
});

it("observes the existing options read to suppress the submit intro after a live block", () => {
  const mounted = render(
    <>
      <SignupIntro />
      <SignupForm />
    </>,
  );
  expect(screen.getByText("survey.intro")).toBeTruthy();
  expect(mocks.options).toHaveBeenCalledWith(undefined, { enabled: false });
  const current = mocks.options() as OptionsMockResult;
  mocks.options.mockReturnValue({
    ...current,
    data: {
      ...current.data,
      signupRestriction: { blocked: true, canOpenWorkspace: false },
    },
  });
  mounted.rerender(
    <>
      <SignupIntro />
      <SignupForm />
    </>,
  );
  expect(screen.queryByText("survey.intro")).toBeNull();
  expect(screen.getByText("workflow.abortFinal")).toBeTruthy();
});

it.each(["blocked", "error", "loading"])(
  "checks latest committed authority before a delayed CAPTCHA dispatch (%s)",
  async (state) => {
    let dispatch!: () => Promise<unknown>;
    let finish!: () => void;
    mocks.captchaRun.mockImplementationOnce((work: () => Promise<unknown>) => {
      dispatch = work;
      return new Promise<void>((resolve) => {
        finish = resolve;
      });
    });
    const mounted = completeMinimalSubmission();
    fireEvent.submit(mounted.container.querySelector("form")!);
    const current = mocks.options() as OptionsMockResult;
    mocks.options.mockReturnValue({
      ...current,
      isError: state === "error",
      isFetching: state === "loading",
      data: {
        ...current.data,
        signupRestriction: {
          blocked: state === "blocked",
          canOpenWorkspace: true,
        },
      },
    });
    mounted.rerender(<SignupForm />);
    await act(async () => {
      await dispatch();
      finish();
    });
    expect(mocks.mutate).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue("Student")).toBeTruthy();
  },
);

it("retains the original period and draft when the explicit new-period read fails", async () => {
  const view = completeMinimalSubmission();
  const current = mocks.options() as OptionsMockResult;
  mocks.options.mockReturnValue({
    ...current,
    data: { ...current.data, transition: transitionFixture("q2") },
  });
  mocks.retry.mockRejectedValue(new Error("Offline"));
  view.rerender(<SignupForm />);
  fireEvent.click(screen.getByRole("button", { name: "reviewPeriod" }));
  await screen.findByText("reviewFailed");
  expect(
    screen.getByLabelText<HTMLInputElement>("firstName signupFields.required")
      .value,
  ).toBe("Student");
  fireEvent.submit(view.container.querySelector("form")!);
  expect(mocks.mutate).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "reviewPeriod" })).toBeTruthy();
});

it("does not repeat the opening card's date/link while retaining the closing deadline and policy preview", () => {
  const current = mocks.options() as OptionsMockResult;
  const transition = transitionFixture();
  transition.current!.window.opensAt = "2090-11-01T00:00:00Z";
  transition.current!.window.closesAt = "2090-11-03T00:00:00Z";
  transition.current!.window.previewUrl = "https://example.test/preview";
  mocks.options.mockReturnValue({
    ...current,
    data: {
      ...current.data,
      transition,
      recruitment: {
        ...transition.current!.window,
        serverNow: transition.serverNow,
      },
    },
  });
  render(<SignupForm />);
  expect(screen.queryByText(/^opens:/)).toBeNull();
  expect(screen.queryByRole("link", { name: "sheet" })).toBeNull();
  expect(screen.getByText(/^closes:/)).toBeTruthy();
  expect(screen.getByText("preview")).toBeTruthy();
  expect(screen.getByText("readOnly")).toBeTruthy();
});

it("surfaces periodChanged instead of silently retargeting draftTerm if the user types before post-mount refetch resolves (#1218)", async () => {
  const current = mocks.options() as OptionsMockResult;
  // Simulate cached q1 options rendered while a post-mount refetch is still in flight.
  mocks.options.mockReturnValue({
    ...current,
    isFetchedAfterMount: true,
    isFetching: true,
    isError: false,
    data: { ...current.data, transition: transitionFixture("q1") },
  });
  const view = render(<SignupForm />);

  // User starts filling out the form and agrees to policy under cached q1.
  fireEvent.change(screen.getByLabelText("firstName signupFields.required"), {
    target: { value: "EarlyTypist" },
  });
  const policyCheckbox =
    screen.getByLabelText<HTMLInputElement>("Accept policy");
  fireEvent.click(policyCheckbox);
  expect(policyCheckbox.checked).toBe(true);

  // Refetch settles with a different active term (q2).
  const latest = { ...current.data, transition: transitionFixture("q2") };
  mocks.options.mockReturnValue({
    ...current,
    isFetchedAfterMount: true,
    isFetching: false,
    isError: false,
    data: latest,
  });
  mocks.retry.mockResolvedValue({ data: latest });
  view.rerender(<SignupForm />);

  // Must surface periodChanged rather than silently retargeting draftTerm to q2!
  const reviewBtn = screen.getByRole("button", { name: "reviewPeriod" });
  expect(reviewBtn).toBeTruthy();
  fireEvent.submit(view.container.querySelector("form")!);
  expect(mocks.mutate).not.toHaveBeenCalled();

  // Explicit review adopts q2 and clears prior policy agreement.
  fireEvent.click(reviewBtn);
  await waitFor(() =>
    expect(
      screen.getByLabelText<HTMLInputElement>("Accept policy").checked,
    ).toBe(false),
  );
});

it("requires at least 2 availability time slots when a tutee selects 2 subjects", async () => {
  mocks.options.mockReturnValue({
    isFetchedAfterMount: true,
    data: {
      subjects: [
        { id: "math", name: "Math" },
        { id: "physics", name: "Physics" },
      ],
      slots: [
        {
          id: "slot-mon",
          label: "Mon A",
          dayOfWeek: 1,
          startMin: 900,
          endMin: 960,
        },
        {
          id: "slot-wed",
          label: "Wed A",
          dayOfWeek: 3,
          startMin: 900,
          endMin: 960,
        },
      ],
      fields: signupSettings({
        tutee: {
          preferredContact: "optional",
          phone: "hidden",
          gradeLevel: "hidden",
          signatureName: "hidden",
          secondSubject: "optional",
          availability: "required",
        },
      }).tutee,
    },
    refetch: mocks.retry,
  });

  const view = render(<SignupForm />);
  fireEvent.change(screen.getByLabelText("firstName signupFields.required"), {
    target: { value: "Alex" },
  });
  fireEvent.change(screen.getByLabelText("lastName signupFields.optional"), {
    target: { value: "Lin" },
  });
  fireEvent.change(view.container.querySelector('input[type="email"]')!, {
    target: { value: "alex@example.test" },
  });
  fireEvent.change(
    screen.getByLabelText(/public\.signup\.fields\.firstChoice/),
    { target: { value: "math" } },
  );
  fireEvent.change(
    screen.getByLabelText(/signupFields\.labels\.secondSubject/),
    { target: { value: "physics" } },
  );
  // Guidance note appears for 2 requested subjects.
  expect(
    screen.getByText("public.signup.help.multiSubjectAvailability"),
  ).toBeTruthy();

  // Select only 1 slot and accept policy -> submit must be blocked with multi-subject error.
  fireEvent.click(screen.getByLabelText(/Mon A/));
  fireEvent.click(screen.getByLabelText("Accept policy"));
  fireEvent.submit(view.container.querySelector("form")!);
  expect(mocks.mutate).not.toHaveBeenCalled();
  expect(screen.getByText("selectAtLeastSlotsForSubjects")).toBeTruthy();

  // Select a second slot -> submit succeeds with both slots.
  fireEvent.click(screen.getByLabelText(/Wed A/));
  fireEvent.submit(view.container.querySelector("form")!);
  await waitFor(() => expect(mocks.mutate).toHaveBeenCalledTimes(1));
  expect(mocks.mutate.mock.calls[0]?.[0]).toMatchObject({
    firstChoiceId: "math",
    secondChoiceId: "physics",
    slotIds: ["slot-mon", "slot-wed"],
  });
});

it("blocks submission setup when secondSubject and availability are both required but only 1 active slot exists", () => {
  mocks.options.mockReturnValue({
    isFetchedAfterMount: true,
    data: {
      subjects: [
        { id: "math", name: "Math" },
        { id: "physics", name: "Physics" },
      ],
      slots: [
        {
          id: "slot-mon",
          label: "Mon A",
          dayOfWeek: 1,
          startMin: 900,
          endMin: 960,
        },
      ],
      fields: signupSettings({
        tutee: {
          preferredContact: "optional",
          phone: "hidden",
          gradeLevel: "hidden",
          signatureName: "hidden",
          secondSubject: "required",
          availability: "required",
        },
      }).tutee,
    },
    refetch: mocks.retry,
  });

  render(<SignupForm />);
  expect(screen.getByRole("status").textContent).toContain("setup");
  expect(
    screen.getAllByRole("textbox").every((input) => input.matches(":disabled")),
  ).toBe(true);
});

it("requires a phone number when a tutee asks to be texted or called, and submits both once entered", async () => {
  render(<SignupForm />);

  fireEvent.change(screen.getByLabelText("firstName signupFields.required"), {
    target: { value: "Taylor" },
  });
  fireEvent.change(screen.getByLabelText(/survey.emailLabel/), {
    target: { value: "taylor@example.test" },
  });
  fireEvent.change(
    screen.getByRole("combobox", {
      name: "public.signup.fields.firstChoice signupFields.required",
    }),
    { target: { value: "math" } },
  );
  fireEvent.click(screen.getByRole("checkbox", { name: /900|15:00/ }));
  fireEvent.click(screen.getByLabelText("Accept policy"));
  fireEvent.change(screen.getByLabelText(/signupFields.labels.signatureName/), {
    target: { value: "Taylor" },
  });

  // Pick "Text / SMS" quick method without entering a phone number.
  fireEvent.click(
    screen.getByRole("button", { name: "public.signup.contactMethods.text" }),
  );
  expect(
    screen.getByLabelText<HTMLInputElement>(
      /signupFields.labels.preferredContact/,
    ).value,
  ).toBe("public.signup.contactMethods.text");

  // Phone dynamically marks itself required and blocks submitting "text me" with no number.
  const phoneInput = screen.getByLabelText<HTMLInputElement>(
    /public.signup.fields.phone/,
  );
  expect(phoneInput.hasAttribute("required")).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "public.signup.submit" }));
  expect(mocks.mutate).not.toHaveBeenCalled();
  expect(screen.getByText("enterPhoneForContact")).toBeTruthy();

  // Entering a phone number clears the blocker and submits both phone and preferredContact.
  fireEvent.change(phoneInput, { target: { value: "555-123-4567" } });
  fireEvent.click(screen.getByRole("button", { name: "public.signup.submit" }));
  await waitFor(() => expect(mocks.mutate).toHaveBeenCalledTimes(1));
  expect(mocks.mutate.mock.calls[0]?.[0]).toMatchObject({
    phone: "555-123-4567",
    preferredContact: "public.signup.contactMethods.text",
  });
});

it("asks for an inline phone number when phone is hidden and preferredContact asks to text", async () => {
  mocks.options.mockReturnValue({
    isFetchedAfterMount: true,
    data: {
      subjects: [{ id: "math", name: "Math" }],
      slots: [],
      fields: signupSettings({
        tutee: {
          phone: "hidden",
          preferredContact: "required",
          availability: "hidden",
          signatureName: "hidden",
          secondSubject: "hidden",
        },
      }).tutee,
    },
    refetch: mocks.retry,
  });
  render(<SignupForm />);

  fireEvent.change(screen.getByLabelText("firstName signupFields.required"), {
    target: { value: "Jordan" },
  });
  fireEvent.change(screen.getByLabelText(/survey.emailLabel/), {
    target: { value: "jordan@example.test" },
  });
  fireEvent.change(
    screen.getByRole("combobox", {
      name: "public.signup.fields.firstChoice signupFields.required",
    }),
    { target: { value: "math" } },
  );
  fireEvent.change(
    screen.getByLabelText(/signupFields.labels.preferredContact/),
    { target: { value: "text me" } },
  );
  fireEvent.click(screen.getByLabelText("Accept policy"));

  fireEvent.click(screen.getByRole("button", { name: "public.signup.submit" }));
  expect(mocks.mutate).not.toHaveBeenCalled();
  expect(screen.getByText("includePhoneInContact")).toBeTruthy();

  fireEvent.change(
    screen.getByLabelText(/signupFields.labels.preferredContact/),
    { target: { value: "text me at 555-123-4567" } },
  );
  fireEvent.click(screen.getByRole("button", { name: "public.signup.submit" }));
  await waitFor(() => expect(mocks.mutate).toHaveBeenCalledTimes(1));
  expect(mocks.mutate.mock.calls[0]?.[0]).toMatchObject({
    preferredContact: "text me at 555-123-4567",
  });
});

it("still requires an inline phone number when phone is hidden even if a recovery draft prefilled phone", () => {
  mocks.options.mockReturnValue({
    isFetchedAfterMount: true,
    data: {
      subjects: [{ id: "math", name: "Math" }],
      slots: [],
      fields: signupSettings({
        tutee: {
          phone: "hidden",
          preferredContact: "required",
          availability: "hidden",
          signatureName: "hidden",
          secondSubject: "hidden",
        },
      }).tutee,
    },
    refetch: mocks.retry,
  });
  render(
    <SignupForm
      recoveryDraft={{
        draftId: "draft-hidden-phone",
        version: 1,
        answers: {
          firstName: "Recovered",
          lastName: "Student",
          englishName: "Recovered Student",
          phone: "555-0199",
          preferredContact: "text me",
          firstChoiceId: "math",
          slotIds: [],
        },
      }}
    />,
  );

  fireEvent.change(screen.getByLabelText(/survey.emailLabel/), {
    target: { value: "recovered@example.test" },
  });
  fireEvent.click(screen.getByLabelText("Accept policy"));
  fireEvent.click(screen.getByRole("button", { name: "public.signup.submit" }));

  // Hidden phone will be stripped by normalizeTuteeFields, so "text me" must stay blocked.
  expect(mocks.mutate).not.toHaveBeenCalled();
  expect(screen.getByText("includePhoneInContact")).toBeTruthy();
});

it("marks Other as selected and focuses the preferred contact input when clicked", () => {
  render(<SignupForm />);
  const otherButton = screen.getByRole("button", {
    name: "public.signup.contactMethods.other",
  });
  const contactInput = screen.getByLabelText<HTMLInputElement>(
    /signupFields.labels.preferredContact/,
  );

  fireEvent.click(otherButton);
  expect(otherButton.getAttribute("aria-pressed")).toBe("true");
  expect(document.activeElement).toBe(contactInput);
});

it("renders admin-defined contact methods, editable samples, and custom requiresPhone validation", async () => {
  mocks.options.mockReturnValue({
    isFetchedAfterMount: true,
    data: {
      subjects: [{ id: "math", name: "Math" }],
      slots: [],
      fields: signupSettings({
        tutee: {
          phone: "optional",
          preferredContact: "required",
          availability: "hidden",
          signatureName: "hidden",
          secondSubject: "hidden",
        },
      }).tutee,
      contactConfig: {
        version: 2,
        phoneSample: "e.g. +86 138-0000-0000",
        contactSample: "e.g. WeChat ID or evenings",
        methods: [
          {
            id: "wechat",
            label: "WeChat",
            requiresPhone: false,
            sample: "e.g. WeChat ID: student123",
          },
          {
            id: "whatsapp",
            label: "WhatsApp",
            requiresPhone: true,
            sample: "e.g. Best after 5pm",
          },
        ],
      },
    },
    refetch: mocks.retry,
  });
  render(<SignupForm />);

  const phoneInput = screen.getByLabelText<HTMLInputElement>(
    /public.signup.fields.phone/,
  );
  const contactInput = screen.getByLabelText<HTMLInputElement>(
    /signupFields.labels.preferredContact/,
  );
  expect(phoneInput.placeholder).toBe("e.g. +86 138-0000-0000");
  expect(contactInput.placeholder).toBe("e.g. WeChat ID or evenings");

  // Picking custom non-phone method updates placeholder to its method-specific sample.
  fireEvent.click(screen.getByRole("button", { name: "WeChat" }));
  expect(contactInput.value).toBe("WeChat");
  expect(contactInput.placeholder).toBe("e.g. WeChat ID: student123");
  expect(phoneInput.hasAttribute("required")).toBe(false);

  // Picking custom phone-required method updates placeholder and requires Phone.
  fireEvent.click(screen.getByRole("button", { name: "WhatsApp" }));
  expect(contactInput.value).toBe("WhatsApp");
  expect(contactInput.placeholder).toBe("e.g. Best after 5pm");
  expect(phoneInput.hasAttribute("required")).toBe(true);
});

it("blocks tutee signup setup when secondSubject is required with only 1 active course and recovers when a second course activates (#1499)", async () => {
  const fields = signupSettings({
    tutee: {
      preferredContact: "hidden",
      phone: "hidden",
      gradeLevel: "hidden",
      signatureName: "hidden",
      availability: "hidden",
      secondSubject: "required",
    },
  }).tutee;
  mocks.options.mockReturnValue({
    isFetchedAfterMount: true,
    data: {
      subjects: [{ id: "math", name: "Math" }],
      slots: [],
      fields,
    },
    refetch: mocks.retry,
  });
  const view = render(<SignupForm />);
  expect(screen.getByRole("status").textContent).toContain("setup");
  expect(screen.getByRole("status").textContent).toContain("missing");
  expect(
    screen.getAllByRole("textbox").every((input) => input.matches(":disabled")),
  ).toBe(true);
  expect(
    screen
      .getByRole("button", { name: "public.signup.submit" })
      .matches(":disabled"),
  ).toBe(true);
  fireEvent.submit(view.container.querySelector("form")!);
  expect(mocks.mutate).not.toHaveBeenCalled();

  // Optional second subject with 1 course stays usable.
  mocks.options.mockReturnValue({
    isFetchedAfterMount: true,
    data: {
      subjects: [{ id: "math", name: "Math" }],
      slots: [],
      fields: { ...fields, secondSubject: "optional" },
    },
    refetch: mocks.retry,
  });
  view.rerender(<SignupForm />);
  expect(screen.queryByRole("status")).toBeNull();
  expect(
    screen
      .getByRole("button", { name: "public.signup.submit" })
      .matches(":disabled"),
  ).toBe(false);

  // Back to required secondSubject + 2 active courses -> unlocked with distinct-choice guard intact.
  mocks.options.mockReturnValue({
    isFetchedAfterMount: true,
    data: {
      subjects: [
        { id: "math", name: "Math" },
        { id: "physics", name: "Physics" },
      ],
      slots: [],
      fields,
    },
    refetch: mocks.retry,
  });
  view.rerender(<SignupForm />);
  expect(screen.queryByRole("status")).toBeNull();
  fireEvent.change(screen.getByLabelText("firstName signupFields.required"), {
    target: { value: "Student" },
  });
  fireEvent.change(screen.getByLabelText(/survey.emailLabel/), {
    target: { value: "student@example.test" },
  });
  const firstSelect = screen.getByRole<HTMLSelectElement>("combobox", {
    name: "public.signup.fields.firstChoice signupFields.required",
  });
  const secondSelect = screen.getByRole<HTMLSelectElement>("combobox", {
    name: /signupFields.labels.secondSubject/,
  });
  fireEvent.change(firstSelect, { target: { value: "math" } });
  expect(
    Array.from(secondSelect.options).map((option) => option.value),
  ).toEqual(["", "physics"]);
  fireEvent.change(secondSelect, { target: { value: "physics" } });
  fireEvent.click(screen.getByLabelText("Accept policy"));
  fireEvent.click(screen.getByRole("button", { name: "public.signup.submit" }));
  await waitFor(() => expect(mocks.mutate).toHaveBeenCalledTimes(1));
  expect(mocks.mutate.mock.calls[0]?.[0]).toMatchObject({
    firstChoiceId: "math",
    secondChoiceId: "physics",
  });
});

it("reconciles a retired availability slot on options refresh, informs the applicant, and submits only active slots (#1507)", async () => {
  const fields = signupSettings({
    tutee: {
      preferredContact: "hidden",
      phone: "hidden",
      gradeLevel: "hidden",
      signatureName: "hidden",
      secondSubject: "optional",
      availability: "required",
    },
  }).tutee;
  const subjects = [
    { id: "math", name: "Math" },
    { id: "physics", name: "Physics" },
  ];
  const slotMon = {
    id: "slot-mon",
    label: "Mon A",
    dayOfWeek: 1,
    startMin: 900,
    endMin: 960,
  };
  const slotWed = {
    id: "slot-wed",
    label: "Wed A",
    dayOfWeek: 3,
    startMin: 900,
    endMin: 960,
  };
  const slotFri = {
    id: "slot-fri",
    label: "Fri A",
    dayOfWeek: 5,
    startMin: 900,
    endMin: 960,
  };

  mocks.options.mockReturnValue({
    isFetchedAfterMount: true,
    data: { subjects, slots: [slotMon, slotWed], fields },
    refetch: mocks.retry,
  });
  const view = render(<SignupForm />);

  fireEvent.change(screen.getByLabelText("firstName signupFields.required"), {
    target: { value: "Alex" },
  });
  fireEvent.change(screen.getByLabelText(/survey.emailLabel/), {
    target: { value: "alex@example.test" },
  });
  fireEvent.change(
    screen.getByLabelText(/public\.signup\.fields\.firstChoice/),
    { target: { value: "math" } },
  );
  fireEvent.change(
    screen.getByLabelText(/signupFields\.labels\.secondSubject/),
    { target: { value: "physics" } },
  );
  fireEvent.click(screen.getByLabelText(/Mon A/));
  fireEvent.click(screen.getByLabelText(/Wed A/));
  fireEvent.click(screen.getByLabelText("Accept policy"));

  // Staff retires Monday while keeping Wednesday (and adds Friday).
  mocks.options.mockReturnValue({
    isFetchedAfterMount: true,
    data: { subjects, slots: [slotWed, slotFri], fields },
    refetch: mocks.retry,
  });
  view.rerender(<SignupForm />);

  // Applicant is informed about the removed slot while other answers and Wed survive.
  expect(
    screen.getByText("public.signup.help.removedUnavailableSlots"),
  ).toBeTruthy();
  expect(
    screen.getByLabelText<HTMLInputElement>("firstName signupFields.required")
      .value,
  ).toBe("Alex");
  expect(screen.getByLabelText<HTMLInputElement>(/Wed A/).checked).toBe(true);

  // Two subjects still selected with only 1 surviving active slot -> blocked by minimum count!
  fireEvent.submit(view.container.querySelector("form")!);
  expect(mocks.mutate).not.toHaveBeenCalled();
  expect(screen.getByText("selectAtLeastSlotsForSubjects")).toBeTruthy();

  // Clearing optional second subject leaves 1 subject + 1 surviving active slot -> submits ONLY slot-wed.
  fireEvent.change(
    screen.getByLabelText(/signupFields\.labels\.secondSubject/),
    { target: { value: "" } },
  );
  fireEvent.submit(view.container.querySelector("form")!);
  await waitFor(() => expect(mocks.mutate).toHaveBeenCalledTimes(1));
  expect(mocks.mutate.mock.calls[0]?.[0]).toMatchObject({
    firstChoiceId: "math",
    secondChoiceId: undefined,
    slotIds: ["slot-wed"],
  });
});

it("reconciles retired slots in a restored recovery draft only after options load cleanly (#1507)", async () => {
  const fields = signupSettings({
    tutee: {
      preferredContact: "hidden",
      phone: "hidden",
      gradeLevel: "hidden",
      signatureName: "hidden",
      secondSubject: "hidden",
      availability: "required",
    },
  }).tutee;
  const recoveryDraft: RecoverySignupDraft = {
    draftId: "draft-retired-slot",
    version: 1,
    answers: {
      firstName: "Recovered",
      lastName: "Student",
      englishName: "Recovered Student",
      firstChoiceId: "math",
      slotIds: ["slot-retired", "slot-wed"],
      preferredContact: "",
    },
  };

  // While loading, do not drop draft slotIds.
  mocks.options.mockReturnValue({
    isLoading: true,
    isFetchedAfterMount: false,
    refetch: mocks.retry,
  });
  const view = render(<SignupForm recoveryDraft={recoveryDraft} />);
  expect(screen.getByRole("status").textContent).toContain("loading");

  // Once options load with only slot-wed active, reconcile retired slot and keep surviving selection.
  mocks.options.mockReturnValue({
    isFetchedAfterMount: true,
    data: {
      subjects: [{ id: "math", name: "Math" }],
      slots: [
        {
          id: "slot-wed",
          label: "Wed A",
          dayOfWeek: 3,
          startMin: 900,
          endMin: 960,
        },
      ],
      fields,
    },
    refetch: mocks.retry,
  });
  view.rerender(<SignupForm recoveryDraft={recoveryDraft} />);

  expect(
    screen.getByText("public.signup.help.removedUnavailableSlots"),
  ).toBeTruthy();
  expect(screen.getByLabelText<HTMLInputElement>(/Wed A/).checked).toBe(true);
  fireEvent.change(screen.getByLabelText(/survey.emailLabel/), {
    target: { value: "recovered@example.test" },
  });
  fireEvent.click(screen.getByLabelText("Accept policy"));
  fireEvent.submit(view.container.querySelector("form")!);
  await waitFor(() => expect(mocks.mutate).toHaveBeenCalledTimes(1));
  expect(mocks.mutate.mock.calls[0]?.[0]).toMatchObject({
    slotIds: ["slot-wed"],
  });
});

it("enforces requiresPhone for the Other contact option with free-text notes, standalone phone, and embedded digits (#1511)", async () => {
  mocks.options.mockReturnValue({
    isFetchedAfterMount: true,
    data: {
      subjects: [{ id: "math", name: "Math" }],
      slots: [],
      fields: signupSettings({
        tutee: {
          phone: "optional",
          preferredContact: "required",
          availability: "hidden",
          signatureName: "hidden",
          secondSubject: "hidden",
        },
      }).tutee,
      contactConfig: {
        version: 2,
        phoneSample: "",
        contactSample: "",
        methods: [
          { id: "email", label: "", requiresPhone: false, sample: "" },
          { id: "other", label: "", requiresPhone: true, sample: "" },
        ],
      },
    },
    refetch: mocks.retry,
  });
  render(<SignupForm />);

  fireEvent.change(screen.getByLabelText("firstName signupFields.required"), {
    target: { value: "Sam" },
  });
  fireEvent.change(screen.getByLabelText(/survey.emailLabel/), {
    target: { value: "sam@example.test" },
  });
  fireEvent.change(
    screen.getByRole("combobox", {
      name: "public.signup.fields.firstChoice signupFields.required",
    }),
    { target: { value: "math" } },
  );
  fireEvent.click(screen.getByLabelText("Accept policy"));

  fireEvent.click(
    screen.getByRole("button", { name: "public.signup.contactMethods.other" }),
  );
  const contactInput = screen.getByLabelText<HTMLInputElement>(
    /signupFields.labels.preferredContact/,
  );
  const phoneInput = screen.getByLabelText<HTMLInputElement>(
    /public.signup.fields.phone/,
  );
  fireEvent.change(contactInput, { target: { value: "Meet by the library" } });

  // Free text under Other with requiresPhone: true must require a phone number.
  expect(phoneInput.hasAttribute("required")).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "public.signup.submit" }));
  expect(mocks.mutate).not.toHaveBeenCalled();
  expect(screen.getByText("enterPhoneForContact")).toBeTruthy();

  // Embedding a phone number in the free-text note satisfies the requirement.
  fireEvent.change(contactInput, {
    target: { value: "Meet by the library (555-123-4567)" },
  });
  expect(phoneInput.hasAttribute("required")).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "public.signup.submit" }));
  await waitFor(() => expect(mocks.mutate).toHaveBeenCalledTimes(1));
  expect(mocks.mutate.mock.calls[0]?.[0]).toMatchObject({
    preferredContact: "Meet by the library (555-123-4567)",
  });
});

it("handles Other requiresPhone with standalone phone, hidden phone inline check, and default optional behavior (#1511)", async () => {
  // 1. Other with requiresPhone: true satisfied by standalone phone field.
  mocks.options.mockReturnValue({
    isFetchedAfterMount: true,
    data: {
      subjects: [{ id: "math", name: "Math" }],
      slots: [],
      fields: signupSettings({
        tutee: {
          phone: "optional",
          preferredContact: "required",
          availability: "hidden",
          signatureName: "hidden",
          secondSubject: "hidden",
        },
      }).tutee,
      contactConfig: {
        version: 2,
        phoneSample: "",
        contactSample: "",
        methods: [
          { id: "email", label: "", requiresPhone: false, sample: "" },
          { id: "other", label: "", requiresPhone: true, sample: "" },
        ],
      },
    },
    refetch: mocks.retry,
  });
  const firstView = render(<SignupForm />);
  fireEvent.change(screen.getByLabelText("firstName signupFields.required"), {
    target: { value: "Sam" },
  });
  fireEvent.change(screen.getByLabelText(/survey.emailLabel/), {
    target: { value: "sam@example.test" },
  });
  fireEvent.change(
    screen.getByRole("combobox", {
      name: "public.signup.fields.firstChoice signupFields.required",
    }),
    { target: { value: "math" } },
  );
  fireEvent.click(
    screen.getByRole("button", { name: "public.signup.contactMethods.other" }),
  );
  fireEvent.change(
    screen.getByLabelText(/signupFields.labels.preferredContact/),
    { target: { value: "Meet by the library" } },
  );
  fireEvent.change(screen.getByLabelText(/public.signup.fields.phone/), {
    target: { value: "555-123-4567" },
  });
  fireEvent.click(screen.getByLabelText("Accept policy"));
  fireEvent.click(screen.getByRole("button", { name: "public.signup.submit" }));
  await waitFor(() => expect(mocks.mutate).toHaveBeenCalledTimes(1));
  expect(mocks.mutate.mock.calls[0]?.[0]).toMatchObject({
    phone: "555-123-4567",
    preferredContact: "Meet by the library",
  });
  firstView.unmount();

  // 2. Other with requiresPhone: true and phone hidden asks for inline phone digits.
  mocks.mutate.mockClear();
  mocks.options.mockReturnValue({
    isFetchedAfterMount: true,
    data: {
      subjects: [{ id: "math", name: "Math" }],
      slots: [],
      fields: signupSettings({
        tutee: {
          phone: "hidden",
          preferredContact: "required",
          availability: "hidden",
          signatureName: "hidden",
          secondSubject: "hidden",
        },
      }).tutee,
      contactConfig: {
        version: 2,
        phoneSample: "",
        contactSample: "",
        methods: [
          { id: "email", label: "", requiresPhone: false, sample: "" },
          { id: "other", label: "", requiresPhone: true, sample: "" },
        ],
      },
    },
    refetch: mocks.retry,
  });
  const secondView = render(<SignupForm />);
  fireEvent.change(screen.getByLabelText("firstName signupFields.required"), {
    target: { value: "Jordan" },
  });
  fireEvent.change(screen.getByLabelText(/survey.emailLabel/), {
    target: { value: "jordan@example.test" },
  });
  fireEvent.change(
    screen.getByRole("combobox", {
      name: "public.signup.fields.firstChoice signupFields.required",
    }),
    { target: { value: "math" } },
  );
  fireEvent.click(
    screen.getByRole("button", { name: "public.signup.contactMethods.other" }),
  );
  fireEvent.change(
    screen.getByLabelText(/signupFields.labels.preferredContact/),
    { target: { value: "Meet by the library" } },
  );
  fireEvent.click(screen.getByLabelText("Accept policy"));
  fireEvent.click(screen.getByRole("button", { name: "public.signup.submit" }));
  expect(mocks.mutate).not.toHaveBeenCalled();
  expect(screen.getByText("includePhoneInContact")).toBeTruthy();
  secondView.unmount();

  // 3. Default optional Other (requiresPhone: false) submits an ordinary free-text note without phone.
  mocks.options.mockReturnValue({
    isFetchedAfterMount: true,
    data: {
      subjects: [{ id: "math", name: "Math" }],
      slots: [],
      fields: signupSettings({
        tutee: {
          phone: "optional",
          preferredContact: "required",
          availability: "hidden",
          signatureName: "hidden",
          secondSubject: "hidden",
        },
      }).tutee,
    },
    refetch: mocks.retry,
  });
  render(<SignupForm />);
  fireEvent.change(screen.getByLabelText("firstName signupFields.required"), {
    target: { value: "Riley" },
  });
  fireEvent.change(screen.getByLabelText(/survey.emailLabel/), {
    target: { value: "riley@example.test" },
  });
  fireEvent.change(
    screen.getByRole("combobox", {
      name: "public.signup.fields.firstChoice signupFields.required",
    }),
    { target: { value: "math" } },
  );
  fireEvent.click(
    screen.getByRole("button", { name: "public.signup.contactMethods.other" }),
  );
  fireEvent.change(
    screen.getByLabelText(/signupFields.labels.preferredContact/),
    { target: { value: "Meet by the library" } },
  );
  fireEvent.click(screen.getByLabelText("Accept policy"));
  fireEvent.click(screen.getByRole("button", { name: "public.signup.submit" }));
  await waitFor(() => expect(mocks.mutate).toHaveBeenCalledTimes(1));
  expect(mocks.mutate.mock.calls[0]?.[0]).toMatchObject({
    preferredContact: "Meet by the library",
  });
});

it("keeps selected slots intact on failed options refresh and reconciles retired subjects on clean refresh (#1507)", async () => {
  const fields = signupSettings({
    tutee: {
      preferredContact: "hidden",
      phone: "hidden",
      gradeLevel: "hidden",
      signatureName: "hidden",
      secondSubject: "optional",
      availability: "required",
    },
  }).tutee;
  const slotMon = {
    id: "slot-mon",
    label: "Mon A",
    dayOfWeek: 1,
    startMin: 900,
    endMin: 960,
  };
  const slotWed = {
    id: "slot-wed",
    label: "Wed A",
    dayOfWeek: 3,
    startMin: 900,
    endMin: 960,
  };
  mocks.options.mockReturnValue({
    isFetchedAfterMount: true,
    data: {
      subjects: [
        { id: "math", name: "Math" },
        { id: "physics", name: "Physics" },
      ],
      slots: [slotMon, slotWed],
      fields,
    },
    refetch: mocks.retry,
  });
  const view = render(<SignupForm />);
  fireEvent.change(screen.getByLabelText("firstName signupFields.required"), {
    target: { value: "Alex" },
  });
  fireEvent.change(screen.getByLabelText(/survey.emailLabel/), {
    target: { value: "alex@example.test" },
  });
  fireEvent.change(
    screen.getByLabelText(/public\.signup\.fields\.firstChoice/),
    { target: { value: "math" } },
  );
  fireEvent.change(
    screen.getByLabelText(/signupFields\.labels\.secondSubject/),
    { target: { value: "physics" } },
  );
  fireEvent.click(screen.getByLabelText(/Mon A/));
  fireEvent.click(screen.getByLabelText(/Wed A/));
  fireEvent.click(screen.getByLabelText("Accept policy"));

  // Failed options refresh with empty/partial data must NOT wipe selections or warn.
  mocks.options.mockReturnValue({
    isFetchedAfterMount: true,
    isError: true,
    data: {
      subjects: [{ id: "math", name: "Math" }],
      slots: [slotWed],
      fields,
    },
    refetch: mocks.retry,
  });
  view.rerender(<SignupForm />);
  expect(
    screen.queryByText("public.signup.help.removedUnavailableSlots"),
  ).toBeNull();
  expect(
    screen.queryByText("public.signup.help.removedUnavailableSubjects"),
  ).toBeNull();

  // Recovery with full options restores both slots intact, then retiring Physics reconciles subject cleanly.
  mocks.options.mockReturnValue({
    isFetchedAfterMount: true,
    isError: false,
    data: {
      subjects: [{ id: "math", name: "Math" }],
      slots: [slotMon, slotWed],
      fields,
    },
    refetch: mocks.retry,
  });
  view.rerender(<SignupForm />);
  expect(
    screen.getByText("public.signup.help.removedUnavailableSubjects"),
  ).toBeTruthy();
  expect(screen.getByLabelText<HTMLInputElement>(/Mon A/).checked).toBe(true);
  expect(screen.getByLabelText<HTMLInputElement>(/Wed A/).checked).toBe(true);
  fireEvent.submit(view.container.querySelector("form")!);
  await waitFor(() => expect(mocks.mutate).toHaveBeenCalledTimes(1));
  expect(mocks.mutate.mock.calls[0]?.[0]).toMatchObject({
    firstChoiceId: "math",
    secondChoiceId: undefined,
    slotIds: ["slot-mon", "slot-wed"],
  });
});

it("does not wipe slots during in-flight refetch, reconciles signed-in account slot retirement without false positives, and keeps notice on Account->Custom switch (#1507)", async () => {
  const fields = signupSettings({
    tutee: {
      preferredContact: "hidden",
      phone: "hidden",
      gradeLevel: "hidden",
      signatureName: "hidden",
      secondSubject: "hidden",
      availability: "required",
    },
  }).tutee;
  const slotMon = {
    id: "slot-mon",
    label: "Mon A",
    dayOfWeek: 1,
    startMin: 900,
    endMin: 960,
  };
  const slotWed = {
    id: "slot-wed",
    label: "Wed A",
    dayOfWeek: 3,
    startMin: 900,
    endMin: 960,
  };
  const signedInBase = {
    ready: true as const,
    needsOnboarding: false as const,
    name: "Signed Student",
    firstName: "Signed",
    lastName: "Student",
    preferredName: null,
    alternativeNames: null,
    legacyName: null,
    email: "signed@example.test",
    role: "STUDENT",
    gradeLevel: null,
    phone: null,
    preferredContact: null,
    hasOpenConfirmedRequest: false,
    accountSlotIds: ["slot-mon", "slot-wed"],
  };

  mocks.options.mockReturnValue({
    isFetchedAfterMount: true,
    isFetching: false,
    data: {
      subjects: [{ id: "math", name: "Math" }],
      slots: [slotMon, slotWed],
      fields,
      signedInAccount: signedInBase,
    },
    refetch: mocks.retry,
  });
  const view = render(<SignupForm />);

  // In-flight refetch must not prematurely fire removal notices.
  mocks.options.mockReturnValue({
    isFetchedAfterMount: true,
    isFetching: true,
    data: {
      subjects: [{ id: "math", name: "Math" }],
      slots: [slotWed],
      fields,
      signedInAccount: { ...signedInBase, accountSlotIds: ["slot-wed"] },
    },
    refetch: mocks.retry,
  });
  view.rerender(<SignupForm />);
  expect(
    screen.queryByText("public.signup.help.removedUnavailableSlots"),
  ).toBeNull();

  // Settled refresh where server already filtered slot-mon out of accountSlotIds surfaces the notice.
  mocks.options.mockReturnValue({
    isFetchedAfterMount: true,
    isFetching: false,
    data: {
      subjects: [{ id: "math", name: "Math" }],
      slots: [slotWed],
      fields,
      signedInAccount: { ...signedInBase, accountSlotIds: ["slot-wed"] },
    },
    refetch: mocks.retry,
  });
  view.rerender(<SignupForm />);
  expect(
    screen.getByText("public.signup.help.removedUnavailableSlots"),
  ).toBeTruthy();

  // Switching to custom availability preserves the removal notice and only copies active slot-wed.
  fireEvent.click(
    screen.getByRole("button", {
      name: "public.signedInSignup.chooseDifferentTimes",
    }),
  );
  expect(
    screen.getByText("public.signup.help.removedUnavailableSlots"),
  ).toBeTruthy();
  expect(
    mocks.translationParams.get("public.signup.help.removedUnavailableSlots"),
  ).toEqual({ count: 1 });
  expect(screen.getByLabelText<HTMLInputElement>(/Wed A/).checked).toBe(true);

  // Switching back to Account availability keeps the removal notice with count=1.
  fireEvent.click(
    screen.getByRole("button", {
      name: "public.signedInSignup.useAccountAvailability",
    }),
  );
  expect(
    screen.getByText("public.signup.help.removedUnavailableSlots"),
  ).toBeTruthy();
  expect(
    mocks.translationParams.get("public.signup.help.removedUnavailableSlots"),
  ).toEqual({ count: 1 });
});

it("avoids double-counting when the last account slot retires after a prior Custom visit (#1507)", () => {
  const fields = signupSettings({
    tutee: {
      preferredContact: "hidden",
      phone: "hidden",
      gradeLevel: "hidden",
      signatureName: "hidden",
      secondSubject: "hidden",
      availability: "required",
    },
  }).tutee;
  const slotMon = {
    id: "slot-mon",
    label: "Mon A",
    dayOfWeek: 1,
    startMin: 900,
    endMin: 960,
  };
  const slotWed = {
    id: "slot-wed",
    label: "Wed A",
    dayOfWeek: 3,
    startMin: 900,
    endMin: 960,
  };
  const slotFri = {
    id: "slot-fri",
    label: "Fri A",
    dayOfWeek: 5,
    startMin: 900,
    endMin: 960,
  };
  const signedInBase = {
    ready: true as const,
    needsOnboarding: false as const,
    name: "Signed Student",
    firstName: "Signed",
    lastName: "Student",
    preferredName: null,
    alternativeNames: null,
    legacyName: null,
    email: "signed@example.test",
    role: "STUDENT",
    gradeLevel: null,
    phone: null,
    preferredContact: null,
    hasOpenConfirmedRequest: false,
    accountSlotIds: ["slot-mon"],
  };

  mocks.options.mockReturnValue({
    isFetchedAfterMount: true,
    isFetching: false,
    data: {
      subjects: [{ id: "math", name: "Math" }],
      slots: [slotMon, slotWed, slotFri],
      fields,
      signedInAccount: signedInBase,
    },
    refetch: mocks.retry,
  });
  const view = render(<SignupForm />);

  // Visit Custom (copies slot-mon into hidden custom draft) then return to Account mode.
  fireEvent.click(
    screen.getByRole("button", {
      name: "public.signedInSignup.chooseDifferentTimes",
    }),
  );
  fireEvent.click(
    screen.getByRole("button", {
      name: "public.signedInSignup.useAccountAvailability",
    }),
  );

  // Staff retires slot-mon (the sole account slot) -> count must be 1, not 2.
  mocks.options.mockReturnValue({
    isFetchedAfterMount: true,
    isFetching: false,
    data: {
      subjects: [{ id: "math", name: "Math" }],
      slots: [slotWed, slotFri],
      fields,
      signedInAccount: { ...signedInBase, accountSlotIds: [] },
    },
    refetch: mocks.retry,
  });
  view.rerender(<SignupForm />);
  expect(
    screen.getByText("public.signup.help.removedUnavailableSlots"),
  ).toBeTruthy();
  expect(
    mocks.translationParams.get("public.signup.help.removedUnavailableSlots"),
  ).toEqual({ count: 1 });

  // User picks slot-wed in fallback picker; if slot-wed later retires too, total becomes 2.
  fireEvent.click(screen.getByLabelText(/Wed A/));
  mocks.options.mockReturnValue({
    isFetchedAfterMount: true,
    isFetching: false,
    data: {
      subjects: [{ id: "math", name: "Math" }],
      slots: [slotFri],
      fields,
      signedInAccount: { ...signedInBase, accountSlotIds: [] },
    },
    refetch: mocks.retry,
  });
  view.rerender(<SignupForm />);
  expect(
    mocks.translationParams.get("public.signup.help.removedUnavailableSlots"),
  ).toEqual({ count: 2 });
});

it("applies Other requiresPhone when typing free text directly without clicking Other and clears requirement when emptied (#1511)", () => {
  mocks.options.mockReturnValue({
    isFetchedAfterMount: true,
    data: {
      subjects: [{ id: "math", name: "Math" }],
      slots: [],
      fields: signupSettings({
        tutee: {
          phone: "optional",
          preferredContact: "optional",
          availability: "hidden",
          signatureName: "hidden",
          secondSubject: "hidden",
        },
      }).tutee,
      contactConfig: {
        version: 2,
        phoneSample: "",
        contactSample: "",
        methods: [
          { id: "email", label: "", requiresPhone: false, sample: "" },
          { id: "other", label: "", requiresPhone: true, sample: "" },
        ],
      },
    },
    refetch: mocks.retry,
  });
  render(<SignupForm />);
  const contactInput = screen.getByLabelText<HTMLInputElement>(
    /signupFields.labels.preferredContact/,
  );
  const phoneInput = screen.getByLabelText<HTMLInputElement>(
    /public.signup.fields.phone/,
  );

  // Typing free text directly without clicking Other triggers phone requirement.
  fireEvent.change(contactInput, { target: { value: "Meet by the library" } });
  expect(phoneInput.hasAttribute("required")).toBe(true);

  // Clearing preferredContact back to empty releases the phone requirement.
  fireEvent.change(contactInput, { target: { value: "" } });
  expect(phoneInput.hasAttribute("required")).toBe(false);
});

it("mirrors signupBootstrap into signupOptions only after a successful post-mount fetch without clobbering newer cache entries or resetting timestamps", () => {
  const client = createTestQueryClient();
  const legacyKey = [["tutee", "signupOptions"], { type: "query" }] as const;
  const newerLegacyData = {
    subjects: [{ id: "newer", name: "Newer Subject" }],
    slots: [],
  };
  client.setQueryData(legacyKey, newerLegacyData, { updatedAt: 5_000 });

  // 1. Pre-mount cached bootstrap data (isFetchedAfterMount: false) must NOT overwrite newer legacy data.
  mocks.options.mockReturnValue({
    isFetchedAfterMount: false,
    isFetching: true,
    isError: false,
    dataUpdatedAt: 1_000,
    data: {
      subjects: [{ id: "stale", name: "Stale Subject" }],
      slots: [],
    },
    refetch: mocks.retry,
  });
  const view = render(
    <QueryClientProvider client={client}>
      <SignupForm />
    </QueryClientProvider>,
  );
  expect(client.getQueryData(legacyKey)).toEqual(newerLegacyData);
  expect(client.getQueryState(legacyKey)?.dataUpdatedAt).toBe(5_000);

  // 2. Failed post-mount refresh must NOT overwrite legacy data either.
  mocks.options.mockReturnValue({
    isFetchedAfterMount: true,
    isFetching: false,
    isError: true,
    dataUpdatedAt: 7_000,
    data: {
      subjects: [{ id: "errored", name: "Errored Subject" }],
      slots: [],
    },
    refetch: mocks.retry,
  });
  view.rerender(
    <QueryClientProvider client={client}>
      <SignupForm />
    </QueryClientProvider>,
  );
  expect(client.getQueryData(legacyKey)).toEqual(newerLegacyData);
  expect(client.getQueryState(legacyKey)?.dataUpdatedAt).toBe(5_000);

  // 3. Successful post-mount read older than existing legacy cache (4_000 < 5_000) must NOT clobber newer data.
  mocks.options.mockReturnValue({
    isFetchedAfterMount: true,
    isFetching: false,
    isError: false,
    dataUpdatedAt: 4_000,
    data: {
      subjects: [{ id: "older", name: "Older Subject" }],
      slots: [],
    },
    refetch: mocks.retry,
  });
  view.rerender(
    <QueryClientProvider client={client}>
      <SignupForm />
    </QueryClientProvider>,
  );
  expect(client.getQueryData(legacyKey)).toEqual(newerLegacyData);
  expect(client.getQueryState(legacyKey)?.dataUpdatedAt).toBe(5_000);

  // 4. Genuine newer successful post-mount read (9_000 > 5_000) mirrors and preserves updatedAt === 9_000.
  mocks.options.mockReturnValue({
    isFetchedAfterMount: true,
    isFetching: false,
    isError: false,
    dataUpdatedAt: 9_000,
    data: {
      subjects: [{ id: "fresh", name: "Fresh Subject" }],
      slots: [],
    },
    refetch: mocks.retry,
  });
  view.rerender(
    <QueryClientProvider client={client}>
      <SignupForm />
    </QueryClientProvider>,
  );
  expect(client.getQueryData(legacyKey)).toMatchObject({
    subjects: [{ id: "fresh", name: "Fresh Subject" }],
    slots: [],
  });
  expect(client.getQueryState(legacyKey)?.dataUpdatedAt).toBe(9_000);
});
