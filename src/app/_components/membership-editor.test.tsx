// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import messages from "../../../messages/en.json";
import { MembershipEditor } from "./membership-editor";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";
import type { AccountMembership } from "~/lib/account-membership";

const mocks = vi.hoisted((): {
  save: ReturnType<typeof vi.fn<(...args: unknown[]) => void>>;
  saveReset: ReturnType<typeof vi.fn<() => void>>;
  saveError: null | {
    message: string;
    data?: { code?: string; approvalId?: string };
  };
  saveCallbacks: {
    onSuccess?: (
      data: unknown,
      variables: { membership: AccountMembership },
    ) => Promise<void> | void;
    onSettled?: () => void;
  };
  request: ReturnType<typeof vi.fn<(...args: unknown[]) => void>>;
  transfer: ReturnType<typeof vi.fn<(...args: unknown[]) => void>>;
  refresh: ReturnType<typeof vi.fn<() => void>>;
  invalidateAccounts: ReturnType<typeof vi.fn<() => Promise<void>>>;
  invalidateMe: ReturnType<typeof vi.fn<() => Promise<void>>>;
  fetchAccounts: ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<unknown>>>;
} => ({
  save: vi.fn(),
  saveReset: vi.fn(),
  saveError: null,
  saveCallbacks: {},
  request: vi.fn(),
  transfer: vi.fn(),
  refresh: vi.fn(),
  invalidateAccounts: vi.fn(),
  invalidateMe: vi.fn(),
  fetchAccounts: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh }) }));
vi.mock("~/trpc/react", () => ({ api: {
  useUtils: () => ({
    admin: {
      accounts: {
        invalidate: mocks.invalidateAccounts,
        fetch: mocks.fetchAccounts,
      },
    },
    account: { me: { invalidate: mocks.invalidateMe } },
  }),
  admin: {
    setMemberships: {
      useMutation: (opts?: {
        onSuccess?: (data: unknown, variables: { membership: AccountMembership }) => Promise<void> | void;
        onSettled?: () => void;
      }) => {
        mocks.saveCallbacks = opts ?? {};
        return {
          mutate: mocks.save,
          error: mocks.saveError,
          reset: mocks.saveReset,
        };
      },
    },
    transferHead: { useMutation: () => ({ mutate: mocks.transfer, reset: vi.fn() }) },
  },
  account: { requestMemberships: { useMutation: () => ({ mutate: mocks.request, reset: vi.fn() }) } },
} }));
const base: AccountMembership = { rank: "NONE", viewer: false, tutor: false, tutee: false, translator: false, crew: false };
beforeEach(() => {
  vi.clearAllMocks();
  mocks.saveError = null;
  mocks.saveCallbacks = {};
  mocks.saveReset.mockImplementation(() => {
    mocks.saveError = null;
  });
  mocks.invalidateAccounts.mockResolvedValue(undefined);
  mocks.invalidateMe.mockResolvedValue(undefined);
  mocks.fetchAccounts.mockResolvedValue(undefined);
});
afterEach(cleanup);
function show(props: Partial<React.ComponentProps<typeof MembershipEditor>> = {}) {
  return render(<NextIntlClientProvider locale="en" messages={messages}><MembershipEditor userId="account" initial={base} {...props} /></NextIntlClientProvider>);
}
it("submits participant badge requests without a direct grant", () => {
  show({ selfService: true });
  fireEvent.click(screen.getByLabelText("Translator"));
  fireEvent.click(screen.getByRole("button", { name: "Request Admin Approval" }));
  expect(mocks.request).toHaveBeenCalledWith({ ...base, translator: true });
  expect(mocks.save).not.toHaveBeenCalled();
  expect(screen.queryByLabelText("Confirm your password")).toBeNull();
});
it("keeps Viewer conflicts visible and blocks submission", () => {
  show();
  fireEvent.click(screen.getByLabelText("Viewer"));
  fireEvent.click(screen.getByLabelText("Crew"));
  expect(screen.getByRole("alert").textContent).toContain("Viewer cannot");
  expect((screen.getByRole<HTMLButtonElement>("button", { name: "Request Admin Approval" })).disabled).toBe(true);
});
it("requires identity confirmation and an explicit transfer confirmation for Head", () => {
  let now = 1_000;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  show({ isHead: true, initial: { ...base, rank: "ADMIN" } });
  expect((screen.getByRole<HTMLButtonElement>("button", { name: "Apply badge changes" })).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("Confirm your password"), { target: { value: "Synthetic-password" } });
  fireEvent.click(screen.getByRole("button", { name: "Make Head" }));
  expect(mocks.transfer).not.toHaveBeenCalled();
  expect((screen.getByRole<HTMLButtonElement>("button", { name: "Confirm in 3s" })).disabled).toBe(true);
  now += INTERVENTION_REVIEW_DELAY_MS;
  act(() => {
    fireEvent(window, new Event("focus"));
  });
  fireEvent.click(screen.getByRole("button", { name: "Confirm leadership transfer" }));
  expect(mocks.transfer).toHaveBeenCalledWith({ userId: "account", confirmPassword: "Synthetic-password" });
  vi.restoreAllMocks();
});

it("keeps management rank grants out of participant self-service", () => {
  show({ selfService: true });
  expect(screen.getByRole<HTMLSelectElement>("combobox").disabled).toBe(true);
  fireEvent.click(screen.getByLabelText("Translator"));
  fireEvent.click(screen.getByRole("button", { name: "Request Admin Approval" }));
  expect(mocks.request).toHaveBeenCalledWith(expect.objectContaining({ rank: "NONE", translator: true }));
});

it("lets Admin apply management badges with password confirmation while retaining Head-only succession", () => {
  show({ canApply: true, isHead: false, initial: { ...base, rank: "COORDINATOR" } });
  expect(screen.queryByRole("button", { name: "Make Head" })).toBeNull();
  const save = screen.getByRole<HTMLButtonElement>("button", { name: "Apply badge changes" });
  expect(save.disabled).toBe(true);
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "ADMIN" } });
  fireEvent.change(screen.getByLabelText("Confirm your password"), { target: { value: "Synthetic-password" } });
  fireEvent.click(save);
  expect(mocks.save).toHaveBeenCalledWith({ userId: "account", membership: { ...base, rank: "ADMIN" }, confirmPassword: "Synthetic-password" });
  expect(mocks.request).not.toHaveBeenCalled();
  expect(mocks.transfer).not.toHaveBeenCalled();
});

it("allows Coordinator participant proposals while disabling management rank selection", () => {
  show({ canApply: false });
  expect(screen.getByRole<HTMLSelectElement>("combobox").disabled).toBe(true);
  expect(screen.queryByRole("button", { name: "Make Head" })).toBeNull();
  fireEvent.click(screen.getByLabelText("Crew"));
  fireEvent.click(screen.getByRole("button", { name: "Request Admin Approval" }));
  expect(mocks.save).toHaveBeenCalledWith({ userId: "account", membership: { ...base, crew: true } });
  expect(mocks.transfer).not.toHaveBeenCalled();
});

it("attaches optional anchor id and scroll-mt-24 when rendered self-service (#1086)", () => {
  const selfView = show({ selfService: true, id: "account-roles" });
  const anchor = document.getElementById("account-roles");
  expect(anchor).not.toBeNull();
  expect(anchor?.tagName).toBe("SECTION");
  expect(anchor?.className).toContain("scroll-mt-24");
  selfView.unmount();

  show();
  expect(document.getElementById("account-roles")).toBeNull();
});

it("collects and sends trimmed optional reason on staff setMemberships saves (#1220)", () => {
  show({ canApply: true, isHead: false, initial: { ...base, rank: "COORDINATOR" } });
  fireEvent.change(
    screen.getByLabelText(new RegExp(`^${messages.actionReview.reasonLabel}`)),
    { target: { value: "  Approved leadership role update  " } },
  );
  fireEvent.change(screen.getByLabelText("Confirm your password"), {
    target: { value: "Synthetic-password" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: "Apply badge changes" }),
  );
  expect(mocks.save).toHaveBeenCalledWith({
    userId: "account",
    membership: { ...base, rank: "COORDINATOR" },
    confirmPassword: "Synthetic-password",
    reason: "Approved leadership role update",
  });
});

it("forwards expectedProfileVersion: 0 directly when version is 0 (#1274)", () => {
  show({
    canApply: true,
    isHead: false,
    profileVersion: 0,
    initial: { ...base, tutor: true },
  });
  fireEvent.click(screen.getByLabelText("Crew"));
  fireEvent.change(screen.getByLabelText("Confirm your password"), {
    target: { value: "Synthetic-password" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: "Apply badge changes" }),
  );
  expect(mocks.save).toHaveBeenCalledExactlyOnceWith({
    userId: "account",
    membership: { ...base, tutor: true, crew: true },
    confirmPassword: "Synthetic-password",
    expectedProfileVersion: 0,
  });
});

it("forwards expectedProfileVersion (including 0), adopts clean updates, and pins version while dirty (#1274)", () => {
  const view = show({
    canApply: true,
    isHead: false,
    profileVersion: 0,
    initial: { ...base, tutor: true },
  });

  // Clean background update bumps version 0 -> 2 and adds translator -> adopts both atomically.
  view.rerender(
    <NextIntlClientProvider locale="en" messages={messages}>
      <MembershipEditor
        userId="account"
        initial={{ ...base, tutor: true, translator: true }}
        profileVersion={2}
        canApply
        isHead={false}
      />
    </NextIntlClientProvider>,
  );
  expect(
    screen.getByLabelText<HTMLInputElement>("Translator").checked,
  ).toBe(true);

  // User dirties the form by checking Crew and entering password.
  fireEvent.click(screen.getByLabelText("Crew"));
  fireEvent.change(screen.getByLabelText("Confirm your password"), {
    target: { value: "Synthetic-password" },
  });

  // Background refetch bumps version 2 -> 5 and changes server badges -> MUST NOT clobber draft or bump version!
  view.rerender(
    <NextIntlClientProvider locale="en" messages={messages}>
      <MembershipEditor
        userId="account"
        initial={{ ...base, rank: "COORDINATOR", tutor: false }}
        profileVersion={5}
        canApply
        isHead={false}
      />
    </NextIntlClientProvider>,
  );
  expect(screen.getByLabelText<HTMLInputElement>("Crew").checked).toBe(true);
  expect(screen.getByRole<HTMLSelectElement>("combobox").value).toBe("NONE");

  fireEvent.click(
    screen.getByRole("button", { name: "Apply badge changes" }),
  );
  expect(mocks.save).toHaveBeenCalledWith({
    userId: "account",
    membership: { ...base, tutor: true, translator: true, crew: true },
    confirmPassword: "Synthetic-password",
    expectedProfileVersion: 2,
  });
});

it("recovers from CONFLICT via explicit Discard Draft and Reload without silently adopting newer versions (#1274)", async () => {
  const view = show({
    canApply: true,
    isHead: false,
    profileVersion: 3,
    initial: { ...base, tutor: true },
  });
  fireEvent.click(screen.getByLabelText("Crew"));
  fireEvent.change(screen.getByLabelText("Confirm your password"), {
    target: { value: "Synthetic-password" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: "Apply badge changes" }),
  );
  expect(mocks.save).toHaveBeenCalledWith(
    expect.objectContaining({ expectedProfileVersion: 3 }),
  );

  // Server rejects with CONFLICT while background props advance to version 4.
  mocks.saveError = {
    message: "This changed since you loaded it — refresh and try again.",
    data: { code: "CONFLICT" },
  };
  act(() => {
    mocks.saveCallbacks.onSettled?.();
  });
  view.rerender(
    <NextIntlClientProvider locale="en" messages={messages}>
      <MembershipEditor
        userId="account"
        initial={{ ...base, tutor: true, translator: true }}
        profileVersion={4}
        canApply
        isHead={false}
      />
    </NextIntlClientProvider>,
  );
  expect(screen.getByRole("alert").textContent).toContain(
    "This changed since you loaded it",
  );

  // CONFLICT toast must NOT auto-dismiss after 6.5s and must keep Discard Draft and Reload visible.
  vi.useFakeTimers();
  try {
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
  } finally {
    vi.useRealTimers();
  }
  expect(mocks.saveReset).not.toHaveBeenCalled();
  expect(
    screen.getByRole("button", { name: messages.academics.reload }),
  ).toBeTruthy();

  // Clicking Apply again without reloading MUST still send the original version 3.
  fireEvent.click(
    screen.getByRole("button", { name: "Apply badge changes" }),
  );
  expect(mocks.save).toHaveBeenLastCalledWith(
    expect.objectContaining({ expectedProfileVersion: 3 }),
  );
  act(() => {
    mocks.saveCallbacks.onSettled?.();
  });

  // Failed explicit reload retains the draft and original version 3.
  mocks.fetchAccounts.mockRejectedValueOnce(new Error("Offline"));
  fireEvent.click(
    screen.getByRole("button", { name: messages.academics.reload }),
  );
  await waitFor(() =>
    expect(mocks.fetchAccounts).toHaveBeenCalledTimes(1),
  );
  expect(screen.getByLabelText<HTMLInputElement>("Crew").checked).toBe(true);
  expect(mocks.saveReset).not.toHaveBeenCalled();

  // Successful explicit reload replaces the draft and adopts fresh server version 6 without replaying save.
  mocks.fetchAccounts.mockResolvedValueOnce({
    rows: [
      {
        userId: "account",
        role: "COORDINATOR",
        tutorId: null,
        tutorAccessRevoked: false,
        tuteeMember: false,
        canTranslate: true,
        crewStatus: null,
        profileVersion: 6,
      },
    ],
  });
  fireEvent.click(
    screen.getByRole("button", { name: messages.academics.reload }),
  );
  await waitFor(() => expect(mocks.saveReset).toHaveBeenCalledTimes(1));
  expect(mocks.invalidateAccounts).not.toHaveBeenCalled();
  expect(mocks.save).toHaveBeenCalledTimes(2);
  expect(screen.getByRole<HTMLSelectElement>("combobox").value).toBe(
    "COORDINATOR",
  );
  expect(
    screen.getByLabelText<HTMLInputElement>("Translator").checked,
  ).toBe(true);
  expect(screen.getByLabelText<HTMLInputElement>("Crew").checked).toBe(false);

  // Subsequent deliberate save sends the reloaded expectedProfileVersion: 6.
  fireEvent.click(
    screen.getByRole("button", { name: "Apply badge changes" }),
  );
  expect(mocks.save).toHaveBeenLastCalledWith(
    expect.objectContaining({ expectedProfileVersion: 6 }),
  );
});

it("locks membership controls on post-save refresh failure and recovers read-only via Retry refresh (#1274)", async () => {
  show({
    canApply: true,
    isHead: false,
    profileVersion: 4,
    initial: { ...base, tutor: true },
  });
  fireEvent.click(screen.getByLabelText("Translator"));
  fireEvent.change(screen.getByLabelText("Confirm your password"), {
    target: { value: "Synthetic-password" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: "Apply badge changes" }),
  );
  expect(mocks.save).toHaveBeenCalledTimes(1);

  mocks.invalidateAccounts.mockRejectedValueOnce(new Error("Refresh failed"));
  await act(async () => {
    await mocks.saveCallbacks.onSuccess?.(
      { ok: true },
      { membership: { ...base, tutor: true, translator: true } },
    );
    mocks.saveCallbacks.onSettled?.();
  });

  expect(screen.getByRole("alert").textContent).toContain(
    messages.accountProfile.sectionRefreshFailed,
  );
  expect(screen.getByLabelText<HTMLInputElement>("Translator").disabled).toBe(
    true,
  );

  mocks.invalidateAccounts.mockResolvedValueOnce(undefined);
  mocks.fetchAccounts.mockResolvedValueOnce({
    rows: [
      {
        userId: "account",
        role: "TUTOR",
        tutorId: "t1",
        tutorAccessRevoked: false,
        tuteeMember: false,
        canTranslate: true,
        crewStatus: null,
        profileVersion: 5,
      },
    ],
  });
  fireEvent.click(
    screen.getByRole("button", { name: messages.accountProfile.retryRefresh }),
  );
  await waitFor(() =>
    expect(screen.getByLabelText<HTMLInputElement>("Translator").disabled).toBe(
      false,
    ),
  );
  // Read-only recovery never replays setMemberships.
  expect(mocks.save).toHaveBeenCalledTimes(1);
});

it("does not revert saved badges when parent prop lags at the same profileVersion after save (#1274)", async () => {
  const initialBadges: AccountMembership = { ...base, tutor: true };
  const view = show({
    canApply: true,
    isHead: false,
    profileVersion: 4,
    initial: initialBadges,
  });
  fireEvent.click(screen.getByLabelText("Translator"));
  fireEvent.change(screen.getByLabelText("Confirm your password"), {
    target: { value: "Synthetic-password" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: "Apply badge changes" }),
  );

  // Server applies setMemberships without bumping profileVersion (stays 4).
  mocks.fetchAccounts.mockResolvedValueOnce({
    rows: [
      {
        userId: "account",
        role: "TUTOR",
        tutorId: "t1",
        tutorAccessRevoked: false,
        tuteeMember: false,
        canTranslate: true,
        crewStatus: null,
        profileVersion: 4,
      },
    ],
  });
  await act(async () => {
    await mocks.saveCallbacks.onSuccess?.(
      { ok: true },
      { membership: { ...initialBadges, translator: true } },
    );
    mocks.saveCallbacks.onSettled?.();
  });

  // Parent rerenders one frame later still carrying pre-save initial at profileVersion 4 -> MUST NOT revert!
  view.rerender(
    <NextIntlClientProvider locale="en" messages={messages}>
      <MembershipEditor
        userId="account"
        initial={initialBadges}
        profileVersion={4}
        canApply
        isHead={false}
      />
    </NextIntlClientProvider>,
  );
  expect(
    screen.getByLabelText<HTMLInputElement>("Translator").checked,
  ).toBe(true);

  // Once parent prop moves on to a subsequent same-version remote edit, clean adoption resumes.
  view.rerender(
    <NextIntlClientProvider locale="en" messages={messages}>
      <MembershipEditor
        userId="account"
        initial={{ ...initialBadges, translator: true, crew: true }}
        profileVersion={4}
        canApply
        isHead={false}
      />
    </NextIntlClientProvider>,
  );
  expect(screen.getByLabelText<HTMLInputElement>("Crew").checked).toBe(true);
});
