/** @vitest-environment jsdom */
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
import { InvitationRedemption } from "./invitation-redemption";
import { RegisterFlow } from "./register-flow";

type MutationCallbacks = {
  onSuccess?: (data: unknown) => void;
  onSettled?: () => void;
};
const state = vi.hoisted(() => {
  const callbacks: Record<string, MutationCallbacks> = {};
  return {
    verify: vi.fn(),
    complete: vi.fn(),
    send: vi.fn(),
    enter: vi.fn(),
    sendDisplayed: vi.fn(),
    login: vi.fn(),
    resolveRemembered: vi.fn(),
    refresh: vi.fn(),
    resetContinuation: vi.fn(),
    callbacks,
    pending: "",
    error: null as { message: string } | null,
    saved: false,
    readError: null as { message: string } | null,
    info: {
      kind: "TUTOR",
      email: "person@example.test",
      name: "Person One",
      firstName: "Person",
      lastName: "One",
      preferredName: "",
      alternativeNames: "",
      gradeLevel: 9,
      completed: false,
      existing: false,
      acceptedIdentity: false,
      needsPassword: true,
      requiresSignIn: false,
      mfaRequired: false,
      completionProof: "a".repeat(64),
      academicConfirmationRequired: false,
      legacyName: null as string | null,
    },
  };
});
vi.mock("./actions", () => ({
  invitationSignIn: state.login,
  resolveRememberedInvitation: state.resolveRemembered,
  switchInvitationAccount: vi.fn(),
}));
vi.mock("~/trpc/react", async () => {
  const mutation = (name: string, action: (...args: unknown[]) => unknown) => ({
    useMutation: (options: MutationCallbacks) => {
      state.callbacks[name] = options;
      return {
        mutate: action,
        reset: vi.fn(),
        isPending: state.pending === name,
        error: name === "complete" ? state.error : null,
        isSuccess: name === "complete" && state.saved,
      };
    },
  });
  return {
    api: {
      useUtils: () => ({
        accountInvitation: { inspect: { invalidate: state.refresh } },
        studentWorkflow: {
          continuationStatus: { reset: state.resetContinuation },
        },
      }),
      program: {
        ...(
          await import("~/test/name-field-policy-fixtures")
        ).nameFieldPolicyQueries(),
        profilePolicy: {
          useQuery: () => ({ data: { offeredGrades: [1, 9, 12] } }),
        },
      },
      accountInvitation: {
        enter: mutation("enter", state.enter),
        sendVerification: mutation("sendDisplayed", state.sendDisplayed),
        verify: mutation("verify", state.verify),
        complete: mutation("complete", state.complete),
        review: { useMutation: () => ({ mutateAsync: state.refresh }) },
      },
      registration: {
        check: mutation("check", vi.fn()),
        sendEmailCode: mutation("send", state.send),
      },
    },
  };
});
function view(locale: "en" | "zh" = "en", initial = false, signedIn = false) {
  return (
    <NextIntlClientProvider
      locale={locale}
      messages={locale === "en" ? en : zh}
      timeZone="Asia/Shanghai"
    >
      {initial ? (
        <RegisterFlow />
      ) : (
        <InvitationRedemption invitationId="invite" signedIn={signedIn} />
      )}
    </NextIntlClientProvider>
  );
}
async function verified() {
  await act(async () => {
    state.callbacks.verify!.onSuccess!({ proof: "a".repeat(64) });
    state.callbacks.verify!.onSettled?.();
  });
}
beforeEach(() => {
  vi.clearAllMocks();
  state.pending = "";
  state.error = null;
  state.readError = null;
  state.saved = false;
  Object.assign(state.info, {
    kind: "TUTOR",
    completed: false,
    academicConfirmationRequired: false,
    legacyName: null,
    existing: false,
    acceptedIdentity: false,
    needsPassword: true,
    requiresSignIn: false,
    mfaRequired: false,
    name: "Person One",
    firstName: "Person",
    lastName: "One",
    preferredName: "",
    alternativeNames: "",
    gradeLevel: 9,
  });
  state.login.mockResolvedValue({ signedIn: true, mfaRequired: false });
  state.resolveRemembered.mockResolvedValue(null);
  state.resetContinuation.mockResolvedValue(undefined);
  state.refresh.mockImplementation(async () => {
    if (state.readError) throw new Error(state.readError.message);
    return { ...state.info };
  });
  vi.spyOn(window, "scrollBy").mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it.each(["en", "zh"] as const)(
  "uses translated review, required fields and deliberate focus in %s",
  async (locale) => {
    const copy = (locale === "en" ? en : zh).accountInvitation;
    render(view(locale));
    expect(screen.getByRole("heading", { name: copy.enterCode })).toBeTruthy();
    expect(state.verify).not.toHaveBeenCalled();
    await verified();
    expect(document.activeElement).toBe(
      screen.getByRole("heading", { name: copy.reviewTitle }),
    );
    expect(screen.getByLabelText(new RegExp(`^${copy.password}`))).toBeTruthy();
    expect(
      screen.getByLabelText<HTMLInputElement>(
        new RegExp(`^${(locale === "en" ? en : zh).personName.firstName}`),
      ).value,
    ).toBe("Person");
    const acceptButton = screen.getByRole<HTMLButtonElement>("button", {
      name: copy.accept,
    });
    expect(acceptButton.disabled).toBe(false);
    fireEvent.click(acceptButton);
    expect(state.complete).not.toHaveBeenCalled();
    expect(
      screen
        .getByLabelText(new RegExp(`^${copy.password}`))
        .getAttribute("aria-invalid"),
    ).toBe("true");
  },
);

it("verifies recipient email/code once even when two submits happen in the same turn", () => {
  const { container } = render(view());
  fireEvent.change(screen.getByLabelText(/^Invited email/), {
    target: { value: "person@example.test" },
  });
  fireEvent.change(screen.getByLabelText(/^Email verification code/), {
    target: { value: "ABC12" },
  });
  act(() => {
    fireEvent.submit(container.querySelector("form")!);
    fireEvent.submit(container.querySelector("form")!);
  });
  expect(state.verify).toHaveBeenCalledTimes(1);
  expect(state.verify).toHaveBeenCalledWith({
    invitationId: "invite",
    email: "person@example.test",
    code: "ABC12",
  });
});
it("reviews an accepted source without collecting replacement names or blocking its previously accepted blank parts", async () => {
  state.info.acceptedIdentity = true;
  state.info.lastName = "";
  const rendered = render(view());
  await verified();
  expect(screen.queryByLabelText(/^First Name/)).toBeNull();
  expect(screen.queryByLabelText(/^Last Name/)).toBeNull();
  fireEvent.change(screen.getByLabelText(/^Create password/), {
    target: { value: "PersonalPassword!" },
  });
  fireEvent.change(screen.getByLabelText(/^Confirm password/), {
    target: { value: "PersonalPassword!" },
  });
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.submit(rendered.container.querySelector("form")!);
  expect(state.complete).toHaveBeenCalledWith(
    expect.objectContaining({
      firstName: "Person",
      lastName: "",
      reviewed: true,
    }),
  );
});

it("requires matching passwords and review, freezes pending fields, and preserves a failed draft", async () => {
  const { container, rerender } = render(view());
  await verified();
  fireEvent.change(screen.getByLabelText(/^Create password/), {
    target: { value: "PersonalPassword!" },
  });
  fireEvent.change(screen.getByLabelText(/^Confirm password/), {
    target: { value: "DifferentPassword!" },
  });
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.submit(container.querySelector("form")!);
  expect(state.complete).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText(/^Confirm password/), {
    target: { value: "PersonalPassword!" },
  });
  act(() => {
    fireEvent.submit(container.querySelector("form")!);
    fireEvent.submit(container.querySelector("form")!);
  });
  expect(state.complete).toHaveBeenCalledTimes(1);
  expect(state.complete).toHaveBeenCalledWith(
    expect.objectContaining({
      proof: "a".repeat(64),
      reviewed: true,
      password: "PersonalPassword!",
    }),
  );
  state.pending = "complete";
  rerender(view());
  expect(container.querySelector("fieldset[disabled]")).not.toBeNull();
  state.pending = "";
  state.error = { message: "INVITATION_ACCOUNT_CHANGED" };
  act(() => state.callbacks.complete!.onSettled?.());
  rerender(view());
  expect(
    screen.getByLabelText<HTMLInputElement>(/^Create password/).value,
  ).toBe("PersonalPassword!");
  expect(screen.getByText(en.accountInvitation.accountChanged)).toBeTruthy();
});

it("respects clearing optional prefilled identity fields", async () => {
  Object.assign(state.info, {
    preferredName: "Old nickname",
    alternativeNames: "Old alias",
  });
  const { container } = render(view());
  await verified();
  fireEvent.change(screen.getByDisplayValue("Old nickname"), {
    target: { value: "" },
  });
  fireEvent.change(screen.getByDisplayValue("Old alias"), {
    target: { value: "" },
  });
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "" } });
  fireEvent.change(screen.getByLabelText(/^Create password/), {
    target: { value: "PersonalPassword!" },
  });
  fireEvent.change(screen.getByLabelText(/^Confirm password/), {
    target: { value: "PersonalPassword!" },
  });
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.submit(container.querySelector("form")!);
  expect(state.complete).toHaveBeenCalledWith(
    expect.objectContaining({
      preferredName: "",
      alternativeNames: "",
      gradeLevel: null,
    }),
  );
});

it("existing accounts review access without password/name editors", async () => {
  Object.assign(state.info, { existing: true, needsPassword: false });
  const { container } = render(view());
  await verified();
  expect(container.querySelector("input[type=password]")).toBeNull();
  expect(container.querySelector("input[name=firstName]")).toBeNull();
  expect(screen.getByText(en.accountInvitation.preserveIdentity)).toBeTruthy();
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.submit(container.querySelector("form")!);
  expect(state.complete.mock.calls[0]![0]).not.toHaveProperty("password");
});

it("a recovered saved receipt retains the required academic next step", async () => {
  Object.assign(state.info, {
    completed: true,
    existing: true,
    needsPassword: false,
    academicConfirmationRequired: true,
  });
  render(view("en", false, true));
  expect(
    await screen.findByText(en.academics.confirmationRequired),
  ).toBeTruthy();
  expect(
    screen
      .getByRole("link", { name: en.academics.review })
      .getAttribute("href"),
  ).toBe("/my-account");
  expect(screen.queryByRole("checkbox")).toBeNull();
});

it("navigating to a different invitation discards the prior proof, password and identity draft", async () => {
  const { rerender } = render(view());
  await verified();
  fireEvent.change(screen.getByLabelText(/^Create password/), {
    target: { value: "OldInvitationPassword!" },
  });
  rerender(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
      <InvitationRedemption invitationId="different-invitation" />
    </NextIntlClientProvider>,
  );
  expect(
    screen.getByRole("heading", { name: en.accountInvitation.enterCode }),
  ).toBeTruthy();
  expect(screen.queryByLabelText(/^Create password/)).toBeNull();
  expect(screen.getByLabelText<HTMLInputElement>(/^Invited email/).value).toBe(
    "",
  );
  expect(state.complete).not.toHaveBeenCalled();
});

it("an existing nameless account reviews access without soliciting discarded name edits", async () => {
  Object.assign(state.info, {
    existing: true,
    name: "",
    firstName: "",
    lastName: "",
    needsPassword: false,
  });
  render(view());
  await verified();
  expect(
    screen.queryByLabelText(new RegExp(`^${en.personName.firstName}`)),
  ).toBeNull();
  expect(screen.queryByRole("combobox")).toBeNull();
});

it("shows the exact unsplit roster identity without guessing a first name", async () => {
  Object.assign(state.info, {
    name: "Historical Roster Label",
    legacyName: "Historical Roster Label",
    firstName: "",
    lastName: "",
  });
  render(view());
  await verified();
  expect(
    screen.getByText("Historical Roster Label", { exact: true }),
  ).toBeTruthy();
  const first = screen.getByLabelText<HTMLInputElement>(
    new RegExp(`^${en.personName.firstName}`),
  );
  expect(first.value).toBe("");
  expect(first.required).toBe(true);
});

it("an existing Viewer-request recipient continues after code sign-in without an access review", async () => {
  Object.assign(state.info, {
    kind: "LOGIN",
    existing: true,
    needsPassword: false,
  });
  state.login.mockResolvedValue({ signedIn: true, completedLogin: true });
  render(view());
  await verified();
  await waitFor(() =>
    expect(
      screen.getByRole("heading", { name: en.accountInvitation.doneTitle }),
    ).toBeTruthy(),
  );
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(
    screen.queryByRole("button", { name: en.accountInvitation.accept }),
  ).toBeNull();
  expect(state.complete).not.toHaveBeenCalled();
});

it.each([false, true])(
  "retains the draft read-only when preview recovery fails (signed-in resume=%s)",
  async (signedIn) => {
    const { container } = render(view("en", false, signedIn));
    if (!signedIn) await verified();
    await screen.findByLabelText(/^Create password/);
    fireEvent.change(screen.getByLabelText(/^Create password/), {
      target: { value: "RetainedPassword!" },
    });
    state.readError = { message: "INVITATION_ACCOUNT_CHANGED" };
    // Repeating mailbox/session synchronization rereads over POST. Changing a
    // mock variable alone is no longer an automatic background GET request.
    await verified();
    expect(container.querySelector("fieldset")!.disabled).toBe(true);
    expect(
      screen.getByLabelText<HTMLInputElement>(/^Create password/).value,
    ).toBe("RetainedPassword!");
    fireEvent.submit(container.querySelector("form")!);
    expect(state.complete).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: en.accountInvitation.retry }),
    );
    expect(state.refresh).toHaveBeenCalled();
    state.readError = null;
    fireEvent.click(
      screen.getByRole("button", { name: en.accountInvitation.retry }),
    );
    await waitFor(() =>
      expect(container.querySelector("fieldset")!.disabled).toBe(false),
    );
    expect(
      screen.getByLabelText<HTMLInputElement>(/^Create password/).value,
    ).toBe("RetainedPassword!");
    expect(state.complete).not.toHaveBeenCalled();
  },
);

it.each([
  ["prefilled", "typed"],
  ["pasted", "typed"],
  ["prefilled", "prefix-pasted"],
  ["pasted", "prefix-pasted"],
])(
  "preserves digit 1 while retyping a %s legacy receipt (%s)",
  (method, edit) => {
    const { container } = render(
      <NextIntlClientProvider locale="en" messages={en}>
        <RegisterFlow
          initialCode={method === "prefilled" ? "A1B2C0D4E5F6" : ""}
        />
      </NextIntlClientProvider>,
    );
    const input = screen.getByLabelText<HTMLInputElement>(
      new RegExp(en.accountInvitation.code),
    );
    if (method === "pasted")
      fireEvent.paste(input, {
        clipboardData: { getData: () => "A1B2C0D4E5F6" },
      });
    fireEvent.change(input, { target: { value: "" } });
    if (edit === "prefix-pasted") {
      fireEvent.paste(input, {
        clipboardData: { getData: () => "a1b2c" },
      });
      expect(input.value).toBe("A1B2C");
    }
    for (const character of edit === "prefix-pasted"
      ? "od4e5f6"
      : "a1b2cod4e5f6")
      fireEvent.change(input, { target: { value: input.value + character } });
    expect(input.maxLength).toBeGreaterThanOrEqual(12);
    expect(input.value).toBe("A1B2C0D4E5F6");
    fireEvent.submit(container.querySelector("form")!);
    expect(state.enter).toHaveBeenCalledWith({ code: "A1B2C0D4E5F6" });
  },
);

it("normalizes a five-character alias submitted from a legacy receipt editor", () => {
  const { container } = render(
    <NextIntlClientProvider locale="en" messages={en}>
      <RegisterFlow initialCode="A1B2C0D4E5F6" initialProof={"a".repeat(64)} />
    </NextIntlClientProvider>,
  );
  const input = screen.getByLabelText<HTMLInputElement>(
    new RegExp(en.accountInvitation.code),
  );
  fireEvent.change(input, { target: { value: "ab1od" } });
  fireEvent.submit(container.querySelector("form")!);
  expect(state.enter).toHaveBeenCalledWith({ code: "ABI0D" });
});

it("keeps the invitation return destination while enforced MFA is completed", async () => {
  Object.assign(state.info, {
    existing: true,
    needsPassword: false,
    requiresSignIn: true,
    mfaRequired: true,
  });
  state.login.mockResolvedValue({ signedIn: false, mfaRequired: true });
  render(view());
  await verified();
  expect(screen.getByText(en.accountInvitation.mfaRequired)).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: en.accountInvitation.accept }),
  ).toBeNull();
  const link = new URL(
    screen
      .getByRole("link", { name: en.accountInvitation.signIn })
      .getAttribute("href")!,
    "https://example.test",
  );
  expect(link.searchParams.get("callbackUrl")).toBe(
    "/register?invitation=invite",
  );
});

it("offers an explicit account switch for a different signed-in account with enforced MFA", async () => {
  Object.assign(state.info, {
    existing: true,
    needsPassword: false,
    requiresSignIn: true,
    mfaRequired: true,
  });
  render(view("en", false, true));
  expect(
    await screen.findByRole("button", {
      name: en.accountInvitation.switchAccount,
    }),
  ).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: en.accountInvitation.accept }),
  ).toBeNull();
});

it("does not offer a disabled public invitation source", () => {
  render(view("en", true));
  expect(
    screen.queryByRole("link", { name: en.accountInvitation.requestCode }),
  ).toBeNull();
});

it("shows a saved write separately from failed sign-in and never offers resubmission", async () => {
  const { container, rerender } = render(view());
  await verified();
  state.saved = true;
  state.login.mockResolvedValue({ signedIn: false, mfaRequired: false });
  await act(async () => state.callbacks.complete!.onSuccess!({ ok: true }));
  rerender(view());
  await waitFor(() =>
    expect(
      screen.getByText(en.accountInvitation.savedLoginFailed),
    ).toBeTruthy(),
  );
  expect(
    screen
      .getByRole("link", { name: en.accountInvitation.signIn })
      .getAttribute("href"),
  ).toBe(`/signin?callbackUrl=${encodeURIComponent("/dashboard")}`);
  expect(container.querySelector("form")).toBeNull();
  expect(container.querySelector("input[type=password]")).toBeNull();
});

it.each([
  ["VIEWER", "/admin"],
  ["ADMIN", "/admin"],
  ["COORDINATOR", "/admin"],
  ["CREW", "/patrol"],
  ["TUTEE", "/student"],
  ["TUTOR", "/dashboard"],
  ["HISTORY", "/history/claim?invitation=invite"],
  ["LOGIN", "/"],
] as const)(
  "waits for session creation after saving and routes %s straight to %s",
  async (kind, destination) => {
    Object.assign(state.info, { kind });
    let resolveLogin!: (value: {
      signedIn: boolean;
      mfaRequired: boolean;
    }) => void;
    const { rerender } = render(view());
    await verified();
    state.saved = true;
    state.login.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLogin = resolve;
        }),
    );
    act(() => state.callbacks.complete!.onSuccess!({ ok: true, kind }));
    rerender(view());
    // While sign-in is still in flight, do not render a live link that could prefetch unauthenticated.
    expect(
      screen.queryByRole("link", { name: en.accountInvitation.continue }),
    ).toBeNull();
    expect(
      screen.queryByRole("link", { name: en.accountInvitation.signIn }),
    ).toBeNull();
    expect(
      screen.getByRole<HTMLButtonElement>("button", {
        name: en.accountInvitation.continue,
      }).disabled,
    ).toBe(true);
    await act(async () => resolveLogin({ signedIn: true, mfaRequired: false }));
    const continueLink = await screen.findByRole("link", {
      name: en.accountInvitation.continue,
    });
    expect(continueLink.getAttribute("href")).toBe(destination);
    expect(
      screen.queryByText(en.accountInvitation.savedLoginFailed),
    ).toBeNull();
    if (kind === "TUTEE") {
      // Bookmarkable QR/URL card stays visible, without a redundant "Go to Sign In" button.
      expect(
        screen.getByRole("region", { name: en.survey.signinAccess }),
      ).toBeTruthy();
      expect(screen.queryByRole("link", { name: en.survey.signIn })).toBeNull();
    }
  },
);

it("staff-key navigation focuses its next heading and Back retains the key", async () => {
  render(view("en", true));
  const input = screen.getByLabelText(new RegExp(en.accountInvitation.code));
  fireEvent.change(input, { target: { value: "ABC12" } });
  await act(async () => {
    state.callbacks.enter!.onSuccess!({
      kind: "staff",
      invitationId: "",
      boundEmail: "person@example.test",
    });
    state.callbacks.enter!.onSettled?.();
  });
  expect(document.activeElement).toBe(
    screen.getByRole("heading", { name: en.accountInvitation.emailTitle }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: en.accountInvitation.back }),
  );
  expect(
    screen.getByLabelText<HTMLInputElement>(
      new RegExp(en.accountInvitation.code),
    ).value,
  ).toBe("ABC12");
});

it.each(["00123", "AB3D7"])(
  "resolves displayed invitation %s through the shared lookup",
  async (code) => {
    const { container } = render(view("en", true));
    const input = screen.getByLabelText<HTMLInputElement>(
      new RegExp(en.accountInvitation.code),
    );
    expect(input.maxLength).toBeGreaterThanOrEqual(12);
    expect(input.placeholder).toBe("XXXXX");
    expect(container.querySelector(".code-positions")).toBeNull();
    fireEvent.change(input, { target: { value: code.toLowerCase() } });
    fireEvent.submit(container.querySelector("form")!);
    expect(state.enter).toHaveBeenCalledWith({ code });
    await act(async () => {
      state.callbacks.enter!.onSuccess!({
        kind: "display",
        invitationId: "displayed",
      });
      state.callbacks.enter!.onSettled?.();
    });
    fireEvent.change(container.querySelector('input[type="email"]')!, {
      target: { value: "recipient@example.test" },
    });
    fireEvent.submit(container.querySelector("form")!);
    expect(state.sendDisplayed).toHaveBeenCalledWith({
      invitationId: "displayed",
      code,
      email: "recipient@example.test",
    });
    expect(state.send).not.toHaveBeenCalled();
  },
);

it.each([
  [" a1b2-c3d4-e5f6 ", "A1B2C3D4E5F6"],
  [" aOb2-cod4-e5f6 ", "A0B2C0D4E5F6"],
])(
  "accepts a copied earlier twelve-character receipt %s without truncation",
  (pasted, expected) => {
    const { container } = render(view("en", true));
    const input = screen.getByLabelText<HTMLInputElement>(
      new RegExp(en.accountInvitation.code),
    );
    fireEvent.paste(input, {
      clipboardData: { getData: () => pasted },
    });
    expect(input.value).toBe(expected);
    fireEvent.submit(container.querySelector("form")!);
    expect(state.enter).toHaveBeenCalledWith({ code: expected });
  },
);

it.each(["typed", "pasted"])(
  "canonicalizes %s O and 1 aliases before submitting",
  (method) => {
    const { container } = render(view("en", true));
    const input = screen.getByLabelText<HTMLInputElement>(
      new RegExp(en.accountInvitation.code),
    );
    if (method === "typed")
      fireEvent.change(input, { target: { value: "ab1od" } });
    else
      fireEvent.paste(input, { clipboardData: { getData: () => " aB-1 od " } });
    expect(input.value).toBe("AB10D");
    fireEvent.submit(container.querySelector("form")!);
    expect(state.enter).toHaveBeenCalledWith({ code: "ABI0D" });
  },
);

it.each([false, true])(
  "retains prefilled proof only for the same normalized code (edited=%s)",
  (edited) => {
    const proof = "a".repeat(64);
    const { container } = render(
      <NextIntlClientProvider locale="en" messages={en}>
        <RegisterFlow initialCode=" aB-1 oD " initialProof={proof} />
      </NextIntlClientProvider>,
    );
    const input = screen.getByLabelText<HTMLInputElement>(
      new RegExp(en.accountInvitation.code),
    );
    expect(input.value).toBe("ABI0D");
    expect(input.maxLength).toBeGreaterThanOrEqual(12);
    if (edited) fireEvent.change(input, { target: { value: "abode" } });
    fireEvent.submit(container.querySelector("form")!);
    expect(state.enter).toHaveBeenCalledWith(
      edited ? { code: "AB0DE" } : { code: "ABI0D", proof },
    );
  },
);

it("skips the pre-filled code form when a verified browser handoff cookie is present", async () => {
  const proof = "a".repeat(64);
  render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
      <RegisterFlow
        invitationId="receipt123"
        initialCode="W3AV7"
        initialProof={proof}
      />
    </NextIntlClientProvider>,
  );
  expect(
    await screen.findByRole("heading", {
      name: en.accountInvitation.reviewTitle,
    }),
  ).toBeTruthy();
  expect(
    screen.queryByLabelText(new RegExp(en.accountInvitation.code)),
  ).toBeNull();
  expect(state.enter).not.toHaveBeenCalled();
  expect(state.login).toHaveBeenCalledWith({
    invitationId: "receipt123",
    proof,
  });
});

it("keeps the pre-filled code entry step when opening the link without a proof cookie", () => {
  const { container } = render(
    <NextIntlClientProvider locale="en" messages={en}>
      <RegisterFlow invitationId="receipt123" initialCode="W3AV7" />
    </NextIntlClientProvider>,
  );
  const input = screen.getByLabelText<HTMLInputElement>(
    new RegExp(en.accountInvitation.code),
  );
  expect(input.value).toBe("W3AV7");
  fireEvent.submit(container.querySelector("form")!);
  expect(state.enter).toHaveBeenCalledWith({ code: "W3AV7" });
});

it("uses the browser handoff cookie when a displayed code is entered manually in the same browser", async () => {
  const proof = "c".repeat(64);
  state.resolveRemembered.mockResolvedValueOnce(proof);
  const { container } = render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
      <RegisterFlow />
    </NextIntlClientProvider>,
  );
  const input = screen.getByLabelText<HTMLInputElement>(
    new RegExp(en.accountInvitation.code),
  );
  fireEvent.change(input, { target: { value: "W3AV7" } });
  fireEvent.submit(container.querySelector("form")!);
  expect(state.enter).toHaveBeenCalledWith({ code: "W3AV7" });
  await act(async () => {
    state.callbacks.enter!.onSuccess!({
      kind: "display",
      invitationId: "receipt123",
    });
  });
  expect(state.resolveRemembered).toHaveBeenCalledWith("receipt123");
  expect(
    await screen.findByRole("heading", {
      name: en.accountInvitation.reviewTitle,
    }),
  ).toBeTruthy();
});

it("falls back to email verification when manual code entry has no handoff cookie", async () => {
  state.resolveRemembered.mockResolvedValueOnce(null);
  const { container } = render(
    <NextIntlClientProvider locale="en" messages={en}>
      <RegisterFlow />
    </NextIntlClientProvider>,
  );
  const input = screen.getByLabelText<HTMLInputElement>(
    new RegExp(en.accountInvitation.code),
  );
  fireEvent.change(input, { target: { value: "W3AV7" } });
  fireEvent.submit(container.querySelector("form")!);
  await act(async () => {
    state.callbacks.enter!.onSuccess!({
      kind: "display",
      invitationId: "receipt123",
    });
  });
  expect(
    await screen.findByRole("heading", {
      name: en.accountInvitation.emailTitle,
    }),
  ).toBeTruthy();
});
