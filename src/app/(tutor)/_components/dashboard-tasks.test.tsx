// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { NextIntlClientProvider } from "next-intl";
import messages from "../../../../messages/en.json";
import { DashboardTasks } from "./dashboard-tasks";
import { focusVisibleContext } from "~/app/_components/focus-visible-context";
import type { RouterOutputs } from "~/trpc/react";
vi.mock("~/app/_components/focus-visible-context", () => ({
  focusVisibleContext: vi.fn(),
}));
type TodayCohort = Pick<
  RouterOutputs["sessionPlanning"]["agenda"]["cohorts"][number],
  | "id"
  | "date"
  | "subjects"
  | "startMin"
  | "endMin"
  | "roomName"
  | "online"
  | "kind"
  | "rescheduled"
  | "status"
  | "unavailable"
>;
const datedCohort = (patch: Partial<TodayCohort> = {}): TodayCohort => ({
  id: "dated-today",
  date: "2026-10-02",
  subjects: ["Friday maths"],
  startMin: 900,
  endMin: 945,
  roomName: "A101",
  online: false,
  kind: "REGULAR",
  rescheduled: false,
  status: "SCHEDULED",
  unavailable: false,
  ...patch,
});

const state = vi.hoisted(() => ({
  error: false,
  calendarError: false,
  calendar: [] as {
    date: string;
    isSchoolDay: boolean;
    timetableWeekday?: number | null;
  }[],
  loading: false,
  membership: false,
  retry: vi.fn(),
  interviews: vi.fn(),
  meetings: vi.fn(),
  interviewStatus: "INTERVIEW",
  completedEvidence: false,
  pausedInterview: false,
  mixedInterviews: false,
  customInterviews: undefined as Record<string, unknown>[] | undefined,
  empty: false,
  grouped: false,
  unscheduledGroup: false,
  invalidGroup: false,
  cohorts: undefined as TodayCohort[] | undefined,
  canTutorWrite: true,
  requests: [] as Record<string, unknown>[],
  suggestions: [] as Record<string, unknown>[],
  agendaTimeZone: "Asia/Shanghai",
  agendaLoading: false,
  agendaError: false,
  agendaCode: undefined as string | undefined,
  agendaRetry: vi.fn(),
  agendaOptions: vi.fn(),
}));
vi.mock("~/trpc/react", () => ({
  api: {
    sessionPlanning: {
      agenda: {
        useQuery: (input: unknown, options: unknown) => {
          state.agendaOptions(input, options);
          return {
            data: state.agendaLoading
              ? undefined
              : {
                  timeZone: state.agendaTimeZone,
                  canTutorWrite: state.canTutorWrite,
                  requests: state.requests,
                  suggestions: state.suggestions,
                  cohorts:
                    state.cohorts ??
                    (state.empty || state.unscheduledGroup || state.invalidGroup
                      ? []
                      : [
                          datedCohort({
                            subjects: state.grouped
                              ? ["Friday maths", "Thursday science"]
                              : ["Friday maths"],
                          }),
                        ]),
                },
            error: state.agendaCode
              ? { data: { code: state.agendaCode } }
              : state.agendaError
                ? new Error("Dated agenda offline")
                : null,
            isSuccess:
              !state.agendaLoading && !state.agendaError && !state.agendaCode,
            isFetching: false,
            refetch: state.agendaRetry,
          };
        },
      },
    },
    program: {
      schoolCalendar: {
        useQuery: () => ({
          data: state.calendar,
          error: state.calendarError ? new Error("Calendar offline") : null,
          refetch: state.retry,
        }),
      },
    },
    tutor: {
      myTuteeRemovalRequests: {
        useQuery: () => ({ data: state.empty ? [] : [{ id: "removal" }] }),
      },
      myStatusRequest: {
        useQuery: () => ({ data: state.membership ? { id: "status" } : null }),
      },
      myPairings: {
        useQuery: () => ({
          data: state.empty
            ? []
            : state.loading
              ? undefined
              : [
                  {
                    id: "today",
                    groupId: state.grouped ? "group" : null,
                    group: { primaryPairingId: "today" },
                    subject: "Friday maths",
                    scheduleConfirmed: !state.unscheduledGroup,
                    dayOfWeek: 5,
                    startMin: 900,
                    endMin: 960,
                    room: { name: "A101" },
                    tutees: [{ tuteeId: "student" }],
                  },
                  {
                    id: "unknown",
                    subject: "Unconfirmed",
                    scheduleConfirmed: false,
                    dayOfWeek: 5,
                    startMin: 0,
                    endMin: 0,
                    tutees: [{ tuteeId: "student" }],
                  },
                  {
                    id: "yesterday",
                    groupId: state.grouped ? "group" : null,
                    group: { primaryPairingId: "today" },
                    subject: "Thursday science",
                    scheduleConfirmed: !state.unscheduledGroup,
                    dayOfWeek: state.grouped ? 5 : 4,
                    startMin: 900,
                    endMin: 960,
                    tutees: [
                      { tuteeId: "student" },
                      ...(state.invalidGroup
                        ? [{ tuteeId: "other-student" }]
                        : []),
                    ],
                  },
                ],
          isLoading: state.loading,
          error: state.error ? new Error("Offline") : null,
          refetch: state.retry,
        }),
      },
      myInterviews: {
        useQuery: (_: unknown, options: unknown) => {
          state.interviews(options);
          return {
            data: state.empty
              ? []
              : (state.customInterviews ?? [
                  {
                    status: state.interviewStatus,
                    isInvalid: state.pausedInterview,
                    interviewCompletedAt: state.completedEvidence
                      ? new Date("2026-10-01")
                      : null,
                    pendingDecision: state.completedEvidence,
                  },
                  { status: "ACCEPTED", isInvalid: false },
                  ...(state.mixedInterviews
                    ? [{ status: "PENDING", isInvalid: false }]
                    : []),
                ]),
          };
        },
      },
      myMeetings: {
        useQuery: (_: unknown, options: unknown) => {
          state.meetings(options);
          return { data: state.empty ? [] : [{ id: "meeting" }] };
        },
      },
    },
    studentWorkflow: {
      tutorRoster: {
        useQuery: () => ({
          data: state.empty
            ? []
            : [
                { pending: true, verified: true },
                { pending: false, verified: false },
              ],
        }),
      },
    },
    qualificationApplication: {
      mine: {
        useQuery: () => ({
          data: {
            requests: state.empty
              ? []
              : [{ status: "INTERVIEW" }, { status: "RECALLED" }],
          },
        }),
      },
    },
  },
}));
afterEach(() => {
  state.calendar = [];
  state.calendarError = false;
  cleanup();
  state.error = false;
  state.loading = false;
  state.membership = false;
  state.pausedInterview = false;
  state.interviewStatus = "INTERVIEW";
  state.completedEvidence = false;
  state.mixedInterviews = false;
  state.customInterviews = undefined;
  state.empty = false;
  state.grouped = false;
  state.unscheduledGroup = false;
  state.invalidGroup = false;
  state.cohorts = undefined;
  state.canTutorWrite = true;
  state.requests = [];
  state.suggestions = [];
  state.agendaTimeZone = "Asia/Shanghai";
  state.agendaLoading = false;
  state.agendaError = false;
  state.agendaCode = undefined;
  vi.clearAllMocks();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", window.location.pathname);
});
const show = (status = "ACTIVE", enabled = true) =>
  render(
    <NextIntlClientProvider
      locale="en"
      timeZone="Asia/Shanghai"
      messages={messages}
    >
      <DashboardTasks
        status={status}
        interviewsEnabled={enabled}
        meetingsEnabled={enabled}
        now={new Date("2026-10-01T17:00:00Z")}
      />
      <section id="tutor-pairings" tabIndex={-1}>
        Pairings target
      </section>
    </NextIntlClientProvider>,
  );

it("shares the tutor Schedule agenda cache key without blind duplicate polling", () => {
  show();
  expect(state.agendaOptions).toHaveBeenCalledWith(
    {
      role: "tutor",
      includeRecurringSchedule: true,
      compactNotices: true,
      activeCalendarOnly: true,
    },
    { enabled: true, refetchInterval: false },
  );
});

it("shows the single dated cohort for a reusable group once in today’s summary", () => {
  state.grouped = true;
  show();
  expect(screen.getByText("Friday maths + Thursday science")).toBeTruthy();
  expect(screen.queryByText("Friday maths")).toBeNull();
  expect(screen.queryByText("Thursday science")).toBeNull();
});

it("keeps today's preview to three dated sessions and links each to Schedule", () => {
  state.cohorts = Array.from({ length: 5 }, (_, index) =>
    datedCohort({
      id: `preview-${index}`,
      subjects: [`Preview ${index}`],
    }),
  );
  show();
  for (let index = 0; index < 3; index++)
    expect(
      screen
        .getByRole("link", { name: `Preview ${index}` })
        .getAttribute("href"),
    ).toBe(`/schedule#session-preview-${index}`);
  expect(screen.queryByText("Preview 3")).toBeNull();
  expect(screen.queryByText("Preview 4")).toBeNull();
  expect(
    screen
      .getByRole("link", { name: messages.tutor.schedulePage.openSchedule })
      .getAttribute("href"),
  ).toBe("/schedule");
});

it("counts an unscheduled group once and does not invent a session for it", () => {
  state.grouped = true;
  state.unscheduledGroup = true;
  show();
  // The grouped plan plus the independent Unconfirmed assignment are two tasks.
  expect(screen.getByText(/Unconfirmed schedules \(2\)/)).toBeTruthy();
  expect(screen.queryByText("Friday maths + Thursday science")).toBeNull();
});

it("keeps an incomplete group discoverable as a repair task rather than a usable scheduled block", () => {
  state.grouped = true;
  state.invalidGroup = true;
  show();
  expect(screen.getByText(/1 pairing group needs repair/)).toBeTruthy();
  expect(screen.queryByText("Friday maths + Thursday science")).toBeNull();
  expect(
    within(
      screen.getByRole("navigation", { name: messages.tutor.tasks.attention }),
    )
      .getByRole("link", { name: messages.dashboard.pairings.title })
      .getAttribute("href"),
  ).toBe("#tutor-pairings");
});

it("prioritizes attendance and the program-zone date while preserving recurring setup tasks", () => {
  show();
  expect(screen.getByText("Friday maths")).toBeTruthy();
  expect(screen.queryByText("Thursday science")).toBeNull();
  expect(screen.queryByText("Unconfirmed")).toBeNull();
  expect(
    within(
      screen.getByRole("navigation", { name: messages.tutor.tasks.attention }),
    ).getByRole("link", { name: messages.dashboard.pairings.title }),
  ).toBeTruthy();
  expect(screen.getByText(/Unconfirmed schedules \(1\)/)).toBeTruthy();
  expect(screen.getByText(/Roster follow-ups \(2\)/)).toBeTruthy();
  expect(
    screen.getByRole("link", { name: "Open interviews (1)" }),
  ).toBeTruthy();
  expect(
    screen.getByRole("link", { name: "Pending qualifications (1)" }),
  ).toBeTruthy();
  expect(
    screen
      .getByRole("link", { name: "Record attendance" })
      .getAttribute("href"),
  ).toBe("/schedule#attendance");
  expect(
    screen
      .getByRole("link", { name: "Open interviews (1)" })
      .getAttribute("href"),
  ).toBe("/schedule#tutor-interviews");
  expect(
    screen
      .getByRole("link", { name: "Upcoming meetings (1)" })
      .getAttribute("href"),
  ).toBe("/schedule#tutor-meetings");
});
it.each(["PENDING", "OPTED_OUT", "GRADUATED", "ARCHIVED"])(
  "keeps %s read-only with pending requirements visible",
  (status) => {
    show(status);
    expect(
      screen.queryByRole("link", { name: "Record attendance" }),
    ).toBeNull();
    expect(screen.queryByText("Friday maths")).toBeNull();
    expect(
      screen.getByRole("link", { name: "Pending qualifications (1)" }),
    ).toBeTruthy();
    expect(
      !!screen.queryByRole("link", { name: "Confirm participation" }),
    ).toBe(status === "PENDING");
    expect(state.interviews).toHaveBeenCalledWith({ enabled: false });
    expect(state.meetings).toHaveBeenCalledWith({ enabled: false });
    expect(state.agendaOptions).toHaveBeenCalledWith(
      {
        role: "tutor",
        includeRecurringSchedule: true,
        compactNotices: true,
        activeCalendarOnly: true,
      },
      { enabled: false, refetchInterval: false },
    );
  },
);
it("does not query disabled modules or expose their cached shortcuts", () => {
  show("ACTIVE", false);
  expect(screen.queryByRole("link", { name: /Open interviews/ })).toBeNull();
  expect(screen.queryByRole("link", { name: /Upcoming meetings/ })).toBeNull();
  expect(state.interviews).toHaveBeenCalledWith({ enabled: false });
});
it("does not expose or retry a disabled dated-agenda reader for an inactive tutor", () => {
  state.agendaError = true;
  show("OPTED_OUT");
  expect(screen.queryByText(messages.tutor.tasks.loadError)).toBeNull();
  expect(screen.queryByText("Friday maths")).toBeNull();
  expect(
    screen.queryByRole("button", { name: messages.sessionPlanning.retry }),
  ).toBeNull();
  expect(state.agendaRetry).not.toHaveBeenCalled();
});
it("keeps membership and recall-window requests discoverable for inactive tutors", () => {
  state.membership = true;
  show("OPTED_OUT");
  expect(
    screen
      .getByRole("link", { name: "Participation request awaiting review" })
      .getAttribute("href"),
  ).toBe("/my-account#tutor-membership");
  expect(
    within(
      screen.getByRole("navigation", { name: messages.tutor.tasks.attention }),
    )
      .getByRole("link", { name: messages.dashboard.pairings.title })
      .getAttribute("href"),
  ).toBe("#tutor-pairings");
  expect(screen.getByText(/Withdrawals in recall window \(1\)/)).toBeTruthy();
});
it("announces unknown/loading tasks and retries a failed read without hiding cached records", () => {
  state.loading = true;
  const view = show();
  expect(screen.getByRole("status").textContent).toContain("Loading");
  expect(
    screen.queryByRole("navigation", { name: messages.tutor.tasks.navigation }),
  ).toBeNull();
  expect(screen.queryByRole("link", { name: "My pairings (0)" })).toBeNull();
  expect(screen.queryByText(messages.tutor.tasks.noSessions)).toBeNull();
  view.unmount();
  state.loading = false;
  state.error = true;
  show();
  expect(screen.getByRole("alert").textContent).toContain(
    "could not be loaded",
  );
  expect(screen.getByText("Friday maths")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(state.retry).toHaveBeenCalledOnce();
});

it("excludes paused interviews from actionable counts and omits redundant permanent navigation", () => {
  state.pausedInterview = true;
  const view = show();
  expect(
    screen.queryByRole("link", { name: "Open interviews (1)" }),
  ).toBeNull();
  expect(
    screen.queryByRole("navigation", { name: messages.tutor.tasks.navigation }),
  ).toBeNull();
  expect(
    screen.getAllByRole("link", { name: "Record attendance" }),
  ).toHaveLength(1);
  state.pausedInterview = false;
  view.rerender(
    <NextIntlClientProvider
      locale="en"
      timeZone="Asia/Shanghai"
      messages={messages}
    >
      <DashboardTasks
        status="ACTIVE"
        interviewsEnabled
        meetingsEnabled
        now={new Date("2026-10-01T17:00:00Z")}
      />
    </NextIntlClientProvider>,
  );
  expect(
    screen.getByRole("link", { name: "Open interviews (1)" }),
  ).toBeTruthy();
});

it("counts only eligible rows in a mixed paused and ordinary interview list", () => {
  state.pausedInterview = true;
  state.mixedInterviews = true;
  show();
  expect(
    screen.getByRole("link", { name: "Open interviews (1)" }),
  ).toBeTruthy();
  expect(
    screen.queryByRole("link", { name: "Open interviews (2)" }),
  ).toBeNull();
});

it("takes mapped teaching dates from the shared agenda and keeps its rows when the separate calendar context fails", () => {
  state.calendar = [
    { date: "2026-10-02", isSchoolDay: true, timetableWeekday: 4 },
  ];
  state.cohorts = [datedCohort({ subjects: ["Thursday science"] })];
  const view = show();
  const today = screen.getByRole("heading", { name: /Today/ }).parentElement!;
  expect(within(today).getByText("Thursday science")).toBeTruthy();
  expect(within(today).queryByText("Friday maths")).toBeNull();
  view.unmount();
  state.calendarError = true;
  show();
  expect(screen.getByText("Thursday science")).toBeTruthy();
  expect(screen.queryByText(messages.tutor.tasks.noSessions)).toBeNull();
  expect(screen.getByText(messages.tutor.tasks.loadError)).toBeTruthy();
});
it("excludes cancelled originals and unavailable plans, and includes extras and moved-in cohorts without inventing a moved-out regular slot", () => {
  state.cohorts = [
    datedCohort({
      id: "cancelled",
      subjects: ["Cancelled original"],
      status: "CANCELLED",
    }),
    datedCohort({
      id: "blocked",
      subjects: ["Unavailable plan"],
      unavailable: true,
    }),
    datedCohort({
      id: "moved-out",
      date: "2026-10-03",
      subjects: ["Moved out"],
    }),
    datedCohort({
      id: "extra",
      subjects: ["Dated extra"],
      kind: "EXTRA",
      startMin: 960,
      endMin: 1005,
    }),
    datedCohort({
      id: "moved-in",
      subjects: ["Moved into today"],
      rescheduled: true,
      startMin: 1020,
      endMin: 1065,
    }),
    datedCohort({
      id: "recorded",
      subjects: ["Recorded today"],
      status: "RECORDED",
    }),
  ];
  show();
  for (const hidden of [
    "Cancelled original",
    "Unavailable plan",
    "Moved out",
    "Friday maths",
  ])
    expect(screen.queryByText(hidden)).toBeNull();
  for (const visible of ["Dated extra", "Moved into today", "Recorded today"])
    expect(screen.getByText(visible)).toBeTruthy();
  expect(screen.getByText(messages.sessionPlanning.extra)).toBeTruthy();
  expect(screen.getByText(messages.sessionPlanning.rescheduled)).toBeTruthy();
  expect(screen.getByText(messages.sessionPlanning.recorded)).toBeTruthy();
  expect(screen.getByText(/Unconfirmed schedules \(1\)/)).toBeTruthy();
});
it("uses the agenda’s program timezone date instead of browser or provider weekdays", () => {
  state.agendaTimeZone = "America/Los_Angeles";
  state.cohorts = [
    datedCohort({
      id: "program-today",
      date: "2026-10-01",
      subjects: ["School-zone today"],
    }),
    datedCohort({
      id: "provider-tomorrow",
      date: "2026-10-02",
      subjects: ["Provider-zone tomorrow"],
    }),
  ];
  show();
  expect(screen.getByText("School-zone today")).toBeTruthy();
  expect(screen.queryByText("Provider-zone tomorrow")).toBeNull();
  expect(
    screen.getByText("School time zone: America/Los_Angeles"),
  ).toBeTruthy();
});
it("keeps an explicitly agreed dated extra on a closed school date instead of inferring cancellation again", () => {
  state.calendar = [{ date: "2026-10-02", isSchoolDay: false }];
  state.cohorts = [
    datedCohort({ kind: "EXTRA", subjects: ["Agreed closed-day extra"] }),
  ];
  show();
  expect(screen.getByText("Agreed closed-day extra")).toBeTruthy();
  expect(screen.queryByText(messages.tutor.tasks.noSessions)).toBeNull();
});
it("does not claim an empty day while dated agenda data is unavailable, and retries only the failed reader", () => {
  state.agendaLoading = true;
  const view = show();
  expect(screen.queryByText(messages.tutor.tasks.noSessions)).toBeNull();
  view.unmount();
  state.agendaLoading = false;
  state.agendaError = true;
  show();
  expect(screen.getByText("Friday maths")).toBeTruthy();
  expect(screen.getByText(messages.sessionPlanning.refreshFailed)).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", { name: messages.tutor.tasks.retry }),
  );
  expect(state.agendaRetry).toHaveBeenCalledOnce();
  expect(state.retry).not.toHaveBeenCalled();
});
it("hides denied dated cohorts through a later transport failure while retaining recurring setup task counts", () => {
  state.agendaCode = "FORBIDDEN";
  const view = show();
  expect(screen.queryByText("Friday maths")).toBeNull();
  expect(screen.getByText(/Unconfirmed schedules \(1\)/)).toBeTruthy();
  state.agendaCode = undefined;
  state.agendaError = true;
  view.rerender(
    <NextIntlClientProvider
      locale="en"
      timeZone="Asia/Shanghai"
      messages={messages}
    >
      <DashboardTasks
        status="ACTIVE"
        interviewsEnabled
        meetingsEnabled
        now={new Date("2026-10-01T17:00:00Z")}
      />
    </NextIntlClientProvider>,
  );
  expect(screen.queryByText("Friday maths")).toBeNull();
  expect(screen.getByText(messages.sessionPlanning.denied)).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", { name: messages.sessionPlanning.retry }),
  );
  expect(state.agendaRetry).toHaveBeenCalledOnce();
});

it("shows the empty attention state only when every required read succeeded", () => {
  state.empty = true;
  const view = show();
  expect(screen.getByText(messages.tutor.tasks.emptyTasks)).toBeTruthy();
  expect(screen.getByText(messages.tutor.tasks.noSessions)).toBeTruthy();
  state.error = true;
  view.rerender(
    <NextIntlClientProvider
      locale="en"
      timeZone="Asia/Shanghai"
      messages={messages}
    >
      <DashboardTasks
        status="ACTIVE"
        interviewsEnabled
        meetingsEnabled
        now={new Date("2026-10-01T17:00:00Z")}
      />
    </NextIntlClientProvider>,
  );
  expect(screen.queryByText(messages.tutor.tasks.emptyTasks)).toBeNull();
});

it("reveals repeated anchors after native hash navigation and handles history hashes", () => {
  let frame: FrameRequestCallback = () => undefined;
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    frame = callback;
    return 1;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);
  const view = show();
  const link = screen.getByRole("link", {
    name: messages.dashboard.pairings.title,
  });
  fireEvent.click(link);
  expect(link.getAttribute("href")).toBe("#tutor-pairings");
  // JSDOM does not execute browser scrolling. Supply only the native URL result;
  // actual header bounds and reveal position are covered by browser evidence.
  window.history.replaceState(null, "", "#tutor-pairings");
  act(() => frame(0));
  expect(focusVisibleContext).toHaveBeenLastCalledWith(
    document.getElementById("tutor-pairings"),
  );
  fireEvent.click(link);
  act(() => frame(1));
  expect(focusVisibleContext).toHaveBeenCalledTimes(2);
  fireEvent(window, new HashChangeEvent("hashchange"));
  act(() => frame(2));
  expect(focusVisibleContext).toHaveBeenCalledTimes(3);
  view.unmount();
});

it.each([
  { ctrlKey: true },
  { metaKey: true },
  { shiftKey: true },
  { altKey: true },
  { button: 1 },
])("does not steal focus for modified anchor activation %j", (modifiers) => {
  const raf = vi.spyOn(window, "requestAnimationFrame");
  show();
  const before = raf.mock.calls.length;
  fireEvent.click(
    screen.getByRole("link", { name: messages.dashboard.pairings.title }),
    modifiers,
  );
  expect(raf.mock.calls.length).toBe(before);
  expect(document.activeElement?.id).not.toBe("tutor-pairings");
});

it("refreshes interview attention from the shared result without treating completion or queued decision as a terminal outcome", () => {
  const view = show();
  const updated = () => (
    <NextIntlClientProvider
      locale="en"
      timeZone="Asia/Shanghai"
      messages={messages}
    >
      <DashboardTasks
        status="ACTIVE"
        interviewsEnabled
        meetingsEnabled
        now={new Date("2026-10-01T17:00:00Z")}
      />
    </NextIntlClientProvider>
  );
  state.completedEvidence = true;
  view.rerender(updated());
  expect(
    screen.getByRole("link", { name: "Open interviews (1)" }),
  ).toBeTruthy();
  state.interviewStatus = "ACCEPTED";
  view.rerender(updated());
  expect(
    screen.queryByRole("link", { name: "Open interviews (1)" }),
  ).toBeNull();
  state.interviewStatus = "INTERVIEW";
  view.rerender(updated());
  expect(
    screen.getByRole("link", { name: "Open interviews (1)" }),
  ).toBeTruthy();
});

it("surfaces awaiting-vote and chair-decision cues and links chairs directly to #chair-interviews when ready", () => {
  state.customInterviews = [
    {
      status: "INTERVIEW",
      isInvalid: false,
      canChair: true,
      myVote: { accept: true, comment: "Ready" },
      panel: [{ tutorId: "c" }, { tutorId: "p1" }, { tutorId: "p2" }],
      tally: { accepts: 3, rejects: 0 },
    },
  ];
  const view = show();
  const link = screen.getByRole("link", { name: "Open interviews (1)" });
  expect(link.getAttribute("href")).toBe("#chair-interviews");
  expect(screen.getByText("Ready for chair decision (1)")).toBeTruthy();

  // When another interview still awaits this user's vote, surface both cues.
  state.customInterviews = [
    ...state.customInterviews,
    {
      status: "INTERVIEW",
      isInvalid: false,
      canChair: false,
      myVote: null,
      panel: [{ tutorId: "c" }, { tutorId: "p1" }, { tutorId: "p2" }],
      tally: { accepts: 1, rejects: 0 },
    },
  ];
  view.rerender(
    <NextIntlClientProvider
      locale="en"
      timeZone="Asia/Shanghai"
      messages={messages}
    >
      <DashboardTasks
        status="ACTIVE"
        interviewsEnabled
        meetingsEnabled
        now={new Date("2026-10-01T17:00:00Z")}
      />
    </NextIntlClientProvider>,
  );
  expect(
    screen.getByText("Awaiting your vote (1) · Ready for chair decision (1)"),
  ).toBeTruthy();

  // When the unified Interviews tab is present, Open interviews routes straight to #chair-interviews.
  view.rerender(
    <NextIntlClientProvider
      locale="en"
      timeZone="Asia/Shanghai"
      messages={messages}
    >
      <DashboardTasks
        status="ACTIVE"
        interviewsEnabled
        meetingsEnabled
        compact
        hasInterviewsTab
        now={new Date("2026-10-01T17:00:00Z")}
      />
    </NextIntlClientProvider>,
  );
  expect(
    screen.getByRole("link", { name: "Open interviews (2)" }).getAttribute("href"),
  ).toBe("#chair-interviews");

  // Compact 4-tab workspaces without the Interviews tab fall back to #tutor-appointments.
  view.rerender(
    <NextIntlClientProvider
      locale="en"
      timeZone="Asia/Shanghai"
      messages={messages}
    >
      <DashboardTasks
        status="ACTIVE"
        interviewsEnabled
        meetingsEnabled
        compact
        hasInterviewsTab={false}
        now={new Date("2026-10-01T17:00:00Z")}
      />
    </NextIntlClientProvider>,
  );
  expect(
    screen.getByRole("link", { name: "Open interviews (2)" }).getAttribute("href"),
  ).toBe("#tutor-appointments");
});

it("never claims All caught up when overdue attendance exists in the un-truncated agenda", () => {
  state.empty = true;
  state.cohorts = [
    {
      ...datedCohort({ id: "overdue-1", status: "SCHEDULED" }),
      needsAttendance: true,
    } as TodayCohort,
  ];
  render(
    <NextIntlClientProvider
      locale="en"
      timeZone="Asia/Shanghai"
      messages={messages}
    >
      <DashboardTasks
        status="ACTIVE"
        interviewsEnabled={false}
        meetingsEnabled={false}
        compact
        now={new Date("2026-10-01T17:00:00Z")}
      />
    </NextIntlClientProvider>,
  );
  expect(screen.queryByText(messages.tutor.tasks.emptyTasks)).toBeNull();
  const overdueLink = screen.getByRole("link", {
    name: /overdueAttendance|needs attendance/i,
  });
  expect(overdueLink.getAttribute("href")).toBe("#attendance");
});

it("keeps scheduling request counts and #session-requests-title links consistent across requests-only, suggestions-only, and combined states", () => {
  state.empty = true;
  const futureCohort = {
    ...datedCohort({ id: "cohort-future", status: "SCHEDULED" }),
    version: 3,
    startsAt: new Date("2026-10-05T07:00:00Z"),
    tutees: [{ id: "tutee-1", name: "Learner One" }],
    pausedTutees: [],
  };
  state.cohorts = [futureCohort];

  // 1. Suggestions-only state (excludes stale sourceVersion suggestion).
  state.requests = [];
  state.suggestions = [
    {
      id: "sug-valid",
      cohortId: "cohort-future",
      tuteeId: "tutee-1",
      sourceVersion: 3,
    },
    {
      id: "sug-stale",
      cohortId: "cohort-future",
      tuteeId: "tutee-1",
      sourceVersion: 2,
    },
  ];
  const view = show();
  expect(
    screen
      .getByRole("link", { name: "1 scheduling request needs response" })
      .getAttribute("href"),
  ).toBe("/schedule#session-requests-title");

  // 2. Requests-only state.
  state.suggestions = [];
  state.requests = [
    {
      id: "req-1",
      status: "PENDING",
      currentOffer: { myResponse: { state: "PENDING" } },
    },
    {
      id: "req-done",
      status: "ACCEPTED",
      currentOffer: { myResponse: { state: "ACCEPTED" } },
    },
  ];
  view.rerender(
    <NextIntlClientProvider
      locale="en"
      timeZone="Asia/Shanghai"
      messages={messages}
    >
      <DashboardTasks
        status="ACTIVE"
        interviewsEnabled
        meetingsEnabled
        now={new Date("2026-10-01T17:00:00Z")}
      />
    </NextIntlClientProvider>,
  );
  expect(
    screen
      .getByRole("link", { name: "1 scheduling request needs response" })
      .getAttribute("href"),
  ).toBe("/schedule#session-requests-title");

  // 3. Combined requests + suggestions state (compact mode links to in-page #session-requests-title).
  state.suggestions = [
    {
      id: "sug-valid",
      cohortId: "cohort-future",
      tuteeId: "tutee-1",
      sourceVersion: 3,
    },
  ];
  view.rerender(
    <NextIntlClientProvider
      locale="en"
      timeZone="Asia/Shanghai"
      messages={messages}
    >
      <DashboardTasks
        status="ACTIVE"
        interviewsEnabled
        meetingsEnabled
        compact
        now={new Date("2026-10-01T17:00:00Z")}
      />
    </NextIntlClientProvider>,
  );
  expect(
    screen
      .getByRole("link", { name: "2 scheduling requests need response" })
      .getAttribute("href"),
  ).toBe("#session-requests-title");
});
