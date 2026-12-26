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
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../../../messages/en.json";
import SubjectsPage from "./page";
type MockError = {
  message: string;
  data?: { code?: string; approvalId?: string | null };
};
const mock = vi.hoisted(() => ({
  update: vi.fn(),
  updateReset: vi.fn(),
  updateError: null as MockError | null,
  updateOpts: undefined as
    | undefined
    | {
        onSuccess?: (data?: unknown, variables?: unknown) => Promise<void> | void;
        onError?: (error: unknown, variables?: unknown) => void;
        onSettled?: () => void;
      },
  reorder: vi.fn(),
  reorderReset: vi.fn(),
  reorderError: null as MockError | null,
  reorderOpts: undefined as
    | undefined
    | {
        onSuccess?: () => Promise<void> | void;
        onError?: (error: unknown) => void;
        onSettled?: () => void;
      },
  batchUpdate: vi.fn(),
  batchReset: vi.fn(),
  batchError: null as MockError | null,
  batchOpts: undefined as
    | undefined
    | {
        onSuccess?: () => Promise<void> | void;
        onError?: (error: unknown) => void;
        onSettled?: () => void;
      },
  readOnly: false,
  groups: [
    {
      id: "g",
      name: "Mathematics",
      subjects: [{ id: "s", name: "Math", active: true }],
    },
    { id: "g2", name: "Science", subjects: [] },
  ],
  levels: [
    {
      id: "regular",
      name: "Standard",
      prefix: "",
      rank: 0,
      apScored: false,
      active: true,
    },
    {
      id: "ap",
      name: "AP",
      prefix: "AP",
      rank: 1,
      apScored: true,
      active: true,
    },
  ],
  subjects: [{ id: "s", name: "Math", levelId: "regular", active: true }],
  levelsUpdatedAt: 1,
  refetchGroups: vi.fn(),
  refetchLevels: vi.fn(),
  refetchSubjects: vi.fn(),
  invalidateMatchingContext: vi.fn(),
}));
vi.mock("~/app/_components/read-only", () => ({
  useReadOnly: () => mock.readOnly,
}));
vi.mock("~/app/_components/ui/action-review", () => ({
  useActionReview: () => ({
    dialog: null,
    open: vi.fn(),
    blocked: () => false,
  }),
}));
vi.mock("~/trpc/react", () => {
  const mutation = () => ({ mutate: vi.fn(), reset: vi.fn() });
  const invalidator = { invalidate: vi.fn() };
  return {
    api: {
      useUtils: () => ({
        admin: {
          subjects: invalidator,
          subjectLevels: invalidator,
          courseGroups: invalidator,
          assignmentMatchingContext: {
            invalidate: mock.invalidateMatchingContext,
          },
        },
      }),
      admin: {
        courseGroups: {
          useQuery: () => ({
            data: mock.groups,
            isSuccess: true,
            refetch: mock.refetchGroups,
          }),
        },
        subjectLevels: {
          useQuery: () => ({
            data: mock.levels,
            isSuccess: true,
            dataUpdatedAt: mock.levelsUpdatedAt,
            refetch: mock.refetchLevels,
          }),
        },
        subjects: {
          useQuery: () => ({
            data: mock.subjects,
            isSuccess: true,
            refetch: mock.refetchSubjects,
          }),
        },
        batchUpdateSubjects: {
          useMutation: (opts?: typeof mock.batchOpts) => {
            mock.batchOpts = opts;
            return {
              mutateAsync: mock.batchUpdate,
              error: mock.batchError,
              reset: mock.batchReset,
              isPending: false,
            };
          },
        },
        reorderCatalogue: {
          useMutation: (opts?: typeof mock.reorderOpts) => {
            mock.reorderOpts = opts;
            return {
              mutate: mock.reorder,
              error: mock.reorderError,
              reset: mock.reorderReset,
              isPending: false,
            };
          },
        },
        updateSubjectLevel: {
          useMutation: (opts?: typeof mock.updateOpts) => {
            mock.updateOpts = opts;
            return {
              mutate: mock.update,
              error: mock.updateError,
              reset: mock.updateReset,
              isPending: false,
            };
          },
        },
        createSubjectLevel: { useMutation: mutation },
        deleteSubjectLevel: { useMutation: mutation },
        importSubjects: { useMutation: mutation },
        importCourseGroups: { useMutation: mutation },
      },
    },
  };
});
beforeEach(() => {
  vi.clearAllMocks();
  mock.readOnly = false;
  mock.updateError = null;
  mock.reorderError = null;
  mock.batchError = null;
  mock.groups = [
    {
      id: "g",
      name: "Mathematics",
      subjects: [{ id: "s", name: "Math", active: true }],
    },
    { id: "g2", name: "Science", subjects: [] },
  ];
  mock.levels = [
    {
      id: "regular",
      name: "Standard",
      prefix: "",
      rank: 0,
      apScored: false,
      active: true,
    },
    {
      id: "ap",
      name: "AP",
      prefix: "AP",
      rank: 1,
      apScored: true,
      active: true,
    },
  ];
  mock.subjects = [{ id: "s", name: "Math", levelId: "regular", active: true }];
  mock.levelsUpdatedAt = 1;
  mock.refetchGroups.mockImplementation(async () => ({ data: mock.groups }));
  mock.refetchLevels.mockImplementation(async () => ({ data: mock.levels }));
  mock.refetchSubjects.mockImplementation(async () => ({
    data: mock.subjects,
  }));
  mock.invalidateMatchingContext.mockResolvedValue(undefined);
  mock.batchUpdate.mockResolvedValue({ count: 1 });
});
afterEach(cleanup);
const show = () =>
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <SubjectsPage />
    </NextIntlClientProvider>,
  );
it("explains blur saves once and preserves no-change versus changed field behavior", () => {
  show();
  expect(screen.getAllByText(en.saveBoundary.blur)).toHaveLength(1);
  const control = screen.getByRole<HTMLInputElement>("textbox", {
    name: "Level name: Standard",
  });
  expect(control.getAttribute("aria-describedby")).toBe(
    "subject-level-save-help",
  );
  fireEvent.blur(control);
  expect(mock.update).not.toHaveBeenCalled();
  fireEvent.change(control, { target: { value: "Regular" } });
  fireEvent.blur(control);
  expect(mock.update).toHaveBeenCalledExactlyOnceWith({
    id: "regular",
    name: "Regular",
    expectedLevel: {
      name: "Standard",
      prefix: "",
      rank: 0,
      apScored: false,
      active: true,
    },
  });
});
it("keeps group actions beside the complete summary and preserves configured reordering", () => {
  show();
  const name = screen.getByRole("heading", { name: "Mathematics" });
  expect(name.parentElement?.textContent).toContain("Math");
  fireEvent.click(
    screen.getByRole("button", { name: "Move Mathematics later" }),
  );
  expect(mock.reorder).toHaveBeenCalledExactlyOnceWith({
    kind: "groups",
    ids: ["g2", "g"],
    expectedIds: ["g", "g2"],
  });
});
it("retains readable subject summaries while removing mutation controls for observers", () => {
  mock.readOnly = true;
  show();
  expect(screen.getByRole("heading", { name: "Mathematics" })).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: "Move Mathematics later" }),
  ).toBeNull();
  expect(screen.queryAllByRole("checkbox")).toHaveLength(2);
  expect(
    screen.getByRole<HTMLInputElement>("textbox", {
      name: "Level name: Standard",
    }).readOnly,
  ).toBe(true);
});
it("preserves the server's level-first signup order through the parent catalogue", () => {
  // Alphabetical ordering would put AP Biology first and silently override policy.
  mock.subjects = [
    { id: "biology", name: "Biology", levelId: "regular", active: true },
    { id: "ap-biology", name: "AP Biology", levelId: "ap", active: true },
  ];
  show();
  const rows = within(screen.getByRole("table")).getAllByRole("row").slice(1);
  expect(
    rows.map((row) => within(row).getAllByRole("cell")[1]?.textContent),
  ).toEqual(["Biology", "AP Biology"]);
});

it("renders level Remove triggers with btn-danger styling (#1055)", () => {
  show();
  const removeButtons = screen.getAllByRole("button", {
    name: en.courseGroups.remove,
  });
  expect(removeButtons.length).toBeGreaterThan(0);
  for (const button of removeButtons) {
    expect(button.className).toContain("btn-danger");
  }
});

it("forwards expectedLevel on prefix blur and AP score toggle, and pins baseline across background refetches while editing (#1281)", () => {
  const view = show();
  // Clean row adopts external background refetch updates.
  mock.levels = [
    {
      id: "regular",
      name: "Core",
      prefix: "C",
      rank: 0,
      apScored: false,
      active: true,
    },
    mock.levels[1]!,
  ];
  view.rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <SubjectsPage />
    </NextIntlClientProvider>,
  );
  const nameInput = screen.getByRole<HTMLInputElement>("textbox", {
    name: "Level name: Core",
  });
  expect(nameInput.value).toBe("Core");

  // Start editing name (dirty!), then receive a background refetch updating server state.
  fireEvent.change(nameInput, { target: { value: "Foundation" } });
  mock.levels = [
    {
      id: "regular",
      name: "Honors Core",
      prefix: "HC",
      rank: 2,
      apScored: true,
      active: true,
    },
    mock.levels[1]!,
  ];
  view.rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <SubjectsPage />
    </NextIntlClientProvider>,
  );
  expect(nameInput.value).toBe("Foundation");

  // Blur submits with the pinned pre-edit baseline, never adopting the background refetch!
  fireEvent.blur(nameInput);
  expect(mock.update).toHaveBeenCalledExactlyOnceWith({
    id: "regular",
    name: "Foundation",
    expectedLevel: {
      name: "Core",
      prefix: "C",
      rank: 0,
      apScored: false,
      active: true,
    },
  });
  act(() => {
    mock.updateOpts?.onSettled?.();
  });
  mock.update.mockClear();

  // Prefix blur and AP checkbox on the untouched AP row send its baseline.
  const apPrefix = screen.getByRole<HTMLInputElement>("textbox", {
    name: "Name prefix: AP",
  });
  fireEvent.change(apPrefix, { target: { value: "Adv" } });
  fireEvent.blur(apPrefix);
  expect(mock.update).toHaveBeenCalledExactlyOnceWith({
    id: "ap",
    prefix: "Adv",
    expectedLevel: {
      name: "AP",
      prefix: "AP",
      rank: 1,
      apScored: true,
      active: true,
    },
  });
  act(() => {
    mock.updateOpts?.onSettled?.();
  });
  mock.update.mockClear();

  const apCheckbox = screen.getAllByRole<HTMLInputElement>("checkbox", {
    name: en.courseGroups.apScore,
  })[1]!;
  fireEvent.click(apCheckbox);
  expect(mock.update).toHaveBeenCalledExactlyOnceWith({
    id: "ap",
    apScored: false,
    expectedLevel: {
      name: "AP",
      prefix: "AP",
      rank: 1,
      apScored: true,
      active: true,
    },
  });
  act(() => {
    mock.updateOpts?.onSettled?.();
  });
});

it("forwards expectedSubjects on batchUpdateSubjects through CourseCatalogueTable (#1281)", async () => {
  show();
  fireEvent.click(screen.getByLabelText("Select Math"));
  fireEvent.change(screen.getByLabelText("Set status"), {
    target: { value: "inactive" },
  });
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: "Apply to 1 visible selected" }),
    );
  });
  expect(mock.batchUpdate).toHaveBeenCalledExactlyOnceWith({
    ids: ["s"],
    expectedSubjects: [{ id: "s", levelId: "regular", active: true }],
    active: false,
  });
});

it("recovers cleanly from stale-token CONFLICT on level edit via explicit Reload (#1281)", async () => {
  const view = show();
  const nameInput = screen.getByRole<HTMLInputElement>("textbox", {
    name: "Level name: Standard",
  });
  fireEvent.change(nameInput, { target: { value: "Regular" } });
  const conflictError = Object.assign(
    new Error("This changed since you loaded it — refresh and try again."),
    { data: { code: "CONFLICT" } },
  );
  mock.update.mockImplementationOnce((vars: unknown) => {
    mock.updateError = conflictError;
    mock.updateOpts?.onError?.(conflictError, vars);
    mock.updateOpts?.onSettled?.();
  });
  fireEvent.blur(nameInput);
  view.rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <SubjectsPage />
    </NextIntlClientProvider>,
  );

  // Conflict banner renders with explicit Reload action and preserves draft + original baseline.
  expect(screen.getByRole("alert").textContent).toContain(
    en.errorRecovery.conflict,
  );
  expect(nameInput.value).toBe("Regular");

  // External refetch arrives while conflict is unresolved: baseline MUST NOT be silently adopted.
  mock.levels = [
    {
      id: "regular",
      name: "Server Updated",
      prefix: "SU",
      rank: 0,
      apScored: false,
      active: true,
    },
    mock.levels[1]!,
  ];
  view.rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <SubjectsPage />
    </NextIntlClientProvider>,
  );
  expect(nameInput.value).toBe("Regular");

  // Retry without reload still sends the original baseline ("Standard"), NOT "Server Updated".
  mock.update.mockClear();
  fireEvent.blur(nameInput);
  expect(mock.update).toHaveBeenCalledExactlyOnceWith({
    id: "regular",
    name: "Regular",
    expectedLevel: {
      name: "Standard",
      prefix: "",
      rank: 0,
      apScored: false,
      active: true,
    },
  });
  act(() => {
    mock.updateOpts?.onSettled?.();
  });

  // Failed explicit Reload retains draft, conflict notice, and original baseline.
  mock.refetchLevels.mockRejectedValueOnce(new Error("Catalogue offline"));
  fireEvent.click(screen.getByRole("button", { name: en.academics.reload }));
  await waitFor(() =>
    expect(screen.getByText(en.courseGroups.refreshFailed)).toBeTruthy(),
  );
  expect(nameInput.value).toBe("Regular");
  expect(mock.updateReset).not.toHaveBeenCalled();

  // Background refetch advancing dataUpdatedAt clears stale reloadFailed without discarding the conflict/draft.
  mock.levelsUpdatedAt = 2;
  view.rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <SubjectsPage />
    </NextIntlClientProvider>,
  );
  expect(screen.queryByText(en.courseGroups.refreshFailed)).toBeNull();
  expect(nameInput.value).toBe("Regular");
  expect(
    screen.getByRole("button", { name: en.academics.reload }),
  ).toBeTruthy();

  // Successful explicit Reload refetches catalogue and adopts fresh server state.
  mock.updateReset.mockImplementationOnce(() => {
    mock.updateError = null;
  });
  fireEvent.click(screen.getByRole("button", { name: en.academics.reload }));
  await waitFor(() => expect(mock.updateReset).toHaveBeenCalledTimes(1));
  view.rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <SubjectsPage />
    </NextIntlClientProvider>,
  );
  expect(mock.refetchLevels).toHaveBeenCalledTimes(2);
  expect(
    screen.getByRole<HTMLInputElement>("textbox", {
      name: "Level name: Server Updated",
    }).value,
  ).toBe("Server Updated");
  expect(screen.queryByRole("alert")).toBeNull();
});

it("recovers from reorderCatalogue and batchUpdateSubjects CONFLICT via Refresh and updates pinned batch snapshots (#1281)", async () => {
  const view = show();
  const conflictError = Object.assign(
    new Error("The catalogue changed. Refresh before reordering."),
    { data: { code: "CONFLICT" } },
  );
  mock.reorder.mockImplementationOnce(() => {
    mock.reorderError = conflictError;
    mock.reorderOpts?.onError?.(conflictError);
    mock.reorderOpts?.onSettled?.();
  });
  fireEvent.click(
    screen.getByRole("button", { name: "Move Mathematics later" }),
  );
  view.rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <SubjectsPage />
    </NextIntlClientProvider>,
  );
  expect(screen.getByRole("alert").textContent).toContain(
    en.errorRecovery.conflict,
  );
  mock.reorderReset.mockImplementationOnce(() => {
    mock.reorderError = null;
  });
  fireEvent.click(screen.getByRole("button", { name: en.roomOrder.refresh }));
  await waitFor(() => expect(mock.reorderReset).toHaveBeenCalledTimes(1));
  view.rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <SubjectsPage />
    </NextIntlClientProvider>,
  );
  expect(screen.queryByRole("alert")).toBeNull();

  // Now exercise batchUpdateSubjects CONFLICT + Refresh updating pinned expectedSubjects.
  fireEvent.click(screen.getByLabelText("Select Math"));
  fireEvent.change(screen.getByLabelText("Set status"), {
    target: { value: "inactive" },
  });
  mock.subjects = [{ id: "s", name: "Math", levelId: "ap", active: true }];
  view.rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <SubjectsPage />
    </NextIntlClientProvider>,
  );
  mock.batchUpdate.mockImplementationOnce(async () => {
    mock.batchError = conflictError;
    mock.batchOpts?.onError?.(conflictError);
    mock.batchOpts?.onSettled?.();
    throw conflictError;
  });
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: "Apply to 1 visible selected" }),
    );
  });
  view.rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <SubjectsPage />
    </NextIntlClientProvider>,
  );
  // First submit sent the pinned pre-refetch levelId ("regular").
  expect(mock.batchUpdate).toHaveBeenCalledWith({
    ids: ["s"],
    expectedSubjects: [{ id: "s", levelId: "regular", active: true }],
    active: false,
  });
  expect(screen.getByRole("alert").textContent).toContain(
    en.errorRecovery.conflict,
  );

  // Explicit Refresh clears conflict and updates CourseCatalogueTable's pinned baseline to "ap".
  mock.batchReset.mockImplementationOnce(() => {
    mock.batchError = null;
  });
  fireEvent.click(screen.getByRole("button", { name: en.roomOrder.refresh }));
  await waitFor(() => expect(mock.batchReset).toHaveBeenCalledTimes(1));
  view.rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <SubjectsPage />
    </NextIntlClientProvider>,
  );
  mock.batchUpdate.mockClear();
  mock.batchUpdate.mockResolvedValueOnce({ count: 1 });
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: "Apply to 1 visible selected" }),
    );
  });
  expect(mock.batchUpdate).toHaveBeenCalledWith({
    ids: ["s"],
    expectedSubjects: [{ id: "s", levelId: "ap", active: true }],
    active: false,
  });
});

it("keeps conflictLocked level Reload visible after a sibling level save, locks apScored CONFLICT across refetches, and treats queued approvals separately (#1281)", async () => {
  const view = show();
  const conflictError = Object.assign(
    new Error("This changed since you loaded it — refresh and try again."),
    { data: { code: "CONFLICT" } },
  );

  // Trigger CONFLICT on Standard level's apScored checkbox.
  mock.update.mockImplementationOnce((vars: unknown) => {
    mock.updateError = conflictError;
    mock.updateOpts?.onError?.(conflictError, vars);
    mock.updateOpts?.onSettled?.();
  });
  const standardApCheckbox = () =>
    screen.getAllByRole<HTMLInputElement>("checkbox", {
      name: en.courseGroups.apScore,
    })[0]!;
  fireEvent.click(standardApCheckbox());
  view.rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <SubjectsPage />
    </NextIntlClientProvider>,
  );
  expect(screen.getByRole("alert").textContent).toContain(
    en.errorRecovery.conflict,
  );

  // Background refetch updates Standard's apScored to true: conflictLocked row MUST keep baseline false.
  mock.levels = [
    {
      id: "regular",
      name: "Standard",
      prefix: "",
      rank: 0,
      apScored: true,
      active: true,
    },
    mock.levels[1]!,
  ];
  view.rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <SubjectsPage />
    </NextIntlClientProvider>,
  );
  expect(standardApCheckbox().checked).toBe(false);

  // A sibling level save clears updateLevel.error, yet Standard remains conflictLocked so Reload banner stays visible!
  mock.update.mockImplementationOnce((vars: unknown) => {
    mock.updateError = null;
    void mock.updateOpts?.onSuccess?.(undefined, vars);
    mock.updateOpts?.onSettled?.();
  });
  const apPrefix = screen.getByRole<HTMLInputElement>("textbox", {
    name: "Name prefix: AP",
  });
  fireEvent.change(apPrefix, { target: { value: "AP+" } });
  fireEvent.blur(apPrefix);
  await waitFor(() =>
    expect(mock.refetchLevels).toHaveBeenCalledTimes(1),
  );
  view.rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <SubjectsPage />
    </NextIntlClientProvider>,
  );
  expect(
    screen.getByRole("button", { name: en.academics.reload }),
  ).toBeTruthy();

  // Coordinator queued approval on AP level does NOT trigger a conflict notice.
  const queuedError = Object.assign(new Error("Queued"), {
    data: { approvalId: "lvl-approval-1" },
  });
  fireEvent.click(screen.getByRole("button", { name: en.academics.reload }));
  await waitFor(() => expect(mock.refetchLevels).toHaveBeenCalledTimes(2));
  view.rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <SubjectsPage />
    </NextIntlClientProvider>,
  );
  expect(screen.queryByRole("alert")).toBeNull();

  mock.update.mockImplementationOnce((vars: unknown) => {
    mock.updateError = queuedError;
    mock.updateOpts?.onError?.(queuedError, vars);
    mock.updateOpts?.onSettled?.();
  });
  fireEvent.click(
    screen.getAllByRole<HTMLInputElement>("checkbox", {
      name: en.courseGroups.apScore,
    })[1]!,
  );
  view.rerender(
    <NextIntlClientProvider locale="en" messages={en}>
      <SubjectsPage />
    </NextIntlClientProvider>,
  );
  expect(screen.queryByRole("alert")).toBeNull();
  expect(
    screen.getByRole("link", { name: en.actionReview.viewRequest }),
  ).toBeTruthy();
});

it("invalidates assignmentMatchingContext after direct subject catalogue writes and retries on refresh failure", async () => {
  show();

  // Direct batch subject write invalidates assignmentMatchingContext once accepted.
  mock.invalidateMatchingContext.mockRejectedValueOnce(
    new Error("Matching context refresh failed"),
  );
  await act(async () => {
    await mock.batchOpts?.onSuccess?.();
  });
  expect(mock.invalidateMatchingContext).toHaveBeenCalledTimes(1);
  expect(screen.getByText(en.courseGroups.savedRefreshFailed)).toBeTruthy();

  // Retry refreshes catalogue reads and assignmentMatchingContext without replaying the write.
  mock.invalidateMatchingContext.mockResolvedValueOnce(undefined);
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: en.courseGroups.retry }),
    );
  });
  await waitFor(() =>
    expect(screen.queryByText(en.courseGroups.savedRefreshFailed)).toBeNull(),
  );
  expect(mock.invalidateMatchingContext).toHaveBeenCalledTimes(2);
  expect(mock.batchUpdate).not.toHaveBeenCalled();
});
