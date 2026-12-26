// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { BrandingProvider } from "~/app/_components/branding-provider";
import { resolveBranding } from "~/lib/branding-config";
import { signupSettings } from "~/lib/signup-fields";
import type { PublicSignupTransition } from "~/lib/public-signup-transition";
import { SignupForm } from "./signup-form";
import { SignupIntro } from "./signup-intro";
import { CrewSignupForm } from "../crew-signup/crew-signup-form";
import { TutorSignupForm } from "../tutor-signup/tutor-signup-form";
import { ViewerSignupFlow } from "../viewer-signup/viewer-signup-flow";

function transitionFixture(): PublicSignupTransition {
  return {
    serverNow: new Date().toISOString(),
    timeZone: "Asia/Shanghai",
    current: {
      termId: "q1",
      label: "2026–27 Q1",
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
  signOutToSignupPath: vi.fn(),
  captchaRun: vi.fn(),
  tuteeOptions: vi.fn(),
  tuteePolicy: vi.fn(),
  tuteeSubmit: vi.fn(),
  tuteeSubmitSignedIn: vi.fn(),
  tuteeReceipt: vi.fn(),
  tuteeSignedInReceipt: vi.fn(),
  crewMyApplication: vi.fn(),
  crewSubmitSignedIn: vi.fn(),
  crewClaimInvitation: vi.fn(),
  tutorOptions: vi.fn(),
  tutorPolicy: vi.fn(),
  tutorSubmit: vi.fn(),
  tutorSubmitSignedIn: vi.fn(),
  tutorSubmitSignedInState: { isPending: false, isSuccess: false, error: null as Error | null },
}));

vi.mock("~/app/_actions/auth", () => ({
  signOutToSignupPath: mocks.signOutToSignupPath,
}));

vi.mock("~/app/_components/signup-captcha", () => ({
  useSignupCaptcha: () => ({
    run: mocks.captchaRun,
    pending: false,
    panel: null,
  }),
  CaptchaError: ({ error }: { error: { message: string } }) => (
    <span>{error.message}</span>
  ),
}));

vi.mock("~/app/_components/policy-agreement", () => ({
  PolicyAgreement: ({
    checked,
    onChange,
  }: {
    checked: boolean;
    onChange: (value: boolean) => void;
  }) => (
    <input
      type="checkbox"
      aria-label="Accept policy"
      checked={checked}
      onChange={(event) => onChange(event.target.checked)}
    />
  ),
}));

vi.mock("./signup-transition-notice", () => ({
  SignupTransitionNotice: () => null,
  useSignupClock: () => Date.now(),
}));

vi.mock("../register/invitation-receipt", () => ({
  InvitationReceipt: ({
    invitation,
  }: {
    invitation: { invitationId: string; code?: string };
  }) => (
    <div data-testid="invitation-receipt">
      {invitation.invitationId}:{invitation.code ?? ""}
    </div>
  ),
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
            offeredGrades: [9, 10, 11, 12],
            currentSchoolYear: "26-27",
          },
          refetch: async () => ({ data: {} }),
        }),
      },
    },
    tutee: {
      signupBootstrap: {
        useQuery: (...args: unknown[]) => {
          const opt = mocks.tuteeOptions(...args) as Record<string, unknown>;
          const pol = mocks.tuteePolicy(...args) as Record<string, unknown>;
          return {
            ...opt,
            isError: Boolean(opt.isError) || Boolean(pol?.isError),
            isFetching: Boolean(opt.isFetching) || Boolean(pol?.isFetching),
            isLoading: Boolean(opt.isLoading) || Boolean(pol?.isLoading),
            data: opt.data
              ? {
                  ...(opt.data as Record<string, unknown>),
                  policy: pol?.data,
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
      signupOptions: { useQuery: mocks.tuteeOptions },
      surveyPolicy: { useQuery: mocks.tuteePolicy },
      submitSurvey: {
        useMutation: () => ({
          mutateAsync: mocks.tuteeSubmit,
          isPending: false,
          error: null,
        }),
      },
      submitSignedInSurvey: {
        useMutation: () => ({
          mutateAsync: mocks.tuteeSubmitSignedIn,
          isPending: false,
          error: null,
        }),
      },
      signupReceipt: {
        useMutation: () => ({
          mutateAsync: mocks.tuteeReceipt,
          isPending: false,
          error: null,
        }),
      },
      signedInSignupReceipt: {
        useMutation: () => ({
          mutateAsync: mocks.tuteeSignedInReceipt,
          isPending: false,
          error: null,
        }),
      },
    },
    crew: {
      myApplication: { useQuery: mocks.crewMyApplication },
      submitSignedInApplication: {
        useMutation: (opts?: { onSuccess?: () => void }) => ({
          mutateAsync: async (input: unknown) => {
            const res: unknown = await mocks.crewSubmitSignedIn(input);
            opts?.onSuccess?.();
            return res;
          },
          isPending: false,
          isSuccess: false,
          error: null,
        }),
      },
      claimMyInvitation: {
        useMutation: () => ({
          mutateAsync: mocks.crewClaimInvitation,
          isPending: false,
          error: null,
        }),
      },
      submitApplication: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      requestStatus: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      verifyApplication: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      applicationStatus: { useMutation: () => ({ mutateAsync: vi.fn() }) },
    },
    application: {
      options: { useQuery: mocks.tutorOptions },
      policy: { useQuery: mocks.tutorPolicy },
      submit: {
        useMutation: () => ({
          mutate: mocks.tutorSubmit,
          isPending: false,
          isSuccess: false,
          error: null,
        }),
      },
      submitSignedIn: {
        useMutation: () => ({
          mutate: mocks.tutorSubmitSignedIn,
          isPending: mocks.tutorSubmitSignedInState.isPending,
          isSuccess: mocks.tutorSubmitSignedInState.isSuccess,
          error: mocks.tutorSubmitSignedInState.error,
        }),
      },
    },
    viewer: {
      start: { useMutation: () => ({ mutate: vi.fn(), reset: vi.fn() }) },
      verify: { useMutation: () => ({ mutate: vi.fn(), reset: vi.fn() }) },
    },
  },
}));

function wrap(ui: React.ReactNode, locale: "en" | "zh" = "en") {
  return (
    <NextIntlClientProvider
      locale={locale}
      messages={locale === "en" ? en : zh}
      timeZone="Asia/Shanghai"
    >
      <BrandingProvider branding={resolveBranding({})}>{ui}</BrandingProvider>
    </NextIntlClientProvider>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.tutorSubmitSignedInState.isPending = false;
  mocks.tutorSubmitSignedInState.isSuccess = false;
  mocks.tutorSubmitSignedInState.error = null;
  mocks.tuteePolicy.mockReturnValue({
    data: { revision: "r1", title: "Tutee Policy", body: "Rules" },
    refetch: vi.fn(),
  });
  mocks.tutorPolicy.mockReturnValue({
    data: { revision: "r1", title: "Tutor Policy", body: "Rules" },
    refetch: vi.fn(),
  });
  mocks.tuteeSubmitSignedIn.mockResolvedValue({
    ok: true,
    confirmed: true,
    intentId: "signed-in-intent",
    surveyId: "survey-1",
  });
  mocks.crewSubmitSignedIn.mockResolvedValue({
    ok: true,
    status: "PENDING",
    applicationId: "crew-app-1",
    alreadyPending: false,
  });
  mocks.crewClaimInvitation.mockResolvedValue({
    invitationId: "crew-inv-1",
    code: "AB12C",
    proof: "a".repeat(64),
    email: "member@example.test",
  });
});

afterEach(cleanup);

describe("Signed-in tutee signup", () => {
  it("shows prefilled read-only required identity fields and submits directly without CAPTCHA or email verification", async () => {
    mocks.tuteeOptions.mockReturnValue({
      isFetchedAfterMount: true,
      data: {
        subjects: [{ id: "math", name: "Math" }],
        slots: [],
        fields: signupSettings({
          tutee: {
            preferredContact: "optional",
            availability: "hidden",
            signatureName: "hidden",
            phone: "optional",
            secondSubject: "hidden",
            gradeLevel: "optional",
          },
        }).tutee,
        transition: transitionFixture(),
        signedInAccount: {
          ready: true,
          needsOnboarding: false,
          name: "Alex Student",
          firstName: "Alex",
          lastName: "Student",
          preferredName: "Al",
          alternativeNames: null,
          legacyName: null,
          email: "alex@example.test",
          role: "STUDENT",
          gradeLevel: "10",
          phone: "555-0100",
          preferredContact: "WeChat: alex10",
          accountSlotIds: [],
          hasOpenConfirmedRequest: false,
        },
      },
      refetch: vi.fn(),
    });

    const view = render(
      wrap(
        <>
          <SignupIntro />
          <SignupForm />
        </>,
      ),
    );

    const emailInput = view.container.querySelector<HTMLInputElement>(
      'input[type="email"]',
    );
    const firstNameInput = view.container.querySelector<HTMLInputElement>(
      'input[name="firstName"]',
    );
    const lastNameInput = view.container.querySelector<HTMLInputElement>(
      'input[name="lastName"]',
    );
    expect(emailInput?.value).toBe("alex@example.test");
    expect(emailInput?.readOnly).toBe(true);
    expect(emailInput?.required).toBe(true);
    expect(firstNameInput?.value).toBe("Alex");
    expect(firstNameInput?.readOnly).toBe(true);
    expect(firstNameInput?.required).toBe(true);
    expect(lastNameInput?.value).toBe("Student");
    expect(lastNameInput?.readOnly).toBe(true);
    expect(screen.getByDisplayValue("555-0100")).toBeTruthy();
    expect(screen.getByDisplayValue("WeChat: alex10")).toBeTruthy();
    expect(screen.getByText(/Alex Student/)).toBeTruthy();
    expect(screen.getByText(/alex@example.test/)).toBeTruthy();
    expect(screen.queryByText(en.survey.stepVerify)).toBeNull();
    expect(
      screen.getByText(en.public.signedInSignup.tuteeIntro),
    ).toBeTruthy();

    fireEvent.change(
      screen.getByRole("combobox", { name: /First Choice/i }),
      { target: { value: "math" } },
    );
    fireEvent.click(screen.getByLabelText("Accept policy"));
    fireEvent.click(
      screen.getByRole("button", {
        name: en.public.signedInSignup.tuteeSubmit,
      }),
    );

    await waitFor(() =>
      expect(mocks.tuteeSubmitSignedIn).toHaveBeenCalledTimes(1),
    );
    expect(mocks.tuteeSubmit).not.toHaveBeenCalled();
    expect(mocks.captchaRun).not.toHaveBeenCalled();
    expect(mocks.tuteeSubmitSignedIn.mock.calls[0]?.[0]).toMatchObject({
      expectedTermId: "q1",
      firstChoiceId: "math",
      gradeLevel: "10",
      phone: "555-0100",
      preferredContact: "WeChat: alex10",
      agreed: true,
      policyRevision: "r1",
    });
    expect(
      screen.getByText(en.public.signedInSignup.tuteeConfirmedTitle),
    ).toBeTruthy();
    expect(
      screen.getByRole("link", { name: en.tuteePortal.viewMyRequests }),
    ).toBeTruthy();
  });

  it("blocks signed-in submission when saved account availability has only 1 slot for 2 requested subjects until a second slot is selected", async () => {
    mocks.tuteeOptions.mockReturnValue({
      isFetchedAfterMount: true,
      data: {
        subjects: [
          { id: "math", name: "Math" },
          { id: "chem", name: "Chemistry" },
        ],
        slots: [
          { id: "slot-mon", label: "Mon A", dayOfWeek: 1, startMin: 900, endMin: 960 },
          { id: "slot-thu", label: "Thu A", dayOfWeek: 4, startMin: 900, endMin: 960 },
        ],
        fields: signupSettings({
          tutee: {
            preferredContact: "optional",
            availability: "required",
            signatureName: "hidden",
            phone: "optional",
            secondSubject: "optional",
            gradeLevel: "optional",
          },
        }).tutee,
        transition: transitionFixture(),
        signedInAccount: {
          ready: true,
          needsOnboarding: false,
          name: "Alex Student",
          firstName: "Alex",
          lastName: "Student",
          preferredName: null,
          alternativeNames: null,
          legacyName: null,
          email: "alex@example.test",
          role: "STUDENT",
          gradeLevel: "10",
          phone: null,
          preferredContact: "WeChat: alex10",
          accountSlotIds: ["slot-mon"],
          hasOpenConfirmedRequest: false,
        },
      },
      refetch: vi.fn(),
    });

    render(wrap(<SignupForm />));

    fireEvent.change(
      screen.getByRole("combobox", { name: /First Choice/i }),
      { target: { value: "math" } },
    );
    fireEvent.change(
      screen.getByRole("combobox", { name: /Second Subject/i }),
      { target: { value: "chem" } },
    );
    fireEvent.click(screen.getByLabelText("Accept policy"));
    fireEvent.click(
      screen.getByRole("button", {
        name: en.public.signedInSignup.tuteeSubmit,
      }),
    );

    expect(mocks.tuteeSubmitSignedIn).not.toHaveBeenCalled();
    expect(
      screen.getByText("Select at least 2 time slots for 2 requested subjects."),
    ).toBeTruthy();

    // Switch to custom times, add the second slot, and submit.
    fireEvent.click(
      screen.getByRole("button", {
        name: en.public.signedInSignup.chooseDifferentTimes,
      }),
    );
    fireEvent.click(screen.getByLabelText(/Thu A/));
    fireEvent.click(
      screen.getByRole("button", {
        name: en.public.signedInSignup.tuteeSubmit,
      }),
    );

    await waitFor(() =>
      expect(mocks.tuteeSubmitSignedIn).toHaveBeenCalledTimes(1),
    );
    expect(mocks.tuteeSubmitSignedIn.mock.calls[0]?.[0]).toMatchObject({
      firstChoiceId: "math",
      secondChoiceId: "chem",
      slotIds: ["slot-mon", "slot-thu"],
    });
  });

  it("lets signed-in tutees choose between saved account availability and custom times", async () => {
    mocks.tuteeOptions.mockReturnValue({
      isFetchedAfterMount: true,
      data: {
        subjects: [{ id: "math", name: "Math" }],
        slots: [
          {
            id: "slot-mon",
            label: "Mon block A",
            dayOfWeek: 1,
            startMin: 930,
            endMin: 990,
          },
          {
            id: "slot-wed",
            label: "Wed block A",
            dayOfWeek: 3,
            startMin: 960,
            endMin: 1020,
          },
        ],
        fields: signupSettings({
          tutee: {
            preferredContact: "hidden",
            availability: "required",
            signatureName: "hidden",
            phone: "hidden",
            secondSubject: "hidden",
            gradeLevel: "optional",
          },
        }).tutee,
        transition: transitionFixture(),
        signedInAccount: {
          ready: true,
          needsOnboarding: false,
          name: "Alex Student",
          firstName: null,
          lastName: null,
          preferredName: null,
          alternativeNames: null,
          legacyName: "Alex Student",
          email: "alex@example.test",
          role: "STUDENT",
          gradeLevel: "10",
          phone: null,
          preferredContact: null,
          accountSlotIds: ["slot-mon"],
          hasOpenConfirmedRequest: false,
        },
      },
      refetch: vi.fn(),
    });

    const view = render(wrap(<SignupForm />));

    // Unsplit legacy accounts still get a prefilled, read-only, required Name box.
    const fallbackName = view.container.querySelector<HTMLInputElement>(
      'input[name="name"]',
    );
    expect(fallbackName?.value).toBe("Alex Student");
    expect(fallbackName?.readOnly).toBe(true);
    expect(fallbackName?.required).toBe(true);

    const useAccountButton = screen.getByRole("button", {
      name: en.public.signedInSignup.useAccountAvailability,
    });
    const customButton = screen.getByRole("button", {
      name: en.public.signedInSignup.chooseDifferentTimes,
    });
    expect(useAccountButton.getAttribute("aria-pressed")).toBe("true");
    expect(customButton.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByText(/Mon block A/)).toBeTruthy();

    // Switching to custom times seeds from saved slots and allows editing.
    fireEvent.click(customButton);
    expect(customButton.getAttribute("aria-pressed")).toBe("true");
    const checkboxes = view.container.querySelectorAll<HTMLInputElement>(
      'input[type="checkbox"]',
    );
    // Two slot checkboxes plus policy checkbox; Mon is pre-selected, Wed is not.
    const monBox = checkboxes[0]!;
    const wedBox = checkboxes[1]!;
    expect(monBox.checked).toBe(true);
    expect(wedBox.checked).toBe(false);
    fireEvent.click(wedBox);
    expect(wedBox.checked).toBe(true);

    fireEvent.change(
      screen.getByRole("combobox", { name: /First Choice/i }),
      { target: { value: "math" } },
    );
    fireEvent.click(screen.getByLabelText("Accept policy"));
    fireEvent.click(
      screen.getByRole("button", {
        name: en.public.signedInSignup.tuteeSubmit,
      }),
    );

    await waitFor(() =>
      expect(mocks.tuteeSubmitSignedIn).toHaveBeenCalledTimes(1),
    );
    expect(mocks.tuteeSubmitSignedIn.mock.calls[0]?.[0]).toMatchObject({
      slotIds: ["slot-mon", "slot-wed"],
    });
  });

  it("directs signed-in accounts with an open confirmed request to the student workspace", () => {
    mocks.tuteeOptions.mockReturnValue({
      isFetchedAfterMount: true,
      data: {
        subjects: [{ id: "math", name: "Math" }],
        slots: [],
        fields: signupSettings(null).tutee,
        transition: transitionFixture(),
        signedInAccount: {
          ready: true,
          needsOnboarding: false,
          name: "Alex Student",
          email: "alex@example.test",
          role: "STUDENT",
          gradeLevel: "10",
          hasOpenConfirmedRequest: true,
        },
      },
      refetch: vi.fn(),
    });

    render(wrap(<SignupForm />));
    expect(
      screen.getByText(en.public.signedInSignup.tuteeAlreadyOpen),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: en.public.signup.submit })).toBeNull();
  });

  it("blocks unverified onboarding accounts from bypassing email verification", () => {
    mocks.tuteeOptions.mockReturnValue({
      isFetchedAfterMount: true,
      data: {
        subjects: [{ id: "math", name: "Math" }],
        slots: [],
        fields: signupSettings(null).tutee,
        transition: transitionFixture(),
        signedInAccount: {
          ready: false,
          needsOnboarding: true,
        },
      },
      refetch: vi.fn(),
    });

    render(wrap(<SignupForm />));
    expect(
      screen.getByText(en.public.signedInSignup.finishOnboarding),
    ).toBeTruthy();
    expect(
      screen
        .getByRole("link", {
          name: en.public.signedInSignup.finishOnboardingAction,
        })
        .getAttribute("href"),
    ).toBe("/onboarding/email");
  });
});

describe("Signed-in crew signup", () => {
  it("shows prefilled read-only identity fields and submits directly without tabs, CAPTCHA, or mailbox verification", async () => {
    mocks.crewMyApplication.mockReturnValue({
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: vi.fn(),
      data: {
        ready: true,
        needsOnboarding: false,
        name: "Casey Member",
        firstName: "Casey",
        lastName: "Member",
        preferredName: null,
        alternativeNames: null,
        legacyName: null,
        email: "casey@example.test",
        role: "STUDENT",
        crewStatus: null,
        gradeLevel: "11",
        preferredContact: "Text 555-0199",
        application: null,
      },
    });

    const view = render(wrap(<CrewSignupForm signedIn />));
    const crewEmail =
      view.container.querySelector<HTMLInputElement>("#crew-email");
    const crewFirst = view.container.querySelector<HTMLInputElement>(
      'input[name="firstName"]',
    );
    expect(crewEmail?.value).toBe("casey@example.test");
    expect(crewEmail?.readOnly).toBe(true);
    expect(crewEmail?.required).toBe(true);
    expect(crewFirst?.value).toBe("Casey");
    expect(crewFirst?.readOnly).toBe(true);
    expect(
      view.container.querySelector<HTMLInputElement>("#crew-contact")?.value,
    ).toBe("Text 555-0199");
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.getByText(/Casey Member/)).toBeTruthy();

    fireEvent.change(view.container.querySelector("#crew-message")!, {
      target: { value: "Happy to patrol" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: en.public.signedInSignup.crewSubmit }),
    );

    await waitFor(() =>
      expect(mocks.crewSubmitSignedIn).toHaveBeenCalledTimes(1),
    );
    expect(mocks.captchaRun).not.toHaveBeenCalled();
    expect(mocks.crewSubmitSignedIn).toHaveBeenCalledWith({
      gradeLevel: 11,
      preferredContact: "Text 555-0199",
      message: "Happy to patrol",
    });
  });

  it("claims an accepted crew invitation directly without a mailbox code", async () => {
    mocks.crewMyApplication.mockReturnValue({
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: vi.fn(),
      data: {
        ready: true,
        needsOnboarding: false,
        name: "Casey Member",
        email: "casey@example.test",
        role: "STUDENT",
        crewStatus: null,
        gradeLevel: "11",
        application: {
          id: "crew-app-1",
          status: "ACCEPTED",
          createdAt: new Date(),
          decidedAt: new Date(),
          invitationState: "AVAILABLE",
        },
      },
    });

    render(wrap(<CrewSignupForm signedIn />));
    fireEvent.click(
      screen.getByRole("button", {
        name: en.public.signedInSignup.activateCrewAccess,
      }),
    );

    await waitFor(() =>
      expect(screen.getByTestId("invitation-receipt")).toBeTruthy(),
    );
    expect(mocks.crewClaimInvitation).toHaveBeenCalledTimes(1);
  });
});

describe("Signed-in tutor signup", () => {
  it("shows prefilled read-only identity fields and calls submitSignedIn with canonical identity on server", () => {
    mocks.tutorOptions.mockReturnValue({
      data: {
        subjects: [{ id: "math", name: "Math", level: null }],
        fields: signupSettings({
          tutor: {
            preferredContact: "optional",
            secondSubject: "hidden",
            thirdSubject: "hidden",
            takenClass: "hidden",
            classGrade: "hidden",
            hasApScore: "hidden",
            apScore: "hidden",
            selfStudied: "hidden",
            selfStudyNote: "hidden",
          },
        }).tutor,
        signedInAccount: {
          ready: true,
          needsOnboarding: false,
          name: "Taylor Peer",
          firstName: "Taylor",
          lastName: "Peer",
          preferredName: null,
          alternativeNames: null,
          legacyName: null,
          email: "taylor@example.test",
          role: "STUDENT",
          preferredContact: "Email after 4pm",
          tutorId: null,
          tutorStatus: null,
          tutorAccessRevoked: false,
          hasPendingApplication: false,
        },
      },
      refetch: vi.fn(),
    });

    const view = render(wrap(<TutorSignupForm />));
    const emailInput = view.container.querySelector<HTMLInputElement>(
      'input[type="email"]',
    );
    const firstNameInput = view.container.querySelector<HTMLInputElement>(
      'input[name="firstName"]',
    );
    expect(emailInput?.value).toBe("taylor@example.test");
    expect(emailInput?.readOnly).toBe(true);
    expect(emailInput?.required).toBe(true);
    expect(firstNameInput?.value).toBe("Taylor");
    expect(firstNameInput?.readOnly).toBe(true);
    expect(screen.getByDisplayValue("Email after 4pm")).toBeTruthy();
    expect(screen.getByText(/Taylor Peer/)).toBeTruthy();

    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "math" },
    });
    fireEvent.click(screen.getByLabelText("Accept policy"));
    fireEvent.click(
      screen.getByRole("button", { name: en.public.tutorSignup.submit }),
    );

    expect(mocks.tutorSubmitSignedIn).toHaveBeenCalledTimes(1);
    expect(mocks.tutorSubmitSignedIn).toHaveBeenCalledWith(
      expect.objectContaining({
        preferredContact: "Email after 4pm",
      }),
    );
    expect(mocks.tutorSubmit).not.toHaveBeenCalled();
  });

  it("directs already-active tutors to the tutor dashboard instead of initial signup", () => {
    mocks.tutorOptions.mockReturnValue({
      data: {
        subjects: [{ id: "math", name: "Math", level: null }],
        signedInAccount: {
          ready: true,
          needsOnboarding: false,
          name: "Taylor Peer",
          email: "taylor@example.test",
          role: "TUTOR",
          tutorId: "tutor-1",
          tutorStatus: "ACTIVE",
          tutorAccessRevoked: false,
          hasPendingApplication: false,
        },
      },
      refetch: vi.fn(),
    });

    render(wrap(<TutorSignupForm />));
    expect(
      screen.getByText(en.public.signedInSignup.tutorAlreadyActive),
    ).toBeTruthy();
    expect(
      screen
        .getByRole("link", {
          name: en.public.signedInSignup.openTutorDashboard,
        })
        .getAttribute("href"),
    ).toBe("/dashboard");
  });

  it("allows neutral historical-claim accounts (tutorId: null, tutorAccessRevoked: true) to view and submit tutor signup (#1045)", () => {
    mocks.tutorOptions.mockReturnValue({
      data: {
        subjects: [{ id: "math", name: "Math", level: null }],
        fields: signupSettings({
          tutor: {
            preferredContact: "optional",
            secondSubject: "hidden",
            thirdSubject: "hidden",
            takenClass: "hidden",
            classGrade: "hidden",
            hasApScore: "hidden",
            apScore: "hidden",
            selfStudied: "hidden",
            selfStudyNote: "hidden",
          },
        }).tutor,
        signedInAccount: {
          ready: true,
          needsOnboarding: false,
          name: "Claimed History",
          firstName: "Claimed",
          lastName: "History",
          preferredName: null,
          alternativeNames: null,
          legacyName: null,
          email: "claimed@example.test",
          role: "STUDENT",
          preferredContact: null,
          tutorId: null,
          tutorStatus: null,
          tutorAccessRevoked: true,
          hasPendingApplication: false,
        },
      },
      refetch: vi.fn(),
    });

    render(wrap(<TutorSignupForm />));
    expect(screen.queryByText(en.public.signedInSignup.tutorRevoked)).toBeNull();

    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "math" },
    });
    fireEvent.click(screen.getByLabelText("Accept policy"));
    fireEvent.click(
      screen.getByRole("button", { name: en.public.tutorSignup.submit }),
    );
    expect(mocks.tutorSubmitSignedIn).toHaveBeenCalledTimes(1);
  });

  it("still blocks accounts with a revoked tutor profile (tutorId !== null, tutorAccessRevoked: true) (#1045)", () => {
    mocks.tutorOptions.mockReturnValue({
      data: {
        subjects: [{ id: "math", name: "Math", level: null }],
        signedInAccount: {
          ready: true,
          needsOnboarding: false,
          name: "Revoked Tutor",
          email: "revoked@example.test",
          role: "STUDENT",
          tutorId: "tutor-1",
          tutorStatus: "ARCHIVED",
          tutorAccessRevoked: true,
          hasPendingApplication: false,
        },
      },
      refetch: vi.fn(),
    });

    render(wrap(<TutorSignupForm />));
    expect(
      screen.getByText(en.public.signedInSignup.tutorRevoked),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: en.public.tutorSignup.submit }),
    ).toBeNull();
  });
});

describe("Signed-in viewer signup", () => {
  it("replaces the email-verification form with a signed-in notice and workspace link", () => {
    const view = render(
      wrap(
        <ViewerSignupFlow
          signedIn
          signedInAccount={{
            name: "Jordan Viewer",
            email: "jordan@example.test",
            workspaceHref: "/admin",
          }}
        />,
        "zh",
      ),
    );
    expect(view.container.querySelector("#obs-email")).toBeNull();
    expect(view.container.querySelector("#obs-aff")).toBeNull();
    expect(screen.getByText(/Jordan Viewer/)).toBeTruthy();
    expect(
      screen
        .getByRole("link", { name: zh.public.signedInSignup.openWorkspace })
        .getAttribute("href"),
    ).toBe("/admin");
  });
});
