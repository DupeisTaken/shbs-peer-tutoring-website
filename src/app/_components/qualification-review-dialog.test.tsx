// @vitest-environment jsdom
import React, { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { localizeAccountError } from "~/lib/account-error-message";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { QualificationReview } from "./qualification-review";
import { ReadOnlyProvider } from "./read-only";

const mocks = vi.hoisted(() => ({
  role: "ADMIN",
  tutorId: "reviewer",
  revoked: false,
  decide: vi.fn(),
  changed: vi.fn(),
  invalidate: vi.fn(),
  notificationList: vi.fn(),
  notificationUnread: vi.fn(),
  fetch: vi.fn(),
}));
type Callbacks = {
  onSuccess?: () => Promise<void>;
  onError?: () => void;
  onSettled?: () => void;
};
vi.mock("~/trpc/react", () => ({
  api: {
    account: {
      me: {
        useQuery: () => ({
          data: {
            role: mocks.role,
            tutorId: mocks.tutorId,
            tutorAccessRevoked: mocks.revoked,
          },
        }),
      },
    },
    qualificationApplication: {
      decide: {
        useMutation: (callbacks?: Callbacks) => {
          // Model asynchronous success/refetch separately from transport failure.
          const [isPending, setPending] = useState(false);
          const [error, setError] = useState<Error | null>(null);
          const execute = async (input: unknown) => {
            setPending(true);
            setError(null);
            try {
              const result: unknown = await mocks.decide(input);
              await callbacks?.onSuccess?.();
              return result;
            } catch (failure) {
              setError(failure as Error);
              callbacks?.onError?.();
              throw failure;
            } finally {
              setPending(false);
              callbacks?.onSettled?.();
            }
          };
          return {
            isPending,
            error,
            reset: () => setError(null),
            mutate: (input: unknown) => {
              void execute(input).catch(() => undefined);
            },
            mutateAsync: execute,
          };
        },
      },
    },
    useUtils: () => ({
      qualificationApplication: { mine: { invalidate: mocks.invalidate } },
      subjectAvailability: { options: { invalidate: mocks.invalidate } },
      admin: {
        tutors: { invalidate: mocks.invalidate },
        tutorApplications: { fetch: mocks.fetch },
      },
      tutorDetails: { get: { invalidate: mocks.invalidate } },
      notification: {
        list: { invalidate: mocks.notificationList },
        unreadCount: { invalidate: mocks.notificationUnread },
      },
    }),
  },
}));
type App = React.ComponentProps<typeof QualificationReview>["app"];
const base: App = {
  id: "request",
  name: "Ada Chen",
  type: "ADDITIONAL_SUBJECT",
  status: "PENDING",
  subjectIntents: [{ subject: { name: "AP History" } }],
  updatedAt: new Date("2026-09-01T00:00:00Z"),
  decisionComment: null,
  requestedTutorId: "applicant",
  qualificationReason: "Synthetic evidence",
};
const interviewed: App = {
  ...base,
  status: "INTERVIEW",
  interviewers: [
    {
      isHead: true,
      attended: false,
      tutor: { id: "reviewer", englishName: "Admin Chair" },
    },
    {
      isHead: false,
      attended: false,
      tutor: { id: "one", englishName: "Panelist One" },
    },
    {
      isHead: false,
      attended: false,
      tutor: { id: "two", englishName: "Panelist Two" },
    },
  ],
  votes: [{ accept: true }, { accept: true }, { accept: false }],
  interviewCompletedAt: null,
  interviewDurationMin: null,
};
beforeEach(() => {
  vi.resetAllMocks();
  mocks.role = "ADMIN";
  mocks.tutorId = "reviewer";
  mocks.revoked = false;
  mocks.decide.mockResolvedValue({ ok: true });
  mocks.changed.mockResolvedValue(undefined);
  mocks.invalidate.mockResolvedValue(undefined);
  mocks.notificationList.mockResolvedValue(undefined);
  mocks.notificationUnread.mockResolvedValue(undefined);
  mocks.fetch.mockResolvedValue([base]);
});
afterEach(cleanup);
const element = (app = base, readOnly = false, locale: "en" | "zh" = "en") => (
  <NextIntlClientProvider
    locale={locale}
    timeZone="Asia/Shanghai"
    messages={locale === "en" ? en : zh}
  >
    <ReadOnlyProvider value={readOnly}>
      <QualificationReview app={app} onChanged={mocks.changed} />
    </ReadOnlyProvider>
  </NextIntlClientProvider>
);
const show = (app = base, readOnly = false) => render(element(app, readOnly));
function openReview() {
  const entry = screen.getByRole("button", {
    name: "Approve without Interview",
  });
  entry.focus();
  fireEvent.click(entry);
  return entry;
}
const writeNote = (value = "Evidence reviewed") =>
  fireEvent.change(screen.getByLabelText(/Decision note/), {
    target: { value },
  });
const approve = () =>
  fireEvent.click(
    screen.getByRole("button", { name: "Approve qualification" }),
  );
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it.each(["ADDITIONAL_SUBJECT", "HIGHER_LEVEL"] as const)(
  "starts %s closed, opens without writing, and preserves the note through cancel/reopen and Escape",
  (type) => {
    show({ ...base, type });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByLabelText(/Decision note/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Reject request" })).toBeNull();
    const entry = openReview();
    const dialog = screen.getByRole("dialog", {
      name: "Review Qualification Request",
    });
    expect(within(dialog).getByText("Ada Chen")).toBeTruthy();
    expect(within(dialog).getByText(/AP History/)).toBeTruthy();
    expect(
      within(dialog).queryByRole("button", { name: "Reject request" }),
    ).toBeNull();
    expect(document.activeElement).toBe(
      within(dialog).getByRole("button", { name: "Cancel" }),
    );
    expect(mocks.decide).not.toHaveBeenCalled();
    expect(mocks.changed).not.toHaveBeenCalled();
    writeNote();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(entry);
    openReview();
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe(
      "Evidence reviewed",
    );
    fireEvent(
      screen.getByRole("dialog"),
      new Event("cancel", { bubbles: false, cancelable: true }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(entry);
    expect(mocks.decide).not.toHaveBeenCalled();
  },
);

it.each(["ADMIN", "HEAD"])(
  "allows %s to approve and refresh only after a nonblank note with inline diagnostics",
  async (role) => {
    mocks.role = role;
    show();
    openReview();
    const button = screen.getByRole<HTMLButtonElement>("button", {
      name: "Approve qualification",
    });
    const note = screen.getByRole<HTMLTextAreaElement>("textbox");
    expect(note.required).toBe(true);
    expect(screen.getByText(en.signupFields.required)).toBeTruthy();
    expect(button.disabled).toBe(false);
    expect(note.getAttribute("aria-invalid")).toBeNull();

    // Empty submit keeps the button enabled, reveals FieldError, and focuses the textarea.
    fireEvent.click(button);
    expect(mocks.decide).not.toHaveBeenCalled();
    expect(note.getAttribute("aria-invalid")).toBe("true");
    const errId = note.getAttribute("aria-describedby");
    expect(errId).toBeTruthy();
    expect(document.getElementById(errId!)?.textContent).toContain(
      en.formValidation.enterReason,
    );
    expect(document.activeElement).toBe(note);

    // Whitespace-only note stays invalid and never submits.
    writeNote(" \n ");
    expect(button.disabled).toBe(false);
    button.focus();
    fireEvent.click(button);
    expect(mocks.decide).not.toHaveBeenCalled();
    expect(note.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(note);

    // Typing a real note clears the inline validation state immediately.
    writeNote();
    expect(note.getAttribute("aria-invalid")).toBeNull();
    expect(note.getAttribute("aria-describedby")).toBeNull();
    expect(screen.queryByText(en.formValidation.enterReason)).toBeNull();

    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mocks.decide).toHaveBeenCalledExactlyOnceWith({
      id: base.id,
      accept: true,
      comment: "Evidence reviewed",
      expectedUpdatedAt: base.updatedAt,
    });
    expect(mocks.changed).toHaveBeenCalledWith(true);
    expect(mocks.invalidate).toHaveBeenCalledTimes(4);
    expect(screen.getByText("Decision saved.")).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Approve without Interview" }),
    ).toBeNull();
  },
);

it("lets the assigned chair reject after an interview with the existing endpoint and inline note validation", async () => {
  show({
    ...base,
    type: "HIGHER_LEVEL",
    status: "INTERVIEW",
    interviewers: [{ isHead: true, tutor: { id: "reviewer" } }],
  });
  const reject = screen.getByRole<HTMLButtonElement>("button", {
    name: "Reject request",
  });
  const note = screen.getByRole<HTMLTextAreaElement>("textbox");
  expect(reject.disabled).toBe(false);
  fireEvent.click(reject);
  expect(mocks.decide).not.toHaveBeenCalled();
  expect(note.getAttribute("aria-invalid")).toBe("true");
  expect(screen.getByText(en.formValidation.enterReason)).toBeTruthy();
  expect(document.activeElement).toBe(note);

  writeNote(" \n ");
  expect(reject.disabled).toBe(false);
  reject.focus();
  fireEvent.click(reject);
  expect(mocks.decide).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(note);

  writeNote("More evidence needed");
  expect(note.getAttribute("aria-invalid")).toBeNull();
  fireEvent.click(reject);
  await waitFor(() => expect(mocks.changed).toHaveBeenCalledWith(true));
  expect(mocks.decide).toHaveBeenCalledExactlyOnceWith({
    id: base.id,
    accept: false,
    comment: "More evidence needed",
    expectedUpdatedAt: base.updatedAt,
  });
});

it("hides self-review, including a revoked tutor badge", () => {
  mocks.tutorId = "applicant";
  mocks.revoked = true;
  show();
  expect(screen.queryByRole("button")).toBeNull();
});
it("honors read-only management access even for a stale staff role", () => {
  show(base, true);
  expect(screen.queryByRole("button")).toBeNull();
});
it.each(["ACCEPTED", "REJECTED", "RECALLED"])(
  "keeps %s evidence with no review controls",
  (status) => {
    show({ ...base, status });
    expect(screen.getByText("Synthetic evidence")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
  },
);
it("excludes initial applications", () => {
  show({ ...base, type: "INITIAL" });
  expect(screen.queryByRole("button")).toBeNull();
});
it.each(["PENDING", "INTERVIEW"])(
  "never offers direct entry when a panel exists (%s)",
  (status) => {
    show({
      ...base,
      status,
      interviewers: [{ isHead: true, tutor: { id: "another-chair" } }],
    });
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
  },
);
it.each(["ADDITIONAL_SUBJECT", "HIGHER_LEVEL"] as const)(
  "collects %s completion and actual attendance before the chair approves",
  async (type) => {
    show({ ...interviewed, type });
    expect(
      screen.queryByRole("button", { name: "Approve without Interview" }),
    ).toBeNull();
    expect(screen.getByText(/after every panelist has voted/)).toBeTruthy();
    writeNote();
    approve();
    expect(mocks.decide).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(
      screen
        .getAllByRole<HTMLInputElement>("checkbox")
        .every((box) => !box.checked),
    ).toBe(true);
    fireEvent.change(screen.getByLabelText(en.workflows.interviewComplete), {
      target: { value: "2026-09-01T10:00" },
    });
    fireEvent.change(screen.getByLabelText(en.workflows.duration), {
      target: { value: "45" },
    });
    fireEvent.click(screen.getByLabelText("Admin Chair"));
    fireEvent.click(screen.getByLabelText("Panelist One"));
    fireEvent.click(
      screen.getByRole("button", { name: en.interviewApproval.review }),
    );
    const confirmation = screen.getAllByRole("dialog").at(-1)!;
    expect(
      within(confirmation).getByText(en.interviewApproval.effectsQualification),
    ).toBeTruthy();
    fireEvent.click(
      within(confirmation).getByRole("button", {
        name: en.interviewApproval.confirm,
      }),
    );
    await waitFor(() => expect(mocks.changed).toHaveBeenCalledWith(true));
    expect(mocks.decide).toHaveBeenCalledExactlyOnceWith({
      id: base.id,
      accept: true,
      comment: "Evidence reviewed",
      expectedUpdatedAt: base.updatedAt,
      completion: {
        completedAt: new Date("2026-09-01T02:00:00Z"),
        durationMin: 45,
        attendedTutorIds: ["reviewer", "one"],
      },
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mocks.notificationList).toHaveBeenCalledOnce();
    expect(mocks.notificationUnread).toHaveBeenCalledOnce();
  },
);

it.each([
  { votes: [{ accept: true }, { accept: true }] },
  { votes: [{ accept: true }, { accept: false }, { accept: false }] },
])(
  "withholds interviewed approval for missing votes or a rejecting majority",
  ({ votes }) => {
    show({ ...interviewed, votes });
    writeNote();
    expect(
      screen.getByRole<HTMLButtonElement>("button", {
        name: en.qualificationRequests.approve,
      }).disabled,
    ).toBe(true);
    approve();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mocks.decide).not.toHaveBeenCalled();
  },
);
it("does not expose the chair controls with revoked tutor access", () => {
  mocks.revoked = true;
  show({
    ...base,
    status: "INTERVIEW",
    interviewers: [{ isHead: true, tutor: { id: "reviewer" } }],
  });
  expect(screen.queryByRole("button")).toBeNull();
});

it("blocks duplicate approvals, note changes and dismissal while writing and refreshing", async () => {
  const write = deferred(),
    refresh = deferred();
  mocks.decide.mockReturnValue(write.promise);
  mocks.changed.mockReturnValue(refresh.promise);
  show();
  openReview();
  writeNote();
  const yes = screen.getByRole("button", { name: "Approve qualification" });
  act(() => {
    yes.click();
    yes.click();
  });
  expect(mocks.decide).toHaveBeenCalledTimes(1);
  expect(screen.getByRole<HTMLTextAreaElement>("textbox").disabled).toBe(true);
  fireEvent(
    screen.getByRole("dialog"),
    new Event("cancel", { cancelable: true }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.getByRole("dialog")).toBeTruthy();
  await act(async () => write.resolve());
  expect(screen.getByRole("dialog").getAttribute("aria-busy")).toBe("true");
  await act(async () => refresh.resolve());
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("blocks opposite interview decisions in the same tick", async () => {
  const write = deferred();
  mocks.decide.mockReturnValue(write.promise);
  show({
    ...base,
    status: "INTERVIEW",
    interviewers: [{ isHead: true, tutor: { id: "reviewer" } }],
  });
  writeNote();
  const yes = screen.getByRole("button", { name: "Approve qualification" });
  const no = screen.getByRole("button", { name: "Reject request" });
  act(() => {
    no.click();
    yes.click();
    no.click();
  });
  expect(mocks.decide).toHaveBeenCalledExactlyOnceWith({
    id: base.id,
    accept: false,
    comment: "Evidence reviewed",
    expectedUpdatedAt: base.updatedAt,
  });
  await act(async () => write.resolve());
});

it("opening interviewed approval blocks an opposite decision before the dialog render", () => {
  show(interviewed);
  writeNote();
  const yes = screen.getByRole("button", {
    name: en.qualificationRequests.approve,
  });
  const no = screen.getByRole("button", {
    name: en.qualificationRequests.reject,
  });
  act(() => {
    yes.click();
    no.click();
    yes.click();
  });
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  expect(mocks.decide).not.toHaveBeenCalled();
});

it("preserves the failed draft/version through background refresh and retry; explicit reload replaces it only after a successful read", async () => {
  mocks.decide.mockRejectedValue(
    new Error("Request changed. Reload before deciding."),
  );
  const view = show();
  openReview();
  writeNote();
  approve();
  await screen.findByText("Request changed. Reload before deciding.");
  const updatedAt = new Date("2026-09-02T00:00:00Z");
  view.rerender(element({ ...base, updatedAt }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  openReview();
  expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe(
    "Evidence reviewed",
  );
  approve();
  await waitFor(() => expect(mocks.decide).toHaveBeenCalledTimes(2));
  expect(mocks.decide.mock.calls[1]?.[0]).toMatchObject({
    expectedUpdatedAt: base.updatedAt,
  });
  await waitFor(() =>
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").disabled).toBe(
      false,
    ),
  );
  mocks.fetch.mockRejectedValueOnce(new Error("Reload failed"));
  fireEvent.click(screen.getByRole("button", { name: "Reload review" }));
  await screen.findByText("Reload failed");
  expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe(
    "Evidence reviewed",
  );
  mocks.fetch.mockResolvedValueOnce([{ ...base, updatedAt }]);
  fireEvent.click(screen.getByRole("button", { name: "Reload review" }));
  await waitFor(() =>
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe(""),
  );
  writeNote("Reviewed latest evidence");
  approve();
  await waitFor(() => expect(mocks.decide).toHaveBeenCalledTimes(3));
  expect(mocks.decide.mock.calls[2]?.[0]).toMatchObject({
    expectedUpdatedAt: updatedAt,
    comment: "Reviewed latest evidence",
  });
  await screen.findByText("Request changed. Reload before deciding.");
});

it("retains a failed note and allows a successful write retry", async () => {
  mocks.decide.mockRejectedValueOnce(new Error("Connection lost"));
  show();
  openReview();
  writeNote();
  approve();
  await screen.findByText("Connection lost");
  expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe(
    "Evidence reviewed",
  );
  approve();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(mocks.decide).toHaveBeenCalledTimes(2);
});

it("recovers a committed decision's failed refresh without repeating the write, even after closing the dialog", async () => {
  mocks.changed.mockRejectedValueOnce(new Error("Application refresh failed"));
  show();
  openReview();
  writeNote();
  approve();
  await screen.findByText("Application refresh failed");
  expect(screen.getByRole<HTMLTextAreaElement>("textbox").disabled).toBe(true);
  expect(
    screen.queryByRole("button", { name: "Approve qualification" }),
  ).toBeNull();
  expect(screen.queryByRole("button", { name: "Reject request" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(screen.getByText("Decision saved.")).toBeTruthy());
  expect(mocks.decide).toHaveBeenCalledTimes(1);
  expect(mocks.changed).toHaveBeenCalledTimes(2);
});

it("removes open direct-review controls when another reviewer assigns a panel", () => {
  const view = show();
  openReview();
  writeNote();
  view.rerender(
    element({
      ...base,
      status: "INTERVIEW",
      interviewers: [{ isHead: true, tutor: { id: "other" } }],
    }),
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(mocks.decide).not.toHaveBeenCalled();
});
it("renders the shared prompt and actions in Chinese", () => {
  render(element(base, false, "zh"));
  fireEvent.click(
    screen.getByRole("button", {
      name: zh.qualificationRequests.approveWithoutInterview,
    }),
  );
  expect(
    screen.getByRole("dialog", { name: zh.qualificationRequests.reviewTitle }),
  ).toBeTruthy();
  expect(
    screen.getByLabelText(new RegExp(zh.qualificationRequests.decisionNote)),
  ).toBeTruthy();
  expect(
    screen.getByRole("button", { name: zh.qualificationRequests.approve }),
  ).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: zh.qualificationRequests.reject }),
  ).toBeNull();
});

it.each(["COORDINATOR", "VIEWER", "TUTOR"])(
  "hides decision controls and shows reviewer notice for %s",
  (role) => {
    mocks.role = role;
    show();
    expect(
      screen.queryByRole("button", { name: "Approve without Interview" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Approve qualification" }),
    ).toBeNull();
    expect(
      screen.getByText("Another Admin or Head must review this request."),
    ).toBeTruthy();
  },
);

it("isolates InterviewApprovalDialog commit errors from the parent QualificationReview card", async () => {
  mocks.decide.mockRejectedValueOnce(
    new Error("Request changed. Reload before deciding."),
  );
  show(interviewed);
  writeNote();
  approve();
  fireEvent.change(screen.getByLabelText(en.workflows.interviewComplete), {
    target: { value: "2026-09-01T10:00" },
  });
  fireEvent.change(screen.getByLabelText(en.workflows.duration), {
    target: { value: "45" },
  });
  fireEvent.click(screen.getByLabelText("Admin Chair"));
  fireEvent.click(
    screen.getByRole("button", { name: en.interviewApproval.review }),
  );
  const confirmation = screen.getAllByRole("dialog").at(-1)!;
  fireEvent.click(
    within(confirmation).getByRole("button", {
      name: en.interviewApproval.confirm,
    }),
  );
  await within(confirmation).findByText(
    "Request changed. Reload before deciding.",
  );

  // Close the nested confirmation and the InterviewApprovalDialog itself.
  fireEvent.click(
    within(confirmation).getByRole("button", { name: en.common.cancel }),
  );
  const approvalDialog = screen.getByRole("dialog");
  fireEvent.click(
    within(approvalDialog).getByRole("button", { name: en.common.cancel }),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  // Parent card must NOT show the dialog's error or its "Reload review" warning.
  expect(screen.queryByRole("alert")).toBeNull();
  expect(
    screen.queryByText("Request changed. Reload before deciding."),
  ).toBeNull();
  expect(
    screen.queryByRole("button", { name: en.qualificationRequests.reloadReview }),
  ).toBeNull();
  expect(screen.queryByText(en.qualificationRequests.reloadHelp)).toBeNull();
});

it("localizes mutation.error and recoveryError in Chinese without exposing raw English", async () => {
  mocks.decide.mockRejectedValueOnce(
    Object.assign(new Error("This request is already resolved."), {
      data: { code: "CONFLICT" },
    }),
  );
  render(element(base, false, "zh"));
  fireEvent.click(
    screen.getByRole("button", {
      name: zh.qualificationRequests.approveWithoutInterview,
    }),
  );
  fireEvent.change(
    screen.getByLabelText(new RegExp(zh.qualificationRequests.decisionNote)),
    { target: { value: "已核验" } },
  );
  fireEvent.click(
    screen.getByRole("button", { name: zh.qualificationRequests.approve }),
  );
  const expectedCatalog = localizeAccountError(
    "This request is already resolved.",
    "zh",
  );
  expect(expectedCatalog).not.toBe("This request is already resolved.");
  await screen.findByText(expectedCatalog);
  expect(screen.queryByText("This request is already resolved.")).toBeNull();

  // Reload error in Chinese localizes transport/uncataloged failures instead of leaking raw English.
  mocks.fetch.mockRejectedValueOnce(new Error("Failed to fetch"));
  fireEvent.click(
    screen.getByRole("button", { name: zh.qualificationRequests.reloadReview }),
  );
  await screen.findByText(zh.errorRecovery.network);
  expect(screen.queryByText("Failed to fetch")).toBeNull();

  // Uncataloged English mutation error with tRPC code falls back to localized errorRecovery copy.
  mocks.decide.mockRejectedValueOnce(
    Object.assign(new Error("Unexpected server detail"), {
      data: { code: "CONFLICT" },
    }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: zh.qualificationRequests.approve }),
  );
  await screen.findByText(zh.errorRecovery.conflict);
  expect(screen.queryByText("Unexpected server detail")).toBeNull();
});

it("clears inline validation error on direct modal cancel/reopen while preserving draft", () => {
  show();
  openReview();
  approve();
  expect(screen.getByText(en.formValidation.enterReason)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: en.common.cancel }));
  openReview();
  expect(screen.queryByText(en.formValidation.enterReason)).toBeNull();
  expect(
    screen.getByRole<HTMLTextAreaElement>("textbox").getAttribute("aria-invalid"),
  ).toBeNull();
});
