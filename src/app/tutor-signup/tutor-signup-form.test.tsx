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

it("blocks setup when required distinct subjects exceed active courses and recovers when another course activates (#1499)", () => {
  const twoRequiredFields = signupSettings({
    tutor: {
      secondSubject: "required",
      thirdSubject: "optional",
      preferredContact: "hidden",
    },
  }).tutor;
  mocks.options.mockReturnValue({
    data: {
      subjects: [{ id: "math", name: "Math" }],
      fields: twoRequiredFields,
    },
    refetch: mocks.retryOptions,
  });
  const view = render(<TutorSignupForm />);
  expect(screen.getByRole("status").textContent).toContain("setup");
  expect(screen.getByRole("status").textContent).toContain("missing");
  expect(
    screen
      .getByRole("button", { name: "public.tutorSignup.submit" })
      .matches(":disabled"),
  ).toBe(true);
  fireEvent.submit(view.container.querySelector("form")!);
  expect(mocks.mutate).not.toHaveBeenCalled();

  // Recovery when a second distinct course becomes active.
  mocks.options.mockReturnValue({
    data: {
      subjects: [
        { id: "math", name: "Math" },
        { id: "science", name: "Science" },
      ],
      fields: twoRequiredFields,
    },
    refetch: mocks.retryOptions,
  });
  view.rerender(<TutorSignupForm />);
  expect(screen.queryByRole("status")).toBeNull();
  const submitButton = screen.getByRole("button", {
    name: "public.tutorSignup.submit",
  });
  expect(submitButton.matches(":disabled")).toBe(false);
  const selectors = screen.getAllByRole<HTMLSelectElement>("combobox");
  fireEvent.change(selectors[0]!, { target: { value: "math" } });
  // Distinct-choice guard (#424) excludes Math from the second selector.
  expect(
    Array.from(selectors[1]!.options).map((option) => option.value),
  ).toEqual(["", "science"]);
  fireEvent.change(selectors[1]!, { target: { value: "science" } });
  fireEvent.change(screen.getByLabelText("firstName signupFields.required"), {
    target: { value: "Tutor" },
  });
  fireEvent.change(
    screen.getByLabelText(
      "public.tutorSignup.fields.email signupFields.required",
    ),
    { target: { value: "tutor@example.test" } },
  );
  fireEvent.click(screen.getByLabelText("Accept policy"));
  fireEvent.click(submitButton);
  expect(mocks.mutate).toHaveBeenCalledWith(
    expect.objectContaining({
      subjects: [
        expect.objectContaining({ subjectId: "math" }),
        expect.objectContaining({ subjectId: "science" }),
        expect.objectContaining({ subjectId: "" }),
      ],
    }),
  );
});

it("blocks setup with 2 courses when all 3 subjects are required, but allows 2 courses when only 2 are required (#1499)", () => {
  const threeRequiredFields = signupSettings({
    tutor: {
      secondSubject: "required",
      thirdSubject: "required",
      preferredContact: "hidden",
    },
  }).tutor;
  mocks.options.mockReturnValue({
    data: {
      subjects: [
        { id: "math", name: "Math" },
        { id: "science", name: "Science" },
      ],
      fields: threeRequiredFields,
    },
    refetch: mocks.retryOptions,
  });
  const view = render(<TutorSignupForm />);
  expect(screen.getByRole("status").textContent).toContain("setup");
  expect(
    screen
      .getByRole("button", { name: "public.tutorSignup.submit" })
      .matches(":disabled"),
  ).toBe(true);
  fireEvent.submit(view.container.querySelector("form")!);
  expect(mocks.mutate).not.toHaveBeenCalled();

  // Optional second + required third needs only 2 distinct courses -> allowed.
  mocks.options.mockReturnValue({
    data: {
      subjects: [
        { id: "math", name: "Math" },
        { id: "science", name: "Science" },
      ],
      fields: signupSettings({
        tutor: {
          secondSubject: "optional",
          thirdSubject: "required",
          preferredContact: "hidden",
        },
      }).tutor,
    },
    refetch: mocks.retryOptions,
  });
  view.rerender(<TutorSignupForm />);
  expect(screen.queryByRole("status")).toBeNull();
  expect(
    screen
      .getByRole("button", { name: "public.tutorSignup.submit" })
      .matches(":disabled"),
  ).toBe(false);

  // Optional second + optional third needs only 1 course -> allowed.
  mocks.options.mockReturnValue({
    data: {
      subjects: [{ id: "math", name: "Math" }],
      fields: signupSettings({
        tutor: {
          secondSubject: "optional",
          thirdSubject: "optional",
          preferredContact: "hidden",
        },
      }).tutor,
    },
    refetch: mocks.retryOptions,
  });
  view.rerender(<TutorSignupForm />);
  expect(screen.queryByRole("status")).toBeNull();
  expect(
    screen
      .getByRole("button", { name: "public.tutorSignup.submit" })
      .matches(":disabled"),
  ).toBe(false);
});

it("clears previous course grade, AP, and self-study evidence when switching subjects directly or via empty option (#1512)", () => {
  mocks.options.mockReturnValue({
    data: {
      subjects: [
        { id: "science", name: "AP Science", level: { name: "AP", apScored: true } },
        { id: "math", name: "AP Math", level: { name: "AP", apScored: true } },
        { id: "history", name: "History", level: { name: "Honors", apScored: false } },
      ],
      fields: signupSettings({
        tutor: {
          secondSubject: "hidden",
          thirdSubject: "hidden",
          preferredContact: "hidden",
        },
      }).tutor,
    },
    refetch: mocks.retryOptions,
  });
  render(<TutorSignupForm />);
  const subjectSelect = screen.getByRole<HTMLSelectElement>("combobox", {
    name: "signupFields.labels.firstSubject signupFields.required",
  });

  // Fill Science with taken/grade, AP score, and self-study evidence.
  fireEvent.change(subjectSelect, { target: { value: "science" } });
  fireEvent.click(
    screen.getByRole("checkbox", {
      name: "public.tutorSignup.qual.taken signupFields.optional",
    }),
  );
  fireEvent.change(
    screen.getByLabelText(
      "public.tutorSignup.fields.grade signupFields.optional",
    ),
    { target: { value: "A in Science" } },
  );
  fireEvent.click(
    screen.getByRole("checkbox", {
      name: "public.tutorSignup.qual.hasApScore signupFields.optional",
    }),
  );
  fireEvent.change(
    screen.getByLabelText(
      "public.tutorSignup.fields.apScore signupFields.optional",
    ),
    { target: { value: "5" } },
  );
  fireEvent.click(
    screen.getByRole("checkbox", {
      name: "public.tutorSignup.qual.selfStudied signupFields.optional",
    }),
  );
  fireEvent.change(
    screen.getByLabelText(
      "public.tutorSignup.fields.selfStudyNote signupFields.optional",
    ),
    { target: { value: "Science lab prep" } },
  );

  // Switch directly from Science to Math -> all previous course evidence resets.
  fireEvent.change(subjectSelect, { target: { value: "math" } });
  expect(
    screen.getByRole<HTMLInputElement>("checkbox", {
      name: "public.tutorSignup.qual.taken signupFields.optional",
    }).checked,
  ).toBe(false);
  expect(
    screen.getByRole<HTMLInputElement>("checkbox", {
      name: "public.tutorSignup.qual.hasApScore signupFields.optional",
    }).checked,
  ).toBe(false);
  expect(
    screen.getByRole<HTMLInputElement>("checkbox", {
      name: "public.tutorSignup.qual.selfStudied signupFields.optional",
    }).checked,
  ).toBe(false);
  expect(screen.queryByLabelText(/public\.tutorSignup\.fields\.grade/)).toBeNull();
  expect(screen.queryByLabelText(/public\.tutorSignup\.fields\.apScore/)).toBeNull();
  expect(
    screen.queryByLabelText(/public\.tutorSignup\.fields\.selfStudyNote/),
  ).toBeNull();

  // Fill Math evidence, then switch through empty option "" to History.
  fireEvent.click(
    screen.getByRole("checkbox", {
      name: "public.tutorSignup.qual.taken signupFields.optional",
    }),
  );
  fireEvent.change(
    screen.getByLabelText(
      "public.tutorSignup.fields.grade signupFields.optional",
    ),
    { target: { value: "A+ in Math" } },
  );
  fireEvent.click(
    screen.getByRole("checkbox", {
      name: "public.tutorSignup.qual.selfStudied signupFields.optional",
    }),
  );
  fireEvent.change(
    screen.getByLabelText(
      "public.tutorSignup.fields.selfStudyNote signupFields.optional",
    ),
    { target: { value: "Math competition" } },
  );
  fireEvent.change(subjectSelect, { target: { value: "" } });
  fireEvent.change(subjectSelect, { target: { value: "history" } });
  expect(
    screen.getByRole<HTMLInputElement>("checkbox", {
      name: "public.tutorSignup.qual.taken signupFields.optional",
    }).checked,
  ).toBe(false);
  expect(
    screen.getByRole<HTMLInputElement>("checkbox", {
      name: "public.tutorSignup.qual.selfStudied signupFields.optional",
    }).checked,
  ).toBe(false);

  // Submitting sends clean History row with no leaked Science/Math evidence.
  fireEvent.change(screen.getByLabelText("firstName signupFields.required"), {
    target: { value: "Tutor" },
  });
  fireEvent.change(
    screen.getByLabelText(
      "public.tutorSignup.fields.email signupFields.required",
    ),
    { target: { value: "tutor@example.test" } },
  );
  fireEvent.click(screen.getByLabelText("Accept policy"));
  fireEvent.click(
    screen.getByRole("button", { name: "public.tutorSignup.submit" }),
  );
  expect(mocks.mutate).toHaveBeenCalledTimes(1);
  expect(mocks.mutate.mock.calls[0]?.[0]).toMatchObject({
    subjects: [
      {
        subjectId: "history",
        taken: undefined,
        grade: undefined,
        hasApScore: undefined,
        apScore: undefined,
        selfStudied: undefined,
        selfStudyNote: undefined,
      },
      { subjectId: "" },
      { subjectId: "" },
    ],
  });
});

it("revalidates required qualification fields after changing subjects (#1512)", () => {
  mocks.options.mockReturnValue({
    data: {
      subjects: [
        { id: "science", name: "AP Science", level: { name: "AP", apScored: true } },
        { id: "math", name: "AP Math", level: { name: "AP", apScored: true } },
      ],
      fields: signupSettings({
        tutor: {
          secondSubject: "hidden",
          thirdSubject: "hidden",
          preferredContact: "hidden",
          taken: "required",
          grade: "required",
          hasApScore: "required",
          apScore: "required",
          selfStudied: "required",
          selfStudyNote: "required",
        },
      }).tutor,
    },
    refetch: mocks.retryOptions,
  });
  render(<TutorSignupForm />);

  fireEvent.change(screen.getByLabelText("firstName signupFields.required"), {
    target: { value: "Tutor" },
  });
  fireEvent.change(
    screen.getByLabelText(
      "public.tutorSignup.fields.email signupFields.required",
    ),
    { target: { value: "tutor@example.test" } },
  );
  const subjectSelect = screen.getByRole<HTMLSelectElement>("combobox", {
    name: "signupFields.labels.firstSubject signupFields.required",
  });
  fireEvent.change(subjectSelect, { target: { value: "science" } });
  fireEvent.change(
    screen.getByRole("combobox", { name: "public.tutorSignup.qual.taken" }),
    { target: { value: "true" } },
  );
  fireEvent.change(
    screen.getByLabelText("public.tutorSignup.fields.grade signupFields.required"),
    { target: { value: "A" } },
  );
  fireEvent.change(
    screen.getByRole("combobox", { name: "public.tutorSignup.qual.hasApScore" }),
    { target: { value: "true" } },
  );
  fireEvent.change(
    screen.getByLabelText("public.tutorSignup.fields.apScore signupFields.required"),
    { target: { value: "5" } },
  );
  fireEvent.change(
    screen.getByRole("combobox", { name: "public.tutorSignup.qual.selfStudied" }),
    { target: { value: "true" } },
  );
  fireEvent.change(
    screen.getByLabelText(
      "public.tutorSignup.fields.selfStudyNote signupFields.required",
    ),
    { target: { value: "Lab prep" } },
  );
  fireEvent.click(screen.getByLabelText("Accept policy"));

  // Change subject to AP Math without answering the new row's required qualifications.
  fireEvent.change(subjectSelect, { target: { value: "math" } });
  fireEvent.click(
    screen.getByRole("button", { name: "public.tutorSignup.submit" }),
  );
  expect(mocks.mutate).not.toHaveBeenCalled();
  expect(
    screen
      .getByRole("combobox", { name: "public.tutorSignup.qual.taken" })
      .getAttribute("aria-invalid"),
  ).toBe("true");
  expect(
    screen
      .getByRole("combobox", { name: "public.tutorSignup.qual.hasApScore" })
      .getAttribute("aria-invalid"),
  ).toBe("true");
  expect(
    screen
      .getByRole("combobox", { name: "public.tutorSignup.qual.selfStudied" })
      .getAttribute("aria-invalid"),
  ).toBe("true");

  // Answering Yes on the newly selected course requires fresh detail values too.
  fireEvent.change(
    screen.getByRole("combobox", { name: "public.tutorSignup.qual.taken" }),
    { target: { value: "true" } },
  );
  expect(
    screen.getByLabelText<HTMLInputElement>(
      "public.tutorSignup.fields.grade signupFields.required",
    ).value,
  ).toBe("");
  expect(
    screen
      .getByLabelText("public.tutorSignup.fields.grade signupFields.required")
      .getAttribute("aria-invalid"),
  ).toBe("true");
});

it("keeps sibling row qualifications intact when changing another row and clears retired subjects on refresh (#1512, #1507)", () => {
  const fields = signupSettings({
    tutor: {
      secondSubject: "optional",
      thirdSubject: "hidden",
      preferredContact: "hidden",
    },
  }).tutor;
  mocks.options.mockReturnValue({
    data: {
      subjects: [
        { id: "science", name: "Science" },
        { id: "math", name: "Math" },
        { id: "history", name: "History" },
      ],
      fields,
    },
    refetch: mocks.retryOptions,
  });
  const view = render(<TutorSignupForm />);
  const selects = screen.getAllByRole<HTMLSelectElement>("combobox");

  // Fill row 0 (Science) and row 1 (Math) with distinct grades.
  fireEvent.change(selects[0]!, { target: { value: "science" } });
  fireEvent.change(selects[1]!, { target: { value: "math" } });
  const takenCheckboxes = screen.getAllByRole<HTMLInputElement>("checkbox", {
    name: "public.tutorSignup.qual.taken signupFields.optional",
  });
  fireEvent.click(takenCheckboxes[0]!);
  fireEvent.click(takenCheckboxes[1]!);
  const gradeInputs = screen.getAllByLabelText<HTMLInputElement>(
    "public.tutorSignup.fields.grade signupFields.optional",
  );
  fireEvent.change(gradeInputs[0]!, { target: { value: "A in Science" } });
  fireEvent.change(gradeInputs[1]!, { target: { value: "A in Math" } });

  // Changing row 0 to History clears row 0 without touching row 1's Math grade.
  fireEvent.change(selects[0]!, { target: { value: "history" } });
  const remainingGrades = screen.getAllByLabelText<HTMLInputElement>(
    "public.tutorSignup.fields.grade signupFields.optional",
  );
  expect(remainingGrades).toHaveLength(1);
  expect(remainingGrades[0]!.value).toBe("A in Math");

  // Retiring Math on options refresh clears row 1 and its Math grade and informs the applicant.
  mocks.options.mockReturnValue({
    data: {
      subjects: [
        { id: "science", name: "Science" },
        { id: "history", name: "History" },
      ],
      fields,
    },
    refetch: mocks.retryOptions,
  });
  view.rerender(<TutorSignupForm />);
  expect(
    screen.getByText("public.signup.help.removedUnavailableSubjects"),
  ).toBeTruthy();
  expect(selects[0]!.value).toBe("history");
  expect(selects[1]!.value).toBe("");
  expect(
    screen.queryByLabelText(
      "public.tutorSignup.fields.grade signupFields.optional",
    ),
  ).toBeNull();
});
