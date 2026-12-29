/** @vitest-environment jsdom */
import {
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { ScheduleNotices, UrgentScheduleNoticeStrip } from "./schedule-notices";

type ProgramDay = {
  date: string;
  endDate?: string;
  reason: string;
  schedulingEffect?: "NOTICE" | "PAUSE_REGULAR";
};

type SchoolDay = {
  date: string;
  isSchoolDay: boolean;
  timetableWeekday: number | null;
  version: number;
  scheduleRevision: number;
};

const state = vi.hoisted(() => ({
  programDays: [] as ProgramDay[] | undefined,
  programError: null as null | { message: string; data?: { code?: string } },
  programRefetch: vi.fn(),
  schoolDays: [] as SchoolDay[] | undefined,
  schoolError: null as null | { message: string; data?: { code?: string } },
  schoolRefetch: vi.fn(),
  schoolQuery: vi.fn(),
  reveal: vi.fn(),
}));

vi.mock("./focus-visible-context", () => ({
  focusVisibleContext: state.reveal,
}));

vi.mock("~/trpc/react", () => ({
  api: {
    program: {
      calendar: {
        useQuery: () => ({
          data: state.programDays,
          error: state.programError,
          isSuccess: state.programDays !== undefined && !state.programError,
          isFetching: false,
          refetch: state.programRefetch,
        }),
      },
      schoolCalendar: {
        useQuery: (...args: unknown[]) => {
          state.schoolQuery(...args);
          return {
            data: state.schoolDays,
            error: state.schoolError,
            isSuccess: state.schoolDays !== undefined && !state.schoolError,
            isFetching: false,
            refetch: state.schoolRefetch,
          };
        },
      },
    },
  },
}));

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  // 2026-12-28 12:00 Asia/Shanghai
  vi.setSystemTime(new Date("2026-12-28T04:00:00Z"));
  window.history.replaceState(null, "", "/dashboard");
  vi.spyOn(Element.prototype, "getClientRects").mockReturnValue({
    length: 1,
  } as DOMRectList);
  state.programDays = [
    {
      date: "2026-11-02",
      endDate: "2026-11-06",
      reason: "Midterm Week",
      schedulingEffect: "PAUSE_REGULAR",
    },
    {
      date: "2026-12-20",
      endDate: "2026-12-22",
      reason: "Art Festival",
      schedulingEffect: "PAUSE_REGULAR",
    },
    {
      date: "2027-01-18",
      endDate: "2027-01-22",
      reason: "Finals",
      schedulingEffect: "PAUSE_REGULAR",
    },
  ];
  state.schoolDays = [
    { date: "2026-12-28", isSchoolDay: false, timetableWeekday: null, version: 1, scheduleRevision: 1 },
    { date: "2026-12-29", isSchoolDay: false, timetableWeekday: null, version: 1, scheduleRevision: 1 },
    { date: "2026-12-30", isSchoolDay: false, timetableWeekday: null, version: 1, scheduleRevision: 1 },
    { date: "2026-12-31", isSchoolDay: false, timetableWeekday: null, version: 1, scheduleRevision: 1 },
    { date: "2027-01-01", isSchoolDay: false, timetableWeekday: null, version: 1, scheduleRevision: 1 },
    { date: "2027-01-02", isSchoolDay: false, timetableWeekday: null, version: 1, scheduleRevision: 1 },
    { date: "2027-01-03", isSchoolDay: false, timetableWeekday: null, version: 1, scheduleRevision: 1 },
    { date: "2027-01-08", isSchoolDay: true, timetableWeekday: 4, version: 1, scheduleRevision: 1 },
    { date: "2027-01-09", isSchoolDay: true, timetableWeekday: 5, version: 1, scheduleRevision: 1 },
  ];
  state.programError = null;
  state.schoolError = null;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const tree = (locale: "en" | "zh" = "en") => (
  <NextIntlClientProvider
    locale={locale}
    timeZone="Asia/Shanghai"
    messages={locale === "en" ? en : zh}
  >
    <ScheduleNotices />
  </NextIntlClientProvider>
);

it.each(["en", "zh"] as const)(
  "groups consecutive no-school days, clarifies timetable swaps, highlights active breaks, and collapses past notices in %s",
  (locale) => {
    render(tree(locale));
    const t = (locale === "en" ? en : zh).scheduleNotices;
    const school = (locale === "en" ? en : zh).schoolCalendar;

    expect(screen.getByRole("heading", { name: t.title })).toBeTruthy();
    expect(screen.getByText(t.exceptionNote)).toBeTruthy();
    // 7 consecutive no-school days collapse to a single No school row
    expect(screen.getAllByText(school.noSchool)).toHaveLength(1);
    expect(screen.getByText(new RegExp(t.today))).toBeTruthy();
    // Upcoming break highlights the real reason ("Finals") prominently
    expect(screen.getByText("Finals")).toBeTruthy();

    const details = document.querySelector("details");
    expect(details).toBeTruthy();
    expect(details?.open).toBe(false);
    expect(details?.textContent).toContain("Art Festival");
    expect(details?.textContent).toContain("Midterm Week");
    // Newest past notice appears before older past notice
    const html = details?.innerHTML ?? "";
    expect(html.indexOf("Art Festival")).toBeLessThan(
      html.indexOf("Midterm Week"),
    );

    // Timetable swap & weekend make-up day outcomes
    expect(
      screen.getByText(locale === "en" ? /Thursday timetable/ : /星期四课表/),
    ).toBeTruthy();
    expect(
      screen.getByText(locale === "en" ? /Make-up school day/ : /调休补课日/),
    ).toBeTruthy();
  },
);

it("preserves #school-calendar/YYYY-MM-DD notification deep-link arrival and focus reveal", () => {
  window.history.replaceState(null, "", "/dashboard#school-calendar/2027-01-08");
  state.schoolDays = [
    {
      date: "2027-01-08",
      isSchoolDay: true,
      timetableWeekday: 4,
      version: 2,
      scheduleRevision: 2,
    },
  ];
  render(tree("en"));
  expect(state.schoolQuery).toHaveBeenLastCalledWith(
    { from: "2027-01-08", to: "2027-01-08" },
    { enabled: true, refetchInterval: false },
  );
  expect(screen.getByText(en.schoolCalendar.requestedDateTitle)).toBeTruthy();
  expect(
    screen.getByRole("link", { name: en.schoolCalendar.viewUpcoming }),
  ).toBeTruthy();
  expect(state.reveal).toHaveBeenCalledExactlyOnceWith(
    document.getElementById("school-calendar"),
  );
});

it("keeps program notices visible when school calendar fails and hides denied caches", () => {
  state.schoolError = { message: "Offline" };
  const view = render(tree("en"));
  expect(screen.getByText("Finals")).toBeTruthy();
  expect(screen.getByText(en.schoolCalendar.noticeLoadFailed)).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", { name: en.schoolCalendar.refresh }),
  );
  expect(state.schoolRefetch).toHaveBeenCalledOnce();

  state.programError = { message: "Denied", data: { code: "FORBIDDEN" } };
  view.rerender(tree("en"));
  expect(screen.queryByText("Finals")).toBeNull();
});

it("renders no card when both sources are empty", () => {
  state.programDays = [];
  state.schoolDays = [];
  render(tree("en"));
  expect(screen.queryByRole("heading")).toBeNull();
});

it("renders the compact urgent strip only for active or <=7-day scheduling-impact changes", () => {
  const renderStrip = (locale: "en" | "zh" = "en") =>
    render(
      <NextIntlClientProvider
        locale={locale}
        timeZone="Asia/Shanghai"
        messages={locale === "en" ? en : zh}
      >
        <UrgentScheduleNoticeStrip />
      </NextIntlClientProvider>,
    );

  // Active Dec 28 - Jan 3 closure qualifies
  renderStrip("en");
  expect(screen.getByText(en.schoolCalendar.noSchool)).toBeTruthy();
  expect(screen.getByText(en.scheduleNotices.urgentPauseSummary)).toBeTruthy();
  expect(
    screen.getByRole("link", { name: /View all \(4\)/ }),
  ).toBeTruthy();
  cleanup();

  // Only distant Finals (21 days away) + past notices -> strip renders nothing
  state.schoolDays = [];
  renderStrip("en");
  expect(screen.queryByRole("complementary")).toBeNull();
  cleanup();

  // Informational-only notice tomorrow (no scheduling impact) -> strip renders nothing
  state.programDays = [
    {
      date: "2026-12-29",
      endDate: "2026-12-29",
      reason: "Info announcement only",
      schedulingEffect: "NOTICE",
    },
  ];
  renderStrip("en");
  expect(screen.queryByRole("complementary")).toBeNull();
  cleanup();

  // Imminent closure in 3 days in Chinese renders cleanly
  state.programDays = [];
  state.schoolDays = [
    { date: "2026-12-31", isSchoolDay: false, timetableWeekday: null, version: 1, scheduleRevision: 1 },
    { date: "2027-01-01", isSchoolDay: false, timetableWeekday: null, version: 1, scheduleRevision: 1 },
  ];
  renderStrip("zh");
  expect(screen.getByText(zh.schoolCalendar.noSchool)).toBeTruthy();
  expect(screen.getByText("3 天后")).toBeTruthy();
  expect(screen.getByText(zh.scheduleNotices.urgentPauseSummary)).toBeTruthy();
  cleanup();

  // When program calendar is unavailable, do not claim "Thursday sessions run" on a timetable swap
  state.programDays = undefined;
  state.programError = { message: "Offline" };
  state.schoolDays = [
    { date: "2026-12-30", isSchoolDay: true, timetableWeekday: 4, version: 1, scheduleRevision: 1 },
  ];
  renderStrip("en");
  expect(screen.queryByText(/Thursday sessions run/)).toBeNull();
});
