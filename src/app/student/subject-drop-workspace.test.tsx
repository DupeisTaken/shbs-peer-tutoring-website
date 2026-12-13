// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render as renderUI,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../../messages/en.json";
import { StudentWorkspace } from "./student-workspace";

const mocks = vi.hoisted(() => ({
  mine: vi.fn(),
  legacy: vi.fn(),
  dropMutate: vi.fn(),
  reopenMutate: vi.fn(),
  prepareMutate: vi.fn(),
}));

vi.mock("~/app/_components/timed-action-dialog", () => ({
  TimedActionDialog: ({
    title,
    message,
    children,
    onConfirm,
    onCancel,
    canConfirm = true,
  }: {
    title: string;
    message: string;
    children?: React.ReactNode;
    onConfirm: (ticket: string) => void;
    onCancel: () => void;
    canConfirm?: boolean;
  }) => (
    <div role="dialog" aria-label={title}>
      <h3>{title}</h3>
      <p>{message}</p>
      {children}
      <button
        type="button"
        disabled={!canConfirm}
        onClick={() => onConfirm("test-ticket")}
      >
        Confirm
      </button>
      <button type="button" onClick={onCancel}>
        Cancel
      </button>
    </div>
  ),
}));

vi.mock("~/app/_components/student-signup-editor", () => ({
  StudentSignupEditor: () => <div data-testid="signup-editor" />,
}));

vi.mock("./signup-restriction", () => ({
  useStudentSignupRestriction: () => ({
    blocked: false,
    ready: true,
    refreshAfterSourceRead: vi.fn(),
  }),
}));

vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: (ns?: string) => (key: string, values?: Record<string, unknown>) => {
    const root = ns
      ? (ns.split(".").reduce<unknown>((acc, part) => (acc as Record<string, unknown>)?.[part], en) as Record<string, string>)
      : (en as unknown as Record<string, string>);
    let text = root?.[key] ?? key;
    if (values) {
      for (const [k, v] of Object.entries(values)) {
        text = text.replaceAll(`{${k}}`, String(v));
      }
    }
    return text;
  },
  useFormatter: () => ({
    dateTime: (d: Date) => d.toISOString().slice(0, 10),
  }),
}));

vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      studentWorkflow: {
        abortReceipt: { fetch: vi.fn() },
      },
    }),
    studentWorkflow: {
      mine: { useQuery: mocks.mine },
      legacyParticipation: { useQuery: mocks.legacy },
      recall: { useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }) },
      applyAbort: { useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }) },
      applySubjectDrop: {
        useMutation: () => ({
          mutateAsync: mocks.dropMutate,
          isPending: false,
        }),
      },
      reopenDroppedSubject: {
        useMutation: () => ({
          mutateAsync: mocks.reopenMutate,
          isPending: false,
        }),
      },
      cancelAction: { useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }) },
    },
  },
}));

const render = (ui: ReactElement) =>
  renderUI(
    <QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>,
  );

function makeRequest(overrides: Record<string, unknown> = {}) {
  return {
    id: "survey-1",
    name: "Sam Tutee",
    username: "sam",
    email: "sam@example.test",
    contact: "WeChat: sam",
    tuteeId: "tutee-1",
    submittedAt: new Date("2026-09-01T10:00:00.000Z"),
    priorityAt: null,
    state: "OPEN",
    confirmedAt: new Date("2026-09-01T10:05:00.000Z"),
    editedAt: null,
    currentVersion: 1,
    firstAssignedAt: new Date("2026-09-02T10:00:00.000Z"),
    verificationDueAt: null,
    lastLinkSentAt: null,
    isInvalid: false,
    invalidityVersion: 0,
    canAppeal: false,
    appeal: null,
    subjects: [
      { id: "subj-math", name: "Math" },
      { id: "subj-econ", name: "Econ" },
    ],
    droppedSubjects: [],
    slots: [{ id: "slot-1", dayOfWeek: 1, startMin: 930, endMin: 990 }],
    pairings: [
      {
        id: "pair-math",
        subject: "Math",
        scheduleConfirmed: true,
        dayOfWeek: 1,
        startMin: 930,
        endMin: 990,
        tutor: { englishName: "Alice Tutor", user: { username: "alice" } },
      },
      {
        id: "pair-econ",
        subject: "Econ",
        scheduleConfirmed: true,
        dayOfWeek: 3,
        startMin: 930,
        endMin: 990,
        tutor: { englishName: "Bob Tutor", user: { username: "bob" } },
      },
    ],
    reviews: [],
    ...overrides,
  };
}

beforeEach(() => {
  mocks.dropMutate.mockReset().mockResolvedValue({ ok: true, reviewId: "rev-1" });
  mocks.reopenMutate
    .mockReset()
    .mockResolvedValue({ ok: true, priorityAt: new Date("2026-10-20T00:00:00.000Z") });
  mocks.legacy.mockReturnValue({
    data: [],
    error: null,
    isSuccess: true,
    isFetching: false,
    refetch: vi.fn().mockResolvedValue({ data: [], error: null }),
  });
});

afterEach(cleanup);

describe("StudentWorkspace single-subject drop & reopen UX", () => {
  it("shows Drop Subject action for multi-subject assignments with explicit cooldown, lock, and priority-loss consequences", async () => {
    mocks.mine.mockReturnValue({
      data: [makeRequest()],
      error: null,
      isSuccess: true,
      isFetching: false,
      refetch: vi.fn().mockResolvedValue({ data: [makeRequest()], error: null }),
    });

    render(<StudentWorkspace />);

    const dropMath = screen.getByRole("button", { name: "Drop Math" });
    expect(dropMath).toBeTruthy();
    expect(screen.getByRole("button", { name: "Drop Econ" })).toBeTruthy();

    fireEvent.click(dropMath);

    const dialog = screen.getByRole("dialog", { name: "Drop Math" });
    expect(dialog.textContent).toContain("Only Math ends; your other subject stays active.");
    expect(dialog.textContent).toContain("locked for 14 days");
    expect(dialog.textContent).toContain("reopen or change it yourself");
    expect(dialog.textContent).toContain("resets your matching priority");

    // Reason is required before confirming
    const confirmBtn = screen.getByRole("button", { name: "Confirm" });
    expect((confirmBtn as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Too busy for two subjects this month." },
    });
    expect((confirmBtn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(confirmBtn);

    await waitFor(() =>
      expect(mocks.dropMutate).toHaveBeenCalledWith({
        id: "survey-1",
        pairingId: "pair-math",
        reason: "Too busy for two subjects this month.",
        ticket: "test-ticket",
      }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("hides Drop Subject on the sole remaining subject and locks dropped Math during cooldown", () => {
    const futureDate = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000);
    const req = makeRequest({
      pairings: [
        {
          id: "pair-econ",
          subject: "Econ",
          scheduleConfirmed: true,
          dayOfWeek: 3,
          startMin: 930,
          endMin: 990,
          tutor: { englishName: "Bob Tutor", user: { username: "bob" } },
        },
      ],
      droppedSubjects: [
        {
          reviewId: "drop-1",
          subjectId: "subj-math",
          subjectName: "Math",
          droppedAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
          reopenEligibleAt: futureDate,
        },
      ],
    });
    mocks.mine.mockReturnValue({
      data: [req],
      error: null,
      isSuccess: true,
      isFetching: false,
      refetch: vi.fn().mockResolvedValue({ data: [req], error: null }),
    });

    render(<StudentWorkspace />);

    // Cannot single-drop Econ when Math is already dropped (must use whole-period withdrawal)
    expect(screen.queryByRole("button", { name: "Drop Econ" })).toBeNull();
    // Dropped section visible, Reopen not available yet
    expect(screen.getByText("Dropped Subjects")).toBeTruthy();
    expect(screen.getByText("Dropped")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reopen Math" })).toBeNull();
  });

  it("allows reopening a dropped subject after cooldown with explicit priority-loss warning and displays reset priority", async () => {
    const pastDate = new Date(Date.now() - 60 * 60 * 1000);
    const req = makeRequest({
      priorityAt: new Date("2026-10-10T09:00:00.000Z"),
      pairings: [
        {
          id: "pair-econ",
          subject: "Econ",
          scheduleConfirmed: true,
          dayOfWeek: 3,
          startMin: 930,
          endMin: 990,
          tutor: { englishName: "Bob Tutor", user: { username: "bob" } },
        },
      ],
      droppedSubjects: [
        {
          reviewId: "drop-1",
          subjectId: "subj-math",
          subjectName: "Math",
          droppedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
          reopenEligibleAt: pastDate,
        },
      ],
    });
    mocks.mine.mockReturnValue({
      data: [req],
      error: null,
      isSuccess: true,
      isFetching: false,
      refetch: vi.fn().mockResolvedValue({ data: [req], error: null }),
    });

    render(<StudentWorkspace />);

    expect(screen.getByText("Priority reset")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Change subject…" })).toBeTruthy();
    const reopenBtn = screen.getByRole("button", { name: "Reopen Math" });
    fireEvent.click(reopenBtn);

    const dialog = screen.getByRole("dialog", { name: "Reopen Math" });
    expect(dialog.textContent).toContain("resets your queue priority to now");
    expect(dialog.textContent).toContain("losing original signup priority");

    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() =>
      expect(mocks.reopenMutate).toHaveBeenCalledWith({
        id: "survey-1",
        reviewId: "drop-1",
        ticket: "test-ticket",
      }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("shows Apply to leave (not Recall) when a subject was dropped and 0 pairings remain, hides simultaneous second Drop, and disables Drop/Reopen when refresh fails (#1219)", async () => {
    // 1. Dropped Math + unassigned Econ (0 pairings) => must require whole-period withdrawal, not Recall
    const droppedUnassigned = makeRequest({
      pairings: [],
      firstAssignedAt: new Date("2026-09-02T10:00:00.000Z"),
      droppedSubjects: [
        {
          reviewId: "drop-1",
          subjectId: "subj-math",
          subjectName: "Math",
          droppedAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
          reopenEligibleAt: new Date(Date.now() + 12 * 24 * 60 * 60 * 1000),
        },
      ],
    });
    mocks.mine.mockReturnValue({
      data: [droppedUnassigned],
      error: null,
      isSuccess: true,
      isFetching: false,
      refetch: vi.fn().mockResolvedValue({ data: [droppedUnassigned], error: null }),
    });
    render(<StudentWorkspace />);
    expect(
      screen.getByRole("button", {
        name: "Request Withdrawal from This Quarter",
      }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /recall/i })).toBeNull();
    cleanup();

    // 2. Pending SUBJECT_DROP on Math => Drop Econ must be hidden so student cannot open simultaneous drops on both subjects
    const pendingMathDrop = makeRequest({
      reviews: [
        {
          id: "rev-pending-math",
          kind: "SUBJECT_DROP",
          reason: "Busy",
          state: "PENDING",
          createdAt: new Date("2026-09-03T00:00:00.000Z"),
          resolvedAt: null,
          pairingId: "pair-math",
          subjectId: "subj-math",
          subjectName: "Math",
          reopenEligibleAt: null,
          reopenedAt: null,
          assignment: null,
        },
      ],
    });
    mocks.mine.mockReturnValue({
      data: [pendingMathDrop],
      error: null,
      isSuccess: true,
      isFetching: false,
      refetch: vi.fn().mockResolvedValue({ data: [pendingMathDrop], error: null }),
    });
    render(<StudentWorkspace />);
    expect(screen.queryByRole("button", { name: "Drop Math" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Drop Econ" })).toBeNull();
    cleanup();

    // 3. When subjectAction dialog is open, Edit cannot open; when refresh fails after Drop, Drop buttons stay disabled until Retry refresh succeeds
    const refetch = vi
      .fn()
      .mockRejectedValueOnce(new Error("network glitch"))
      .mockResolvedValueOnce({ data: [makeRequest()], error: null });
    mocks.mine.mockReturnValue({
      data: [makeRequest()],
      error: null,
      isSuccess: true,
      isFetching: false,
      refetch,
    });
    render(<StudentWorkspace />);
    fireEvent.click(screen.getByRole("button", { name: "Drop Math" }));
    expect(screen.getByRole("dialog", { name: "Drop Math" })).toBeTruthy();
    // Clicking Edit while subjectAction dialog is open must NOT open StudentSignupEditor
    fireEvent.click(
      screen.getByRole("button", { name: "Edit signup answers" }),
    );
    expect(screen.queryByTestId("signup-editor")).toBeNull();

    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Too busy for Math" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));

    // Refresh failed -> recovery banner appears and Drop buttons are disabled
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Retry refresh" })).toBeTruthy(),
    );
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Drop Math" })
        .disabled,
    ).toBe(true);
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Drop Econ" })
        .disabled,
    ).toBe(true);

    // Retry refresh succeeds -> Drop buttons re-enable
    fireEvent.click(screen.getByRole("button", { name: "Retry refresh" }));
    await waitFor(() =>
      expect(
        screen.getByRole<HTMLButtonElement>("button", { name: "Drop Math" })
          .disabled,
      ).toBe(false),
    );
  });

  it("decouples abortPending from cooldown expiry copy and anchors cooldown gating to serverNow (#1006)", () => {
    vi.useFakeTimers();
    let monotonic = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => monotonic);
    const serverNow = new Date("2026-10-10T10:00:00.000Z");
    // Skew browser wall clock 30 days ahead of serverNow.
    vi.setSystemTime(new Date("2026-11-10T10:00:00.000Z"));

    // 1. Cooldown has ended per serverNow, while whole-period withdrawal is pending:
    // must show cooldown-ended withdrawal-blocked copy, NOT "Locked until <past date>".
    const abortPendingPastCooldown = makeRequest({
      serverNow,
      pairings: [
        {
          id: "pair-econ",
          subject: "Econ",
          scheduleConfirmed: true,
          dayOfWeek: 3,
          startMin: 930,
          endMin: 990,
          tutor: { englishName: "Bob Tutor", user: { username: "bob" } },
        },
      ],
      droppedSubjects: [
        {
          reviewId: "drop-1",
          subjectId: "subj-math",
          subjectName: "Math",
          droppedAt: new Date("2026-09-20T10:00:00.000Z"),
          reopenEligibleAt: new Date("2026-10-04T10:00:00.000Z"),
        },
      ],
      reviews: [
        {
          id: "abort-1",
          kind: "STUDENT_ABORT",
          reason: "Leaving this quarter",
          state: "PENDING",
          createdAt: new Date("2026-10-09T10:00:00.000Z"),
          resolvedAt: null,
          pairingId: null,
          subjectId: null,
          subjectName: null,
          reopenEligibleAt: null,
          reopenedAt: null,
          assignment: null,
        },
      ],
    });
    mocks.mine.mockReturnValue({
      data: [abortPendingPastCooldown],
      error: null,
      isSuccess: true,
      isFetching: false,
      refetch: vi.fn().mockResolvedValue({ data: [abortPendingPastCooldown], error: null }),
    });
    render(<StudentWorkspace />);
    expect(screen.getByText(en.workflow.subjectDropReopenBlockedByAbort)).toBeTruthy();
    expect(screen.queryByText(/Locked until/i)).toBeNull();
    expect(screen.queryByRole("button", { name: "Reopen Math" })).toBeNull();
    cleanup();

    // 2. Cooldown still active per serverNow (ends in 5 s), even though browser Date.now() is 30 days ahead.
    const lockedPerServer = makeRequest({
      serverNow,
      pairings: [
        {
          id: "pair-econ",
          subject: "Econ",
          scheduleConfirmed: true,
          dayOfWeek: 3,
          startMin: 930,
          endMin: 990,
          tutor: { englishName: "Bob Tutor", user: { username: "bob" } },
        },
      ],
      droppedSubjects: [
        {
          reviewId: "drop-2",
          subjectId: "subj-math",
          subjectName: "Math",
          droppedAt: new Date("2026-09-26T10:00:05.000Z"),
          reopenEligibleAt: new Date(serverNow.getTime() + 5_000),
        },
      ],
    });
    mocks.mine.mockReturnValue({
      data: [lockedPerServer],
      error: null,
      isSuccess: true,
      isFetching: false,
      refetch: vi.fn().mockResolvedValue({ data: [lockedPerServer], error: null }),
    });
    render(<StudentWorkspace />);
    expect(screen.getByText(/Locked until 2026-10-10/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reopen Math" })).toBeNull();

    // Advance monotonic clock past the 5 s server-anchored boundary -> unlocks automatically.
    monotonic += 5_000;
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(screen.getByText(en.workflow.subjectDropReopenReady)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reopen Math" })).toBeTruthy();

    vi.useRealTimers();
    vi.restoreAllMocks();
  });
});
