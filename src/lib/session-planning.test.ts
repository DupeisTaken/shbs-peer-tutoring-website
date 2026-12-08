import { describe, expect, it } from "vitest";
import { createProgramDateTimeParser } from "./program-time";
import {
  PLANNED_SESSION_MINUTES,
  UNUSUAL_SESSION_DURATION_MAX_MIN,
  isOddSessionTime,
  nextRecurringEffectiveDate,
  oneNegotiationAction,
  plannedWindow,
  planningWeeks,
  responseDeadline,
  resolvePlanningCalendarDay,
  weekCutoffDate,
} from "./session-planning";

describe("dated planning contracts", () => {
  it("reuses instants without reusing a lesson's location or skipping input validation", () => {
    const parse = createProgramDateTimeParser();
    const input = { date: "2026-11-02", startMin: 900, roomId: "room-a", online: false };
    const first = plannedWindow(input, "Asia/Shanghai", parse);
    first.startsAt.setTime(0);
    const next = plannedWindow({ ...input, roomId: "room-b" }, "Asia/Shanghai", parse);
    expect(next).toEqual(plannedWindow({ ...input, roomId: "room-b" }, "Asia/Shanghai"));
    expect(plannedWindow({ ...input, online: true }, "Asia/Shanghai", parse).roomId).toBeNull();
    expect(() => plannedWindow({ ...input, roomId: "" }, "Asia/Shanghai", parse)).toThrow();
    for (const [date, startMin, zone] of [
      ["2026-03-08", 150, "America/New_York"],
      ["2026-11-01", 90, "America/New_York"],
      ["2026-10-04", 105, "Australia/Lord_Howe"],
    ] as const) {
      for (let attempt = 0; attempt < 2; attempt++)
        expect(() => plannedWindow({ ...input, date, startMin }, zone, parse)).toThrow();
    }
  });
  it("uses shared school defaults and semantic revisions rather than editor note versions", () => {
    expect(resolvePlanningCalendarDay("2026-10-31", []).isSchoolDay).toBe(
      false,
    );
    expect(
      resolvePlanningCalendarDay("2026-10-31", [
        {
          date: "2026-10-31",
          isSchoolDay: true,
          timetableWeekday: 1,
          version: 8,
          scheduleRevision: 2,
        },
      ]),
    ).toEqual({
      date: "2026-10-31",
      isSchoolDay: true,
      effectiveTimetableWeekday: 1,
      calendarRevision: 2,
    });
    expect(
      resolvePlanningCalendarDay("2026-10-31", [
        {
          date: "2026-10-31",
          isSchoolDay: true,
          timetableWeekday: 1,
          active: false,
          version: 9,
          scheduleRevision: 3,
        },
      ]),
    ).toEqual({
      date: "2026-10-31",
      isSchoolDay: false,
      effectiveTimetableWeekday: null,
      calendarRevision: 3,
    });
  });
  it("keeps visible Monday weeks stable while Sunday prepares one further week", () => {
    expect(
      planningWeeks(new Date("2026-11-01T04:00:00Z"), "Asia/Shanghai"),
    ).toEqual({
      today: "2026-11-01",
      start: "2026-10-26",
      end: "2026-11-08",
      prepareEnd: "2026-11-15",
    });
    expect(
      planningWeeks(new Date("2026-11-01T16:00:00Z"), "Asia/Shanghai").start,
    ).toBe("2026-11-02");
  });
  it("enforces 45-minute plans, including the final midnight boundary", () => {
    const window = plannedWindow(
      { date: "2026-11-01", startMin: 1395, online: false },
      "Asia/Shanghai",
    );
    expect(window.endMin).toBe(1440);
    expect(window.endsAt.toISOString()).toBe("2026-11-01T16:00:00.000Z");
    expect(() =>
      plannedWindow(
        { date: "2026-02-30", startMin: 900, online: false },
        "Asia/Shanghai",
      ),
    ).toThrow();
    expect(() =>
      plannedWindow(
        { date: "2026-11-01", startMin: 1396, online: false },
        "Asia/Shanghai",
      ),
    ).toThrow();
  });
  it("never truncates silence acceptance for a short-notice offer", () => {
    const delivered = new Date("2026-11-01T00:00:00Z");
    expect(
      responseDeadline(delivered, new Date("2026-11-02T00:00:00Z")),
    ).toBeNull();
    expect(
      responseDeadline(
        delivered,
        new Date("2026-11-02T00:00:01Z"),
      )?.toISOString(),
    ).toBe("2026-11-02T00:00:00.000Z");
  });
  it("refuses a DST jump with valid endpoints but a non-45-minute elapsed interval", () => {
    expect(() =>
      plannedWindow(
        { date: "2026-10-04", startMin: 105, online: false },
        "Australia/Lord_Howe",
      ),
    ).toThrow();
    expect(() =>
      plannedWindow(
        { date: "2026-10-04", startMin: 180, online: false },
        "Australia/Lord_Howe",
      ),
    ).not.toThrow();
  });
  it("bounds individual negotiation at C without inventing an absence", () => {
    expect(oneNegotiationAction(1, "REJECT")).toBe("COUNTER");
    expect(oneNegotiationAction(2, "REJECT")).toBe("COUNTER");
    expect(oneNegotiationAction(3, "REJECT")).toBe("CANCEL");
    expect(oneNegotiationAction(3, "ACCEPT")).toBe("AGREE");
  });
  it("flags odd session hours outside 06:00–22:00 without flagging normal daytime windows", () => {
    expect(isOddSessionTime(60)).toBe(true); // 01:00–01:45
    expect(isOddSessionTime(359)).toBe(true); // 05:59–06:44
    expect(isOddSessionTime(360)).toBe(false); // 06:00–06:45
    expect(isOddSessionTime(900)).toBe(false); // 15:00–15:45
    expect(isOddSessionTime(1275)).toBe(false); // 21:15–22:00
    expect(isOddSessionTime(1276)).toBe(true); // 21:16–22:01
    expect(isOddSessionTime(1320)).toBe(true); // 22:00–22:45
    expect(isOddSessionTime(600, 1330)).toBe(true); // ends after 22:00
    expect(UNUSUAL_SESSION_DURATION_MAX_MIN).toBe(PLANNED_SESSION_MINUTES * 3);
    expect(UNUSUAL_SESSION_DURATION_MAX_MIN).toBe(135);
  });
  it("computes the 22:00 end-of-week cutoff on the last Mon–Fri school day before the weekend", () => {
    // Standard school week Mon 2026-12-07 .. Fri 2026-12-11
    expect(weekCutoffDate("2026-12-07", [])).toBe("2026-12-11");
    // Mon Dec 7 14:35 GMT+8 (06:35Z) -> next Monday Dec 14
    expect(
      nextRecurringEffectiveDate(
        new Date("2026-12-07T06:35:00Z"),
        "Asia/Shanghai",
      ),
    ).toBe("2026-12-14");
    // Fri Dec 11 21:59 GMT+8 (13:59Z) -> next Monday Dec 14
    expect(
      nextRecurringEffectiveDate(
        new Date("2026-12-11T13:59:00Z"),
        "Asia/Shanghai",
      ),
    ).toBe("2026-12-14");
    // Fri Dec 11 22:00 GMT+8 (14:00Z) -> Monday after next Dec 21
    expect(
      nextRecurringEffectiveDate(
        new Date("2026-12-11T14:00:00Z"),
        "Asia/Shanghai",
      ),
    ).toBe("2026-12-21");
    // Sat Dec 12 / Sun Dec 13 -> Monday after next Dec 21
    expect(
      nextRecurringEffectiveDate(
        new Date("2026-12-12T04:00:00Z"),
        "Asia/Shanghai",
      ),
    ).toBe("2026-12-21");
    expect(
      nextRecurringEffectiveDate(
        new Date("2026-12-13T12:00:00Z"),
        "Asia/Shanghai",
      ),
    ).toBe("2026-12-21");

    // Short week: Thu Dec 10 and Fri Dec 11 closed -> cutoff shifts to Wed Dec 9 22:00
    const thuFriClosed = [
      { date: "2026-12-10", isSchoolDay: false, timetableWeekday: null },
      { date: "2026-12-11", isSchoolDay: false, timetableWeekday: null },
    ];
    expect(weekCutoffDate("2026-12-07", thuFriClosed)).toBe("2026-12-09");
    expect(
      nextRecurringEffectiveDate(
        new Date("2026-12-09T13:59:00Z"), // Wed 21:59 GMT+8
        "Asia/Shanghai",
        thuFriClosed,
      ),
    ).toBe("2026-12-14");
    expect(
      nextRecurringEffectiveDate(
        new Date("2026-12-09T14:00:00Z"), // Wed 22:00 GMT+8
        "Asia/Shanghai",
        thuFriClosed,
      ),
    ).toBe("2026-12-21");
    expect(
      nextRecurringEffectiveDate(
        new Date("2026-12-10T04:00:00Z"), // Thu closed day
        "Asia/Shanghai",
        thuFriClosed,
      ),
    ).toBe("2026-12-21");

    // Entire Mon–Fri week closed -> falls back to Friday 22:00
    const allClosed = [
      "2026-12-07",
      "2026-12-08",
      "2026-12-09",
      "2026-12-10",
      "2026-12-11",
    ].map((date) => ({ date, isSchoolDay: false, timetableWeekday: null }));
    expect(weekCutoffDate("2026-12-07", allClosed)).toBe("2026-12-11");
    expect(
      nextRecurringEffectiveDate(
        new Date("2026-12-11T13:59:00Z"),
        "Asia/Shanghai",
        allClosed,
      ),
    ).toBe("2026-12-14");
    expect(
      nextRecurringEffectiveDate(
        new Date("2026-12-11T14:00:00Z"),
        "Asia/Shanghai",
        allClosed,
      ),
    ).toBe("2026-12-21");
  });
});
