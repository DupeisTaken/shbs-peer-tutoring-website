// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BrandingProvider } from "~/app/_components/branding-provider";
import { resolveBranding } from "~/lib/branding-config";
import { signupSettings } from "~/lib/signup-fields";
import { TutorSignupForm } from "./tutor-signup-form";
import type { NameFieldStates } from "~/lib/name-field-policy";
import type { PublicSignupTransition } from "~/lib/public-signup-transition";
const mocks = vi.hoisted(() => ({
  nameStates: undefined as NameFieldStates | undefined,
  options: vi.fn(),
  policy: vi.fn(),
  submit: vi.fn(),
  submitSignedIn: vi.fn(),
  mutate: vi.fn(),
  mutateSignedIn: vi.fn(),
  retryOptions: vi.fn(),
  retryPolicy: vi.fn(),
}));
vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTimeZone: () => "Asia/Shanghai",
  useTranslations: () => (key: string) => key,
  useFormatter: () => ({
    dateTime: (value: Date | number, options: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat("en", options).format(value),
    number: (value: number, options: Intl.NumberFormatOptions) =>
      new Intl.NumberFormat("en", options).format(value),
  }),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("~/trpc/react", async () => ({
  api: {
    program: {
      ...(
        await import("~/test/name-field-policy-fixtures")
      ).nameFieldPolicyQueries(() => mocks.nameStates),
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
    application: {
      options: { useQuery: mocks.options },
      policy: { useQuery: mocks.policy },
      submit: { useMutation: mocks.submit },
      submitSignedIn: { useMutation: mocks.submitSignedIn },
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
beforeEach(() => {
  mocks.nameStates = undefined;
  vi.clearAllMocks();
  mocks.options.mockReturnValue({
    data: { subjects: [{ id: "math", name: "Math" }] },
    refetch: mocks.retryOptions,
  });
  mocks.policy.mockReturnValue({
    data: { title: "Tutor policy", body: "Published rules", revision: "r1" },
    refetch: mocks.retryPolicy,
  });
  mocks.submit.mockReturnValue({
    isPending: false,
    isSuccess: false,
    mutate: mocks.mutate,
  });
  mocks.submitSignedIn.mockReturnValue({
    isPending: false,
    isSuccess: false,
    mutate: mocks.mutateSignedIn,
  });
});
afterEach(cleanup);
it("shows a loading state instead of an empty subject picker", () => {
  mocks.options.mockReturnValue({ isLoading: true });
  render(<TutorSignupForm />);
  expect(screen.getByRole("status").textContent).toContain("loading");
  expect(screen.queryByRole("combobox")).toBeNull();
});
it.each(["hidden", "optional"] as const)(
  "omits orphan Latin guidance when only the other-language field is %s",
  (alternativeNames) => {
    mocks.nameStates = {
      firstName: "hidden",
      lastName: "hidden",
      preferredName: "hidden",
      alternativeNames,
    };
    const view = render(<TutorSignupForm />);
    expect(screen.queryByText("nameHint")).toBeNull();
    expect(view.container.querySelector('input[name="firstName"]')).toBeNull();
    expect(
      screen.getByLabelText(
        "public.tutorSignup.fields.email signupFields.required",
      ),
    ).toBeTruthy();
    expect(mocks.mutate).not.toHaveBeenCalled();
  },
);
it("retries both prerequisite reads without submitting an application", () => {
  mocks.options.mockReturnValue({ isError: true, refetch: mocks.retryOptions });
  render(<TutorSignupForm />);
  expect(screen.getByRole("alert")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "survey.retry" }));
  expect(mocks.retryOptions).toHaveBeenCalledOnce();
  expect(mocks.retryPolicy).toHaveBeenCalledOnce();
});
it.each(["subjects", "policy"])(
  "explains missing %s instead of offering a dead form",
  (missing) => {
    if (missing === "subjects")
      mocks.options.mockReturnValue({ data: { subjects: [] } });
    else mocks.policy.mockReturnValue({ data: null });
    render(<TutorSignupForm />);
    expect(screen.getByRole("status").textContent).toContain("setup");
    expect(
      screen
        .getByRole("button", { name: "public.tutorSignup.submit" })
        .matches(":disabled"),
    ).toBe(true);
  },
);
it("renders a ready form with submit enabled and highlights missing fields before submission", () => {
  const view = render(<TutorSignupForm />);
  expect(screen.getAllByRole("combobox")).toHaveLength(3);
  const submitButton = screen.getByRole("button", {
    name: "public.tutorSignup.submit",
  });
  expect(submitButton.hasAttribute("disabled")).toBe(false);
  fireEvent.click(submitButton);
  expect(mocks.mutate).not.toHaveBeenCalled();
  expect(
    view.container.querySelectorAll('[aria-invalid="true"]').length,
  ).toBeGreaterThan(0);
});
it("preserves the successful outcome and points accepted applicants to registration", () => {
  mocks.submit.mockReturnValue({ isSuccess: true });
  mocks.options.mockReturnValue({ isError: true });
  render(<TutorSignupForm />);
  expect(
    screen
      .getByRole("link", { name: "public.tutorSignup.haveCode" })
      .getAttribute("href"),
  ).toBe("/register");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText("public.applicationRetryNotice")).toBeTruthy();
});

it("keeps a required third subject in its original position when the second is hidden", () => {
  mocks.options.mockReturnValue({
    data: {
      subjects: [
        { id: "math", name: "Math" },
        { id: "science", name: "Science" },
      ],
      fields: signupSettings({
        tutor: {
          secondSubject: "hidden",
          thirdSubject: "required",
          preferredContact: "hidden",
        },
      }).tutor,
    },
  });
  render(<TutorSignupForm />);
  const selectors = screen.getAllByRole("combobox");
  expect(selectors).toHaveLength(2);
  expect(selectors[1]!.hasAttribute("required")).toBe(true);
  expect(
    screen.queryByLabelText(/signupFields.labels.preferredContact/),
  ).toBeNull();
  fireEvent.change(selectors[0]!, { target: { value: "math" } });
  fireEvent.change(selectors[1]!, { target: { value: "science" } });
  fireEvent.change(screen.getByLabelText("firstName signupFields.required"), {
    target: { value: "Tutor" },
  });
  fireEvent.change(
    screen.getByLabelText(
      "public.tutorSignup.fields.email signupFields.required",
    ),
    {
      target: { value: "tutor@example.test" },
    },
  );
  fireEvent.click(screen.getByLabelText("Accept policy"));
  fireEvent.click(
    screen.getByRole("button", { name: "public.tutorSignup.submit" }),
  );
  expect(mocks.mutate).toHaveBeenCalledWith(
    expect.objectContaining({
      agreed: true,
      policyRevision: "r1",
      subjects: [
        expect.objectContaining({ subjectId: "math" }),
        { subjectId: "" },
        expect.objectContaining({ subjectId: "science" }),
      ],
    }),
  );
});
it("renders explicit required yes/no answers and conditional required details", () => {
  mocks.options.mockReturnValue({
    data: {
      subjects: [{ id: "math", name: "Math" }],
      fields: signupSettings({
        tutor: {
          taken: "required",
          grade: "required",
          secondSubject: "hidden",
          thirdSubject: "hidden",
        },
      }).tutor,
    },
  });
  render(<TutorSignupForm />);
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "math" } });
  const answer = screen.getByRole("combobox", {
    name: "public.tutorSignup.qual.taken",
  });
  expect(answer.hasAttribute("required")).toBe(true);
  fireEvent.change(answer, { target: { value: "false" } });
  expect(screen.queryByLabelText(/public.tutorSignup.fields.grade/)).toBeNull();
  fireEvent.change(answer, { target: { value: "true" } });
  expect(
    screen
      .getByLabelText(/public.tutorSignup.fields.grade/)
      .hasAttribute("required"),
  ).toBe(true);
});

it("uses the server's runtime title in policy consent", () => {
  render(
    <BrandingProvider
      branding={resolveBranding({ APP_TITLE: "Runtime Campus" })}
    >
      <TutorSignupForm />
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
    const { container } = render(<TutorSignupForm />);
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
    expect(screen.getByText("Tutor policy").closest("details")).toBeTruthy();
  },
);

it("labels qualification answers and their conditional details", () => {
  render(<TutorSignupForm />);
  expect(
    screen
      .getByLabelText("firstName signupFields.required")
      .hasAttribute("required"),
  ).toBe(true);
  fireEvent.change(
    screen.getByRole("combobox", {
      name: "signupFields.labels.firstSubject signupFields.required",
    }),
    { target: { value: "math" } },
  );
  const taken = screen.getByRole("checkbox", {
    name: "public.tutorSignup.qual.taken signupFields.optional",
  });
  fireEvent.click(taken);
  expect(
    screen
      .getByLabelText("public.tutorSignup.fields.grade signupFields.optional")
      .hasAttribute("required"),
  ).toBe(false);
});

it("retains entered identity and groups when cached prerequisites fail", () => {
  const view = render(<TutorSignupForm />);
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
  view.rerender(<TutorSignupForm />);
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
      .getByRole("button", { name: "public.tutorSignup.submit" })
      .matches(":disabled"),
  ).toBe(true);
});

function tutorTransition(): PublicSignupTransition {
  return {
    serverNow: "2026-10-30T00:00:00Z",
    timeZone: "Asia/Shanghai",
    current: {
      termId: "q1",
      label: "2026–27 Q1",
      kind: "quarter",
      window: {
        enabled: false,
        opensAt: null,
        closesAt: null,
        previewUrl: null,
      },
    },
    next: {
      label: "2026–27 Q2",
      opensAt: "2090-11-01T02:00:00Z",
      closesAt: null,
      enabled: true,
      previewUrl: null,
      preparationValid: true,
      refresh: null,
    },
  };
}

it("shows a configured tutor opening during blocked activation without enabling the active form", () => {
  const transition = tutorTransition();
  transition.next!.refresh = {
    executeAt: "2090-11-01T01:00:00Z",
    state: "BLOCKED",
    valid: false,
  };
  mocks.options.mockReturnValue({
    data: {
      subjects: [{ id: "math", name: "Math" }],
      transition,
      recruitment: {
        ...transition.current!.window,
        serverNow: transition.serverNow,
      },
    },
    refetch: mocks.retryOptions,
  });
  const view = render(<TutorSignupForm />);
  expect(screen.getByRole("heading", { name: "tutorTitle" })).toBeTruthy();
  expect(screen.getByText("configuredOpening")).toBeTruthy();
  expect(screen.getByText("needsReview")).toBeTruthy();
  expect(view.container.querySelector("time")?.dateTime).toBe(
    transition.next!.opensAt,
  );
  expect(screen.queryByRole("timer")).toBeNull();
  expect(screen.queryByText("nextTitle")).toBeNull();
  expect(
    screen
      .getByRole("button", { name: "public.tutorSignup.submit" })
      .matches(":disabled"),
  ).toBe(true);
  for (const input of view.container.querySelectorAll(
    "form input, form select, form textarea",
  ))
    expect(input.matches(":disabled")).toBe(true);
  fireEvent.submit(view.container.querySelector("form")!);
  expect(mocks.mutate).not.toHaveBeenCalled();
});

it("retains a tutor draft through closure and suppresses a cached opening after a failed read", () => {
  const transition = tutorTransition();
  transition.current!.window.enabled = true;
  const data = {
    subjects: [{ id: "math", name: "Math" }],
    fields: signupSettings({
      tutor: {
        secondSubject: "hidden",
        thirdSubject: "hidden",
        preferredContact: "hidden",
      },
    }).tutor,
    transition,
    recruitment: {
      ...transition.current!.window,
      serverNow: transition.serverNow,
    },
  };
  mocks.options.mockReturnValue({ data, refetch: mocks.retryOptions });
  const view = render(<TutorSignupForm />);
  const name = screen.getByLabelText<HTMLInputElement>(
    "firstName signupFields.required",
  );
  fireEvent.change(name, { target: { value: "Retained tutor" } });
  fireEvent.change(
    screen.getByLabelText(
      "public.tutorSignup.fields.email signupFields.required",
    ),
    { target: { value: "retained-tutor@example.test" } },
  );
  fireEvent.change(screen.getByRole("combobox"), {
    target: { value: "math" },
  });
  fireEvent.click(screen.getByLabelText("Accept policy"));
  expect(
    screen
      .getByRole("button", { name: "public.tutorSignup.submit" })
      .matches(":disabled"),
  ).toBe(false);

  const closed = {
    ...data,
    recruitment: { ...data.recruitment, enabled: false },
    transition: {
      ...transition,
      current: {
        ...transition.current!,
        window: { ...transition.current!.window, enabled: false },
      },
    },
  };
  mocks.options.mockReturnValue({ data: closed, refetch: mocks.retryOptions });
  view.rerender(<TutorSignupForm />);
  expect(screen.getByRole("heading", { name: "tutorTitle" })).toBeTruthy();
  expect(screen.getByRole("timer")).toBeTruthy();
  expect(view.container.querySelector("time")?.dateTime).toBe(
    transition.next!.opensAt,
  );
  expect(name.value).toBe("Retained tutor");
  expect(name.matches(":disabled")).toBe(true);
  fireEvent.submit(view.container.querySelector("form")!);
  expect(mocks.mutate).not.toHaveBeenCalled();

  mocks.options.mockReturnValue({
    data: closed,
    refetch: mocks.retryOptions,
    isError: true,
    error: { message: "Offline" },
  });
  view.rerender(<TutorSignupForm />);
  expect(screen.getByText("unverified")).toBeTruthy();
  expect(screen.queryByRole("timer")).toBeNull();
  expect(view.container.querySelector("time")).toBeNull();
  expect(name.value).toBe("Retained tutor");
  expect(name.matches(":disabled")).toBe(true);
  fireEvent.submit(view.container.querySelector("form")!);
  expect(mocks.mutate).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "survey.retry" }));
  expect(mocks.retryOptions).toHaveBeenCalledOnce();

  mocks.options.mockReturnValue({ data: closed, refetch: mocks.retryOptions });
  view.rerender(<TutorSignupForm />);
  expect(screen.getByRole("timer")).toBeTruthy();
  expect(name.value).toBe("Retained tutor");
  expect(name.matches(":disabled")).toBe(true);
  expect(mocks.mutate).not.toHaveBeenCalled();
});
