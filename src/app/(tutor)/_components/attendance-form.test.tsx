/** @vitest-environment jsdom */

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type * as NextIntl from "next-intl";
import { afterEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  refresh: vi.fn(),
  scheduleConfirmed: true,
  locale: "en",
  mergeScheduleConfirmed: false,
  mergeIds: [] as string[],
  pending: false,
  success: false,
  error: "",
  reset: vi.fn(),
  mutate: vi.fn(),
  checkWarnings: vi.fn(async () => ({
    warnings: [] as { code: string; detail?: string }[],
  })),
  setAttendanceLocked: vi.fn(),
  fetchMonthlyTotal: vi.fn(async () => undefined),
  invalidateSessions: vi.fn(async () => undefined),
  invalidateAgenda: vi.fn(async () => undefined),
  invalidateAgendaHistory: vi.fn(async () => undefined),
  invalidateTutorRecords: vi.fn(async () => undefined),
  invalidateTutorDetails: vi.fn(async () => undefined),
  invalidateDiscipline: vi.fn(async () => undefined),
  submitOnSuccess: undefined as undefined | (() => Promise<void>),
  disciplineFeature: false,
  formatTranslation: undefined as
    | undefined
    | ((
        namespace: string | undefined,
        key: string,
        values?: Record<string, unknown>,
      ) => string),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: mocks.refresh }),
}));
vi.mock("next-intl", () => ({
  useLocale: () => mocks.locale,
  useTimeZone: () => "Asia/Shanghai",
  useFormatter: () => ({
    dateTime: (date: Date, options: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat("en", {
        timeZone: "Asia/Shanghai",
        ...options,
      }).format(date),
  }),
  useTranslations: (namespace?: string) => (
    key: string,
    values?: Record<string, unknown>,
  ) =>
    mocks.formatTranslation
      ? mocks.formatTranslation(namespace, key, values)
      : key,
}));
vi.mock("~/app/_components/confirm-dialog", () => ({
  useDialog: () => ({ confirm: vi.fn(), dialog: null }),
}));
vi.mock("~/app/(tutor)/_components/merge-context", () => ({
  useMerge: () => ({
    setPrimaryPairingId: vi.fn(),
    mergeIds: mocks.mergeIds,
    setMergeIds: vi.fn(),
    setAttendanceLocked: mocks.setAttendanceLocked,
  }),
}));
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      sessionPlanning: {
        agenda: { invalidate: mocks.invalidateAgenda },
        history: { invalidate: mocks.invalidateAgendaHistory },
      },
      tuteeHistory: {
        myTutorRecords: { invalidate: mocks.invalidateTutorRecords },
        myTutorDetails: { invalidate: mocks.invalidateTutorDetails },
      },
      tutor: {
        myMonthlyTotal: { fetch: mocks.fetchMonthlyTotal },
        mySessions: { invalidate: mocks.invalidateSessions },
        myTuteeDiscipline: { invalidate: mocks.invalidateDiscipline },
        checkAttendanceWarnings: { fetch: mocks.checkWarnings },
      },
    }),
    tutor: {
      myPairings: {
        useQuery: () => ({
          data: [
            {
              id: "pairing-1",
              dayOfWeek: 1,
              scheduleConfirmed: mocks.scheduleConfirmed,
              subject: "Mathematics",
              startMin: 900,
              endMin: 960,
              room: { id: "room-1", name: "A101" },
              tutees: [],
            },
            {
              id: "pairing-2",
              subject: "Mathematics",
              dayOfWeek: 1,
              scheduleConfirmed: mocks.mergeScheduleConfirmed,
              startMin: 930,
              endMin: 990,
              room: null,
              tutees: [],
            },
          ],
          isLoading: false,
        }),
      },
      myTuteeDiscipline: { useQuery: () => ({ data: [] }) },
      rooms: {
        useQuery: () => ({ data: [{ id: "room-1", name: "A101" }] }),
      },
      schedule: {
        useQuery: () => ({ data: { pairings: [], blocks: [] } }),
      },
      submitAttendance: {
        useMutation: (options: { onSuccess?: () => Promise<void> }) => {
          mocks.submitOnSuccess = options.onSuccess;
          return {
            mutate: mocks.mutate,
            isPending: mocks.pending,
            isSuccess: mocks.success,
            error: mocks.error ? new Error(mocks.error) : null,
            reset: mocks.reset,
          };
        },
      },
    },
    program: {
      features: {
        useQuery: () => ({
          data: mocks.disciplineFeature ? { DISCIPLINE: true } : {},
        }),
      },
    },
  },
}));

import { AttendanceForm } from "./attendance-form";
import { attendanceOccurrence } from "./attendance-test-data";
import type { AgendaCohort } from "~/app/_components/session-agenda";
vi.mock("~/app/_components/profile-dialog", () => ({
  ProfileDialog: ({
    children,
    pending,
    onClose,
  }: {
    children: React.ReactNode;
    pending: boolean;
    onClose: () => void;
  }) => (
    <div role="dialog">
      {children}
      <button disabled={pending} onClick={onClose}>
        Close
      </button>
    </div>
  ),
}));

afterEach(() => {
  cleanup();
  mocks.refresh.mockReset();
  mocks.fetchMonthlyTotal.mockClear();
  mocks.invalidateSessions.mockClear();
  mocks.invalidateAgenda.mockClear();
  mocks.invalidateAgendaHistory.mockClear();
  mocks.invalidateTutorRecords.mockClear();
  mocks.invalidateTutorDetails.mockClear();
  mocks.invalidateDiscipline.mockClear();
  mocks.submitOnSuccess = undefined;
  mocks.disciplineFeature = false;
  mocks.formatTranslation = undefined;
  mocks.scheduleConfirmed = true;
  mocks.locale = "en";
  mocks.mergeScheduleConfirmed = false;
  mocks.mergeIds = [];
  mocks.pending = false;
  mocks.success = false;
  mocks.error = "";
  mocks.reset.mockClear();
  mocks.mutate.mockReset();
  mocks.checkWarnings.mockReset().mockResolvedValue({ warnings: [] });
  mocks.setAttendanceLocked.mockClear();
});

const tree = (open = true, occurrence: AgendaCohort = attendanceOccurrence) => (
  <AttendanceForm occurrence={occurrence} open={open} onClose={vi.fn()} />
);
it("subscribes to held status and preserves notes when conditional attendance fields change", () => {
  render(tree());
  const status = screen.getByLabelText("tutor.attendance.tutorStatus");
  fireEvent.change(screen.getByLabelText(/tutor\.attendance\.comments/), {
    target: { value: "Retained absence explanation" },
  });
  fireEvent.change(status, { target: { value: "TUTOR_ABSENT" } });
  expect(screen.queryByLabelText("tutor.attendance.roomUsed")).toBeNull();
  expect(screen.queryAllByRole("radio")).toHaveLength(0);
  fireEvent.change(status, { target: { value: "PRESENT" } });
  expect(screen.getByLabelText("tutor.attendance.roomUsed")).toBeTruthy();
  expect(screen.getAllByRole("radio")).toHaveLength(25);
  expect(
    screen.getByLabelText<HTMLTextAreaElement>(/tutor\.attendance\.comments/)
      .value,
  ).toBe("Retained absence explanation");
});

it("binds attendance to the exact occurrence and shows only actual tutor states", () => {
  render(tree());
  expect(screen.queryByLabelText("tutor.attendance.pairing")).toBeNull();
  expect(screen.queryByLabelText("tutor.attendance.date")).toBeNull();
  expect(screen.getByText("Remaining Learner")).toBeTruthy();
  const select = screen.getByLabelText<HTMLSelectElement>(
    "tutor.attendance.tutorStatus",
  );
  expect([...select.options].map((option) => option.value)).toEqual([
    "PRESENT",
    "TUTOR_ABSENT",
  ]);
  expect(
    screen.getByText("Mathematics + Physics · 2026-10-26 · 15:00–15:45"),
  ).toBeTruthy();
});
it("retains notes and actual duration when its dialog closes and reopens", () => {
  const view = render(tree());
  fireEvent.change(screen.getByLabelText(/tutor\.attendance\.comments/), {
    target: { value: "Retained synthetic notes" },
  });
  fireEvent.change(screen.getByLabelText("tutor.attendance.end"), {
    target: { value: "16:00" },
  });
  view.rerender(tree(false));
  expect(screen.queryByRole("dialog")).toBeNull();
  view.rerender(tree());
  expect(
    screen.getByLabelText<HTMLTextAreaElement>(/tutor\.attendance\.comments/)
      .value,
  ).toBe("Retained synthetic notes");
  expect(
    screen.getByLabelText<HTMLInputElement>("tutor.attendance.end").value,
  ).toBe("16:00");
});
it("does not replace its roster/version snapshot on a background occurrence update", () => {
  const view = render(tree());
  fireEvent.change(screen.getByLabelText("tutor.attendance.start"), {
    target: { value: "14:20" },
  });
  view.rerender(
    tree(true, {
      ...attendanceOccurrence,
      version: 8,
      tutees: [{ id: "other", name: "Different Learner", excuse: null }],
    }),
  );
  expect(screen.getByText("Remaining Learner")).toBeTruthy();
  expect(screen.queryByText("Different Learner")).toBeNull();
  expect(
    screen.getByLabelText<HTMLInputElement>("tutor.attendance.start").value,
  ).toBe("14:20");
});
it("keeps extra and rescheduled provenance together without allowing either to be selected", () => {
  render(
    tree(true, { ...attendanceOccurrence, kind: "EXTRA", rescheduled: true }),
  );
  expect(screen.getByText("extra")).toBeTruthy();
  expect(screen.getByText("rescheduled")).toBeTruthy();
  expect(screen.queryByRole("option", { name: "extra" })).toBeNull();
});
it("keeps a failed draft editable and freezes pending and accepted evidence", () => {
  const view = render(tree());
  fireEvent.change(screen.getByLabelText(/tutor\.attendance\.comments/), {
    target: { value: "Retained notes" },
  });
  mocks.error = "Synthetic rejection";
  view.rerender(tree());
  expect(screen.getByRole("alert").textContent).toBe(mocks.error);
  expect(
    screen.getByLabelText<HTMLTextAreaElement>(/tutor\.attendance\.comments/)
      .value,
  ).toBe("Retained notes");
  mocks.pending = true;
  view.rerender(tree());
  expect(
    screen.getByLabelText(/tutor\.attendance\.comments/).closest("fieldset")
      ?.disabled,
  ).toBe(true);
  expect(
    screen.getByRole<HTMLButtonElement>("button", { name: "Close" }).disabled,
  ).toBe(true);
  mocks.pending = false;
  mocks.success = true;
  mocks.error = "";
  view.rerender(tree());
  expect(
    screen.getByLabelText(/tutor\.attendance\.comments/).closest("fieldset")
      ?.disabled,
  ).toBe(true);
  expect(
    screen.queryByRole("button", { name: "tutor.attendance.submitAnother" }),
  ).toBeNull();
});
it("keeps a saved receipt through read-only totals recovery", async () => {
  mocks.fetchMonthlyTotal.mockRejectedValueOnce(new Error("Refresh offline"));
  render(tree());
  await act(async () => mocks.submitOnSuccess?.());
  expect(screen.getByRole("alert").textContent).toContain(
    "tutor.tasks.savedRefreshError",
  );
  await act(async () =>
    fireEvent.click(screen.getByRole("button", { name: "tutor.tasks.retry" })),
  );
  expect(mocks.fetchMonthlyTotal).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("alert")).toBeNull();
});
it("keeps the five rating meanings and labelled actual attendance fields", () => {
  render(tree());
  expect(screen.getAllByRole("radio")).toHaveLength(25);
  for (const value of [1, 2, 3, 4, 5])
    expect(
      screen.getByText(`${value} · tutor.attendance.likert.${value}`),
    ).toBeTruthy();
  for (const key of ["tutorStatus", "start", "end", "comments", "roomUsed"])
    expect(
      screen.getByLabelText(new RegExp(`^tutor\\.attendance\\.${key}`)),
    ).toBeTruthy();
});
it("allows selecting any room in an attendance survey without a room-occupied confirmation prompt", () => {
  render(tree());
  const select = screen.getByLabelText<HTMLSelectElement>(
    "tutor.attendance.roomUsed",
  );
  expect(select.disabled).toBe(false);
  fireEvent.change(select, { target: { value: "room-1" } });
  expect(select.value).toBe("room-1");
});
it("shows no time warning before planned end and opens an Edit/Submit confirmation popup for submission warnings", async () => {
  mocks.checkWarnings.mockResolvedValue({
    warnings: [
      { code: "overlapping_attendance", detail: "Physics (15:00–15:45)" },
    ],
  });
  render(
    tree(true, {
      ...attendanceOccurrence,
      endsAt: new Date("2099-01-01T08:00:00Z"),
    }),
  );
  // No early-time warning banner on the planned day.
  expect(screen.queryByText("attendanceEarlyNotice")).toBeNull();
  for (const name of [
    "Preparedness",
    "Participation",
    "Understanding",
    "Behavior",
    "Progress",
  ]) {
    fireEvent.click(
      screen.getByRole("radio", {
        name: new RegExp(`rating${name}: 4`),
      }),
    );
  }
  fireEvent.change(screen.getByLabelText(/tutor\.attendance\.comments/), {
    target: { value: "Overlapping tutoring session" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: "tutor.attendance.submit" }),
  );
  await waitFor(() =>
    expect(screen.getByText("warningPopupTitle")).toBeTruthy(),
  );
  expect(
    screen.getByText("warningReason.overlapping_attendance_detail"),
  ).toBeTruthy();
  expect(screen.getByText("warningPopupHoldNote")).toBeTruthy();
  expect(mocks.mutate).not.toHaveBeenCalled();

  // Clicking Edit closes the popup without submitting.
  fireEvent.click(
    await screen.findByRole("button", { name: "warningPopupEdit" }),
  );
  await waitFor(() =>
    expect(screen.queryByText("warningPopupTitle")).toBeNull(),
  );
  expect(mocks.mutate).not.toHaveBeenCalled();

  // Re-submitting and clicking Submit in the popup commits the mutation.
  fireEvent.click(
    screen.getByRole("button", { name: "tutor.attendance.submit" }),
  );
  await waitFor(() =>
    expect(screen.getByText("warningPopupTitle")).toBeTruthy(),
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "warningPopupSubmit" }),
  );
  expect(mocks.mutate).toHaveBeenCalledTimes(1);
});

it("hides ratings and room fields when all tutees are absent and shows them when at least one is PRESENT", () => {
  render(tree());
  const ratingsLegend = screen
    .getByText("tutor.attendance.ratings")
    .closest("legend")!;
  expect(ratingsLegend.textContent).toContain("required");
  expect(screen.getByLabelText("tutor.attendance.roomUsed")).toBeTruthy();

  const tuteeSelect = screen.getByLabelText<HTMLSelectElement>(
    "Remaining Learner tutor.attendance.tuteeAttendance",
  );
  fireEvent.change(tuteeSelect, { target: { value: "UNEXCUSED_ABSENT" } });
  expect(screen.queryByText("tutor.attendance.ratings")).toBeNull();
  expect(screen.queryAllByRole("radio")).toHaveLength(0);
  expect(screen.queryByLabelText("tutor.attendance.roomUsed")).toBeNull();

  fireEvent.change(tuteeSelect, { target: { value: "PRESENT" } });
  expect(
    screen.getByText("tutor.attendance.ratings").closest("legend")?.textContent,
  ).toContain("required");
  expect(screen.getAllByRole("radio")).toHaveLength(25);
  expect(screen.getByLabelText("tutor.attendance.roomUsed")).toBeTruthy();
});

it("removes manual EXCUSED_ABSENT for non-excused tutees and enforces self-excuse rules for excused and pending tutees", () => {
  const view = render(tree());
  const nonExcusedSelect = screen.getByLabelText<HTMLSelectElement>(
    "Remaining Learner tutor.attendance.tuteeAttendance",
  );
  expect([...nonExcusedSelect.options].map((o) => o.value)).toEqual([
    "PRESENT",
    "UNEXCUSED_ABSENT",
  ]);
  view.unmount();

  const excusedView = render(
    tree(true, {
      ...attendanceOccurrence,
      tutees: [
        {
          id: "remaining",
          name: "Remaining Learner",
          excuse: {
            id: "ex-1",
            version: 1,
            status: "EXCUSED",
            isLate: false,
            reason: "Doctor appointment",
            submittedAt: new Date("2026-10-24T07:00:00Z"),
            reviewedAt: null,
            reviewNote: null,
          },
        },
      ],
    }),
  );
  const excusedSelect = screen.getByLabelText<HTMLSelectElement>(
    "Remaining Learner tutor.attendance.tuteeAttendance",
  );
  expect(excusedSelect.value).toBe("EXCUSED_ABSENT");
  expect([...excusedSelect.options].map((o) => o.value)).toEqual([
    "EXCUSED_ABSENT",
    "PRESENT",
  ]);
  expect(screen.getByText(/Doctor appointment/)).toBeTruthy();
  excusedView.unmount();

  render(
    tree(true, {
      ...attendanceOccurrence,
      tutees: [
        {
          id: "remaining",
          name: "Remaining Learner",
          excuse: {
            id: "ex-2",
            version: 1,
            status: "PENDING_TUTOR",
            isLate: true,
            reason: "Sudden fever",
            submittedAt: new Date("2026-10-26T06:00:00Z"),
            reviewedAt: null,
            reviewNote: null,
          },
        },
      ],
    }),
  );
  const pendingSelect = screen.getByLabelText<HTMLSelectElement>(
    "Remaining Learner tutor.attendance.tuteeAttendance",
  );
  expect([...pendingSelect.options].map((o) => o.value)).toEqual([
    "EXCUSED_ABSENT",
    "UNEXCUSED_ABSENT",
    "PRESENT",
  ]);
  expect(screen.getByText(/Sudden fever/)).toBeTruthy();
});

it("prompts via Edit/Submit popup when the tutor edits the time to an odd hour", async () => {
  render(tree());
  for (const name of [
    "Preparedness",
    "Participation",
    "Understanding",
    "Behavior",
    "Progress",
  ]) {
    fireEvent.click(
      screen.getByRole("radio", {
        name: new RegExp(`rating${name}: 4`),
      }),
    );
  }
  fireEvent.change(screen.getByLabelText("tutor.attendance.start"), {
    target: { value: "01:00" },
  });
  fireEvent.change(screen.getByLabelText("tutor.attendance.end"), {
    target: { value: "01:45" },
  });
  fireEvent.change(screen.getByLabelText(/tutor\.attendance\.comments/), {
    target: { value: "Late night session" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: "tutor.attendance.submit" }),
  );
  await waitFor(() =>
    expect(screen.getByText("warningPopupTitle")).toBeTruthy(),
  );
  expect(screen.getByText("attendanceOddTimeWarning")).toBeTruthy();
  expect(screen.queryByText("warningPopupHoldNote")).toBeNull();
  expect(mocks.mutate).not.toHaveBeenCalled();
  fireEvent.click(
    await screen.findByRole("button", { name: "warningPopupSubmit" }),
  );
  expect(mocks.mutate).toHaveBeenCalledTimes(1);
});

it("invalidates tutor history, schedule history, and discipline caches after saving attendance", async () => {
  render(tree());
  await act(async () => mocks.submitOnSuccess?.());
  expect(mocks.fetchMonthlyTotal).toHaveBeenCalledOnce();
  expect(mocks.invalidateAgenda).toHaveBeenCalledOnce();
  expect(mocks.invalidateAgendaHistory).toHaveBeenCalledOnce();
  expect(mocks.invalidateTutorRecords).toHaveBeenCalledOnce();
  expect(mocks.invalidateTutorDetails).toHaveBeenCalledOnce();
  expect(mocks.invalidateDiscipline).toHaveBeenCalledOnce();
});

it("gives disciplinary-card reasons persistent visible labels with FieldRequirement outside FieldError (#1025, #1041)", async () => {
  mocks.disciplineFeature = true;
  render(tree());

  const cardSelect = screen.getByLabelText<HTMLSelectElement>(
    "Remaining Learner tutor.attendance.cardsTitle",
  );
  fireEvent.change(cardSelect, { target: { value: "YELLOW" } });

  const reasonInputs = screen.getAllByLabelText<HTMLInputElement>(
    /Remaining Learner tutor\.attendance\.reasonRequired/,
  );
  expect(reasonInputs).toHaveLength(1);
  for (const input of reasonInputs) {
    expect(input.getAttribute("placeholder")).toBeNull();
    const label = document.querySelector<HTMLLabelElement>(
      `label[for="${input.id}"]`,
    );
    expect(label).not.toBeNull();
    expect(label?.textContent).toContain("required");
  }

  // Trigger validation errors and ensure no <FieldError> alert is inside a <label>.
  fireEvent.click(
    screen.getByRole("button", { name: "tutor.attendance.submit" }),
  );
  await waitFor(() => {
    for (const input of reasonInputs) {
      expect(input.getAttribute("aria-invalid")).toBe("true");
    }
  });
  for (const input of reasonInputs) {
    const errId = input.getAttribute("aria-describedby");
    expect(errId).toBeTruthy();
    const errEl = document.getElementById(errId!);
    expect(errEl).toBeTruthy();
    expect(errEl?.getAttribute("role")).toBeNull();
    expect(errEl?.closest("label")).toBeNull();
  }
});

it("rejects whitespace-only comments, highlights and focuses #attendance-end when endMin <= startMin, and resets attempted on close/reopen (#1220)", async () => {
  const view = render(tree());
  for (const name of [
    "Preparedness",
    "Participation",
    "Understanding",
    "Behavior",
    "Progress",
  ]) {
    fireEvent.click(
      screen.getByRole("radio", {
        name: new RegExp(`rating${name}: 4`),
      }),
    );
  }
  const commentsInput = screen.getByLabelText<HTMLTextAreaElement>(
    /tutor\.attendance\.comments/,
  );
  // Whitespace-only comment must fail client validation without calling submitAttendance.
  fireEvent.change(commentsInput, { target: { value: "    " } });
  fireEvent.click(
    screen.getByRole("button", { name: "tutor.attendance.submit" }),
  );
  await waitFor(() =>
    expect(commentsInput.getAttribute("aria-invalid")).toBe("true"),
  );
  expect(mocks.mutate).not.toHaveBeenCalled();

  // Fix comments, but set endTime <= startTime -> highlights and focuses #attendance-end.
  fireEvent.change(commentsInput, { target: { value: "Good progress" } });
  const startInput = screen.getByLabelText<HTMLInputElement>(
    "tutor.attendance.start",
  );
  const endInput = screen.getByLabelText<HTMLInputElement>(
    "tutor.attendance.end",
  );
  fireEvent.change(startInput, { target: { value: "16:00" } });
  fireEvent.change(endInput, { target: { value: "15:30" } });
  fireEvent.click(
    screen.getByRole("button", { name: "tutor.attendance.submit" }),
  );
  await waitFor(() => {
    expect(endInput.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(endInput);
  });
  expect(screen.getByText("invalidTimeRange")).toBeTruthy();
  expect(mocks.mutate).not.toHaveBeenCalled();

  // Closing and reopening dialog resets attempted validation highlights.
  view.rerender(tree(false));
  view.rerender(tree(true));
  const reopenedEnd = screen.getByLabelText<HTMLInputElement>(
    "tutor.attendance.end",
  );
  expect(reopenedEnd.getAttribute("aria-invalid")).toBeNull();
});

it("auto-hides time, room, and rating fields for TUTOR_ABSENT or all-tutees-absent, preserves edited time draft when returning to held, and skips odd-time prompts", async () => {
  render(
    tree(true, {
      ...attendanceOccurrence,
      tutees: [
        {
          id: "tutee-1",
          name: "First Learner",
          excuse: {
            id: "ex-first",
            version: 1,
            status: "PENDING_TUTOR",
            isLate: true,
            reason: "Sick",
            submittedAt: new Date("2026-10-26T06:00:00Z"),
            reviewedAt: null,
            reviewNote: null,
          },
        },
        { id: "tutee-2", name: "Second Learner", excuse: null },
      ],
    }),
  );

  // Edit time to an odd hour first so we can verify draft preservation and odd-hour suppression.
  fireEvent.change(screen.getByLabelText("tutor.attendance.start"), {
    target: { value: "01:00" },
  });
  fireEvent.change(screen.getByLabelText("tutor.attendance.end"), {
    target: { value: "01:45" },
  });

  // Switching tutor to TUTOR_ABSENT hides time, room, and rating fields cleanly.
  fireEvent.change(screen.getByLabelText("tutor.attendance.tutorStatus"), {
    target: { value: "TUTOR_ABSENT" },
  });
  expect(screen.queryByLabelText("tutor.attendance.start")).toBeNull();
  expect(screen.queryByLabelText("tutor.attendance.end")).toBeNull();
  expect(screen.queryByLabelText("tutor.attendance.roomUsed")).toBeNull();
  expect(screen.queryAllByRole("radio")).toHaveLength(0);

  // Switching tutor back to PRESENT restores time, room, ratings, and draft values.
  fireEvent.change(screen.getByLabelText("tutor.attendance.tutorStatus"), {
    target: { value: "PRESENT" },
  });
  expect(
    screen.getByLabelText<HTMLInputElement>("tutor.attendance.start").value,
  ).toBe("01:00");
  expect(
    screen.getByLabelText<HTMLInputElement>("tutor.attendance.end").value,
  ).toBe("01:45");
  expect(screen.getAllByRole("radio")).toHaveLength(25);

  // Approving First Learner's late excuse keeps time, room, and ratings visible while Second Learner is PRESENT.
  fireEvent.change(
    screen.getByLabelText("First Learner tutor.attendance.tuteeAttendance"),
    { target: { value: "EXCUSED_ABSENT" } },
  );
  expect(screen.getByLabelText("tutor.attendance.start")).toBeTruthy();
  expect(screen.getAllByRole("radio")).toHaveLength(25);

  // Marking the second tutee absent hides time, room, and ratings cleanly.
  fireEvent.change(
    screen.getByLabelText("Second Learner tutor.attendance.tuteeAttendance"),
    { target: { value: "UNEXCUSED_ABSENT" } },
  );
  expect(screen.queryByLabelText("tutor.attendance.start")).toBeNull();
  expect(screen.queryByLabelText("tutor.attendance.end")).toBeNull();
  expect(screen.queryByLabelText("tutor.attendance.roomUsed")).toBeNull();
  expect(screen.queryAllByRole("radio")).toHaveLength(0);

  // Submitting all-absent does not open odd-hour confirmation popup and sends 00:00–00:00 with stripped ratings/room.
  fireEvent.change(screen.getByLabelText(/tutor\.attendance\.comments/), {
    target: { value: "No students attended" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: "tutor.attendance.submit" }),
  );
  await waitFor(() => expect(mocks.mutate).toHaveBeenCalledTimes(1));
  expect(screen.queryByText("warningPopupTitle")).toBeNull();
  expect(mocks.checkWarnings).toHaveBeenCalledWith(
    expect.objectContaining({
      tutorStatus: "PRESENT",
      tuteeStatuses: ["EXCUSED_ABSENT", "UNEXCUSED_ABSENT"],
      startMin: 0,
      endMin: 0,
      actualRoomId: null,
      online: false,
    }),
    expect.anything(),
  );
  expect(mocks.mutate).toHaveBeenCalledWith(
    expect.objectContaining({
      startMin: 0,
      endMin: 0,
      actualRoomId: null,
      online: false,
      ratingPreparedness: undefined,
      ratingParticipation: undefined,
      ratingUnderstanding: undefined,
      ratingBehavior: undefined,
      ratingProgress: undefined,
    }),
  );
});

it("links missing rating radiogroups to FieldError via aria-describedby and focuses the first missing rating radio", async () => {
  render(tree());
  fireEvent.change(screen.getByLabelText(/tutor\.attendance\.comments/), {
    target: { value: "Good session" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: "tutor.attendance.submit" }),
  );
  await waitFor(() => {
    const groups = screen.getAllByRole("radiogroup");
    expect(groups).toHaveLength(5);
    expect(groups[0]?.getAttribute("data-invalid")).toBe("true");
    const errId = groups[0]?.getAttribute("aria-describedby");
    expect(errId).toBeTruthy();
    expect(document.getElementById(errId!)?.textContent).toBe("selectRating");
    expect(document.activeElement).toBe(
      screen.getByRole("radio", {
        name: /ratingPreparedness: 1/,
      }),
    );
  });
  expect(mocks.mutate).not.toHaveBeenCalled();
});

it("wires TUTOR_ABSENT FieldError via aria-describedby and disables selects while pending", async () => {
  const view = render(tree());
  const statusSelect = screen.getByLabelText<HTMLSelectElement>(
    "tutor.attendance.tutorStatus",
  );
  fireEvent.change(statusSelect, { target: { value: "TUTOR_ABSENT" } });
  fireEvent.change(screen.getByLabelText(/tutor\.attendance\.comments/), {
    target: { value: "Sick day" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: "tutor.attendance.submit" }),
  );
  const absentReason = screen.getByLabelText<HTMLInputElement>(
    /tutor\.attendance\.tutorAbsentReason/,
  );
  await waitFor(() =>
    expect(absentReason.getAttribute("aria-invalid")).toBe("true"),
  );
  const errId = absentReason.getAttribute("aria-describedby");
  expect(errId).toBe("attendance-tutor-absent-error");
  expect(document.getElementById(errId!)?.closest("label")).toBeNull();
  expect(document.getElementById(errId!)?.textContent).toBe(
    "tutor.attendance.errors.absenceReason",
  );

  mocks.pending = true;
  view.rerender(tree());
  expect(statusSelect.matches(":disabled")).toBe(true);
});

it("renders the localized no-time intro without 00:00–00:00 for non-held session warnings while retaining start–end for held sessions (#1380)", async () => {
  const { default: enMessages } = await import("../../../../messages/en.json");
  const { createTranslator } =
    await vi.importActual<typeof NextIntl>("next-intl");
  const realPlanning = createTranslator({
    locale: "en",
    messages: enMessages,
    namespace: "sessionPlanning",
  });
  mocks.formatTranslation = (namespace, key, values) => {
    if (
      namespace === "sessionPlanning" &&
      (key === "warningPopupIntro" || key === "warningPopupIntroNoSession")
    ) {
      return realPlanning(
        key,
        values as Record<string, string | number | Date> | undefined,
      );
    }
    return key;
  };
  mocks.checkWarnings.mockResolvedValue({
    warnings: [{ code: "stale_cohort_version" }],
  });

  // 1) TUTOR_ABSENT (non-held) with non-time warning -> renders no-time intro and NEVER shows 00:00–00:00.
  const absentView = render(tree());
  fireEvent.change(screen.getByLabelText("tutor.attendance.tutorStatus"), {
    target: { value: "TUTOR_ABSENT" },
  });
  fireEvent.change(
    screen.getByLabelText(/tutor\.attendance\.tutorAbsentReason/),
    { target: { value: "Out sick" } },
  );
  fireEvent.change(screen.getByLabelText(/tutor\.attendance\.comments/), {
    target: { value: "Tutor absent today" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: "tutor.attendance.submit" }),
  );

  await waitFor(() =>
    expect(screen.getByText("warningPopupTitle")).toBeTruthy(),
  );
  const absentDialog = screen.getByText("warningPopupTitle").closest("dialog")!;
  expect(absentDialog.textContent).toContain(
    "You are submitting attendance for Mathematics + Physics (2026-10-26).",
  );
  expect(absentDialog.textContent).not.toContain("00:00");
  absentView.unmount();

  // 2) All tutees absent (non-held) with non-time warning -> also omits 00:00–00:00.
  const allAbsentView = render(tree());
  fireEvent.change(
    screen.getByLabelText(
      "Remaining Learner tutor.attendance.tuteeAttendance",
    ),
    { target: { value: "UNEXCUSED_ABSENT" } },
  );
  fireEvent.change(screen.getByLabelText(/tutor\.attendance\.comments/), {
    target: { value: "Tutee did not arrive" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: "tutor.attendance.submit" }),
  );
  await waitFor(() =>
    expect(screen.getByText("warningPopupTitle")).toBeTruthy(),
  );
  const allAbsentDialog = screen
    .getByText("warningPopupTitle")
    .closest("dialog")!;
  expect(allAbsentDialog.textContent).toContain(
    "You are submitting attendance for Mathematics + Physics (2026-10-26).",
  );
  expect(allAbsentDialog.textContent).not.toContain("00:00");
  allAbsentView.unmount();

  // 3) Held session with warning -> retains actual start–end window.
  render(tree());
  for (const name of [
    "Preparedness",
    "Participation",
    "Understanding",
    "Behavior",
    "Progress",
  ]) {
    fireEvent.click(
      screen.getByRole("radio", { name: new RegExp(`rating${name}: 4`) }),
    );
  }
  fireEvent.change(screen.getByLabelText(/tutor\.attendance\.comments/), {
    target: { value: "Held session" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: "tutor.attendance.submit" }),
  );
  await waitFor(() =>
    expect(screen.getByText("warningPopupTitle")).toBeTruthy(),
  );
  const heldDialog = screen.getByText("warningPopupTitle").closest("dialog")!;
  expect(heldDialog.textContent).toContain(
    "You are submitting attendance for Mathematics + Physics (2026-10-26 15:00–15:45).",
  );
});

it("disambiguates Start/End Now buttons, collapses Disciplinary Cards until used, and gates Record next overdue on successful refresh", async () => {
  mocks.disciplineFeature = true;
  const onOpenNextOverdue = vi.fn();
  const onClose = vi.fn();
  const renderForm = () => (
    <AttendanceForm
      occurrence={attendanceOccurrence}
      open
      onClose={onClose}
      hasNextOverdue
      onOpenNextOverdue={onOpenNextOverdue}
    />
  );
  const view = render(renderForm());

  // Both Now buttons have distinct Start/End aria-labels.
  expect(
    screen.getByRole("button", { name: "tutor.attendance.setStartNow" }),
  ).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "tutor.attendance.setEndNow" }),
  ).toBeTruthy();

  // Disciplinary cards disclosure starts collapsed and auto-opens when a card is selected.
  const cardsDetails = screen
    .getByText("tutor.attendance.cardsTitle", { selector: "summary" })
    .closest("details")!;
  expect(cardsDetails.open).toBe(false);
  fireEvent.change(
    screen.getByLabelText("Remaining Learner tutor.attendance.cardsTitle"),
    { target: { value: "YELLOW" } },
  );
  expect(cardsDetails.open).toBe(true);

  // Record next overdue CTA stays hidden when refresh fails, and appears only after refresh succeeds.
  mocks.fetchMonthlyTotal.mockRejectedValueOnce(new Error("Refresh failed"));
  mocks.success = true;
  view.rerender(renderForm());
  await act(async () => mocks.submitOnSuccess?.());
  expect(
    screen.queryByRole("button", {
      name: "tutor.attendance.recordNextOverdue",
    }),
  ).toBeNull();

  mocks.fetchMonthlyTotal.mockResolvedValueOnce(undefined);
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "tutor.tasks.retry" }));
  });
  const nextOverdueBtn = screen.getByRole("button", {
    name: "tutor.attendance.recordNextOverdue",
  });
  fireEvent.click(nextOverdueBtn);
  expect(onOpenNextOverdue).toHaveBeenCalledOnce();
});
