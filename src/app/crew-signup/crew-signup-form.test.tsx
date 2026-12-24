// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { CrewSignupForm } from "./crew-signup-form";
import type * as SignupCaptcha from "~/app/_components/signup-captcha";
import type { NameFieldStates } from "~/lib/name-field-policy";

const state = vi.hoisted(() => ({
  nameStates: undefined as NameFieldStates | undefined,
  apply: vi.fn(),
  request: vi.fn(),
  verify: vi.fn(),
  refresh: vi.fn(),
  captchaRun: vi.fn(),
  captchaAction: "",
  captchaEmail: "",
  captchaPending: false,
  myApplication: null as Record<string, unknown> | null,
  myApplicationIsError: false,
  myApplicationError: null as {
    message: string;
    data?: { code?: string | null } | null;
  } | null,
  myApplicationFetching: false,
  myApplicationUpdatedAt: 0,
  myApplicationRefetch: vi.fn(),
  submitSignedIn: vi.fn(),
  submitSignedInPending: false,
  submitSignedInSuccess: false,
  submitSignedInError: null as { message: string } | null,
  submitSignedInReset: vi.fn(),
  claimMyInvitation: vi.fn(),
  claimMyInvitationPending: false,
  claimMyInvitationError: null as { message: string } | null,
  claimMyInvitationReset: vi.fn(),
}));
vi.mock("~/trpc/react", async () => ({
  api: {
    program: {
      ...(
        await import("~/test/name-field-policy-fixtures")
      ).nameFieldPolicyQueries(() => state.nameStates),
      profilePolicy: {
        useQuery: () => ({
          data: {
            requireLatinNames: false,
            offeredGrades: [1, 9, 12],
            currentSchoolYear: "26-27",
          },
          refetch: vi.fn(),
        }),
      },
    },
    crew: {
      myApplication: {
        useQuery: () => ({
          data: state.myApplication,
          isLoading: false,
          isError: state.myApplicationIsError,
          error: state.myApplicationError,
          isFetching: state.myApplicationFetching,
          dataUpdatedAt: state.myApplicationUpdatedAt,
          refetch: state.myApplicationRefetch,
        }),
      },
      submitSignedInApplication: {
        useMutation: () => ({
          mutateAsync: state.submitSignedIn,
          isPending: state.submitSignedInPending,
          isSuccess: state.submitSignedInSuccess,
          error: state.submitSignedInError,
          reset: state.submitSignedInReset,
        }),
      },
      claimMyInvitation: {
        useMutation: () => ({
          mutateAsync: state.claimMyInvitation,
          isPending: state.claimMyInvitationPending,
          error: state.claimMyInvitationError,
          reset: state.claimMyInvitationReset,
        }),
      },
      submitApplication: { useMutation: () => ({ mutateAsync: state.apply }) },
      requestStatus: { useMutation: () => ({ mutateAsync: state.request }) },
      verifyApplication: { useMutation: () => ({ mutateAsync: state.verify }) },
      applicationStatus: {
        useMutation: () => ({ mutateAsync: state.refresh }),
      },
    },
  },
}));
vi.mock("~/app/_components/signup-captcha", async (original) => {
  const actual = await original<typeof SignupCaptcha>();
  return {
    ...actual,
    useSignupCaptcha: (action: string, email: string) => {
      state.captchaAction = action;
      state.captchaEmail = email;
      return {
        run: state.captchaRun,
        pending: state.captchaPending,
        panel: state.captchaPending ? (
          <button type="button">Complete CAPTCHA</button>
        ) : null,
      };
    },
  };
});
vi.mock("../register/invitation-receipt", () => ({
  InvitationReceipt: ({
    invitation,
  }: {
    invitation: { code: string; invitationId: string };
  }) => (
    <div data-testid="invitation-receipt">
      {invitation.invitationId}: {invitation.code}
    </div>
  ),
}));
const proof = "a".repeat(64);
it.each(["hidden", "optional"] as const)(
  "omits orphan Latin guidance when Crew intake only exposes an %s other-language field",
  (alternativeNames) => {
    state.nameStates = {
      firstName: "hidden",
      lastName: "hidden",
      preferredName: "hidden",
      alternativeNames,
    };
    const rendered = render(view());
    expect(screen.queryByText(en.profilePolicy.nameHint)).toBeNull();
    expect(
      rendered.container.querySelector('input[name="firstName"]'),
    ).toBeNull();
    expect(rendered.container.querySelector("#crew-email")).toBeTruthy();
    expect(rendered.container.querySelector("#crew-grade")).toBeTruthy();
    expect(state.apply).not.toHaveBeenCalled();
  },
);
const pending = { status: "PENDING", statusProof: proof };
const available = {
  status: "ACCEPTED",
  statusProof: proof,
  invitationState: "AVAILABLE",
  invitation: {
    invitationId: "crew-invite",
    code: "0IABC",
    email: "crew@example.test",
  },
};
function view(locale: "en" | "zh" = "en", signedIn = false) {
  return (
    <NextIntlClientProvider
      locale={locale}
      messages={locale === "en" ? en : zh}
      timeZone="Asia/Shanghai"
    >
      <CrewSignupForm signedIn={signedIn} />
    </NextIntlClientProvider>
  );
}
function input(selector: string, value: string) {
  fireEvent.change(document.querySelector(selector)!, { target: { value } });
}
function fillDraft() {
  input('[name="firstName"]', "Crew");
  input('[name="lastName"]', "Person");
  input('[name="preferredName"]', "Casey");
  input('[name="alternativeNames"]', "巡查同学");
  input("#crew-email", "Crew@Example.Test");
  input("#crew-grade", "9");
  input("#crew-contact", "Keep my contact");
  input("#crew-message", "Keep my application answers");
}
async function sent() {
  fireEvent.submit(document.querySelector("form")!);
  await waitFor(() =>
    expect(document.querySelector("#crew-code")).toBeTruthy(),
  );
}
async function verified(result: unknown = pending) {
  state.verify.mockResolvedValueOnce(result);
  input("#crew-code", "ABCD2");
  fireEvent.submit(document.querySelector("form")!);
  await waitFor(() =>
    expect(
      screen.getByRole("heading", { name: "Application Status" }),
    ).toBeTruthy(),
  );
}
beforeEach(() => {
  state.nameStates = undefined;
  state.myApplication = null;
  state.myApplicationIsError = false;
  state.myApplicationError = null;
  state.myApplicationFetching = false;
  state.myApplicationUpdatedAt = 0;
  state.submitSignedInPending = false;
  state.submitSignedInSuccess = false;
  state.submitSignedInError = null;
  state.claimMyInvitationPending = false;
  state.claimMyInvitationError = null;
  vi.resetAllMocks();
  state.captchaPending = false;
  state.apply.mockResolvedValue({ ok: true });
  state.request.mockResolvedValue({ ok: true });
  state.verify.mockResolvedValue(pending);
  state.refresh.mockResolvedValue(pending);
  state.myApplicationRefetch.mockImplementation(async () => ({
    isSuccess: true,
    isError: false,
    data: state.myApplication,
  }));
  state.submitSignedIn.mockResolvedValue({
    ok: true,
    status: "PENDING",
    applicationId: "signed-in-app-1",
    alreadyPending: false,
  });
  state.claimMyInvitation.mockResolvedValue(available.invitation);
  state.captchaRun.mockImplementation(
    async (work: (grant?: string) => Promise<unknown>) => work("captcha-grant"),
  );
});
afterEach(cleanup);

it("keeps translated required/optional markers and the four-part identity/application groups", () => {
  render(view());
  expect(screen.getByLabelText(/First Name Required/)).toBeTruthy();
  expect(screen.getByLabelText(/Email Required/)).toBeTruthy();
  for (const field of ["Grade level", "Preferred contact", "Anything else?"])
    expect(screen.getByLabelText(field + " Optional")).toBeTruthy();
  expect(
    screen.getByRole("group", { name: "Identity and Contact" }),
  ).toBeTruthy();
  expect(
    screen.getByRole("group", { name: "Application Details" }),
  ).toBeTruthy();
});

it("stages all four-part names and answers behind CAPTCHA without showing status before verification", async () => {
  render(view());
  fillDraft();
  await sent();
  const code = screen.getByRole("textbox", {
    name: new RegExp(en.codes.emailLabel),
  });
  expect(code.closest("fieldset")).toBeTruthy();
  expect(
    screen
      .getAllByText(en.codes.emailLabel, { exact: false })
      .filter((node) => node.tagName === "LABEL"),
  ).toHaveLength(1);
  expect(code.closest("fieldset")?.querySelector("legend")).toBeNull();
  expect(state.apply).toHaveBeenCalledWith({
    firstName: "Crew",
    lastName: "Person",
    preferredName: "Casey",
    alternativeNames: "巡查同学",
    name: "Crew Person",
    email: "crew@example.test",
    gradeLevel: 9,
    preferredContact: "Keep my contact",
    message: "Keep my application answers",
    captchaGrant: "captcha-grant",
  });
  expect(state.captchaRun).toHaveBeenCalledTimes(1);
  expect(screen.queryByText("Awaiting Admin Review")).toBeNull();
  expect(screen.queryByTestId("invitation-receipt")).toBeNull();
  expect(state.refresh).not.toHaveBeenCalled();
});

it("retains independent application and lookup drafts when switching modes", () => {
  render(view());
  fillDraft();
  fireEvent.click(
    screen.getByRole("tab", { name: "Check Existing Application" }),
  );
  expect(document.querySelector('[name="firstName"]')).toBeNull();
  input("#crew-email", "other@example.test");
  fireEvent.click(screen.getByRole("tab", { name: "New Application" }));
  expect(
    document.querySelector<HTMLInputElement>('[name="alternativeNames"]')!
      .value,
  ).toBe("巡查同学");
  expect(
    document.querySelector<HTMLTextAreaElement>("#crew-message")!.value,
  ).toBe("Keep my application answers");
  expect(document.querySelector<HTMLInputElement>("#crew-email")!.value).toBe(
    "Crew@Example.Test",
  );
  fireEvent.click(
    screen.getByRole("tab", { name: "Check Existing Application" }),
  );
  expect(document.querySelector<HTMLInputElement>("#crew-email")!.value).toBe(
    "other@example.test",
  );
});

it("requires mailbox verification for an existing application using the status CAPTCHA action", async () => {
  render(view());
  fireEvent.click(
    screen.getByRole("tab", { name: "Check Existing Application" }),
  );
  input("#crew-email", "Crew@Example.Test");
  expect(state.captchaAction).toBe("crew.status");
  await sent();
  expect(state.request).toHaveBeenCalledWith({
    email: "crew@example.test",
    captchaGrant: "captcha-grant",
  });
  expect(state.apply).not.toHaveBeenCalled();
  expect(state.verify).not.toHaveBeenCalled();
  expect(state.refresh).not.toHaveBeenCalled();
  expect(screen.queryByText("Awaiting Admin Review")).toBeNull();
});

it("normalizes lowercase and pasted O/1 mailbox aliases with the shared five-character rule", async () => {
  render(view());
  fillDraft();
  await sent();
  fireEvent.paste(document.querySelector("#crew-code")!, {
    clipboardData: { getData: () => " o-1 ab c " },
  });
  expect(document.querySelector<HTMLInputElement>("#crew-code")!.value).toBe(
    "01ABC",
  );
  fireEvent.submit(document.querySelector("form")!);
  await waitFor(() =>
    expect(state.verify).toHaveBeenCalledWith({
      email: "crew@example.test",
      code: "0IABC",
    }),
  );
  expect(screen.getByText("Awaiting Admin Review")).toBeTruthy();
  expect(screen.getByText(en.public.applicationRetryNotice)).toBeTruthy();
});

it("refreshes status explicitly using the verified proof, then exposes the approved receipt", async () => {
  render(view());
  fillDraft();
  await sent();
  await verified();
  expect(state.refresh).not.toHaveBeenCalled();
  expect(screen.queryByTestId("invitation-receipt")).toBeNull();
  state.refresh.mockResolvedValueOnce(available);
  fireEvent.click(screen.getByRole("button", { name: "Refresh status" }));
  await waitFor(() =>
    expect(screen.getByTestId("invitation-receipt").textContent).toContain(
      "0IABC",
    ),
  );
  expect(state.refresh).toHaveBeenCalledTimes(1);
  expect(state.refresh).toHaveBeenCalledWith({
    email: "crew@example.test",
    statusProof: proof,
  });
});

for (const [status, invitationState, title, body] of [
  ["REJECTED", undefined, "Application Not Approved", "Contact the team"],
  ["NOT_FOUND", undefined, "No Application Found", "start a new application"],
  ["ACCEPTED", "USED", "Invitation Already Used", "Sign in"],
  ["ACCEPTED", "EXPIRED", "Invitation Expired", "request a new invitation"],
  ["ACCEPTED", "UNAVAILABLE", "Invitation Unavailable", "Contact the team"],
] as const) {
  it(
    "explains " + (invitationState ?? status) + " without displaying a receipt",
    async () => {
      render(view());
      fillDraft();
      await sent();
      await verified({
        status,
        statusProof: proof,
        invitationState,
        invitation: available.invitation,
      });
      expect(screen.getByText(title)).toBeTruthy();
      expect(screen.getAllByText(new RegExp(body)).length).toBeGreaterThan(0);
      expect(screen.queryByTestId("invitation-receipt")).toBeNull();
      if (invitationState === "USED")
        expect(
          screen.getByRole("link", { name: "Sign in" }).getAttribute("href"),
        ).toBe("/signin");
    },
  );
}

it("retains the cached review status after refresh failure while removing a stale receipt", async () => {
  render(view());
  fillDraft();
  await sent();
  await verified(available);
  expect(screen.getByTestId("invitation-receipt")).toBeTruthy();
  state.refresh.mockRejectedValueOnce(new Error("SIGNUP_MAIL_FAILED"));
  fireEvent.click(screen.getByRole("button", { name: "Refresh status" }));
  await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
  expect(screen.getByText("Application Approved")).toBeTruthy();
  expect(screen.queryByTestId("invitation-receipt")).toBeNull();
  state.refresh.mockResolvedValueOnce(available);
  fireEvent.click(screen.getByRole("button", { name: "Refresh status" }));
  await waitFor(() =>
    expect(screen.getByTestId("invitation-receipt")).toBeTruthy(),
  );
});

it("recovers an expired proof through another mailbox verification instead of refreshing stale credentials", async () => {
  render(view());
  fillDraft();
  await sent();
  await verified(available);
  state.refresh.mockRejectedValueOnce(new Error("SIGNUP_CREW_INVALID"));
  fireEvent.click(screen.getByRole("button", { name: "Refresh status" }));
  await waitFor(() =>
    expect(screen.getByRole("alert").textContent).toBe(
      en.public.crewSignup.invalidCode,
    ),
  );
  expect(screen.queryByRole("button", { name: "Refresh status" })).toBeNull();
  expect(screen.queryByTestId("invitation-receipt")).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: "Send a new verification code" }),
  );
  await waitFor(() =>
    expect(document.querySelector("#crew-code")).toBeTruthy(),
  );
  expect(state.request).toHaveBeenCalledWith({
    email: "crew@example.test",
    captchaGrant: "captcha-grant",
    resend: true,
  });
  expect(state.apply).toHaveBeenCalledTimes(1);
});

it("a failed resend invalidates the old receipt/proof and retains cached status for recovery", async () => {
  render(view());
  fillDraft();
  await sent();
  await verified(available);
  state.request.mockRejectedValueOnce(new Error("SIGNUP_MAIL_FAILED"));
  fireEvent.click(
    screen.getByRole("button", { name: "Send a new verification code" }),
  );
  await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
  expect(screen.getByText("Application Approved")).toBeTruthy();
  expect(screen.queryByTestId("invitation-receipt")).toBeNull();
  expect(screen.queryByRole("button", { name: "Refresh status" })).toBeNull();
});

it("failed delivery and invalid verification preserve the draft and code for explicit recovery", async () => {
  render(view());
  fillDraft();
  state.apply.mockRejectedValueOnce(new Error("SIGNUP_MAIL_FAILED"));
  fireEvent.submit(document.querySelector("form")!);
  await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
  expect(
    document.querySelector<HTMLTextAreaElement>("#crew-message")!.value,
  ).toBe("Keep my application answers");
  await sent();
  input("#crew-code", "abcde");
  state.verify.mockRejectedValueOnce(new Error("SIGNUP_CREW_INVALID"));
  fireEvent.submit(document.querySelector("form")!);
  await waitFor(() =>
    expect(screen.getByRole("alert").textContent).toBe(
      en.public.crewSignup.invalidCode,
    ),
  );
  expect(document.querySelector<HTMLInputElement>("#crew-code")!.value).toBe(
    "ABCDE",
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Back to application options" }),
  );
  expect(
    document.querySelector<HTMLInputElement>('[name="preferredName"]')!.value,
  ).toBe("Casey");
  expect(document.querySelector<HTMLInputElement>("#crew-email")!.value).toBe(
    "Crew@Example.Test",
  );
  expect(screen.queryByRole("alert")).toBeNull();
});

it("prevents same-tick duplicate submission and freezes drafts while a write is pending", async () => {
  let resolve!: (value: { ok: boolean }) => void;
  state.apply.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  render(view());
  fillDraft();
  const form = document.querySelector("form")!;
  fireEvent.submit(form);
  fireEvent.submit(form);
  expect(state.apply).toHaveBeenCalledTimes(1);
  expect(document.querySelector("#crew-email")!.matches(":disabled")).toBe(
    true,
  );
  expect(
    screen
      .getByRole("tab", { name: "Check Existing Application" })
      .matches(":disabled"),
  ).toBe(true);
  await act(async () => resolve({ ok: true }));
  expect(document.querySelector("#crew-code")).toBeTruthy();
});

it("keeps the CAPTCHA panel interactive while application fields are frozen", () => {
  state.captchaPending = true;
  render(view());
  expect(document.querySelector("#crew-email")!.matches(":disabled")).toBe(
    true,
  );
  expect(
    screen
      .getByRole("button", { name: "Complete CAPTCHA" })
      .matches(":disabled"),
  ).toBe(false);
});

it("localizes crew-disabled guidance and email verification in Chinese", async () => {
  render(view("zh"));
  fillDraft();
  state.apply.mockRejectedValueOnce(new Error("CREW_DISABLED"));
  fireEvent.submit(document.querySelector("form")!);
  await waitFor(() =>
    expect(screen.getByRole("alert").textContent).toBe(
      zh.public.crewSignup.disabled,
    ),
  );
  await sent();
  expect(screen.getByRole("heading", { name: "验证邮箱" })).toBeTruthy();
  expect(screen.getByText(zh.public.crewSignup.verifyHint)).toBeTruthy();
});

it.each(["en", "zh"] as const)(
  "routes opted-out signed-in Crew members to /patrol for reentry instead of /my-account in %s (#1301)",
  (locale) => {
    const copy = locale === "en" ? en : zh;
    state.myApplication = {
      ready: true,
      needsOnboarding: false,
      name: "Dual Role",
      email: "dual@example.test",
      role: "TUTOR",
      crewStatus: "OPTED_OUT",
      gradeLevel: null,
      preferredContact: null,
      application: null,
    };
    render(view(locale, true));
    expect(screen.getByText(copy.public.signedInSignup.crewOptedOut)).toBeTruthy();
    const link = screen.getByRole("link", {
      name: copy.public.signedInSignup.openPatrol,
    });
    expect(link.getAttribute("href")).toBe("/patrol");
    expect(document.querySelector('a[href="/my-account"]')).toBeNull();
  },
);

it("shows active patrol link and inactive warning for signed-in Crew accounts", () => {
  state.myApplication = {
    ready: true,
    needsOnboarding: false,
    name: "Active Crew",
    email: "active@example.test",
    role: "STUDENT",
    crewStatus: "ACTIVE",
    gradeLevel: null,
    preferredContact: null,
    application: null,
  };
  const { unmount } = render(view("en", true));
  expect(screen.getByText(en.public.signedInSignup.crewAlreadyActive)).toBeTruthy();
  expect(
    screen
      .getByRole("link", { name: en.public.signedInSignup.openPatrol })
      .getAttribute("href"),
  ).toBe("/patrol");
  unmount();

  state.myApplication = {
    ready: true,
    needsOnboarding: false,
    name: "Inactive Crew",
    email: "inactive@example.test",
    role: "CREW",
    crewStatus: "INACTIVE",
    gradeLevel: null,
    preferredContact: null,
    application: null,
  };
  render(view("en", true));
  expect(screen.getByText(en.public.signedInSignup.crewSuspended)).toBeTruthy();
  expect(document.querySelector('a[href="/patrol"]')).toBeNull();
  expect(document.querySelector('a[href="/my-account"]')).toBeNull();
});

it.each([
  ["en", "OPTED_OUT"],
  ["zh", "OPTED_OUT"],
  ["en", "ACTIVE"],
  ["zh", "ACTIVE"],
] as const)(
  "shows departed warning without a /patrol link or reentry instruction for departed %s %s Crew accounts (#1301)",
  (locale, crewStatus) => {
    const copy = locale === "en" ? en : zh;
    state.myApplication = {
      ready: true,
      needsOnboarding: false,
      name: "Departed Crew",
      email: "departed@example.test",
      role: "CREW",
      crewStatus,
      departed: true,
      canParticipate: false,
      gradeLevel: null,
      preferredContact: null,
      application: null,
    };
    render(view(locale, true));
    expect(screen.getByText(copy.public.signedInSignup.crewDeparted)).toBeTruthy();
    expect(screen.queryByText(copy.public.signedInSignup.crewOptedOut)).toBeNull();
    expect(screen.queryByText(copy.public.signedInSignup.crewAlreadyActive)).toBeNull();
    expect(document.querySelector('a[href="/patrol"]')).toBeNull();
    expect(
      screen
        .getByRole("link", { name: copy.public.signedInSignup.openAccountSettings })
        .getAttribute("href"),
    ).toBe("/my-account");
  },
);

it("never renders a bouncing /patrol link when canParticipate is false on a non-departed account (#1301)", () => {
  for (const crewStatus of ["ACTIVE", "OPTED_OUT"] as const) {
    state.myApplication = {
      ready: true,
      needsOnboarding: false,
      name: "Viewer",
      email: "viewer@example.test",
      role: "VIEWER",
      crewStatus,
      departed: false,
      canParticipate: false,
      gradeLevel: null,
      preferredContact: null,
      application: null,
    };
    const { unmount } = render(view("en", true));
    expect(screen.getByText(en.public.signedInSignup.crewSuspended)).toBeTruthy();
    expect(document.querySelector('a[href="/patrol"]')).toBeNull();
    unmount();
  }
});

it("prefers fresh authoritative ACCEPTED/REJECTED status over the temporary submission receipt on the same mount (#1481)", async () => {
  const baseAccount = {
    ready: true,
    needsOnboarding: false,
    name: "Signed In Applicant",
    email: "applicant@example.test",
    role: "STUDENT",
    crewStatus: null,
    departed: false,
    canParticipate: true,
    gradeLevel: "9",
    preferredContact: "WeChat",
  };
  state.myApplication = { ...baseAccount, application: null };
  // Keep submitSignedIn.isSuccess = true after mutation to mirror real TanStack Query state.
  state.submitSignedIn.mockImplementationOnce(async () => {
    state.submitSignedInSuccess = true;
    return {
      ok: true,
      status: "PENDING",
      applicationId: "app-1",
      alreadyPending: false,
    };
  });
  let resolveInitialRefetch!: () => void;
  state.myApplicationRefetch.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveInitialRefetch = () => {
          state.myApplication = {
            ...baseAccount,
            application: { id: "app-1", status: "PENDING", invitationState: null },
          };
          resolve({ isSuccess: true, isError: false, data: state.myApplication });
        };
      }),
  );

  const rendered = render(view("en", true));
  fireEvent.submit(document.querySelector("form")!);
  // While the post-submit refresh is still in flight, the temporary receipt renders Pending.
  await waitFor(() =>
    expect(screen.getByText("Awaiting Admin Review")).toBeTruthy(),
  );
  await act(async () => {
    resolveInitialRefetch();
  });
  rendered.rerender(view("en", true));
  expect(screen.getByText("Awaiting Admin Review")).toBeTruthy();

  // Staff rejects the application while the page stays mounted; Refresh status reveals REJECTED + form.
  state.myApplicationRefetch.mockImplementationOnce(async () => {
    state.myApplication = {
      ...baseAccount,
      application: { id: "app-1", status: "REJECTED", invitationState: null },
    };
    return { isSuccess: true, isError: false, data: state.myApplication };
  });
  fireEvent.click(screen.getByRole("button", { name: "Refresh status" }));
  await waitFor(() =>
    expect(state.myApplicationRefetch).toHaveBeenCalledTimes(2),
  );
  rendered.rerender(view("en", true));
  expect(screen.getByText("Application Not Approved")).toBeTruthy();
  expect(screen.queryByText("Awaiting Admin Review")).toBeNull();
  expect(
    screen.getByRole("button", { name: en.public.signedInSignup.crewSubmit }),
  ).toBeTruthy();

  // Reapply on the same mount -> PENDING -> staff accepts with AVAILABLE -> Refresh status transitions to ACCEPTED.
  state.submitSignedIn.mockImplementationOnce(async () => {
    state.submitSignedInSuccess = true;
    return {
      ok: true,
      status: "PENDING",
      applicationId: "app-2",
      alreadyPending: false,
    };
  });
  state.myApplicationRefetch.mockImplementationOnce(async () => {
    state.myApplication = {
      ...baseAccount,
      application: { id: "app-2", status: "PENDING", invitationState: null },
    };
    return { isSuccess: true, isError: false, data: state.myApplication };
  });
  fireEvent.submit(document.querySelector("form")!);
  await waitFor(() => expect(state.submitSignedIn).toHaveBeenCalledTimes(2));
  await waitFor(() =>
    expect(state.myApplicationRefetch).toHaveBeenCalledTimes(3),
  );
  rendered.rerender(view("en", true));
  expect(screen.getByText("Awaiting Admin Review")).toBeTruthy();

  state.myApplicationRefetch.mockImplementationOnce(async () => {
    state.myApplication = {
      ...baseAccount,
      application: {
        id: "app-2",
        status: "ACCEPTED",
        invitationState: "AVAILABLE",
      },
    };
    return { isSuccess: true, isError: false, data: state.myApplication };
  });
  fireEvent.click(screen.getByRole("button", { name: "Refresh status" }));
  await waitFor(() =>
    expect(state.myApplicationRefetch).toHaveBeenCalledTimes(4),
  );
  rendered.rerender(view("en", true));
  expect(screen.getByText("Application Approved")).toBeTruthy();
  expect(screen.queryByText("Awaiting Admin Review")).toBeNull();
  expect(
    screen.getByRole("button", {
      name: en.public.signedInSignup.activateCrewAccess,
    }),
  ).toBeTruthy();
});

it("handles UNAUTHORIZED refresh errors, rejected refetches, ACCEPTED refresh errors, and background recovery (#1481)", async () => {
  const baseAccount = {
    ready: true,
    needsOnboarding: false,
    name: "Signed In Applicant",
    email: "applicant@example.test",
    role: "STUDENT",
    crewStatus: null,
    departed: false,
    canParticipate: true,
    gradeLevel: null,
    preferredContact: null,
    application: {
      id: "accepted-app",
      status: "ACCEPTED",
      invitationState: "AVAILABLE",
    },
  };
  state.myApplication = baseAccount;
  state.myApplicationUpdatedAt = 100;

  const rendered = render(view("en", true));

  // UNAUTHORIZED refresh failure surfaces sign-in guidance instead of generic retry copy.
  state.myApplicationRefetch.mockResolvedValueOnce({
    isSuccess: false,
    isError: true,
    error: { message: "Session expired", data: { code: "UNAUTHORIZED" } },
    data: state.myApplication,
  });
  fireEvent.click(screen.getByRole("button", { name: "Refresh status" }));
  await waitFor(() =>
    expect(screen.getByRole("alert").textContent).toBe(
      "Sign in again to continue.",
    ),
  );

  // Automatic background query recovery clears stale local refreshError without another click.
  state.myApplicationUpdatedAt = 200;
  rendered.rerender(view("en", true));
  expect(screen.queryByRole("alert")).toBeNull();

  // Rejected refetch promise renders refreshFailed cleanly.
  state.myApplicationRefetch.mockRejectedValueOnce(new Error("Socket closed"));
  fireEvent.click(screen.getByRole("button", { name: "Refresh status" }));
  await waitFor(() =>
    expect(screen.getByRole("alert").textContent).toBe(
      en.public.crewSignup.refreshFailed,
    ),
  );
});

it("shows refresh failures on signed-in status views while keeping the temporary receipt until refresh succeeds (#1481)", async () => {
  const baseAccount = {
    ready: true,
    needsOnboarding: false,
    name: "Signed In Applicant",
    email: "applicant@example.test",
    role: "STUDENT",
    crewStatus: null,
    departed: false,
    canParticipate: true,
    gradeLevel: null,
    preferredContact: null,
  };
  state.myApplication = { ...baseAccount, application: null };
  state.submitSignedIn.mockImplementationOnce(async () => {
    state.submitSignedInSuccess = true;
    return {
      ok: true,
      status: "PENDING",
      applicationId: "app-fail-refresh",
      alreadyPending: false,
    };
  });
  state.myApplicationRefetch.mockResolvedValueOnce({
    isSuccess: false,
    isError: true,
    error: new Error("Network offline"),
    data: state.myApplication,
  });

  const rendered = render(view("en", true));
  fireEvent.submit(document.querySelector("form")!);
  await waitFor(() =>
    expect(screen.getByText("Awaiting Admin Review")).toBeTruthy(),
  );
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toBe(
    en.public.crewSignup.refreshFailed,
  );

  // Subsequent refresh succeeds with REJECTED -> error clears and authoritative decision renders.
  state.myApplicationRefetch.mockImplementationOnce(async () => {
    state.myApplication = {
      ...baseAccount,
      application: {
        id: "app-fail-refresh",
        status: "REJECTED",
        invitationState: null,
      },
    };
    return { isSuccess: true, isError: false, data: state.myApplication };
  });
  fireEvent.click(screen.getByRole("button", { name: "Refresh status" }));
  await waitFor(() =>
    expect(state.myApplicationRefetch).toHaveBeenCalledTimes(2),
  );
  rendered.rerender(view("en", true));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText("Application Not Approved")).toBeTruthy();
});

it.each(["en", "zh"] as const)(
  "allows eligible signed-in reapplication after invitation expiry on a fresh visit in %s while preserving guards (#1481)",
  async (locale) => {
    const copy = locale === "en" ? en : zh;
    state.myApplication = {
      ready: true,
      needsOnboarding: false,
      name: "Expired Applicant",
      email: "expired@example.test",
      role: "STUDENT",
      crewStatus: null,
      departed: false,
      canParticipate: true,
      gradeLevel: "12",
      preferredContact: null,
      application: {
        id: "expired-app",
        status: "ACCEPTED",
        invitationState: "EXPIRED",
      },
    };

    const rendered = render(view(locale, true));
    expect(
      screen.getByText(copy.public.crewSignup.statuses.EXPIRED.title),
    ).toBeTruthy();
    expect(
      screen.getByText(copy.public.signedInSignup.crewExpiredReapply),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: copy.public.crewSignup.refreshStatus }),
    ).toBeTruthy();
    const submitBtn = screen.getByRole("button", {
      name: copy.public.signedInSignup.crewSubmit,
    });
    expect(submitBtn).toBeTruthy();

    // Refresh error in EXPIRED state shows alert while keeping the form draft intact.
    input("#crew-message", "Reapplying after expiry");
    state.myApplicationRefetch.mockResolvedValueOnce({
      isSuccess: false,
      isError: true,
      error: new Error("CREW_DISABLED"),
      data: state.myApplication,
    });
    fireEvent.click(
      screen.getByRole("button", { name: copy.public.crewSignup.refreshStatus }),
    );
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe(
        copy.public.crewSignup.disabled,
      ),
    );
    expect(
      document.querySelector<HTMLTextAreaElement>("#crew-message")!.value,
    ).toBe("Reapplying after expiry");

    // Submitting reapplies with the entered answers.
    fireEvent.submit(document.querySelector("form")!);
    await waitFor(() =>
      expect(state.submitSignedIn).toHaveBeenCalledWith({
        gradeLevel: 12,
        preferredContact: undefined,
        message: "Reapplying after expiry",
      }),
    );
    rendered.unmount();

    // Guard preservation: usable AVAILABLE invitation, USED, UNAVAILABLE, and active members never show the form.
    for (const guarded of [
      {
        crewStatus: null,
        application: {
          id: "a1",
          status: "ACCEPTED",
          invitationState: "AVAILABLE",
        },
      },
      {
        crewStatus: null,
        application: { id: "a2", status: "ACCEPTED", invitationState: "USED" },
      },
      {
        crewStatus: null,
        application: {
          id: "a3",
          status: "ACCEPTED",
          invitationState: "UNAVAILABLE",
        },
      },
      {
        crewStatus: "ACTIVE",
        application: {
          id: "a4",
          status: "ACCEPTED",
          invitationState: "EXPIRED",
        },
      },
    ]) {
      state.myApplication = {
        ready: true,
        needsOnboarding: false,
        name: "Guarded Applicant",
        email: "guarded@example.test",
        role: "STUDENT",
        departed: false,
        canParticipate: true,
        gradeLevel: null,
        preferredContact: null,
        ...guarded,
      };
      const { unmount } = render(view(locale, true));
      expect(
        screen.queryByRole("button", {
          name: copy.public.signedInSignup.crewSubmit,
        }),
      ).toBeNull();
      unmount();
    }
  },
);
