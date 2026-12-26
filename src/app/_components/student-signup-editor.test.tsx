/** @vitest-environment jsdom */
import { useEffect } from "react";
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
import { QueryClientProvider } from "@tanstack/react-query";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { StudentSignupEditor } from "./student-signup-editor";
import { SignupEmailField } from "../signup/signup-email-field";
import { signupSettings } from "~/lib/signup-fields";
import { createTestQueryClient } from "~/test/query-client";
const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  options: vi.fn(),
  save: vi.fn(),
  headSave: vi.fn(),
  appeal: vi.fn(),
  refresh: vi.fn(),
  catalog: vi.fn(),
  grades: vi.fn(),
  list: vi.fn(),
}));
vi.mock("@trpc/react-query", () => ({ getQueryKey: () => ["owned-signup"] }));
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      studentWorkflow: {
        mine: { invalidate: mocks.list },
        adminRequests: { invalidate: mocks.list },
      },
      admin: {
        tutees: { invalidate: mocks.list },
        pairings: { invalidate: mocks.list },
      },
    }),
    studentWorkflow: {
      signup: { useQuery: mocks.query },
      managedSignup: { useQuery: mocks.query },
      editSignup: {
        useMutation: () => ({ mutateAsync: mocks.save, isPending: false }),
      },
      headEditSignup: {
        useMutation: () => ({ mutateAsync: mocks.headSave, isPending: false }),
      },
      appealOwnedSignup: {
        useMutation: () => ({ mutateAsync: mocks.appeal, isPending: false }),
      },
    },
    tutee: { signupOptions: { useQuery: mocks.options } },
    program: {
      profilePolicy: {
        useQuery: () => ({
          data: { offeredGrades: [9, 10, 11, 12] },
          refetch: mocks.grades,
        }),
      },
    },
  },
}));
vi.mock("./profile-dialog", () => ({
  ProfileDialog: ({
    children,
    title,
    tone,
  }: {
    children: React.ReactNode;
    title: string;
    tone?: string;
  }) => (
    <div role="dialog" aria-label={title} data-tone={tone}>
      {children}
    </div>
  ),
}));
vi.mock("./timed-action-dialog", () => ({
  TimedActionDialog: ({
    onConfirm,
    onCancel,
    busy,
    message,
  }: {
    onConfirm: (ticket: string) => void;
    onCancel: () => void;
    busy: boolean;
    message: string;
  }) => (
    <div role="dialog" aria-label="Management review">
      <p>{message}</p>
      <button disabled={busy} onClick={() => onConfirm("signed-ticket")}>
        Confirm management review
      </button>
      <button disabled={busy} onClick={onCancel}>
        Cancel management review
      </button>
    </div>
  ),
}));
vi.mock("./person-name-fields", () => ({
  ConfiguredPersonNameFields: ({
    value,
    onChange,
    onPolicyAvailabilityChange,
  }: {
    value: {
      firstName: string;
      lastName: string;
      preferredName: string;
      alternativeNames: string;
    };
    onChange: (next: typeof value) => void;
    onPolicyAvailabilityChange: (ready: boolean) => void;
  }) => {
    useEffect(
      () => onPolicyAvailabilityChange(true),
      [onPolicyAvailabilityChange],
    );
    return (
      <label>
        Request name
        <input
          value={value.firstName}
          onChange={(event) =>
            onChange({ ...value, firstName: event.target.value })
          }
        />
      </label>
    );
  },
}));
const source = (version = 0) => ({
  id: "request",
  version,
  editable: true,
  email: "owner@example.test",
  state: "OPEN",
  submittedAt: new Date("2026-10-01"),
  answers: {
    firstName: "Original",
    lastName: "Name",
    englishName: "Original Name",
    preferredContact: "Original contact",
    firstChoiceId: "math",
    secondChoiceId: "science",
    slotIds: ["monday", "tuesday"],
  },
  originalSignature: "Original signature",
  originalPolicyRevision: "original-policy",
  assignedSubjectIds: [] as string[],
  droppedSubjectIds: [] as string[],
  droppedLockedSubjectIds: [] as string[],
  droppedSubjects: [] as Array<{
    reviewId: string;
    subjectId: string;
    reopenEligibleAt: Date | null;
    canEditOrReopen: boolean;
  }>,
  assignmentsUnresolved: false,
  subjectEditingBlocked: false,
  persistedSubjects: [
    { id: "math", name: "Mathematics", active: true },
    { id: "science", name: "Science", active: true },
  ],
  persistedSlots: [],
  isInvalid: false,
  invalidityVersion: 0,
  canAppeal: false,
  appeal: null as {
    id: string;
    reason: string;
    state: "PENDING" | "ACCEPTED" | "REJECTED";
    createdAt: Date;
  } | null,
});
const catalog = {
  subjects: [
    { id: "math", name: "Mathematics" },
    { id: "science", name: "Science" },
  ],
  slots: [
    { id: "monday", dayOfWeek: 1, startMin: 900, endMin: 960 },
    { id: "tuesday", dayOfWeek: 2, startMin: 900, endMin: 960 },
  ],
};
let current = source();
const view = (managed = false, requestId = "request") => (
  <QueryClientProvider client={createTestQueryClient()}>
    <NextIntlClientProvider locale="en" messages={en}>
      <StudentSignupEditor
        managed={managed}
        requestId={requestId}
        onClose={vi.fn()}
      />
    </NextIntlClientProvider>
  </QueryClientProvider>
);
beforeEach(() => {
  vi.clearAllMocks();
  current = source();
  mocks.query.mockImplementation(() => ({
    data: current,
    isSuccess: true,
    refetch: mocks.refresh,
  }));
  mocks.options.mockReturnValue({ data: catalog, refetch: mocks.catalog });
  mocks.refresh.mockImplementation(async () => ({ data: current }));
  mocks.catalog.mockResolvedValue({ data: catalog });
  mocks.grades.mockResolvedValue({ data: { offeredGrades: [9, 10, 11, 12] } });
  mocks.list.mockResolvedValue(undefined);
  mocks.save.mockResolvedValue({ ok: true, version: 1 });
  mocks.headSave.mockResolvedValue({ ok: true, version: 1 });
  mocks.appeal.mockResolvedValue({ ok: true, appealId: "appeal" });
});
afterEach(cleanup);

it.each([
  { locale: "en", retained: false },
  { locale: "en", retained: true },
  { locale: "zh", retained: false },
  { locale: "zh", retained: true },
])(
  "labels the immutable original mailbox in $locale (retained source: $retained) while public signup keeps sign-in wording",
  ({ locale, retained }) => {
    const messages = locale === "zh" ? zh : en;
    const requestId = retained ? "retained-source" : "original-source";
    current = {
      ...source(),
      id: requestId,
      email: retained ? "earlier-verified@example.test" : "owner@example.test",
    };
    render(
      <QueryClientProvider client={createTestQueryClient()}>
        <NextIntlClientProvider locale={locale} messages={messages}>
          <StudentSignupEditor requestId={requestId} onClose={vi.fn()} />
          <SignupEmailField
            value="current-signin@example.test"
            onChange={vi.fn()}
          />
        </NextIntlClientProvider>
      </QueryClientProvider>,
    );
    const original = screen.getByRole<HTMLInputElement>("textbox", {
      name: `${messages.signupEditing.originalEmailLabel} ${messages.signupEditing.emailReadOnly}`,
      description: messages.signupEditing.emailFixed,
    });
    expect(original.value).toBe(current.email);
    expect(original.readOnly).toBe(true);
    expect(original.required).toBe(false);
    expect(
      within(original.closest("label")!).queryByText(
        messages.signupFields.required,
      ),
    ).toBeNull();
    const publicEmail = screen.getByRole<HTMLInputElement>("textbox", {
      name: `${messages.survey.emailLabel} ${messages.signupFields.required}`,
      description: messages.survey.emailHelp,
    });
    expect(publicEmail.value).toBe("current-signin@example.test");
    expect(publicEmail.readOnly).toBe(false);
    expect(publicEmail.required).toBe(true);
    expect(mocks.query).toHaveBeenCalledWith(
      { id: requestId },
      expect.any(Object),
    );
  },
);

it("retains an owned appeal reason across a stale review; reload adopts only its review version", async () => {
  current = {
    ...source(),
    isInvalid: true,
    canAppeal: true,
    invalidityVersion: 2,
  };
  const mounted = render(view());
  fireEvent.change(
    screen.getByLabelText(/Why should this request be accepted/),
    { target: { value: "This is a genuine request" } },
  );
  fireEvent.change(screen.getByLabelText("Request name"), {
    target: { value: "Unsaved signup draft" },
  });
  current = { ...current, invalidityVersion: 3 };
  mounted.rerender(view());
  expect(screen.getByDisplayValue("This is a genuine request")).toBeTruthy();
  fireEvent.submit(
    screen
      .getByRole("button", { name: en.signupAppeal.submit })
      .closest("form")!,
  );
  expect(mocks.appeal).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: en.signupAppeal.reload }));
  await waitFor(() => expect(mocks.refresh).toHaveBeenCalled());
  fireEvent.submit(
    screen
      .getByRole("button", { name: en.signupAppeal.submit })
      .closest("form")!,
  );
  await waitFor(() =>
    expect(mocks.appeal).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "request",
        expectedInvalidityVersion: 3,
        reason: "This is a genuine request",
      }),
    ),
  );
  expect(screen.getByDisplayValue("Unsaved signup draft")).toBeTruthy();
  expect(mocks.save).not.toHaveBeenCalled();
});
it("recovers only reads after an accepted owned appeal and keeps its reason out of URLs", async () => {
  current = {
    ...source(),
    isInvalid: true,
    canAppeal: true,
    invalidityVersion: 2,
  };
  mocks.refresh.mockResolvedValueOnce({ error: new Error("Offline") });
  render(view());
  fireEvent.change(
    screen.getByLabelText(/Why should this request be accepted/),
    { target: { value: "Please review" } },
  );
  const form = screen
    .getByRole("button", { name: en.signupAppeal.submit })
    .closest("form")!;
  fireEvent.submit(form);
  fireEvent.submit(form);
  await screen.findByText(en.signupAppeal.submitted);
  expect(mocks.appeal).toHaveBeenCalledOnce();
  current = {
    ...current,
    canAppeal: false,
    appeal: {
      id: "appeal",
      reason: "Please review",
      state: "PENDING",
      createdAt: new Date(),
    },
  };
  fireEvent.click(screen.getByRole("button", { name: en.signupAppeal.retry }));
  await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(2));
  expect(mocks.appeal).toHaveBeenCalledOnce();
  expect(window.location.search).not.toContain("Please");
});

it("retains the failed draft and version through a background change; only a successful explicit Reload adopts it", async () => {
  mocks.save.mockRejectedValue(new Error("Conflict"));
  const mounted = render(view());
  fireEvent.change(screen.getByLabelText("Request name"), {
    target: { value: "Retained" },
  });
  fireEvent.submit(
    screen
      .getByRole("button", { name: en.signupEditing.save })
      .closest("form")!,
  );
  await screen.findByText("Conflict");
  expect(mocks.save.mock.calls[0]?.[0]).toMatchObject({
    expectedVersion: 0,
    answers: { firstName: "Retained" },
  });
  current = {
    ...source(2),
    answers: { ...source(2).answers, firstName: "Server" },
  };
  mounted.rerender(view());
  expect(screen.getByDisplayValue("Retained")).toBeTruthy();
  expect(
    screen
      .getByRole("button", { name: en.signupEditing.save })
      .hasAttribute("disabled"),
  ).toBe(true);
  mocks.catalog.mockResolvedValueOnce({
    error: new Error("Offline"),
    data: catalog,
  });
  fireEvent.click(
    screen.getByRole("button", { name: en.signupEditing.reload }),
  );
  await screen.findByText(en.signupEditing.reloadFailed);
  expect(screen.getByDisplayValue("Retained")).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", { name: en.signupEditing.reload }),
  );
  await screen.findByDisplayValue("Server");
});
it("keeps an accepted save read-only after refresh fails; recovery reads and then permits another versioned edit", async () => {
  mocks.refresh.mockResolvedValueOnce({
    error: new Error("Offline"),
    data: source(1),
  });
  render(view());
  fireEvent.change(screen.getByLabelText("Request name"), {
    target: { value: "Saved" },
  });
  fireEvent.submit(
    screen
      .getByRole("button", { name: en.signupEditing.save })
      .closest("form")!,
  );
  await screen.findByText(en.signupEditing.savedRefresh);
  expect(
    screen
      .getByRole("button", { name: en.signupEditing.save })
      .hasAttribute("disabled"),
  ).toBe(true);
  current = {
    ...source(1),
    answers: { ...source(1).answers, firstName: "Saved" },
  };
  fireEvent.click(
    screen.getByRole("button", { name: en.signupEditing.retryRefresh }),
  );
  await screen.findByText(en.signupEditing.saved);
  expect(mocks.save).toHaveBeenCalledTimes(1);
  fireEvent.change(screen.getByLabelText("Request name"), {
    target: { value: "Second" },
  });
  current = {
    ...source(2),
    answers: { ...source(2).answers, firstName: "Second" },
  };
  mocks.save.mockResolvedValueOnce({ ok: true, version: 2 });
  fireEvent.submit(
    screen
      .getByRole("button", { name: en.signupEditing.save })
      .closest("form")!,
  );
  await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(2));
  expect(mocks.save.mock.calls[1]?.[0]).toMatchObject({ expectedVersion: 1 });
});
it("admits one same-tick save and keeps exact failed-write retries bound to the original key and answers", async () => {
  let reject!: (error: Error) => void;
  mocks.save.mockReturnValueOnce(
    new Promise((_resolve, fail) => {
      reject = fail;
    }),
  );
  render(view());
  const form = screen
    .getByRole("button", { name: en.signupEditing.save })
    .closest("form")!;
  fireEvent.submit(form);
  fireEvent.submit(form);
  expect(mocks.save).toHaveBeenCalledOnce();
  const first: unknown = mocks.save.mock.calls[0]?.[0];
  await act(async () => reject(new Error("Response lost")));
  mocks.save.mockRejectedValueOnce(new Error("Retry failed"));
  fireEvent.submit(form);
  await screen.findByText("Retry failed");
  expect(mocks.save.mock.calls[1]?.[0]).toEqual(first);
});
it("shows and locks inactive assigned subjects and preserves original email/signature evidence", () => {
  current = {
    ...source(),
    assignedSubjectIds: ["math"],
    persistedSubjects: [
      { id: "math", name: "Retired Mathematics", active: false },
      { id: "science", name: "Science", active: true },
    ],
  };
  mocks.options.mockReturnValue({
    data: { ...catalog, subjects: [{ id: "science", name: "Science" }] },
    refetch: mocks.catalog,
  });
  render(view());
  const first = screen.getByLabelText(/Subject — First Choice/);
  expect(first.hasAttribute("disabled")).toBe(true);
  expect(
    within(first).getByRole("option", { name: "Retired Mathematics" }),
  ).toBeTruthy();
  expect(
    screen.getByDisplayValue("owner@example.test").hasAttribute("readonly"),
  ).toBe(true);
  expect(screen.getByText("Original signature")).toBeTruthy();
  expect(screen.getByText("original-policy")).toBeTruthy();
});
it("does not resurrect retained private answers after denial is followed by a transport failure", async () => {
  const mounted = render(view());
  expect(screen.getByDisplayValue("Original")).toBeTruthy();
  mocks.query.mockReturnValue({
    data: current,
    error: { data: { code: "FORBIDDEN" } },
    refetch: mocks.refresh,
  });
  mounted.rerender(view());
  expect(screen.queryByDisplayValue("Original")).toBeNull();
  mocks.query.mockReturnValue({
    data: current,
    error: { data: { code: "INTERNAL_SERVER_ERROR" } },
    refetch: mocks.refresh,
  });
  mounted.rerender(view());
  expect(screen.getByText(en.signupEditing.denied)).toBeTruthy();
  expect(screen.queryByDisplayValue("Original")).toBeNull();
});
it("disables terminal/historical editing without replacing its source evidence", () => {
  current = { ...source(), editable: false, state: "RECALLED" };
  render(view());
  expect(screen.getByText(en.signupEditing.readOnly)).toBeTruthy();
  expect(
    screen
      .getByRole("button", { name: en.signupEditing.save })
      .hasAttribute("disabled"),
  ).toBe(true);
  expect(screen.getByText("Original signature")).toBeTruthy();
  expect(mocks.save).not.toHaveBeenCalled();
});
it("management changes pass through the explicit timed review and retain their captured version", async () => {
  current = { ...source(), assignedSubjectIds: ["math"] };
  const mounted = render(view(true));
  expect(screen.getByRole("dialog").getAttribute("data-tone")).toBe("warning");
  expect(screen.getByText(en.signupEditing.managedNotice)).toBeTruthy();
  expect(
    screen.getByLabelText(/Subject — First Choice/).hasAttribute("disabled"),
  ).toBe(false);
  expect(
    screen
      .getByRole("button", { name: en.signupEditing.headEdit })
      .hasAttribute("disabled"),
  ).toBe(true);
  fireEvent.change(
    screen.getByLabelText(new RegExp(en.signupEditing.managedReasonLabel)),
    { target: { value: "Student could not access self-service editor" } },
  );
  fireEvent.submit(
    screen
      .getByRole("button", { name: en.signupEditing.headEdit })
      .closest("form")!,
  );
  expect(mocks.headSave).not.toHaveBeenCalled();
  current = source(4);
  mounted.rerender(view(true));
  fireEvent.click(
    screen.getByRole("button", { name: "Confirm management review" }),
  );
  // A fresh background version requires Reload; the reviewed draft never adopts it.
  expect(mocks.headSave).not.toHaveBeenCalled();
});
it("shows an accepted management proposal without replaying it or pretending the live answers changed", async () => {
  mocks.headSave.mockRejectedValueOnce(
    Object.assign(new Error("Approval required"), {
      data: { approvalId: "proposal-1" },
    }),
  );
  render(view(true));
  fireEvent.change(
    screen.getByLabelText(new RegExp(en.signupEditing.managedReasonLabel)),
    { target: { value: "Student requested staff override" } },
  );
  fireEvent.submit(
    screen
      .getByRole("button", { name: en.signupEditing.headEdit })
      .closest("form")!,
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Confirm management review" }),
  );
  const link = await screen.findByRole("link", {
    name: en.signupEditing.queued,
  });
  expect(link.getAttribute("href")).toBe("/admin/approvals?request=proposal-1");
  expect(mocks.headSave.mock.calls[0]?.[0]).toMatchObject({
    expectedVersion: 0,
    signedTicket: "signed-ticket",
    releaseChangedAssignments: true,
    reason: "Student requested staff override",
  });
  expect(mocks.save).not.toHaveBeenCalled();
  expect(
    screen
      .getByRole("button", { name: en.signupEditing.headEdit })
      .hasAttribute("disabled"),
  ).toBe(true);
});

it("starts a distinct draft when the request or management mode changes", () => {
  const mounted = render(view());
  fireEvent.change(screen.getByLabelText("Request name"), {
    target: { value: "Unsaved first request" },
  });
  current = {
    ...source(),
    id: "second-request",
    answers: { ...source().answers, firstName: "Second request" },
  };
  mounted.rerender(view(false, "second-request"));
  expect(screen.queryByDisplayValue("Unsaved first request")).toBeNull();
  expect(screen.getByDisplayValue("Second request")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Request name"), {
    target: { value: "Unsaved self-service draft" },
  });
  mounted.rerender(view(true, "second-request"));
  expect(screen.queryByDisplayValue("Unsaved self-service draft")).toBeNull();
  expect(screen.getByDisplayValue("Second request")).toBeTruthy();
  expect(mocks.save).not.toHaveBeenCalled();
  expect(mocks.headSave).not.toHaveBeenCalled();
});

it("locks a dropped subject during cooldown, then unlocks it for self-edits with a priority-reset warning after cooldown", () => {
  const futureDate = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);
  current = {
    ...source(),
    droppedSubjectIds: ["math"],
    droppedLockedSubjectIds: ["math"],
    droppedSubjects: [
      {
        reviewId: "drop-1",
        subjectId: "math",
        reopenEligibleAt: futureDate,
        canEditOrReopen: false,
      },
    ],
  };
  const mounted = render(view());
  expect(
    screen.getByLabelText(/Subject — First Choice/).hasAttribute("disabled"),
  ).toBe(true);
  expect(screen.getByText(/This subject was dropped and is locked until/i)).toBeTruthy();

  // After the 2-week cooldown ends, the dropped choice unlocks and warns on change
  mounted.unmount();
  current = {
    ...source(),
    droppedSubjectIds: ["math"],
    droppedLockedSubjectIds: [],
    droppedSubjects: [
      {
        reviewId: "drop-1",
        subjectId: "math",
        reopenEligibleAt: new Date(Date.now() - 60_000),
        canEditOrReopen: true,
      },
    ],
  };
  render(view());
  const first = screen.getByLabelText(/Subject — First Choice/);
  expect(first.hasAttribute("disabled")).toBe(false);
  expect(screen.getByText(en.signupEditing.droppedEditable)).toBeTruthy();

  fireEvent.change(first, { target: { value: "science" } });
  expect(
    screen.getByText(en.signupEditing.droppedEditPriorityWarning),
  ).toBeTruthy();
});

it("requires at least 2 availability slots when 2 active subjects are selected, and only 1 when the second subject is cleared or dropped", () => {
  current = {
    ...source(),
    answers: {
      ...source().answers,
      firstChoiceId: "math",
      secondChoiceId: "science",
      slotIds: ["monday"],
    },
  };
  const mounted = render(view());
  const saveButton = screen.getByRole<HTMLButtonElement>("button", {
    name: en.signupEditing.save,
  });
  expect(saveButton.disabled).toBe(true);
  expect(
    screen.getByText("Select at least 2 time slots for 2 requested subjects."),
  ).toBeTruthy();

  // Selecting a second active slot unlocks Save
  fireEvent.click(screen.getByRole("checkbox", { name: /Tue/ }));
  expect(saveButton.disabled).toBe(false);

  // Unchecking the second slot re-blocks Save; clearing the second subject unlocks Save with 1 slot
  fireEvent.click(screen.getByRole("checkbox", { name: /Tue/ }));
  expect(saveButton.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText(/Second Subject/i), {
    target: { value: "" },
  });
  expect(saveButton.disabled).toBe(false);

  // Keeping 1 active subject + 1 dropped subject allows saving with 1 slot
  mounted.unmount();
  current = {
    ...source(),
    answers: {
      ...source().answers,
      firstChoiceId: "math",
      secondChoiceId: "science",
      slotIds: ["monday"],
    },
    droppedSubjectIds: ["science"],
    droppedLockedSubjectIds: ["science"],
    droppedSubjects: [
      {
        reviewId: "drop-sci",
        subjectId: "science",
        reopenEligibleAt: new Date(Date.now() + 86_400_000),
        canEditOrReopen: false,
      },
    ],
  };
  render(view());
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: en.signupEditing.save,
    }).disabled,
  ).toBe(false);
});

it("ignores an unassigned historical secondChoiceId when secondSubject is hidden and does not flash availability error while options are loading", () => {
  current = {
    ...source(),
    answers: {
      ...source().answers,
      firstChoiceId: "math",
      secondChoiceId: "science",
      slotIds: ["monday"],
    },
  };
  // While signupOptions is still loading, availability error must not flash
  mocks.options.mockReturnValue({
    data: undefined,
    isFetching: true,
    error: null,
    refetch: mocks.catalog,
  });
  const loadingView = render(view());
  expect(
    screen.queryByText("Select at least 2 time slots for 2 requested subjects."),
  ).toBeNull();
  expect(screen.queryByText(en.formValidation.selectAtLeastOneSlot)).toBeNull();
  loadingView.unmount();

  // When secondSubject is hidden and secondChoiceId is unassigned/not dropped, 1 slot suffices
  mocks.options.mockReturnValue({
    data: {
      ...catalog,
      fields: signupSettings({
        tutee: {
          secondSubject: "hidden",
          availability: "required",
        },
      }).tutee,
    },
    isFetching: false,
    error: null,
    refetch: mocks.catalog,
  });
  render(view());
  expect(
    screen.queryByText("Select at least 2 time slots for 2 requested subjects."),
  ).toBeNull();
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: en.signupEditing.save,
    }).disabled,
  ).toBe(false);
});
