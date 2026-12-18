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
  record: CorrectionRecordFixture;
} => ({
  rooms: undefined,
  mutate: vi.fn(),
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
  expect(
    screen.getByRole<HTMLInputElement>("radio", {
      name: /ratingPreparedness: 4/,
    }).required,
  ).toBe(true);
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
