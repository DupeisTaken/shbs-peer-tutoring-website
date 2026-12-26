/** @vitest-environment jsdom */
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
import {
  type QueryClient,
  QueryClientProvider,
  QueryObserver,
  type QueryFilters,
  type InvalidateOptions,
} from "@tanstack/react-query";
import { NextIntlClientProvider } from "next-intl";
import { useState, type ComponentProps } from "react";
import en from "../../../messages/en.json";
import { TuteeEditor } from "./tutee-editor";
import type { RouterOutputs } from "~/trpc/react";
import { createTestQueryClient } from "~/test/query-client";

const mock = vi.hoisted(() => ({
  save: vi.fn(),
  invite: vi.fn(),
  cancel: vi.fn(),
  link: vi.fn(),
  preview: vi.fn(),
  combine: vi.fn(),
  finalize: vi.fn(),
  combineCandidates: vi.fn(),
  combinePreview: vi.fn(),
  combineReview: vi.fn(),
  combineReceipt: vi.fn(),
  invalidate: vi.fn(),
  refreshTutees: vi.fn(),
  fetchTutees: vi.fn(),
  refreshTuteeStats: vi.fn(),
  refreshTutors: vi.fn(),
  academicSave: vi.fn(),
  selfAcademicSave: vi.fn(),
  academicRefetch: vi.fn(),
  routerRefresh: vi.fn(),
  academicVersion: 7,
  historyStatus: null as RouterOutputs["tuteeHistory"]["invitationStatus"],
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: mock.routerRefresh }),
}));
vi.mock("~/trpc/react", async () => {
  const { useMutation, useQuery } = await import("@tanstack/react-query");
  const mutation = (fn: (input: unknown) => unknown) => ({
    // Real mutation state stays pending through asynchronous success callbacks.
    useMutation: (options: {
      onSuccess?: () => void | Promise<void>;
      onError?: (error: Error) => void;
    }) =>
      useMutation({
        mutationFn: async (input: unknown) => fn(input),
        retry: false,
        ...options,
      }),
  });
  const invalidation = { invalidate: mock.invalidate };
  return {
    api: {
      useUtils: () => ({
        admin: {
          tutees: { invalidate: mock.refreshTutees, fetch: mock.fetchTutees },
          tuteeStats: { invalidate: mock.refreshTuteeStats },
          pairings: invalidation,
          accounts: invalidation,
          tutors: { invalidate: mock.refreshTutors },
          accountAcademics: invalidation,
          accountDetails: invalidation,
        },
        account: { me: invalidation, academicHistory: invalidation },
        tutor: { me: invalidation, myProfile: invalidation },
        tutorDetails: invalidation,
        student: invalidation,
        tuteeHistory: { ...invalidation, preview: { fetch: mock.preview } },
        historicalAcademics: invalidation,
        personCombine: {
          candidates: invalidation,
          preview: { fetch: mock.combinePreview },
          review: { fetch: mock.combineReview },
          receipt: { fetch: mock.combineReceipt },
        },
      }),
      program: {
        ...(
          await import("~/test/name-field-policy-fixtures")
        ).nameFieldPolicyQueries(),
        profilePolicy: {
          useQuery: () => ({
            data: {
              offeredGrades: [9, 10],
              requireLatinNames: true,
              currentSchoolYear: "26-27",
            },
            refetch: mock.academicRefetch,
          }),
        },
      },
      admin: {
        updateTutee: mutation(mock.save),
        subjects: { useQuery: () => ({ data: [] }) },
        timeSlots: { useQuery: () => ({ data: [] }) },
        accountAcademics: {
          useQuery: () => ({
            data: {
              academic: {
                status: "REPORTED",
                gradeLevel: 9,
                schoolYear: "26-27",
                needsConfirmation: false,
              },
              profileVersion: mock.academicVersion,
              history: [],
            },
            refetch: mock.academicRefetch,
          }),
        },
        updateAccountAcademics: mutation(mock.academicSave),
      },
      account: {
        me: { useQuery: () => ({}) },
        academicHistory: { useQuery: () => ({ data: [] }) },
        updateAcademics: mutation(mock.selfAcademicSave),
      },
      personCombine: {
        candidates: {
          // Keep React Query's enabled contract real: a closed grouping section
          // registers its observer without fetching or performing any write.
          useQuery: (input: unknown, options: { enabled: boolean }) =>
            useQuery({
              queryKey: ["personCombine.candidates", input],
              queryFn: async () =>
                (await mock.combineCandidates(input)) as typeof combineCandidate[],
              ...options,
            }),
        },
        combine: mutation(mock.combine),
        // Registration is unconditional even while this editor uses combine mode.
        finalize: mutation(mock.finalize),
      },
      tuteeHistory: {
        invite: mutation(mock.invite),
        cancelInvitation: mutation(mock.cancel),
        link: mutation(mock.link),
        invitationStatus: {
          useQuery: () => ({
            data: mock.historyStatus,
            refetch: async () => {
              await mock.invalidate();
              return { data: mock.historyStatus };
            },
          }),
        },
        candidates: {
          useQuery: () => ({
            data: [
              {
                id: "linked",
                name: "Current Account",
                email: "linked@example.test",
              },
            ],
          }),
        },
      },
    },
  };
});

function deferred() {
  let resolve!: (value?: unknown) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<unknown>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const row = {
  id: "archive",
  englishName: "Alex Lin",
  firstName: "Alex",
  lastName: "Lin",
  legacyName: "Alex Lin",
  gradeLevel: "9",
  status: "INACTIVE",
  historical: true,
  updatedAt: new Date("2024-10-01"),
  user: null,
  owner: null,
  availabilities: [],
  notes: "Original note",
} as unknown as ComponentProps<typeof TuteeEditor>["row"];
let renderedRow = row;
const preview = {
  fingerprint: "b".repeat(64),
  record: { name: "Alex Lin", sessions: 3 },
  account: { id: "linked", name: "Current Account" },
  conflict: true,
  currentConflict: false,
};
const combineCandidate = {
  ref: { kind: "USER", id: "owner" },
  name: "Verified Alumnus",
  email: "alumni@example.test",
  status: "STUDENT",
  hasLogin: true,
};
const combinePreview = {
  fingerprint: "d".repeat(64),
  sources: [
    { ref: { kind: "TUTEE", id: row.id }, name: row.englishName },
    combineCandidate,
  ],
  accounts: [{ id: "owner", name: "Verified Alumnus", email: "alumni@example.test", ready: true }],
  retainedUserId: "owner",
  requiresHead: false,
  alreadyTogether: false,
  conflicts: [],
  warnings: [],
  canRetireLogins: false,
  retireDuplicateLogins: false,
  outcome: "GROUPED",
  counts: { users: 1, tutors: 0, tutees: 1 },
};
let client: QueryClient;
beforeEach(() => {
  vi.resetAllMocks();
  renderedRow = row;
  mock.academicVersion = 7;
  for (const mutation of [
    mock.save,
    mock.invite,
    mock.cancel,
    mock.link,
    mock.invalidate,
    mock.academicSave,
    mock.selfAcademicSave,
    mock.academicRefetch,
  ])
    mutation.mockResolvedValue({});
  mock.historyStatus = {
    serverNow: new Date("2026-10-01T00:00:00Z"),
    invitation: {
      email: "alumni@example.test",
      expiresAt: new Date("2026-10-09"),
    },
    attempt: null,
    revision: "a".repeat(64),
  };
  mock.invite.mockImplementation(async (input: { email: string }) => {
    const receipt = {
      attemptId: "published-attempt",
      status: "PUBLISHED" as const,
      expiresAt: new Date("2026-10-26"),
    };
    mock.historyStatus = {
      serverNow: new Date("2026-10-01T00:00:00Z"),
      invitation: { email: input.email, expiresAt: receipt.expiresAt },
      attempt: { ...receipt, email: input.email },
      revision: "published-revision",
    };
    return receipt;
  });
  mock.cancel.mockResolvedValue({ cancelled: true });
  mock.preview.mockResolvedValue(preview);
  mock.combineCandidates.mockResolvedValue([combineCandidate]);
  mock.combinePreview.mockResolvedValue(combinePreview);
  mock.combineReceipt.mockResolvedValue(null);
  mock.combine.mockResolvedValue({
    ok: true,
    personId: "combined-person",
    receiptId: "combined-receipt",
    outcome: "GROUPED",
    retiredUserIds: [],
  });
  // Successful synchronization must read the committed row. Missing fetch used
  // to disguise every successful save as a refresh failure in this fixture.
  mock.fetchTutees.mockImplementation(async () => {
    const saved = mock.save.mock.lastCall?.[0] as Partial<typeof row> | undefined;
    return [{ ...renderedRow, ...saved, updatedAt: new Date("2026-10-24") }];
  });
  for (const refresh of [
    mock.refreshTutees,
    mock.refreshTuteeStats,
    mock.refreshTutors,
  ])
    refresh.mockImplementation(() => mock.invalidate() as Promise<void>);
  client = createTestQueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
  });
});
afterEach(() => {
  cleanup();
  client.clear();
});

function renderEditor(editorRow = row, unmountOnClose = false, isHead = false) {
  renderedRow = editorRow;
  const close = vi.fn();
  function Host() {
    const [open, setOpen] = useState(true);
    return open ? (
      <TuteeEditor
        row={editorRow}
        onClose={() => {
          close();
          if (unmountOnClose) setOpen(false);
        }}
        historyPermissions={{ canLink: true, canCorrectOwnership: isHead }}
      />
    ) : null;
  }
  render(
    <QueryClientProvider client={client}>
      <NextIntlClientProvider
        locale="en"
        messages={en}
        timeZone="Asia/Shanghai"
      >
        <Host />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
  return close;
}
function mount() {
  const close = renderEditor();
  fireEvent.click(
    screen.getByText(en.tuteeHistory.invitation, { selector: "summary" }),
  );
  const notes = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: en.profileCorrection.notes,
  });
  const evidence = screen.getByLabelText<HTMLTextAreaElement>(
    en.tuteeHistory.evidence,
  );
  const email = screen.getByLabelText<HTMLInputElement>(en.tuteeHistory.email);
  const save = screen.getByRole<HTMLButtonElement>("button", {
    name: en.profileCorrection.save,
  });
  const invite = screen.getByRole<HTMLButtonElement>("button", {
    name: en.tuteeHistory.sendInvitation,
  });
  fireEvent.change(notes, { target: { value: "Unsaved personal draft" } });
  fireEvent.change(evidence, {
    target: { value: "Exact archived identity evidence reviewed" },
  });
  fireEvent.change(email, { target: { value: "alumni@example.test" } });
  return {
    close,
    notes,
    evidence,
    email,
    save,
    invite,
    profileForm: save.closest("form")!,
    inviteForm: invite.closest("form")!,
  };
}
async function selectOwner() {
  fireEvent.change(
    screen.getByRole("combobox", { name: en.tuteeHistory.chooseAccount }),
    { target: { value: "linked" } },
  );
  fireEvent.click(
    screen.getByRole("button", { name: en.tuteeHistory.preview }),
  );
  const confirmation = await screen.findByRole("checkbox", {
    name: en.tuteeHistory.confirmIdentity,
  });
  expect(mock.preview).toHaveBeenLastCalledWith(
    { tuteeId: "archive", userId: "linked" },
    { staleTime: 0 },
  );
  fireEvent.click(confirmation);
  expect(
    screen
      .getByRole("button", { name: en.tuteeHistory.link })
      .matches(":disabled"),
  ).toBe(true);
  fireEvent.change(screen.getByLabelText(en.tuteeHistory.password), {
    target: { value: "SyntheticHeadConfirmation" },
  });
  expect(
    screen
      .getByRole("button", { name: en.tuteeHistory.link })
      .matches(":disabled"),
  ).toBe(false);
}
async function selectCombinedOwner() {
  fireEvent.click(screen.getByRole("button", { name: en.combineRecords.open }));
  fireEvent.click(await screen.findByRole("checkbox", { name: /Verified Alumnus.*owner/ }));
  fireEvent.click(screen.getByRole("button", { name: en.combineRecords.preview }));
  await screen.findByRole("heading", { name: en.combineRecords.result });
  fireEvent.change(screen.getByRole("textbox", { name: en.combineRecords.evidence }), {
    target: { value: "Verified the same participant across original records" },
  });
  fireEvent.click(screen.getByRole("checkbox", { name: en.combineRecords.acknowledge }));
}
async function flushMutationJobs() {
  // A direct submit can enqueue its mutation after the handler returns. Give an
  // accidentally admitted request a turn to run before asserting it was blocked.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function dialogCloseButton() {
  // Grouping has its own Close action. Keep pending/dismissal assertions on the
  // dialog's declared initial-focus control, even while that section is open.
  const button = screen.getByRole("dialog").querySelector<HTMLButtonElement>(
    "button[data-dialog-autofocus]",
  );
  expect(button?.textContent).toBe(en.accountProfile.close);
  return button!;
}

it("keeps the real closed grouping observer idle and opens it without a write", async () => {
  renderEditor();
  expect(client.getQueryState(["personCombine.candidates", { search: "" }])).toBeTruthy();
  await flushMutationJobs();
  expect(mock.combineCandidates).not.toHaveBeenCalled();
  expect(mock.combine).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: en.combineRecords.open }));
  await screen.findByRole("checkbox", { name: /Verified Alumnus.*owner/ });
  expect(mock.combineCandidates).toHaveBeenCalledOnce();
  expect(mock.combineCandidates).toHaveBeenCalledWith({ search: "" });
  fireEvent.click(
    within(screen.getByRole("region", { name: en.combineRecords.title })).getByRole(
      "button",
      { name: en.combineRecords.close },
    ),
  );
  expect(mock.combine).not.toHaveBeenCalled();
  expect(mock.combinePreview).not.toHaveBeenCalled();
  expect(mock.combineReceipt).not.toHaveBeenCalled();
  expect(mock.invite).not.toHaveBeenCalled();
  expect(mock.link).not.toHaveBeenCalled();
});

it("keeps grouping available to Admin while reserving existing-owner correction for Head", () => {
  renderEditor({
    ...row,
    owner: { id: "retained-owner", email: "retained@example.test" },
  } as typeof row);
  expect(screen.getByRole("button", { name: en.combineRecords.open })).toBeTruthy();
  expect(screen.queryByText(en.combineRecords.correctOwner, { selector: "summary" })).toBeNull();
  expect(screen.queryByRole("button", { name: en.tuteeHistory.link })).toBeNull();
  expect(screen.queryByText(en.tuteeHistory.invitation, { selector: "summary" })).toBeNull();
  expect(mock.link).not.toHaveBeenCalled();
  expect(mock.invite).not.toHaveBeenCalled();
});

it.each(["invite", "cancel", "combine"] as const)(
  "blocks profile submission during %s and recovers both drafts after failure",
  async (operation) => {
    const ui = mount();
    if (operation === "combine") await selectCombinedOwner();
    const work = deferred();
    mock[operation].mockReturnValueOnce(work.promise);
    const names = {
      invite: en.tuteeHistory.sendInvitation,
      cancel: en.tuteeHistory.cancelInvitation,
      combine: en.combineRecords.confirm,
    };
    fireEvent.click(screen.getByRole("button", { name: names[operation] }));
    await waitFor(() => expect(ui.save.disabled).toBe(true));
    expect(ui.notes.matches(":disabled")).toBe(true);
    expect(ui.evidence.matches(":disabled")).toBe(true);
    // Dispatch directly as well as checking disabled UI, covering the handler guard.
    fireEvent.submit(ui.profileForm);
    fireEvent(
      screen.getByRole("dialog"),
      new Event("cancel", { cancelable: true }),
    );
    await flushMutationJobs();
    expect(mock.save).not.toHaveBeenCalled();
    expect(ui.close).not.toHaveBeenCalled();
    await act(async () => {
      work.reject(
        operation === "combine"
          ? Object.assign(new Error(en.tuteeHistory.HISTORY_STALE), {
              data: { code: "CONFLICT" },
            })
          : new Error("HISTORY_STALE"),
      );
    });
    await waitFor(() => expect(ui.save.disabled).toBe(false));
    expect(dialogCloseButton().disabled).toBe(false);
    expect(screen.getByRole("alert").textContent).toContain(
      en.tuteeHistory.HISTORY_STALE,
    );
    expect(ui.notes.value).toBe("Unsaved personal draft");
    expect(ui.evidence.value).toBe("Exact archived identity evidence reviewed");
    expect(ui.email.value).toBe("alumni@example.test");
    if (operation === "invite" || operation === "cancel") {
      expect(ui.invite.disabled).toBe(true);
      const callsBeforeRead = mock[operation].mock.calls.length;
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", {
            name: en.tuteeHistory.refreshInvitation,
          }),
        );
      });
      expect(mock[operation]).toHaveBeenCalledTimes(callsBeforeRead);
    }
    expect(ui.invite.disabled).toBe(false);
    fireEvent.submit(ui.profileForm);
    await closeSavedEditor(ui.close);
    expect(mock.save).toHaveBeenCalledWith(
      expect.objectContaining({ notes: "Unsaved personal draft" }),
    );
  },
);

it("keeps an ownership-correction preview dismissible while freezing its local draft and excluding all history writes", async () => {
  const ui = mountLinked();
  fireEvent.change(
    screen.getByRole("combobox", { name: en.tuteeHistory.chooseAccount }),
    { target: { value: "linked" } },
  );
  const work = deferred();
  mock.preview.mockReturnValueOnce(work.promise);
  fireEvent.click(
    screen.getByRole("button", { name: en.tuteeHistory.preview }),
  );
  await waitFor(() => expect(mock.preview).toHaveBeenCalledOnce());
  expect(screen.getByRole("dialog").getAttribute("aria-busy")).toBe("false");
  expect(ui.profileSave.disabled).toBe(false);
  expect(ui.notes.matches(":disabled")).toBe(false);
  expect(ui.evidence.matches(":disabled")).toBe(true);
  expect(screen.getByRole("combobox", { name: en.tuteeHistory.chooseAccount }).matches(":disabled")).toBe(true);
  // Already-owned records expose correction only; invitation writes are absent.
  expect(screen.queryByRole("button", { name: en.tuteeHistory.sendInvitation })).toBeNull();
  expect(screen.queryByRole("button", { name: en.tuteeHistory.cancelInvitation })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: en.tuteeHistory.preview }));
  expect(mock.invite).not.toHaveBeenCalled();
  expect(mock.cancel).not.toHaveBeenCalled();
  expect(mock.link).not.toHaveBeenCalled();
  fireEvent(
    screen.getByRole("dialog"),
    new Event("cancel", { cancelable: true }),
  );
  expect(ui.close).toHaveBeenCalledOnce();
  await act(async () => {
    work.reject(new Error("HISTORY_STALE"));
  });
  expectLinkedDrafts(ui);
  expect(ui.evidence.matches(":disabled")).toBe(false);
  expect(screen.getByRole("alert").textContent).toContain(
    en.tuteeHistory.HISTORY_STALE,
  );
});

it("ignores a late identity preview after deliberate dismissal without starting any write", async () => {
  const { close } = mountLinked(true);
  fireEvent.change(
    screen.getByRole("combobox", { name: en.tuteeHistory.chooseAccount }),
    {
      target: { value: "linked" },
    },
  );
  const work = deferred();
  mock.preview.mockReturnValueOnce(work.promise);
  fireEvent.click(
    screen.getByRole("button", { name: en.tuteeHistory.preview }),
  );
  await waitFor(() => expect(mock.preview).toHaveBeenCalledOnce());
  fireEvent.click(dialogCloseButton());
  expect(close).toHaveBeenCalledOnce();
  expect(screen.queryByRole("dialog")).toBeNull();
  await act(async () => {
    work.resolve(preview);
  });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(mock.save).not.toHaveBeenCalled();
  expect(mock.invite).not.toHaveBeenCalled();
  expect(mock.cancel).not.toHaveBeenCalled();
  expect(mock.link).not.toHaveBeenCalled();
  expect(mock.combine).not.toHaveBeenCalled();
});

it("blocks every history write during profile save, then allows a failed save to be retried without latching", async () => {
  const ui = mount();
  await selectCombinedOwner();
  const work = deferred();
  mock.save.mockReturnValueOnce(work.promise);
  fireEvent.submit(ui.profileForm);
  await waitFor(() => expect(ui.invite.disabled).toBe(true));
  for (const name of [
    en.tuteeHistory.cancelInvitation,
    en.combineRecords.confirm,
    en.combineRecords.preview,
  ])
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name }).matches(":disabled"),
    ).toBe(true);
  expect(ui.evidence.matches(":disabled")).toBe(true);
  expect(ui.email.matches(":disabled")).toBe(true);
  fireEvent.submit(ui.inviteForm);
  fireEvent.submit(ui.profileForm);
  await flushMutationJobs();
  expect(mock.invite).not.toHaveBeenCalled();
  expect(mock.combine).not.toHaveBeenCalled();
  expect(mock.save).toHaveBeenCalledTimes(1);
  expect(ui.close).not.toHaveBeenCalled();
  await act(async () => {
    work.reject(new Error("PROFILE_STALE"));
  });
  await waitFor(() => expect(ui.invite.disabled).toBe(false));
  expect(dialogCloseButton().disabled).toBe(false);
  expect(screen.getByRole("alert")).toBeTruthy();
  expect(ui.notes.value).toBe("Unsaved personal draft");
  expect(ui.evidence.value).toBe("Exact archived identity evidence reviewed");
  expect(ui.email.value).toBe("alumni@example.test");
  expect(
    screen.getByRole<HTMLInputElement>("checkbox", {
      name: en.combineRecords.acknowledge,
    }).checked,
  ).toBe(true);
  fireEvent.submit(ui.inviteForm);
  await screen.findByText(en.tuteeHistory.invitation_PUBLISHED);
  await waitFor(() => expect(ui.save.disabled).toBe(false));
  expect(ui.close).not.toHaveBeenCalled();
  fireEvent.submit(ui.profileForm);
  await closeSavedEditor(ui.close);
});

it("keeps history unavailable through successful profile invalidation before deliberate Close", async () => {
  const ui = mount();
  const refresh = deferred();
  mock.invalidate.mockReturnValue(refresh.promise);
  fireEvent.submit(ui.profileForm);
  await waitFor(() => expect(mock.invalidate).toHaveBeenCalled());
  expect(ui.invite.disabled).toBe(true);
  fireEvent.submit(ui.inviteForm);
  await flushMutationJobs();
  expect(mock.invite).not.toHaveBeenCalled();
  expect(ui.close).not.toHaveBeenCalled();
  await act(async () => {
    refresh.resolve();
  });
  await closeSavedEditor(ui.close);
});

it.each(["invite", "cancel", "combine"] as const)(
  "keeps the profile unavailable through successful %s refresh without latching",
  async (operation) => {
    const ui = mount();
    if (operation === "combine") await selectCombinedOwner();
    const refresh = deferred();
    mock.invalidate.mockReturnValue(refresh.promise);
    const names = {
      invite: en.tuteeHistory.sendInvitation,
      cancel: en.tuteeHistory.cancelInvitation,
      combine: en.combineRecords.confirm,
    };
    fireEvent.click(screen.getByRole("button", { name: names[operation] }));
    await waitFor(() => expect(mock.invalidate).toHaveBeenCalled());
    expect(ui.save.disabled).toBe(true);
    expect(ui.notes.matches(":disabled")).toBe(true);
    fireEvent.submit(ui.profileForm);
    await flushMutationJobs();
    expect(mock.save).not.toHaveBeenCalled();
    expect(ui.close).not.toHaveBeenCalled();
    await act(async () => {
      refresh.resolve();
    });
    await waitFor(() => expect(ui.save.disabled).toBe(false));
    expect(ui.notes.value).toBe("Unsaved personal draft");
    fireEvent.submit(ui.profileForm);
    await closeSavedEditor(ui.close);
  },
);

function mountLinked(unmountOnClose = false) {
  const close = renderEditor(
    {
      ...row,
      user: { id: "linked", email: "linked@example.test" },
      // Correct a retained owner to the current login. A different current
      // login must go through Combine Records, not the Head correction action.
      owner: { id: "previous-owner", email: "past@example.test" },
    } as typeof row,
    unmountOnClose,
    true,
  );
  fireEvent.click(screen.getByRole("button", { name: en.academics.edit }));
  const summary = screen.getByText(en.combineRecords.correctOwner, {
    selector: "summary",
  });
  const correction = summary.closest("details")!;
  fireEvent.click(summary);
  // jsdom does not reliably deliver the native toggle after summary activation;
  // dispatch it explicitly so the real retained disclosure mounts its child.
  correction.open = true;
  fireEvent(correction, new Event("toggle"));
  const notes = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: en.profileCorrection.notes,
  });
  const evidence = screen.getByLabelText<HTMLTextAreaElement>(
    en.tuteeHistory.evidence,
  );
  const reason = screen.getByLabelText<HTMLTextAreaElement>(
    new RegExp(`^${en.academics.reason}`),
  );
  const grade = screen.getByRole<HTMLSelectElement>("combobox", {
    name: en.academics.grade,
  });
  const academicSave = screen.getByRole<HTMLButtonElement>("button", {
    name: en.academics.confirm,
  });
  fireEvent.change(notes, { target: { value: "Linked profile draft" } });
  fireEvent.change(evidence, {
    target: { value: "Verified retained enrollment identity" },
  });
  fireEvent.change(reason, { target: { value: "Independent academic draft" } });
  fireEvent.change(grade, { target: { value: "10" } });
  return {
    close,
    // Profile refresh remounts only its own fields. Read the current controls,
    // while retaining the original sibling nodes to catch discarded drafts.
    get notes() {
      return screen.getByRole<HTMLTextAreaElement>("textbox", {
        name: en.profileCorrection.notes,
      });
    },
    evidence,
    reason,
    grade,
    get profileSave() {
      return screen.getByRole<HTMLButtonElement>("button", {
        name: en.profileCorrection.save,
      });
    },
    academicSave,
    get profileForm() {
      return screen.getByRole("button", { name: en.profileCorrection.save }).closest("form")!;
    },
    academicForm: academicSave.closest("form")!,
  };
}
function expectLinkedDrafts(ui: ReturnType<typeof mountLinked>) {
  expect(ui.notes.value).toBe("Linked profile draft");
  expect(ui.evidence.value).toBe("Verified retained enrollment identity");
  expect(ui.reason.value).toBe("Independent academic draft");
  expect(ui.grade.value).toBe("10");
}
function expectDismissalBlocked(close: ReturnType<typeof vi.fn>) {
  const dialog = screen.getByRole("dialog");
  expect(dialogCloseButton().disabled).toBe(true);
  for (let attempt = 0; attempt < 3; attempt++)
    expect(fireEvent.keyDown(dialog, { key: "Escape" })).toBe(false);
  fireEvent(dialog, new Event("cancel", { cancelable: true }));
  expect(close).not.toHaveBeenCalled();
}

async function closeSavedEditor(close: ReturnType<typeof vi.fn>) {
  await screen.findByText(en.accountProfile.sectionSaved);
  const button = dialogCloseButton();
  await waitFor(() => expect(button.disabled).toBe(false));
  expect(screen.getByRole("dialog").getAttribute("aria-busy")).toBe("false");
  expect(close).not.toHaveBeenCalled();
  fireEvent.click(button);
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
}

it("registers a linked academic save, blocks profile/history handlers and preserves independent versions on failure", async () => {
  const ui = mountLinked();
  await selectOwner();
  const work = deferred();
  mock.academicSave.mockReturnValueOnce(work.promise);
  fireEvent.submit(ui.academicForm);
  await waitFor(() => expect(ui.profileSave.disabled).toBe(true));
  expect(ui.notes.matches(":disabled")).toBe(true);
  expect(ui.evidence.matches(":disabled")).toBe(true);
  expectDismissalBlocked(ui.close);
  fireEvent.submit(ui.profileForm);
  fireEvent.submit(ui.academicForm);
  fireEvent.click(screen.getByRole("button", { name: en.tuteeHistory.link }));
  fireEvent.click(screen.getByRole("button", { name: en.academics.cancel }));
  await flushMutationJobs();
  expect(mock.save).not.toHaveBeenCalled();
  expect(mock.link).not.toHaveBeenCalled();
  expect(mock.academicSave).toHaveBeenCalledTimes(1);
  // A background account version change must not silently rebase this open draft.
  mock.academicVersion = 8;
  await act(async () => {
    work.reject(new Error("PROFILE_STALE"));
  });
  await waitFor(() => expect(ui.profileSave.disabled).toBe(false));
  expectLinkedDrafts(ui);
  fireEvent.submit(ui.academicForm);
  await screen.findByText(en.academics.saved);
  expect(mock.academicSave).toHaveBeenLastCalledWith(
    expect.objectContaining({
      userId: "linked",
      expectedProfileVersion: 7,
      expectedSchoolYear: "26-27",
      schoolYear: "26-27",
      gradeLevel: 10,
      reason: "Independent academic draft",
    }),
  );
  expect(mock.selfAcademicSave).not.toHaveBeenCalled();
  await waitFor(() => expect(ui.profileSave.disabled).toBe(false));
  expect(ui.notes.value).toBe("Linked profile draft");
  fireEvent.submit(ui.profileForm);
  await closeSavedEditor(ui.close);
  expect(mock.save).toHaveBeenCalledWith(
    expect.objectContaining({ expectedUpdatedAt: row.updatedAt }),
  );
  expect(mock.save.mock.calls[0]![0]).not.toHaveProperty("gradeLevel");
  expect(mock.save.mock.calls[0]![0]).not.toHaveProperty(
    "academicallyGraduated",
  );
});

it("blocks linked academic submission during profile save and recovers every draft after failure", async () => {
  const ui = mountLinked();
  const work = deferred();
  mock.save.mockReturnValueOnce(work.promise);
  fireEvent.submit(ui.profileForm);
  await waitFor(() => expect(ui.academicSave.disabled).toBe(true));
  expect(ui.grade.matches(":disabled")).toBe(true);
  expectDismissalBlocked(ui.close);
  fireEvent.submit(ui.academicForm);
  fireEvent.submit(ui.profileForm);
  await flushMutationJobs();
  expect(mock.academicSave).not.toHaveBeenCalled();
  expect(mock.save).toHaveBeenCalledTimes(1);
  await act(async () => {
    work.reject(new Error("PROFILE_STALE"));
  });
  await waitFor(() => expect(ui.academicSave.disabled).toBe(false));
  expectLinkedDrafts(ui);
  fireEvent.submit(ui.academicForm);
  await screen.findByText(en.academics.saved);
  await waitFor(() => expect(ui.profileSave.disabled).toBe(false));
  fireEvent.submit(ui.profileForm);
  await closeSavedEditor(ui.close);
});

it("blocks linked academic submission during a historical link and restores it on failure", async () => {
  const ui = mountLinked();
  await selectOwner();
  const work = deferred();
  mock.link.mockReturnValueOnce(work.promise);
  fireEvent.click(screen.getByRole("button", { name: en.tuteeHistory.link }));
  await waitFor(() => expect(ui.academicSave.disabled).toBe(true));
  expect(mock.link).toHaveBeenCalledWith({
    tuteeId: "archive",
    userId: "linked",
    fingerprint: preview.fingerprint,
    reason: "Verified retained enrollment identity",
    acknowledged: true,
    confirmPassword: "SyntheticHeadConfirmation",
  });
  expectDismissalBlocked(ui.close);
  fireEvent.submit(ui.academicForm);
  fireEvent.submit(ui.profileForm);
  await flushMutationJobs();
  expect(mock.academicSave).not.toHaveBeenCalled();
  expect(mock.save).not.toHaveBeenCalled();
  await act(async () => {
    work.reject(new Error("HISTORY_STALE"));
  });
  await waitFor(() => expect(ui.academicSave.disabled).toBe(false));
  expectLinkedDrafts(ui);
});

it.each(["academic", "profile", "history"] as const)(
  "guards all linked forms until %s refresh has settled",
  async (operation) => {
    const ui = mountLinked();
    if (operation === "history") await selectOwner();
    const refresh = deferred();
    mock.invalidate.mockReturnValue(refresh.promise);
    if (operation === "history")
      fireEvent.click(
        screen.getByRole("button", { name: en.tuteeHistory.link }),
      );
    else
      fireEvent.submit(
        operation === "academic" ? ui.academicForm : ui.profileForm,
      );
    await waitFor(() => expect(mock.invalidate).toHaveBeenCalled());
    expect(ui.academicSave.disabled).toBe(true);
    expect(ui.profileSave.disabled).toBe(true);
    expectDismissalBlocked(ui.close);
    const calls = [
      mock.save.mock.calls.length,
      mock.academicSave.mock.calls.length,
    ];
    fireEvent.submit(ui.academicForm);
    fireEvent.submit(ui.profileForm);
    await flushMutationJobs();
    expect([
      mock.save.mock.calls.length,
      mock.academicSave.mock.calls.length,
    ]).toEqual(calls);
    expectLinkedDrafts(ui);
    await act(async () => {
      refresh.resolve();
    });
    if (operation === "profile") await closeSavedEditor(ui.close);
    else {
      await waitFor(() => expect(ui.profileSave.disabled).toBe(false));
      expect(ui.close).not.toHaveBeenCalled();
      expect(ui.notes.value).toBe("Linked profile draft");
      if (operation === "academic")
        expect(mock.routerRefresh).toHaveBeenCalledOnce();
      else expectLinkedDrafts(ui);
    }
  },
);

it("keeps profile/history guarded during explicit academic conflict reload without discarding their drafts", async () => {
  const ui = mountLinked();
  mock.academicSave.mockRejectedValueOnce(
    Object.assign(new Error("Outdated academics"), {
      data: { code: "CONFLICT" },
    }),
  );
  fireEvent.submit(ui.academicForm);
  const reload = await screen.findByRole("button", {
    name: en.academics.reload,
  });
  const refetch = deferred();
  mock.academicRefetch.mockReturnValue(refetch.promise);
  fireEvent.click(reload);
  await waitFor(() => expect(ui.profileSave.disabled).toBe(true));
  expectDismissalBlocked(ui.close);
  fireEvent.submit(ui.profileForm);
  fireEvent.submit(ui.academicForm);
  await flushMutationJobs();
  expect(mock.save).not.toHaveBeenCalled();
  expect(mock.academicSave).toHaveBeenCalledTimes(1);
  await act(async () => {
    refetch.resolve({ data: {}, isSuccess: true });
  });
  await waitFor(() => expect(ui.profileSave.disabled).toBe(false));
  expect(ui.notes.value).toBe("Linked profile draft");
  expect(ui.evidence.value).toBe("Verified retained enrollment identity");
});

it("admits only one same-frame profile submission and releases its own guard after failure", async () => {
  const ui = mountLinked(true),
    first = deferred();
  mock.save.mockReturnValueOnce(first.promise);
  // Raw events in one batch reproduce the interval before isPending renders.
  act(() => {
    for (let attempt = 0; attempt < 2; attempt++)
      ui.profileForm.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
  });
  await flushMutationJobs();
  expect(mock.save).toHaveBeenCalledTimes(1);
  expectDismissalBlocked(ui.close);
  await act(async () => first.reject(new Error("PROFILE_STALE")));
  await waitFor(() => expect(ui.profileSave.disabled).toBe(false));
  expectLinkedDrafts(ui);
  fireEvent.submit(ui.profileForm);
  await closeSavedEditor(ui.close);
  expect(mock.save).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it.each(([
  ["academic", "profile-first", false],
  ["academic", "sibling-first", false],
  ["history", "profile-first", false],
  ["history", "sibling-first", false],
  ["academic", "profile-first", true],
  ["academic", "sibling-first", true],
  ["history", "profile-first", true],
  ["history", "sibling-first", true],
] as const).flatMap(([section, order, siblingFails]) =>
  [false, true].map((profileRefreshFails) => ({ section, order, siblingFails, profileRefreshFails })),
))(
  "retains already-admitted $section work ($order, sibling failure $siblingFails, profile refresh failure $profileRefreshFails) until deliberate Close",
  async ({ section, order, siblingFails, profileRefreshFails }) => {
    const ui = mountLinked(true),
      profile = deferred(),
      sibling = deferred();
    if (section === "history") await selectOwner();
    if (profileRefreshFails)
      mock.fetchTutees.mockRejectedValue(new Error("Committed roster read failed"));
    mock.save.mockReturnValueOnce(profile.promise);
    const siblingMutation =
      section === "academic" ? mock.academicSave : mock.link;
    siblingMutation.mockReturnValueOnce(sibling.promise);
    const siblingError =
      section === "academic"
        ? Object.assign(new Error("Outdated academics"), {
            data: { code: "CONFLICT" },
          })
        : new Error("HISTORY_STALE");
    const link =
      section === "history"
        ? screen.getByRole("button", { name: en.tuteeHistory.link })
        : null;
    // Both handlers have already admitted their work before the shared busy render.
    act(() => {
      ui.profileForm.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
      if (section === "academic")
        ui.academicForm.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
      else link!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await waitFor(() => expect(siblingMutation).toHaveBeenCalledOnce());
    expect(mock.save).toHaveBeenCalledOnce();
    expectDismissalBlocked(ui.close);
    const profileIsSettled = () =>
      client
        .getMutationCache()
        .getAll()
        .some((mutation) => {
          const variables = mutation.state.variables as
            { id?: string } | undefined;
          return (
            variables?.id === row.id && mutation.state.status === "success"
          );
        });
    if (order === "profile-first") {
      mock.academicVersion = 8;
      await act(async () => profile.resolve({}));
      await waitFor(() => expect(profileIsSettled()).toBe(true));
      expectLinkedDrafts(ui);
    } else {
      await act(async () => {
        if (siblingFails) sibling.reject(siblingError);
        else sibling.resolve({});
      });
      await waitFor(() => expect(client.isMutating()).toBe(1));
    }
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(ui.notes.isConnected).toBe(true);
    expect(ui.notes.value).toBe("Linked profile draft");
    expectDismissalBlocked(ui.close);
    fireEvent.submit(ui.profileForm);
    await flushMutationJobs();
    expect(mock.save).toHaveBeenCalledOnce();
    await act(async () => {
      if (order === "sibling-first") {
        mock.academicVersion = 8;
        profile.resolve({});
      } else if (siblingFails) sibling.reject(siblingError);
      else sibling.resolve({});
    });
    await waitFor(() => expect(client.isMutating()).toBe(0));
    expect(ui.close).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeTruthy();
    await screen.findByText(en.accountProfile.sectionSaved);
    expect(ui.notes.isConnected).toBe(true);
    expect(ui.notes.matches(":disabled")).toBe(profileRefreshFails);
    expect(ui.profileSave.disabled).toBe(profileRefreshFails);
    expect(screen.getByRole("dialog").getAttribute("aria-busy")).toBe("false");
    if (profileRefreshFails) {
      // Only failed synchronization freezes the accepted write. A successful
      // fresh read permits a later deliberate save and must not fake this state.
      expect(screen.getByText(en.accountProfile.sectionRefreshFailed)).toBeTruthy();
      fireEvent.submit(ui.profileForm);
    } else {
      expect(screen.queryByText(en.accountProfile.sectionRefreshFailed)).toBeNull();
      const academicSyncedCleanProfile =
        section === "academic" && order === "profile-first" && !siblingFails;
      expect(mock.fetchTutees).toHaveBeenCalledTimes(
        academicSyncedCleanProfile ? 2 : 1,
      );
      if (academicSyncedCleanProfile) {
        // Profile save ran invalidateTuteeViews once (with excludeTuteesKey);
        // the subsequent academic sync adopted via fetchTutees without a second invalidation.
        expect(mock.refreshTutees).toHaveBeenCalledTimes(1);
      }
    }
    await flushMutationJobs();
    expect(mock.save).toHaveBeenCalledOnce();
    expect(mock.save.mock.calls[0]![0]).toEqual(
      expect.objectContaining({
        expectedUpdatedAt: row.updatedAt,
        notes: "Linked profile draft",
      }),
    );
    expect(mock.save.mock.calls[0]![0]).not.toHaveProperty("gradeLevel");
    if (siblingFails) {
      expectLinkedDrafts(ui);
      const errorText =
        section === "academic"
          ? en.academics.conflict
          : en.tuteeHistory.HISTORY_STALE;
      expect(screen.getByText(errorText)).toBeTruthy();
      const retry = deferred();
      siblingMutation.mockReturnValueOnce(retry.promise);
      if (section === "academic") {
        expect(ui.academicSave.disabled).toBe(false);
        fireEvent.submit(ui.academicForm);
      } else {
        // Failed linking discards the old preview/acknowledgement, not identity evidence.
        expect(
          screen.queryByRole("checkbox", {
            name: en.tuteeHistory.confirmIdentity,
          }),
        ).toBeNull();
        mock.preview.mockResolvedValueOnce({
          ...preview,
          fingerprint: "c".repeat(64),
        });
        await selectOwner();
        fireEvent.click(
          screen.getByRole("button", { name: en.tuteeHistory.link }),
        );
      }
      await waitFor(() => expect(siblingMutation).toHaveBeenCalledTimes(2));
      expectDismissalBlocked(ui.close);
      expect(siblingMutation).toHaveBeenLastCalledWith(
        expect.objectContaining(
          section === "academic"
            ? {
                expectedProfileVersion: 7,
                expectedSchoolYear: "26-27",
                gradeLevel: 10,
                reason: "Independent academic draft",
              }
            : {
                fingerprint: "c".repeat(64),
                reason: "Verified retained enrollment identity",
              },
        ),
      );
      await act(async () => retry.reject(siblingError));
      await waitFor(() => expect(client.isMutating()).toBe(0));
      expect(screen.getByText(errorText)).toBeTruthy();
      expectLinkedDrafts(ui);
      expect(mock.save).toHaveBeenCalledOnce();
    }
    await closeSavedEditor(ui.close);
    expect(screen.queryByRole("dialog")).toBeNull();
  },
);

it("keeps a committed profile read-only after refresh fails without freezing sibling retry or Close", async () => {
  const ui = mountLinked(true);
  mock.invalidate.mockRejectedValue(new Error("Refresh unavailable"));
  fireEvent.submit(ui.profileForm);
  await waitFor(() => expect(mock.save).toHaveBeenCalledOnce());
  await waitFor(() => expect(client.isMutating()).toBe(0));
  expect(ui.notes.matches(":disabled")).toBe(true);
  expect(screen.getByText(en.accountProfile.sectionSaved)).toBeTruthy();
  expect(screen.getByText(en.accountProfile.sectionRefreshFailed)).toBeTruthy();
  expect(ui.grade.matches(":disabled")).toBe(false);
  expectLinkedDrafts(ui);
  fireEvent.submit(ui.profileForm);
  await flushMutationJobs();
  expect(mock.save).toHaveBeenCalledOnce();
  await closeSavedEditor(ui.close);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it.each(["outer", "nested"] as const)(
  "holds the saved profile and dialog until the independent %s refresh settles after a read failure",
  async (group) => {
    const ui = mountLinked(true),
      held = deferred();
    mock.refreshTutees.mockRejectedValue(new Error("Roster refresh failed"));
    const delayed =
      group === "outer" ? mock.refreshTutors : mock.refreshTuteeStats;
    delayed.mockReturnValue(held.promise);
    fireEvent.submit(ui.profileForm);
    await waitFor(() => expect(delayed).toHaveBeenCalledOnce());
    await flushMutationJobs();
    expectDismissalBlocked(ui.close);
    expect(
      screen.queryByText(en.accountProfile.sectionRefreshFailed),
    ).toBeNull();
    expectLinkedDrafts(ui);
    fireEvent.submit(ui.profileForm);
    fireEvent.submit(ui.academicForm);
    await flushMutationJobs();
    expect(mock.save).toHaveBeenCalledOnce();
    expect(mock.academicSave).not.toHaveBeenCalled();
    await act(async () => held.resolve());
    await screen.findByText(en.accountProfile.sectionRefreshFailed);
    await waitFor(() => expect(ui.academicSave.disabled).toBe(false));
    expect(ui.profileSave.disabled).toBe(true);
    expect(ui.notes.matches(":disabled")).toBe(true);
    expectLinkedDrafts(ui);
    await closeSavedEditor(ui.close);
    expect(screen.queryByRole("dialog")).toBeNull();
  },
);

it("owns two active query reads under one invalidation prefix until the held read settles after its sibling fails", async () => {
  const held = deferred();
  const failedObserver = new QueryObserver(client, {
    queryKey: ["roster", "failed"],
    queryFn: async () => {
      throw new Error("One roster read failed");
    },
    initialData: ["cached failed row"],
    staleTime: Infinity,
    retry: false,
  });
  const heldObserver = new QueryObserver(client, {
    queryKey: ["roster", "held"],
    queryFn: () => held.promise,
    initialData: ["cached held row"],
    staleTime: Infinity,
    retry: false,
  });
  const stops = [
    failedObserver.subscribe(() => undefined),
    heldObserver.subscribe(() => undefined),
  ];
  try {
    mock.refreshTutees.mockImplementation(
      (
        _input: undefined,
        filters?: QueryFilters,
        options?: InvalidateOptions,
      ) =>
        client.invalidateQueries({ queryKey: ["roster"], ...filters }, options),
    );
    const ui = mountLinked(true);
    fireEvent.submit(ui.profileForm);
    await waitFor(() =>
      expect(failedObserver.getCurrentResult().isError).toBe(true),
    );
    expect(heldObserver.getCurrentResult().isFetching).toBe(true);
    await flushMutationJobs();
    expectDismissalBlocked(ui.close);
    expect(
      screen.queryByText(en.accountProfile.sectionRefreshFailed),
    ).toBeNull();
    expectLinkedDrafts(ui);
    fireEvent.submit(ui.profileForm);
    fireEvent.submit(ui.academicForm);
    await flushMutationJobs();
    expect(mock.save).toHaveBeenCalledOnce();
    expect(mock.academicSave).not.toHaveBeenCalled();
    await act(async () => held.resolve(["fresh held row"]));
    await screen.findByText(en.accountProfile.sectionRefreshFailed);
    await waitFor(() => expect(ui.academicSave.disabled).toBe(false));
    expect(ui.profileSave.disabled).toBe(true);
    expect(client.isMutating()).toBe(0);
    fireEvent.submit(ui.profileForm);
    await flushMutationJobs();
    expect(mock.save).toHaveBeenCalledOnce();
    await closeSavedEditor(ui.close);
  } finally {
    stops.forEach((stop) => stop());
  }
});

it.each([
  ["academic", "profile-first"],
  ["academic", "sibling-first"],
  ["history", "profile-first"],
  ["history", "sibling-first"],
] as const)(
  "retains a failed profile beside successful %s work (%s) and permits its original-version retry",
  async (section, order) => {
    const ui = mountLinked(true),
      profile = deferred(),
      sibling = deferred();
    if (section === "history") await selectOwner();
    mock.save.mockReturnValueOnce(profile.promise);
    const siblingMutation =
      section === "academic" ? mock.academicSave : mock.link;
    siblingMutation.mockReturnValueOnce(sibling.promise);
    const link =
      section === "history"
        ? screen.getByRole("button", { name: en.tuteeHistory.link })
        : null;
    act(() => {
      ui.profileForm.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
      if (section === "academic")
        ui.academicForm.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
      else link!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await waitFor(() => expect(siblingMutation).toHaveBeenCalledOnce());
    expect(mock.save).toHaveBeenCalledOnce();
    await act(async () => {
      if (order === "profile-first") profile.reject(new Error("PROFILE_STALE"));
      else sibling.resolve({});
    });
    await waitFor(() => expect(client.isMutating()).toBe(1));
    expectDismissalBlocked(ui.close);
    expect(ui.notes.value).toBe("Linked profile draft");
    await act(async () => {
      if (order === "profile-first") sibling.resolve({});
      else profile.reject(new Error("PROFILE_STALE"));
    });
    await waitFor(() => expect(ui.profileSave.disabled).toBe(false));
    expect(ui.notes.isConnected).toBe(true);
    expect(ui.notes.value).toBe("Linked profile draft");
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.queryByText(en.accountProfile.sectionSaved)).toBeNull();
    expect(ui.close).not.toHaveBeenCalled();
    fireEvent.submit(ui.profileForm);
    await screen.findByText(en.accountProfile.sectionSaved);
    expect(mock.save).toHaveBeenCalledTimes(2);
    expect(mock.save).toHaveBeenLastCalledWith(
      expect.objectContaining({
        expectedUpdatedAt: row.updatedAt,
        notes: "Linked profile draft",
      }),
    );
    await closeSavedEditor(ui.close);
    expect(screen.queryByRole("dialog")).toBeNull();
  },
);

it("releases the real editor after accepted SMTP publication with a failed refresh and recovers with reads only", async () => {
  const ui = mount();
  mock.invalidate.mockRejectedValueOnce(new Error("Status read failed"));
  fireEvent.submit(ui.inviteForm);
  await screen.findByText(en.tuteeHistory.invitationRefreshFailed);
  await waitFor(() => expect(client.isMutating()).toBe(0));
  expect(ui.save.disabled).toBe(false);
  expect(ui.invite.disabled).toBe(true);
  expect(dialogCloseButton().disabled).toBe(false);
  expect(ui.evidence.value).toBe("Exact archived identity evidence reviewed");
  fireEvent.submit(ui.inviteForm);
  expect(mock.invite).toHaveBeenCalledOnce();
  fireEvent.click(
    screen.getByRole("button", { name: en.tuteeHistory.refreshInvitation }),
  );
  await waitFor(() =>
    expect(
      screen.queryByText(en.tuteeHistory.invitationRefreshFailed),
    ).toBeNull(),
  );
  expect(mock.invite).toHaveBeenCalledOnce();
  expect(screen.getByText(en.tuteeHistory.invitation_PUBLISHED)).toBeTruthy();
  fireEvent(
    screen.getByRole("dialog"),
    new Event("cancel", { cancelable: true }),
  );
  expect(ui.close).toHaveBeenCalledOnce();
});

it("shows inline aria-invalid FieldError on invalid email instead of silent dead-click (#1220)", () => {
  const ui = mount();
  const emailInput = screen.getByLabelText<HTMLInputElement>(
    en.profileCorrection.email,
  );
  fireEvent.change(emailInput, { target: { value: "not-an-email" } });
  fireEvent.click(ui.save);
  expect(mock.save).not.toHaveBeenCalled();
  expect(emailInput.getAttribute("aria-invalid")).toBe("true");
  expect(screen.getByText(en.formValidation.enterValidEmail)).toBeTruthy();
});

it("awaits owned tutee roster refresh during delayed academic save and adopts updated fence for clean profiles", async () => {
  const linkedRow = {
    ...row,
    id: "linked-tutee",
    historical: false,
    user: {
      id: "linked",
      email: "linked@example.test",
    },
  } as typeof row;
  const close = renderEditor(linkedRow, true, true);
  const academicWrite = deferred();
  const rosterRead = deferred();
  mock.academicSave.mockReturnValueOnce(academicWrite.promise);
  mock.fetchTutees.mockReturnValueOnce(rosterRead.promise);

  // Open academic editor while keeping the profile form completely clean.
  fireEvent.click(screen.getByRole("button", { name: en.academics.edit }));
  const academicSaveButton = screen.getByRole("button", {
    name: en.academics.confirm,
  });
  const academicForm = academicSaveButton.closest("form")!;
  const gradeSelect = within(academicForm).getByRole("combobox", {
    name: en.academics.grade,
  });
  const reasonInput = within(academicForm).getByLabelText(
    new RegExp(`^${en.academics.reason}`),
  );
  fireEvent.change(reasonInput, {
    target: { value: "Grade promotion verified" },
  });
  fireEvent.change(gradeSelect, { target: { value: "10" } });
  fireEvent.submit(academicForm);
  await waitFor(() => expect(mock.academicSave).toHaveBeenCalledOnce());

  // Complete academic write; AcademicPanel must keep dialog busy until owned fetchTutees settles.
  await act(async () => academicWrite.resolve({}));
  await waitFor(() => expect(mock.fetchTutees).toHaveBeenCalledOnce());
  expect(mock.refreshTutees).not.toHaveBeenCalled();
  expect(client.isMutating()).toBe(1);
  expectDismissalBlocked(close);

  const updatedFence = new Date("2026-10-30T12:00:00Z");
  await act(async () =>
    rosterRead.resolve([
      {
        ...linkedRow,
        gradeLevel: 10,
        updatedAt: updatedFence,
      },
    ]),
  );
  await waitFor(() => expect(client.isMutating()).toBe(0));
  expect(mock.refreshTutees).not.toHaveBeenCalled();

  // Submitting the profile form next proves the clean form adopted the new fence!
  const profileSave = screen.getByRole("button", {
    name: en.profileCorrection.save,
  });
  fireEvent.submit(profileSave.closest("form")!);
  await screen.findByText(en.accountProfile.sectionSaved);
  expect(mock.save).toHaveBeenCalledWith(
    expect.objectContaining({ expectedUpdatedAt: updatedFence }),
  );
});

it("awaits fallback tutee roster invalidation and preserves dirty profile drafts during delayed academic save", async () => {
  const ui = mountLinked(true);
  const academicWrite = deferred();
  const rosterInvalidate = deferred();
  mock.academicSave.mockReturnValueOnce(academicWrite.promise);
  mock.refreshTutees.mockReturnValueOnce(rosterInvalidate.promise);

  // ui.notes already has an unsaved dirty draft from mountLinked(true).
  fireEvent.submit(ui.academicForm);
  await waitFor(() => expect(mock.academicSave).toHaveBeenCalledOnce());

  await act(async () => academicWrite.resolve({}));
  await waitFor(() => expect(mock.refreshTutees).toHaveBeenCalledOnce());
  expect(mock.fetchTutees).not.toHaveBeenCalled();
  expect(client.isMutating()).toBe(1);
  expectDismissalBlocked(ui.close);
  expect(ui.notes.value).toBe("Linked profile draft");

  await act(async () => rosterInvalidate.resolve());
  await waitFor(() => expect(client.isMutating()).toBe(0));
  expect(mock.fetchTutees).not.toHaveBeenCalled();
  expect(ui.notes.value).toBe("Linked profile draft");
});
