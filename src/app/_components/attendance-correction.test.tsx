// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

type CorrectionRecordFixture = {
  id: string;
  mergeGroupId: string | null;
  updatedAt: Date;
  date: Date;
  startMin: number;
  endMin: number;
  tutorStatus: "PRESENT" | "RESCHEDULED" | "EXTRA" | "TUTOR_ABSENT";
  online: boolean;
  actualRoomId: string | null;
  tutees: {
    tuteeId: string;
    status: "PRESENT" | "EXCUSED_ABSENT" | "UNEXCUSED_ABSENT";
    absenceReason: string | null;
    tutee: { englishName: string };
  }[];
  tutorAbsentReason: string | null;
  comments: string;
  ratingPreparedness: number | null;
  ratingParticipation: number | null;
  ratingUnderstanding: number | null;
  ratingBehavior: number | null;
  ratingProgress: number | null;
  planningCohort: { startMin: number; endMin: number } | null;
  timeSlot: { startMin: number; endMin: number } | null;
  pairing: { subject: string; startMin: number; endMin: number };
};

const state = vi.hoisted((): {
  rooms: { id: string; name: string }[] | undefined;
  mutate: ReturnType<typeof vi.fn>;
  reset: ReturnType<typeof vi.fn>;
  record: CorrectionRecordFixture;
} => ({
  rooms: undefined,
  mutate: vi.fn(),
  reset: vi.fn(),
  record: {
    id: "session",
    mergeGroupId: null,
    updatedAt: new Date("2026-09-07"),
    date: new Date("2026-09-07"),
    startMin: 930,
    endMin: 990,
    tutorStatus: "PRESENT",
    online: false,
    actualRoomId: "second-room",
    tutees: [],
    tutorAbsentReason: null,
    comments: "",
    ratingPreparedness: 4,
    ratingParticipation: 4,
    ratingUnderstanding: 4,
    ratingBehavior: 4,
    ratingProgress: 4,
    planningCohort: { startMin: 900, endMin: 945 },
    timeSlot: null,
    pairing: { subject: "Math", startMin: 900, endMin: 945 },
  },
}));
vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string) => key,
}));
vi.mock("~/trpc/react", () => ({
  api: {
    useUtils: () => ({
      admin: {
        sessions: { invalidate: vi.fn() },
        auditLog: { invalidate: vi.fn() },
        auditLogPage: { invalidate: vi.fn() },
      },
      corrections: { attendance: { invalidate: vi.fn() } },
    }),
    corrections: {
      attendance: {
        useQuery: () => ({
          data: [state.record],
        }),
      },
      correctAttendance: {
        useMutation: () => ({
          mutate: state.mutate,
          reset: state.reset,
          isPending: false,
          error: null,
        }),
      },
    },
    admin: {
      rooms: {
        useQuery: () => ({ data: state.rooms, isLoading: !state.rooms }),
      },
    },
  },
}));
import { AttendanceCorrection } from "./attendance-correction";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  state.rooms = undefined;
  state.mutate.mockReset();
  state.reset.mockReset();
  state.record = {
    id: "session",
    mergeGroupId: null,
    updatedAt: new Date("2026-09-07"),
    date: new Date("2026-09-07"),
    startMin: 930,
    endMin: 990,
    tutorStatus: "PRESENT",
    online: false,
    actualRoomId: "second-room",
    tutees: [],
    tutorAbsentReason: null,
    comments: "",
    ratingPreparedness: 4,
    ratingParticipation: 4,
    ratingUnderstanding: 4,
    ratingBehavior: 4,
    ratingProgress: 4,
    planningCohort: { startMin: 900, endMin: 945 },
    timeSlot: null,
    pairing: { subject: "Math", startMin: 900, endMin: 945 },
  };
});
it("waits for room options before initializing the recorded room selection", () => {
  const view = render(<AttendanceCorrection id="session" />);
  expect(screen.queryByRole("combobox", { name: "room" })).toBeNull();
  state.rooms = [
    { id: "first-room", name: "A101" },
    { id: "second-room", name: "B201" },
  ];
  view.rerender(<AttendanceCorrection id="session" />);
  expect(
    screen.getByRole<HTMLSelectElement>("combobox", { name: "room" }).value,
  ).toBe("second-room");
  const form = view.container.querySelector("form");
  expect(form?.classList.contains("warning-surface")).toBe(true);
  expect(form?.classList.contains("border")).toBe(true);
});

it("auto-hides time, room, and rating fields and submits 00:00–00:00 when corrected to TUTOR_ABSENT or all tutees absent, and prefills planned time when reopening a 00:00–00:00 record as held", () => {
  vi.useFakeTimers();
  state.rooms = [{ id: "second-room", name: "B201" }];
  state.record = {
    ...state.record,
    startMin: 0,
    endMin: 0,
    tutorStatus: "TUTOR_ABSENT",
    tutorAbsentReason: "Sick",
    tutees: [
      {
        tuteeId: "t1",
        status: "PRESENT",
        absenceReason: null,
        tutee: { englishName: "Alice" },
      },
    ],
  };

  const view = render(<AttendanceCorrection id="session" />);
  expect(screen.queryByLabelText("start")).toBeNull();
  expect(screen.queryByLabelText("end")).toBeNull();
  expect(screen.queryByRole("combobox", { name: "room" })).toBeNull();
  expect(screen.queryAllByRole("radio")).toHaveLength(0);

  // Switch back to PRESENT -> time, room, and rating radios reappear with planned cohort 15:00–15:45.
  fireEvent.change(screen.getByLabelText("tutorStatus"), {
    target: { value: "PRESENT" },
  });
  expect(screen.getByLabelText<HTMLInputElement>("start").value).toBe("15:00");
  expect(screen.getByLabelText<HTMLInputElement>("end").value).toBe("15:45");
  expect(screen.getByRole("combobox", { name: "room" })).toBeTruthy();
  expect(screen.getAllByRole("radio")).toHaveLength(25);

  // Mark sole tutee UNEXCUSED_ABSENT -> time, room, and ratings hide again and submit 0..0 + null ratings/room.
  fireEvent.change(screen.getByLabelText("Alice studentStatus"), {
    target: { value: "UNEXCUSED_ABSENT" },
  });
  expect(screen.queryByLabelText("start")).toBeNull();
  expect(screen.queryByLabelText("end")).toBeNull();
  expect(screen.queryByRole("combobox", { name: "room" })).toBeNull();
  expect(screen.queryAllByRole("radio")).toHaveLength(0);

  fireEvent.change(screen.getByLabelText("reason"), {
    target: { value: "Student no-show" },
  });
  act(() => {
    vi.advanceTimersByTime(10_000);
  });
  fireEvent.submit(view.container.querySelector("form")!);
  expect(state.mutate).toHaveBeenCalledWith(
    expect.objectContaining({
      tutorStatus: "PRESENT",
      startMin: 0,
      endMin: 0,
      online: false,
      actualRoomId: null,
      ratingPreparedness: null,
      ratingParticipation: null,
      ratingUnderstanding: null,
      ratingBehavior: null,
      ratingProgress: null,
      tutees: [{ tuteeId: "t1", status: "UNEXCUSED_ABSENT", absenceReason: null }],
    }),
  );
});

it("normalizes hidden excused-absence tutee rows when correcting to TUTOR_ABSENT and preserves controlled drafts across toggles", () => {
  vi.useFakeTimers();
  state.rooms = [
    { id: "first-room", name: "A101" },
    { id: "second-room", name: "B201" },
  ];
  state.record = {
    ...state.record,
    startMin: 900,
    endMin: 945,
    tutorStatus: "PRESENT",
    actualRoomId: "second-room",
    tutees: [
      {
        tuteeId: "t1",
        status: "EXCUSED_ABSENT",
        absenceReason: "Doctor note",
        tutee: { englishName: "Alice" },
      },
      {
        tuteeId: "t2",
        status: "PRESENT",
        absenceReason: null,
        tutee: { englishName: "Bob" },
      },
    ],
  };

  const view = render(<AttendanceCorrection id="session" />);
  // Distinct per-tutee accessible labels, excused reason visible only for EXCUSED_ABSENT, ratings required when held.
  expect(screen.getByLabelText("Alice absence")).toBeTruthy();
  expect(screen.queryByLabelText("Bob absence")).toBeNull();
  const bobSelect = screen.getByLabelText<HTMLSelectElement>("Bob studentStatus");
  fireEvent.change(bobSelect, { target: { value: "EXCUSED_ABSENT" } });
  expect(screen.getByLabelText("Bob absence")).toBeTruthy();
  fireEvent.change(bobSelect, { target: { value: "PRESENT" } });
  expect(screen.queryByLabelText("Bob absence")).toBeNull();
  expect(view.container.querySelector("form")?.noValidate).toBe(true);
  expect(
    screen.getByText("ratings").closest("legend")?.textContent,
  ).toContain("required");
  expect(
    screen.getByRole<HTMLInputElement>("radio", {
      name: /ratingPreparedness: 4/,
    }).required,
  ).toBe(false);
  expect(screen.queryByLabelText("absence")).toBeNull();

  // Edit time and switch to TUTOR_ABSENT -> toggle back -> edited draft survives.
  fireEvent.change(screen.getByLabelText("start"), {
    target: { value: "16:00" },
  });
  fireEvent.change(screen.getByLabelText("tutorStatus"), {
    target: { value: "TUTOR_ABSENT" },
  });
  expect(screen.queryByLabelText("Alice studentStatus")).toBeNull();
  expect(screen.getByLabelText("absence")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("absence"), {
    target: { value: "Out sick" },
  });

  fireEvent.change(screen.getByLabelText("tutorStatus"), {
    target: { value: "PRESENT" },
  });
  expect(screen.getByLabelText<HTMLInputElement>("start").value).toBe("16:00");
  expect(screen.getByLabelText<HTMLInputElement>("Alice absence").value).toBe(
    "Doctor note",
  );

  // Switch back to TUTOR_ABSENT and submit -> tutees normalized to PRESENT with null absenceReason so server validation passes.
  fireEvent.change(screen.getByLabelText("tutorStatus"), {
    target: { value: "TUTOR_ABSENT" },
  });
  expect(screen.getByLabelText<HTMLInputElement>("absence").value).toBe(
    "Out sick",
  );
  fireEvent.change(screen.getByLabelText("reason"), {
    target: { value: "Tutor called in sick" },
  });
  act(() => {
    vi.advanceTimersByTime(10_000);
  });
  fireEvent.submit(view.container.querySelector("form")!);
  expect(state.mutate).toHaveBeenCalledWith(
    expect.objectContaining({
      tutorStatus: "TUTOR_ABSENT",
      tutorAbsentReason: "Out sick",
      startMin: 0,
      endMin: 0,
      online: false,
      actualRoomId: null,
      tutees: [
        { tuteeId: "t1", status: "PRESENT", absenceReason: null },
        { tuteeId: "t2", status: "PRESENT", absenceReason: null },
      ],
    }),
  );
});

it("validates missing ratings and correction reason client-side via useFormValidation, sets data-invalid/aria-describedby, focuses first invalid control, and clears errors as fixed (#1378)", () => {
  vi.useFakeTimers();
  state.rooms = [{ id: "second-room", name: "B201" }];
  state.record = {
    ...state.record,
    startMin: 900,
    endMin: 945,
    tutorStatus: "PRESENT",
    ratingPreparedness: null,
    ratingUnderstanding: null,
    ratingParticipation: 4,
    ratingBehavior: 4,
    ratingProgress: 4,
    tutees: [
      {
        tuteeId: "t1",
        status: "PRESENT",
        absenceReason: null,
        tutee: { englishName: "Alice" },
      },
    ],
  };

  const view = render(<AttendanceCorrection id="session" />);
  const form = view.container.querySelector("form")!;
  expect(form.noValidate).toBe(true);
  for (const radio of screen.getAllByRole<HTMLInputElement>("radio")) {
    expect(radio.required).toBe(false);
  }

  act(() => {
    vi.advanceTimersByTime(10_000);
  });

  // Submit with 2 missing ratings and empty reason -> blocks mutation and marks invalid controls.
  fireEvent.submit(form);
  expect(state.mutate).not.toHaveBeenCalled();

  const groups = screen.getAllByRole("radiogroup");
  expect(groups).toHaveLength(5);
  // Ratings order: Preparedness, Understanding, Participation, Behavior, Progress.
  expect(groups[0]?.getAttribute("data-invalid")).toBe("true");
  expect(groups[0]?.getAttribute("aria-invalid")).toBe("true");
  expect(groups[1]?.getAttribute("data-invalid")).toBe("true");
  expect(groups[1]?.getAttribute("aria-invalid")).toBe("true");
  expect(groups[2]?.getAttribute("data-invalid")).toBeNull();
  expect(groups[3]?.getAttribute("data-invalid")).toBeNull();
  expect(groups[4]?.getAttribute("data-invalid")).toBeNull();

  const firstRatingErrId = groups[0]?.getAttribute("aria-describedby");
  expect(firstRatingErrId).toBeTruthy();
  const firstRatingErr = document.getElementById(firstRatingErrId!);
  expect(firstRatingErr?.textContent).toBe("selectRating");
  expect(firstRatingErr?.closest("label")).toBeNull();
  expect(document.activeElement).toBe(
    screen.getByRole("radio", { name: /ratingPreparedness: 1/ }),
  );

  const reason = screen.getByLabelText<HTMLTextAreaElement>("reason");
  expect(reason.getAttribute("aria-invalid")).toBe("true");
  const reasonErrId = reason.getAttribute("aria-describedby");
  expect(reasonErrId).toBeTruthy();
  const reasonErr = document.getElementById(reasonErrId!);
  expect(reasonErr?.textContent).toBe("enterReason");
  expect(reasonErr?.closest("label")).toBeNull();

  // Selecting Preparedness clears its error immediately; next submit focuses Understanding.
  fireEvent.click(screen.getByRole("radio", { name: /ratingPreparedness: 5/ }));
  expect(groups[0]?.getAttribute("data-invalid")).toBeNull();
  expect(groups[0]?.getAttribute("aria-invalid")).toBeNull();
  expect(document.getElementById(firstRatingErrId!)).toBeNull();

  fireEvent.submit(form);
  expect(state.mutate).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(
    screen.getByRole("radio", { name: /ratingUnderstanding: 1/ }),
  );

  // Selecting Understanding clears its error; whitespace-only reason stays invalid and gets focus.
  fireEvent.click(
    screen.getByRole("radio", { name: /ratingUnderstanding: 3/ }),
  );
  expect(groups[1]?.getAttribute("data-invalid")).toBeNull();
  fireEvent.change(reason, { target: { value: "   " } });
  fireEvent.submit(form);
  expect(state.mutate).not.toHaveBeenCalled();
  expect(reason.getAttribute("aria-invalid")).toBe("true");
  expect(document.activeElement).toBe(reason);

  // Fixing reason clears error and permits submission.
  fireEvent.change(reason, { target: { value: "Completed ratings" } });
  expect(reason.getAttribute("aria-invalid")).toBeNull();
  fireEvent.submit(form);
  expect(state.mutate).toHaveBeenCalledWith(
    expect.objectContaining({
      reason: "Completed ratings",
      ratingPreparedness: 5,
      ratingUnderstanding: 3,
    }),
  );
});

it("blocks 00:00–00:00 and inverted times when held and validates date and absence reasons client-side (#1378)", () => {
  vi.useFakeTimers();
  state.rooms = [{ id: "second-room", name: "B201" }];
  state.record = {
    ...state.record,
    startMin: 0,
    endMin: 0,
    tutorStatus: "TUTOR_ABSENT",
    tutorAbsentReason: "",
    planningCohort: null,
    timeSlot: null,
    pairing: { subject: "Math", startMin: 0, endMin: 0 },
    tutees: [
      {
        tuteeId: "t1",
        status: "PRESENT",
        absenceReason: null,
        tutee: { englishName: "Alice" },
      },
    ],
  };

  const view = render(<AttendanceCorrection id="session" />);
  const form = view.container.querySelector("form")!;
  act(() => {
    vi.advanceTimersByTime(10_000);
  });

  fireEvent.change(screen.getByLabelText("reason"), {
    target: { value: "Admin update" },
  });

  // 1) TUTOR_ABSENT with missing tutor absence reason -> blocked & focused.
  fireEvent.submit(form);
  expect(state.mutate).not.toHaveBeenCalled();
  const tutorAbsence = screen.getByLabelText<HTMLInputElement>("absence");
  expect(tutorAbsence.getAttribute("aria-invalid")).toBe("true");
  expect(document.activeElement).toBe(tutorAbsence);
  const tutorAbsenceErr = document.getElementById(
    tutorAbsence.getAttribute("aria-describedby")!,
  );
  expect(tutorAbsenceErr?.textContent).toBe("errors.absenceReason");
  expect(tutorAbsenceErr?.closest("label")).toBeNull();

  // 2) Switch to PRESENT on a 00:00–00:00 record with no planned window -> blocks 00:00–00:00.
  fireEvent.change(screen.getByLabelText("tutorStatus"), {
    target: { value: "PRESENT" },
  });
  const startInput = screen.getByLabelText<HTMLInputElement>("start");
  const endInput = screen.getByLabelText<HTMLInputElement>("end");
  expect(startInput.value).toBe("00:00");
  expect(endInput.value).toBe("00:00");

  fireEvent.submit(form);
  expect(state.mutate).not.toHaveBeenCalled();
  expect(endInput.getAttribute("aria-invalid")).toBe("true");
  expect(document.activeElement).toBe(endInput);
  const endErr = document.getElementById(
    endInput.getAttribute("aria-describedby")!,
  );
  expect(endErr?.textContent).toBe("invalidTimeRange");
  expect(endErr?.closest("label")).toBeNull();

  // 3) Inverted times (16:00–15:30) -> still blocked with invalidTimeRange.
  fireEvent.change(startInput, { target: { value: "16:00" } });
  fireEvent.change(endInput, { target: { value: "15:30" } });
  fireEvent.submit(form);
  expect(state.mutate).not.toHaveBeenCalled();
  expect(endInput.getAttribute("aria-invalid")).toBe("true");
  expect(document.activeElement).toBe(endInput);

  // 4) Valid time range clears error immediately.
  fireEvent.change(startInput, { target: { value: "15:00" } });
  fireEvent.change(endInput, { target: { value: "15:45" } });
  expect(endInput.getAttribute("aria-invalid")).toBeNull();

  // 5) Missing date -> blocked, marked invalid, and focused.
  const dateInput = screen.getByLabelText<HTMLInputElement>("date");
  fireEvent.change(dateInput, { target: { value: "" } });
  fireEvent.submit(form);
  expect(state.mutate).not.toHaveBeenCalled();
  expect(dateInput.getAttribute("aria-invalid")).toBe("true");
  expect(document.activeElement).toBe(dateInput);
  expect(
    document.getElementById(dateInput.getAttribute("aria-describedby")!)
      ?.textContent,
  ).toBe("selectDate");
  fireEvent.change(dateInput, { target: { value: "2026-09-07" } });
  expect(dateInput.getAttribute("aria-invalid")).toBeNull();

  // 6) Excused tutee absence without reason -> blocked & focused; fixing allows submit.
  fireEvent.change(screen.getByLabelText("Alice studentStatus"), {
    target: { value: "EXCUSED_ABSENT" },
  });
  const aliceAbsence = screen.getByLabelText<HTMLInputElement>("Alice absence");
  fireEvent.submit(form);
  expect(state.mutate).not.toHaveBeenCalled();
  expect(aliceAbsence.getAttribute("aria-invalid")).toBe("true");
  expect(document.activeElement).toBe(aliceAbsence);
  expect(
    document.getElementById(aliceAbsence.getAttribute("aria-describedby")!)
      ?.textContent,
  ).toBe("enterReason");

  fireEvent.change(aliceAbsence, { target: { value: "Medical leave" } });
  expect(aliceAbsence.getAttribute("aria-invalid")).toBeNull();
  fireEvent.submit(form);
  expect(state.mutate).toHaveBeenCalledTimes(1);
});
