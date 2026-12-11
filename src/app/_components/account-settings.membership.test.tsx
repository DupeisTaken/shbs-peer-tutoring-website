/** @vitest-environment jsdom */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import en from "../../../messages/en.json";
import { installSessionReadReceipts } from "~/lib/session-read-receipts";
import { AccountSettings } from "./account-settings";
import { createTestQueryClient } from "~/test/query-client";

let reviewTime = 0;

type TutorMe = {
  id: string;
  englishName: string;
  status: string;
};
type StatusReq = null | {
  id: string;
  kind: string;
  eligibleAt: Date | null;
};

const state = vi.hoisted(() => {
  const account: {
    id: string;
    name: string;
    firstName: string;
    lastName: string;
    preferredName: string;
    alternativeNames: string;
    legacyName: string | null;
    username: string;
    email: string | null;
    role: string;
    profileVersion: number;
    tutorAccessRevoked: boolean;
    tutor: { id: string; status: string } | null;
  } = {
    id: "self",
    name: "Original Person",
    firstName: "Original",
    lastName: "Person",
    preferredName: "",
    alternativeNames: "",
    legacyName: null,
    username: "person",
    email: "person@example.test",
    role: "TUTOR",
    profileVersion: 3,
    tutorAccessRevoked: false,
    tutor: { id: "tutor-1", status: "ACTIVE" },
  };
  const tutorMe: TutorMe = {
    id: "tutor-1",
    englishName: "Original Person",
    status: "ACTIVE",
  };
  return {
    client: null as QueryClient | null,
    account,
    readTutorMe: vi.fn<() => Promise<TutorMe>>(),
    readStatusReq: vi.fn<() => Promise<StatusReq>>(),
    tutorMe,
    request: null as StatusReq,
    optOut: vi.fn(),
    reentry: vi.fn(),
    reentryError: null as null | { message: string },
    recall: vi.fn(),
    recallSettled: undefined as undefined | (() => void),
    refreshMembership: vi.fn<() => Promise<void>>(),
    refreshRequest: vi.fn<() => Promise<void>>(),
  };
});

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), back: vi.fn() }),
}));
vi.mock("./academic-profile", () => ({
  AcademicPanel: () => <input aria-label="Academic draft" />,
}));
vi.mock("./school-departure", () => ({ SchoolDepartureAction: () => null }));
vi.mock("./membership-editor", () => ({
  MembershipEditor: () => <section>Role membership editor</section>,
}));
vi.mock("./account-emails", () => ({
  AccountEmails: () => null,
  EmailPreferences: () => null,
}));
vi.mock("./two-factor-settings", () => ({ TwoFactorSettings: () => null }));
vi.mock("~/lib/password-session", () => ({
  signInAfterPasswordChange: vi.fn(),
}));
vi.mock("~/lib/trpc-query-key", () => ({
  trpcQueryKey: (_proc: unknown, path: readonly string[]) => [path],
  trpcProcedureKey: (_proc: unknown, path: readonly string[]) => [path],
}));
vi.mock("~/trpc/react", async () => {
  const { useQuery } = await import("@tanstack/react-query");
  return {
    api: {
      useUtils: () => ({
        account: { me: { invalidate: () => Promise.resolve() } },
        tutor: {
          me: { invalidate: state.refreshMembership },
          myStatusRequest: { invalidate: state.refreshRequest },
        },
      }),
      program: {
        ...(
          await import("~/test/name-field-policy-fixtures")
        ).nameFieldPolicyQueries(),
        features: { useQuery: () => ({ data: { EMAIL_2FA: false } }) },
      },
      account: {
        me: { useQuery: () => ({ data: state.account, refetch: vi.fn() }) },
        updateName: {
          useMutation: () => ({
            mutate: vi.fn(),
            reset: vi.fn(),
            isPending: false,
            isSuccess: false,
            error: null,
          }),
        },
        requestPasswordChangeCode: {
          useMutation: () => ({ mutate: vi.fn(), isPending: false }),
        },
        changePassword: {
          useMutation: () => ({ mutate: vi.fn(), isPending: false }),
        },
      },
      tutor: {
        me: {
          useQuery: (_input: unknown, options?: { enabled?: boolean }) =>
            useQuery({
              queryKey: [["tutor", "me"]],
              queryFn: state.readTutorMe,
              enabled: options?.enabled ?? true,
              retry: false,
            }),
        },
        myStatusRequest: {
          useQuery: (_input: unknown, options?: { enabled?: boolean }) =>
            useQuery({
              queryKey: [["tutor", "myStatusRequest"]],
              queryFn: state.readStatusReq,
              enabled: options?.enabled ?? true,
              retry: false,
            }),
        },
        requestOptOut: {
          useMutation: () => ({ mutateAsync: state.optOut, isPending: false }),
        },
        requestReentry: {
          useMutation: () => ({
            mutate: state.reentry,
            isPending: false,
            error: state.reentryError,
          }),
        },
        recallStatusRequest: {
          useMutation: (options: { onSettled: () => void }) => {
            state.recallSettled = options.onSettled;
            return { mutate: state.recall, isPending: false, error: null };
          },
        },
      },
    },
  };
});

function ui() {
  return (
    <QueryClientProvider client={state.client!}>
      <NextIntlClientProvider
        locale="en"
        timeZone="Asia/Shanghai"
        messages={en}
      >
        <AccountSettings embedded />
      </NextIntlClientProvider>
    </QueryClientProvider>
  );
}

function openAccessTab() {
  fireEvent.click(
    screen.getByRole("tab", { name: en.account.sections.access }),
  );
}

function optOutReason() {
  return screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: en.tutor.settings.optOutReasonLabel,
  });
}

function openOptOut() {
  reviewTime = 0;
  vi.spyOn(performance, "now").mockImplementation(() => reviewTime);
  fireEvent.click(
    screen.getByRole("button", { name: en.tutor.settings.optOutBtn }),
  );
  return within(
    screen.getByRole("dialog", { name: en.tutor.settings.optOutBtn }),
  );
}

function confirmOptOut() {
  act(() => {
    reviewTime += 3_000;
    fireEvent.focus(window);
  });
  return within(screen.getByRole("dialog")).getByRole("button", {
    name: en.tutor.settings.optOutBtn,
  });
}

beforeEach(() => {
  window.location.hash = "";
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
  state.client = createTestQueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  installSessionReadReceipts(state.client);
  state.account = {
    id: "self",
    name: "Original Person",
    firstName: "Original",
    lastName: "Person",
    preferredName: "",
    alternativeNames: "",
    legacyName: null,
    username: "person",
    email: "person@example.test",
    role: "TUTOR",
    profileVersion: 3,
    tutorAccessRevoked: false,
    tutor: { id: "tutor-1", status: "ACTIVE" },
  };
  state.tutorMe = {
    id: "tutor-1",
    englishName: "Original Person",
    status: "ACTIVE",
  };
  state.request = null;
  state.reentryError = null;
  state.recallSettled = undefined;
  state.readTutorMe
    .mockReset()
    .mockImplementation(async () => ({ ...state.tutorMe }));
  state.readStatusReq
    .mockReset()
    .mockImplementation(async () => state.request);
  state.optOut.mockReset().mockResolvedValue({
    ok: true,
    id: "request-1",
    eligibleAt: new Date("2026-11-01T00:00:00Z"),
  });
  state.reentry.mockReset();
  state.recall.mockReset();
  state.refreshMembership.mockReset().mockResolvedValue(undefined);
  state.refreshRequest.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  window.location.hash = "";
  cleanup();
  vi.restoreAllMocks();
  state.client?.clear();
});

it("renders 4 tabs with Access & Membership and mounts Tutor Membership only for eligible linked tutors", async () => {
  state.account = {
    ...state.account,
    role: "ADMIN",
    tutorAccessRevoked: false,
    tutor: { id: "archived-tutor", status: "ARCHIVED" },
  };
  const view = render(ui());
  expect(screen.getAllByRole("tab").map((el) => el.textContent)).toEqual([
    en.account.sections.profile,
    en.account.sections.security,
    en.account.sections.notifications,
    en.account.sections.access,
  ]);
  openAccessTab();
  expect(
    screen.queryByRole("heading", { name: en.tutor.settings.membershipHeading }),
  ).toBeNull();
  expect(state.readTutorMe).not.toHaveBeenCalled();

  state.account = {
    ...state.account,
    role: "TUTOR",
    tutorAccessRevoked: true,
    tutor: { id: "revoked-tutor", status: "ACTIVE" },
  };
  view.rerender(ui());
  expect(
    screen.queryByRole("heading", { name: en.tutor.settings.membershipHeading }),
  ).toBeNull();
  expect(state.readTutorMe).not.toHaveBeenCalled();

  state.account = {
    ...state.account,
    role: "ADMIN",
    tutorAccessRevoked: false,
    tutor: { id: "tutor-1", status: "ACTIVE" },
  };
  view.rerender(ui());
  expect(
    await screen.findByRole("button", { name: en.tutor.settings.optOutBtn }),
  ).toBeTruthy();
  expect(state.readTutorMe).toHaveBeenCalled();
});

it.each(["#tutor-membership", "#account-access", "#account-roles"])(
  "auto-selects the Access & Membership tab for %s",
  async (hash) => {
    window.location.hash = hash;
    render(ui());
    expect(
      screen
        .getByRole("tab", { name: en.account.sections.access })
        .getAttribute("aria-selected"),
    ).toBe("true");
    expect(
      await screen.findByRole("button", { name: en.tutor.settings.optOutBtn }),
    ).toBeTruthy();
  },
);

it("reviews named opt-out requests with 3s delay, guards same-turn writes, and keeps draft on Cancel/Escape/error", async () => {
  let reject!: (error: Error) => void;
  state.optOut.mockImplementationOnce(
    () =>
      new Promise((_resolve, fail) => {
        reject = fail;
      }),
  );
  render(ui());
  openAccessTab();
  const reason = await screen.findByRole<HTMLTextAreaElement>("textbox", {
    name: en.tutor.settings.optOutReasonLabel,
  });
  expect(
    document.getElementById(reason.getAttribute("aria-describedby")!)
      ?.textContent,
  ).toBe(en.tutor.settings.optOutHelp);
  fireEvent.change(reason, { target: { value: "  Time for exams  " } });

  const review = openOptOut();
  const confirm = review.getByRole<HTMLButtonElement>("button", {
    name: en.tutor.settings.optOutBtn,
  });
  expect(confirm.disabled).toBe(true);
  expect(review.getByRole("status").textContent).toBe("Confirm in 3s");
  expect(review.getByText("Original Person")).toBeTruthy();
  expect(review.getByText("Time for exams")).toBeTruthy();
  fireEvent.click(
    review.getByRole("button", { name: en.actionReview.cancel }),
  );
  expect(optOutReason().value).toBe("  Time for exams  ");
  expect(state.optOut).not.toHaveBeenCalled();

  openOptOut();
  fireEvent(
    screen.getByRole("dialog"),
    new Event("cancel", { cancelable: true }),
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(state.optOut).not.toHaveBeenCalled();

  openOptOut();
  const readyConfirm = confirmOptOut();
  fireEvent.click(readyConfirm);
  fireEvent.click(readyConfirm);
  expect(state.optOut).toHaveBeenCalledExactlyOnceWith({
    reason: "Time for exams",
  });
  expect(optOutReason().disabled).toBe(true);
  expect(screen.getByLabelText("Academic draft").matches(":disabled")).toBe(
    false,
  );

  await act(async () => {
    reject(new Error("Synthetic opt-out failed"));
  });
  expect(screen.getByRole("alert").textContent).toContain(
    "Synthetic opt-out failed",
  );
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: en.actionReview.cancel,
    }),
  );
  expect(optOutReason().value).toBe("  Time for exams  ");
  expect(optOutReason().disabled).toBe(false);
});

it("keeps an accepted opt-out through failed refresh and retries only reads after Close", async () => {
  state.refreshMembership.mockRejectedValueOnce(new Error("Read unavailable"));
  render(ui());
  openAccessTab();
  await screen.findByRole("button", { name: en.tutor.settings.optOutBtn });
  openOptOut();
  fireEvent.click(confirmOptOut());

  await screen.findByText(en.actionReview.refreshFailed);
  expect(screen.getByRole("dialog").textContent).toContain("Nov 1, 2026");
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: en.actionReview.close,
    }),
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(optOutReason().disabled).toBe(true);

  state.refreshMembership.mockResolvedValue(undefined);
  fireEvent.click(
    screen.getByRole("button", { name: en.actionReview.retry }),
  );
  await screen.findByText(en.tutor.settings.optOutSubmitted);
  expect(state.optOut).toHaveBeenCalledExactlyOnceWith({ reason: undefined });
  expect(state.refreshMembership).toHaveBeenCalledTimes(2);
  expect(state.refreshRequest).toHaveBeenCalledTimes(2);
});

it("latches authoritative denial via useSessionAccessDenied, revokes open opt-out review, and recovers on Retry", async () => {
  render(ui());
  openAccessTab();
  await screen.findByRole("button", { name: en.tutor.settings.optOutBtn });
  openOptOut();

  state.readTutorMe.mockRejectedValue(
    Object.assign(new Error("Forbidden"), { data: { code: "FORBIDDEN" } }),
  );
  await act(async () => {
    await state.client!.invalidateQueries({ queryKey: [["tutor", "me"]] });
  });
  await screen.findByText(en.participantRecovery.accessDenied);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(
    screen.queryByRole("button", { name: en.tutor.settings.optOutBtn }),
  ).toBeNull();

  // Subsequent transport failure keeps denial latched.
  state.readTutorMe.mockRejectedValue(new Error("Offline"));
  fireEvent.click(
    screen.getByRole("button", { name: en.participantRecovery.retry }),
  );
  await waitFor(() =>
    expect(
      screen
        .getByRole("button", { name: en.participantRecovery.retry })
        .matches(":disabled"),
    ).toBe(false),
  );
  expect(screen.getByText(en.participantRecovery.accessDenied)).toBeTruthy();

  // Fresh authorized reads recover cleanly.
  state.readTutorMe.mockResolvedValue({ ...state.tutorMe });
  state.readStatusReq.mockResolvedValue(null);
  fireEvent.click(
    screen.getByRole("button", { name: en.participantRecovery.retry }),
  );
  expect(
    await screen.findByRole("button", { name: en.tutor.settings.optOutBtn }),
  ).toBeTruthy();
  expect(state.optOut).not.toHaveBeenCalled();
});

it("supports recall of pending opt-out and reentry requests for opted-out tutors", async () => {
  state.request = { id: "req-1", kind: "OPT_OUT", eligibleAt: null };
  const view = render(ui());
  openAccessTab();
  const recallBtn = await screen.findByRole("button", {
    name: en.tutor.settings.recall,
  });
  fireEvent.click(recallBtn);
  expect(state.recall).toHaveBeenCalledExactlyOnceWith({
    requestId: "req-1",
  });
  act(() => {
    state.recallSettled?.();
  });

  state.request = null;
  state.tutorMe = { ...state.tutorMe, status: "OPTED_OUT" };
  await act(async () => {
    await state.client!.invalidateQueries();
  });
  view.rerender(ui());
  const reentryBtn = await screen.findByRole("button", {
    name: en.tutor.settings.reentryBtn,
  });
  fireEvent.click(reentryBtn);
  expect(state.reentry).toHaveBeenCalledExactlyOnceWith({});
});
