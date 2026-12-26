/** @vitest-environment jsdom */
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import en from "../../../messages/en.json";
import { ReadOnlyProvider } from "./read-only";
import type { InvalidityInput, InvalidityRecord } from "./request-invalidity";
import {
  ApplicationInvalidityControls,
  SignupInvalidityControls,
  StudentRequestInvalidityControls,
} from "./request-invalidity-controls";

const mocks = vi.hoisted(() => ({
  setApplicationInvalidity: vi.fn<(input: InvalidityInput) => Promise<unknown>>(),
  setRequestInvalidity: vi.fn<(input: InvalidityInput) => Promise<unknown>>(),
  setSignupInvalidity: vi.fn<(input: InvalidityInput) => Promise<unknown>>(),
  invalidateApplications: vi.fn<() => Promise<void>>(),
  fetchApplications: vi.fn<() => Promise<InvalidityRecord[]>>(),
  invalidateInterviewOptions: vi.fn<() => Promise<void>>(),
  invalidateMyInterviews: vi.fn<() => Promise<void>>(),
  invalidateAdminRequests: vi.fn<() => Promise<void>>(),
  fetchAdminRequests: vi.fn<() => Promise<InvalidityRecord[]>>(),
  invalidateTutees: vi.fn<() => Promise<void>>(),
  fetchTutees: vi.fn<() => Promise<InvalidityRecord[]>>(),
  emailStatusQuery: vi.fn(),
}));

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      admin: {
        tutorApplications: {
          invalidate: mocks.invalidateApplications,
          fetch: mocks.fetchApplications,
        },
        tutees: {
          invalidate: mocks.invalidateTutees,
          fetch: mocks.fetchTutees,
        },
      },
      interviewManagement: {
        options: { invalidate: mocks.invalidateInterviewOptions },
      },
      tutor: {
        myInterviews: { invalidate: mocks.invalidateMyInterviews },
      },
      studentWorkflow: {
        adminRequests: {
          invalidate: mocks.invalidateAdminRequests,
          fetch: mocks.fetchAdminRequests,
        },
      },
    }),
    admin: {
      setApplicationInvalidity: {
        useMutation: () => ({ mutateAsync: mocks.setApplicationInvalidity }),
      },
      setSignupInvalidity: {
        useMutation: () => ({ mutateAsync: mocks.setSignupInvalidity }),
      },
    },
    studentWorkflow: {
      setRequestInvalidity: {
        useMutation: () => ({ mutateAsync: mocks.setRequestInvalidity }),
      },
    },
    notification: {
      requestEmailStatus: {
        useQuery: (source: unknown) => {
          mocks.emailStatusQuery(source);
          return {
            data: null,
            error: null,
            isLoading: false,
            isSuccess: true,
            isFetching: false,
            refetch: async () => ({ data: null, error: null }),
          };
        },
      },
      retryRequestEmail: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      declineRequestAppeal: { useMutation: () => ({ mutateAsync: vi.fn() }) },
    },
  },
}));

function makeRecord(overrides: Partial<InvalidityRecord> = {}): InvalidityRecord {
  return {
    id: "rec-1",
    isInvalid: false,
    invalidReason: null,
    invalidatedAt: null,
    invalidatedByName: null,
    invalidityVersion: 1,
    ...overrides,
  };
}

function wrap(ui: ReactNode, readOnly = false) {
  return render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <ReadOnlyProvider value={readOnly}>{ui}</ReadOnlyProvider>
    </NextIntlClientProvider>,
  );
}

beforeEach(() => {
  mocks.setApplicationInvalidity.mockReset().mockResolvedValue({ ok: true });
  mocks.setRequestInvalidity.mockReset().mockResolvedValue({ ok: true });
  mocks.setSignupInvalidity.mockReset().mockResolvedValue({ ok: true });
  mocks.invalidateApplications.mockReset().mockResolvedValue(undefined);
  mocks.fetchApplications.mockReset().mockResolvedValue([
    makeRecord({ id: "app-1", isInvalid: true, invalidityVersion: 2 }),
  ]);
  mocks.invalidateInterviewOptions.mockReset().mockResolvedValue(undefined);
  mocks.invalidateMyInterviews.mockReset().mockResolvedValue(undefined);
  mocks.invalidateAdminRequests.mockReset().mockResolvedValue(undefined);
  mocks.fetchAdminRequests.mockReset().mockResolvedValue([
    makeRecord({ id: "survey-1", isInvalid: true, invalidityVersion: 2 }),
  ]);
  mocks.invalidateTutees.mockReset().mockResolvedValue(undefined);
  mocks.fetchTutees.mockReset().mockResolvedValue([
    makeRecord({ id: "signup-1", isInvalid: true, invalidityVersion: 2 }),
  ]);
  mocks.emailStatusQuery.mockReset();
});

afterEach(cleanup);

it("requires a non-blank reason and lets an Admin directly flag an application while refreshing all related caches", async () => {
  wrap(
    <ApplicationInvalidityControls
      record={makeRecord({ id: "app-1", invalidityVersion: 3 })}
      name="Alex Applicant"
      canFlag
    />,
  );

  fireEvent.click(
    screen.getByRole("button", { name: en.requestInvalidity.flag }),
  );
  const dialog = screen.getByRole("dialog");
  const submitBtn = within(dialog).getByRole<HTMLButtonElement>("button", {
    name: en.requestInvalidity.flag,
  });
  const textarea = within(dialog).getByRole<HTMLTextAreaElement>("textbox");

  // Submit button stays enabled and surfaces inline validation on empty/blank submission.
  expect(submitBtn.disabled).toBe(false);
  fireEvent.click(submitBtn);
  expect(within(dialog).getByText(en.formValidation.enterReason)).toBeTruthy();
  expect(textarea.getAttribute("aria-invalid")).toBe("true");
  expect(mocks.setApplicationInvalidity).not.toHaveBeenCalled();

  fireEvent.change(textarea, { target: { value: "   " } });
  fireEvent.click(submitBtn);
  expect(within(dialog).getByText(en.formValidation.enterReason)).toBeTruthy();
  expect(mocks.setApplicationInvalidity).not.toHaveBeenCalled();

  fireEvent.change(textarea, { target: { value: "  Duplicate submission  " } });
  expect(within(dialog).queryByText(en.formValidation.enterReason)).toBeNull();
  expect(textarea.getAttribute("aria-invalid")).toBeNull();

  fireEvent.click(submitBtn);

  await waitFor(() =>
    expect(mocks.setApplicationInvalidity).toHaveBeenCalledWith({
      id: "app-1",
      invalid: true,
      reason: "Duplicate submission",
      expectedInvalidityVersion: 3,
    }),
  );
  expect(
    await within(dialog).findByText(en.requestInvalidity.saved),
  ).toBeTruthy();
  expect(mocks.invalidateApplications).not.toHaveBeenCalled();
  expect(mocks.invalidateInterviewOptions).toHaveBeenCalledTimes(1);
  expect(mocks.invalidateMyInterviews).toHaveBeenCalledTimes(1);
  expect(mocks.fetchApplications).toHaveBeenCalledTimes(1);
  expect(mocks.fetchApplications).toHaveBeenCalledWith(undefined, {
    staleTime: 0,
  });
  expect(mocks.emailStatusQuery).toHaveBeenCalledWith({
    kind: "application",
    id: "app-1",
  });
});

it("handles Coordinator proposal queuing for student requests without mutating the live record", async () => {
  mocks.setRequestInvalidity.mockRejectedValueOnce(
    Object.assign(new Error("Queued"), {
      data: { approvalId: "approval-99" },
    }),
  );

  wrap(
    <StudentRequestInvalidityControls
      record={makeRecord({ id: "survey-1", invalidityVersion: 1 })}
      name="Taylor Student"
      canFlag
      coordinator
    />,
  );

  fireEvent.click(
    screen.getByRole("button", { name: en.requestInvalidity.flag }),
  );
  const dialog = screen.getByRole("dialog");
  expect(
    within(dialog).getByText(en.requestInvalidity.coordinatorHelp),
  ).toBeTruthy();

  fireEvent.change(within(dialog).getByRole("textbox"), {
    target: { value: "Spam test entry" },
  });
  fireEvent.click(
    within(dialog).getByRole("button", {
      name: en.requestInvalidity.proposeFlag,
    }),
  );

  await waitFor(() =>
    expect(mocks.setRequestInvalidity).toHaveBeenCalledWith({
      id: "survey-1",
      invalid: true,
      reason: "Spam test entry",
      expectedInvalidityVersion: 1,
    }),
  );
  expect(
    await within(dialog).findByText(en.requestInvalidity.queued),
  ).toBeTruthy();
  const proposalLink = within(dialog).getByRole<HTMLAnchorElement>("link", {
    name: en.requestInvalidity.viewProposal,
  });
  expect(proposalLink.getAttribute("href")).toBe(
    "/admin/approvals?request=approval-99",
  );
  expect(mocks.emailStatusQuery).toHaveBeenCalledWith({
    kind: "survey",
    id: "survey-1",
  });
});

it("clears an existing invalid flag on a legacy signup and refreshes tutee/request caches", async () => {
  wrap(
    <SignupInvalidityControls
      record={makeRecord({
        id: "signup-1",
        isInvalid: true,
        invalidReason: "Flagged in error",
        invalidatedAt: new Date("2026-10-10T12:00:00Z"),
        invalidatedByName: "Staff Reviewer",
        invalidityVersion: 4,
      })}
      name="Jordan Legacy"
      canFlag
    />,
  );

  fireEvent.click(
    screen.getByRole("button", { name: en.requestInvalidity.review }),
  );
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).getByText("Flagged in error")).toBeTruthy();
  expect(within(dialog).getByText(/Flagged by Staff Reviewer/)).toBeTruthy();

  fireEvent.change(within(dialog).getByRole("textbox"), {
    target: { value: "Verified genuine student" },
  });
  fireEvent.click(
    within(dialog).getByRole("button", { name: en.requestInvalidity.clear }),
  );

  await waitFor(() =>
    expect(mocks.setSignupInvalidity).toHaveBeenCalledWith({
      id: "signup-1",
      invalid: false,
      reason: "Verified genuine student",
      expectedInvalidityVersion: 4,
    }),
  );
  expect(
    await within(dialog).findByText(en.requestInvalidity.saved),
  ).toBeTruthy();
  expect(mocks.invalidateTutees).not.toHaveBeenCalled();
  expect(mocks.invalidateAdminRequests).toHaveBeenCalledTimes(1);
  expect(mocks.fetchTutees).toHaveBeenCalledTimes(1);
  expect(mocks.fetchTutees).toHaveBeenCalledWith(undefined, { staleTime: 0 });
  expect(mocks.emailStatusQuery).toHaveBeenCalledWith({
    kind: "signup",
    id: "signup-1",
  });
});

it("retains draft on write error, supports explicit reload, and recovers refresh failure without replaying writes", async () => {
  // 1. Write error retains draft and offers Reload request.
  mocks.setRequestInvalidity.mockRejectedValueOnce(
    new Error("Version conflict"),
  );
  const view = wrap(
    <StudentRequestInvalidityControls
      record={makeRecord({ id: "survey-1", invalidityVersion: 1 })}
      name="Taylor Student"
      canFlag
    />,
  );

  fireEvent.click(
    screen.getByRole("button", { name: en.requestInvalidity.flag }),
  );
  const dialog = screen.getByRole("dialog");
  const textarea = within(dialog).getByRole<HTMLTextAreaElement>("textbox");
  fireEvent.change(textarea, { target: { value: "Invalid contact info" } });
  fireEvent.click(
    within(dialog).getByRole("button", { name: en.requestInvalidity.flag }),
  );

  expect(await within(dialog).findByText("Version conflict")).toBeTruthy();
  expect(textarea.value).toBe("Invalid contact info");

  // Reloading when record disappeared surfaces translated missing error.
  mocks.fetchAdminRequests.mockResolvedValueOnce([]);
  fireEvent.click(
    within(dialog).getByRole("button", { name: en.requestInvalidity.reload }),
  );
  expect(
    await within(dialog).findByText(en.requestInvalidity.missing),
  ).toBeTruthy();
  expect(textarea.value).toBe("Invalid contact info");

  // 2. Successful write followed by refresh failure offers read-only Retry refresh.
  mocks.setRequestInvalidity.mockResolvedValueOnce({ ok: true });
  mocks.fetchAdminRequests.mockRejectedValueOnce(
    new Error("Refresh timed out"),
  );
  fireEvent.click(
    within(dialog).getByRole("button", { name: en.requestInvalidity.flag }),
  );

  expect(
    await within(dialog).findByText(en.requestInvalidity.refreshFailed),
  ).toBeTruthy();
  expect(within(dialog).getByText("Refresh timed out")).toBeTruthy();
  expect(mocks.setRequestInvalidity).toHaveBeenCalledTimes(2);
  expect(mocks.invalidateAdminRequests).not.toHaveBeenCalled();

  mocks.fetchAdminRequests.mockResolvedValueOnce([
    makeRecord({ id: "survey-1", isInvalid: true, invalidityVersion: 2 }),
  ]);
  fireEvent.click(
    within(dialog).getByRole("button", {
      name: en.requestInvalidity.retryRefresh,
    }),
  );
  expect(
    await within(dialog).findByText(en.requestInvalidity.saved),
  ).toBeTruthy();
  // Write was NOT replayed during retryRefresh.
  expect(mocks.setRequestInvalidity).toHaveBeenCalledTimes(2);
  view.unmount();

  // 3. Controls stay hidden when unauthorized or in read-only mode.
  wrap(
    <>
      <ApplicationInvalidityControls
        record={makeRecord({ id: "app-2" })}
        name="Hidden"
        canFlag={false}
      />
      <SignupInvalidityControls
        record={makeRecord({ id: "signup-2" })}
        name="ReadOnly"
        canFlag
      />
    </>,
    true,
  );
  expect(
    screen.queryByRole("button", { name: en.requestInvalidity.flag }),
  ).toBeNull();
});
