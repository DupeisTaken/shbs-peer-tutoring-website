/** @vitest-environment jsdom */
import {
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { DatedRoomSchedule } from "./dated-room-schedule";
import { SessionRoomScheduleButton } from "./session-agenda/room-timeline-modal";
import type { DatedRoomEvent, DatedRoomScheduleDay } from "~/lib/dated-room-schedule";
import type { AgendaCohort } from "./session-agenda/types";

const state = vi.hoisted(() => ({
  queryInput: [] as Array<{ from: string; to: string; roomId?: string }>,
  data: null as null | {
    rooms: Array<{ id: string; name: string }>;
    days: DatedRoomScheduleDay[];
    myTutorId: string;
    timeZone: string;
    today: string;
    weekStart: string;
  },
  error: null as null | { message: string; data?: { code?: string } },
  refetch: vi.fn(),
}));

vi.mock("~/trpc/react", () => ({
  api: {
    tutor: {
      datedRoomSchedule: {
        useQuery: (
          input: { from: string; to: string; roomId?: string },
          options?: { enabled?: boolean },
        ) => {
          if (options?.enabled !== false) state.queryInput.push(input);
          return {
            data: options?.enabled === false ? undefined : state.data,
            error: state.error,
            isSuccess: state.data !== null && !state.error,
            isFetching: false,
            refetch: state.refetch,
          };
        },
      },
    },
  },
}));

const sampleEvents: DatedRoomEvent[] = [
  {
    id: "cohort:prev",
    cohortId: "prev",
    roomId: "room-204",
    date: "2027-01-08",
    startMin: 14 * 60 + 45,
    endMin: 15 * 60 + 30,
    kind: "REGULAR",
    subject: "Chemistry",
    tutorName: "Sam",
    tutorUsername: "sam",
    isMine: false,
    reason: null,
    projected: false,
  },
  {
    id: "cohort:self",
    cohortId: "self",
    roomId: "room-204",
    date: "2027-01-08",
    startMin: 15 * 60 + 30,
    endMin: 16 * 60 + 15,
    kind: "EXTRA",
    subject: "Physics",
    tutorName: "Alex",
    tutorUsername: "alex",
    isMine: true,
    reason: null,
    projected: false,
  },
  {
    id: "cohort:next",
    cohortId: "next",
    roomId: "room-204",
    date: "2027-01-08",
    startMin: 16 * 60 + 45,
    endMin: 17 * 60 + 30,
    kind: "RESCHEDULED",
    subject: "Calculus",
    tutorName: "Jordan",
    tutorUsername: "jordan",
    isMine: false,
    reason: null,
    projected: false,
  },
];

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2027-01-08T04:00:00Z"));
  window.history.replaceState(null, "", "/dashboard");
  state.queryInput = [];
  state.error = null;
  state.data = {
    rooms: [
      { id: "room-204", name: "Room 204" },
      { id: "room-205", name: "Room 205" },
    ],
    days: [
      {
        date: "2027-01-04",
        civilWeekday: 1,
        isSchoolDay: true,
        effectiveTimetableWeekday: 1,
        tutoringPaused: false,
        events: [],
      },
      {
        date: "2027-01-05",
        civilWeekday: 2,
        isSchoolDay: true,
        effectiveTimetableWeekday: 2,
        tutoringPaused: false,
        events: [],
      },
      {
        date: "2027-01-06",
        civilWeekday: 3,
        isSchoolDay: true,
        effectiveTimetableWeekday: 3,
        tutoringPaused: false,
        events: [],
      },
      {
        date: "2027-01-07",
        civilWeekday: 4,
        isSchoolDay: true,
        effectiveTimetableWeekday: 4,
        tutoringPaused: false,
        events: [],
      },
      {
        date: "2027-01-08",
        civilWeekday: 5,
        isSchoolDay: true,
        effectiveTimetableWeekday: 4,
        tutoringPaused: false,
        events: sampleEvents,
      },
      {
        date: "2027-01-09",
        civilWeekday: 6,
        isSchoolDay: true,
        effectiveTimetableWeekday: 5,
        tutoringPaused: false,
        events: [],
      },
      {
        date: "2027-01-10",
        civilWeekday: 7,
        isSchoolDay: false,
        effectiveTimetableWeekday: null,
        tutoringPaused: false,
        events: [],
      },
    ],
    myTutorId: "tutor-1",
    timeZone: "Asia/Shanghai",
    today: "2027-01-08",
    weekStart: "2027-01-04",
  };
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const renderWithProviders = (
  locale: "en" | "zh",
  ui: React.ReactElement,
) => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <NextIntlClientProvider
        locale={locale}
        timeZone="Asia/Shanghai"
        messages={locale === "en" ? en : zh}
      >
        {ui}
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
};

it.each(["en", "zh"] as const)(
  "switches explicitly between Day and Week views and preserves weekday when stepping weeks in %s",
  (locale) => {
    const messages = locale === "en" ? en : zh;
    renderWithProviders(locale, <DatedRoomSchedule />);

    expect(state.queryInput[0]).toEqual({
      from: "2027-01-04",
      to: "2027-01-10",
    });
    expect(screen.getAllByText(/Physics/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Calculus/).length).toBeGreaterThan(0);

    // Switch explicitly to Week mode for a single room
    fireEvent.click(
      screen.getByRole("button", { name: messages.datedRoomSchedule.weekViewMode }),
    );
    expect(
      screen.getByRole("combobox", {
        name: messages.datedRoomSchedule.roomFilter,
      }),
    ).toBeTruthy();

    // Advance one week from Friday Jan 8 -> queries Jan 11–17 scoped to selected room
    fireEvent.click(
      screen.getByRole("button", { name: messages.datedRoomSchedule.nextWeek }),
    );
    expect(state.queryInput.at(-1)).toEqual({
      from: "2027-01-11",
      to: "2027-01-17",
      roomId: "room-204",
    });

    fireEvent.click(
      screen.getByRole("button", { name: messages.datedRoomSchedule.thisWeek }),
    );
    expect(state.queryInput.at(-1)).toEqual({
      from: "2027-01-04",
      to: "2027-01-10",
      roomId: "room-204",
    });

    // Switching rooms in Week view re-queries with the newly chosen roomId
    fireEvent.change(
      screen.getByRole("combobox", {
        name: messages.datedRoomSchedule.roomFilter,
      }),
      { target: { value: "room-205" } },
    );
    expect(state.queryInput.at(-1)).toEqual({
      from: "2027-01-04",
      to: "2027-01-10",
      roomId: "room-205",
    });
  },
);

it("opens a day room timeline modal showing immediate before/after occupancy and hides on online sessions", () => {
  state.data = {
    ...state.data!,
    days: [state.data!.days[4]!],
  };
  const baseCohort = {
    id: "self",
    planId: "plan-1",
    date: "2027-01-08",
    startMin: 15 * 60 + 30,
    endMin: 16 * 60 + 15,
    startsAt: new Date("2027-01-08T07:30:00Z"),
    endsAt: new Date("2027-01-08T08:15:00Z"),
    roomId: "room-204",
    roomName: "Room 204",
    online: false,
    kind: "EXTRA",
    status: "SCHEDULED",
    rescheduled: false,
    unavailable: false,
    schoolClosed: false,
    tutoringPaused: false,
    canArrangeException: false,
    canRecordAttendance: false,
    needsAttendance: false,
    allTuteesExcused: false,
    version: 1,
    tutorName: "Alex",
    subjects: ["Physics"],
    tutees: [],
    myExcuse: null,
    newScheduleMove: null,
  } as unknown as AgendaCohort;

  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { rerender } = render(
    <QueryClientProvider client={qc}>
      <NextIntlClientProvider
        locale="en"
        timeZone="Asia/Shanghai"
        messages={en}
      >
        <SessionRoomScheduleButton cohort={baseCohort} />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );

  // Does not query until opened
  expect(state.queryInput).toHaveLength(0);

  fireEvent.click(
    screen.getByRole("button", { name: en.datedRoomSchedule.viewRoomSchedule }),
  );
  expect(state.queryInput).toEqual([
    { from: "2027-01-08", to: "2027-01-08" },
  ]);

  expect(screen.getByText(en.datedRoomSchedule.noGapBefore)).toBeTruthy();
  expect(
    screen.getByText("30 min free afterward, until 16:45"),
  ).toBeTruthy();
  expect(screen.getByText("30 min free")).toBeTruthy();

  // Switch to Room 205 (empty) inside the modal
  fireEvent.change(
    screen.getByRole("combobox", { name: en.datedRoomSchedule.roomFilter }),
    { target: { value: "room-205" } },
  );
  expect(screen.getByText("Checking availability for 15:30–16:15")).toBeTruthy();
  expect(screen.getByText("Available for 15:30–16:15")).toBeTruthy();
  expect(screen.getByText(en.datedRoomSchedule.noEarlierBookings)).toBeTruthy();
  expect(screen.getByText(en.datedRoomSchedule.noLaterBookings)).toBeTruthy();

  // Online sessions omit the room schedule button completely
  rerender(
    <QueryClientProvider client={qc}>
      <NextIntlClientProvider
        locale="en"
        timeZone="Asia/Shanghai"
        messages={en}
      >
        <SessionRoomScheduleButton
          cohort={{ ...baseCohort, online: true, roomId: null }}
        />
      </NextIntlClientProvider>
    </QueryClientProvider>,
  );
  expect(
    screen.queryByRole("button", {
      name: en.datedRoomSchedule.viewRoomSchedule,
    }),
  ).toBeNull();
});

it("renders only one error panel on initial load failure and avoids false gaps across nested overlaps in modal", () => {
  state.data = null;
  state.error = { message: "Network failure" };
  renderWithProviders("en", <DatedRoomSchedule />);
  expect(screen.getAllByText(en.datedRoomSchedule.loadFailed)).toHaveLength(1);
  cleanup();

  // Nested overlapping events before self: 14:00-15:00 and 14:15-14:45 -> true gap is 15:00-15:30 (30 min), not 45 min
  state.error = null;
  state.data = {
    rooms: [{ id: "room-204", name: "Room 204" }],
    days: [
      {
        date: "2027-01-08",
        civilWeekday: 5,
        isSchoolDay: true,
        effectiveTimetableWeekday: 5,
        tutoringPaused: false,
        events: [
          {
            id: "cohort:outer",
            cohortId: "outer",
            roomId: "room-204",
            date: "2027-01-08",
            startMin: 14 * 60,
            endMin: 15 * 60,
            kind: "REGULAR",
            subject: "Biology",
            tutorName: "Leo",
            tutorUsername: "leo",
            isMine: false,
            reason: null,
            projected: false,
          },
          {
            id: "block:inner",
            cohortId: null,
            roomId: "room-204",
            date: "2027-01-08",
            startMin: 14 * 60 + 15,
            endMin: 14 * 60 + 45,
            kind: "BLOCKED",
            subject: null,
            tutorName: null,
            tutorUsername: null,
            isMine: false,
            reason: null,
            projected: false,
          },
          {
            id: "cohort:self",
            cohortId: "self",
            roomId: "room-204",
            date: "2027-01-08",
            startMin: 15 * 60 + 30,
            endMin: 16 * 60 + 15,
            kind: "REGULAR",
            subject: "Physics",
            tutorName: "Alex",
            tutorUsername: "alex",
            isMine: true,
            reason: null,
            projected: false,
          },
        ],
      },
    ],
    myTutorId: "tutor-1",
    timeZone: "Asia/Shanghai",
    today: "2027-01-08",
    weekStart: "2027-01-04",
  };

  const cohort = {
    id: "self",
    planId: "plan-1",
    date: "2027-01-08",
    startMin: 15 * 60 + 30,
    endMin: 16 * 60 + 15,
    startsAt: new Date("2027-01-08T07:30:00Z"),
    endsAt: new Date("2027-01-08T08:15:00Z"),
    roomId: "room-204",
    roomName: "Room 204",
    online: false,
    kind: "REGULAR",
    status: "SCHEDULED",
    rescheduled: false,
    unavailable: false,
    schoolClosed: false,
    tutoringPaused: false,
    canArrangeException: false,
    canRecordAttendance: false,
    needsAttendance: false,
    allTuteesExcused: false,
    version: 1,
    tutorName: "Alex",
    subjects: ["Physics"],
    tutees: [],
    myExcuse: null,
    newScheduleMove: null,
  } as unknown as AgendaCohort;

  renderWithProviders("en", <SessionRoomScheduleButton cohort={cohort} />);

  fireEvent.click(
    screen.getByRole("button", { name: en.datedRoomSchedule.viewRoomSchedule }),
  );
  // Expand all room activity so both nested events appear
  fireEvent.click(screen.getByRole("button", { name: /Show all room activity/ }));
  expect(screen.getByText("30 min free")).toBeTruthy();
  expect(screen.queryByText("45 min free")).toBeNull();
  expect(screen.queryByText(/Unavailable · Unavailable/)).toBeNull();
});
