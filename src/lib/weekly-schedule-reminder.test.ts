import { describe, expect, it } from "vitest";
import {
  WEEKLY_SCHEDULE_WINDOW_MS,
  addWeeklyScheduleDays,
  computeNextWeeklyScheduleWakeMs,
  currentWeeklyScheduleWindow,
  isWeeklyScheduleReminderDue,
  parseWeeklyScheduleContext,
  resolveWeeklyScheduleRoleScope,
  weeklyScheduleDestination,
  weeklyScheduleIsoWeekday,
} from "./weekly-schedule-reminder";

describe("weekly schedule reminder window", () => {
  it("opens strictly on Sunday 16:00–17:00 in the program time zone and targets Mon–Sun next week", () => {
    // 2026-12-20 is Sunday in Asia/Shanghai (UTC+8): 16:00 CST = 08:00 UTC.
    const before = new Date("2026-12-20T07:59:59.000Z");
    const atStart = new Date("2026-12-20T08:00:00.000Z");
    const mid = new Date("2026-12-20T08:30:00.000Z");
    const atEnd = new Date("2026-12-20T09:00:00.000Z");
    const saturday = new Date("2026-12-19T08:15:00.000Z");
    const monday = new Date("2026-12-21T08:15:00.000Z");

    expect(currentWeeklyScheduleWindow(before, "Asia/Shanghai")).toBeNull();
    expect(currentWeeklyScheduleWindow(atEnd, "Asia/Shanghai")).toBeNull();
    expect(currentWeeklyScheduleWindow(saturday, "Asia/Shanghai")).toBeNull();
    expect(currentWeeklyScheduleWindow(monday, "Asia/Shanghai")).toBeNull();

    const winStart = currentWeeklyScheduleWindow(atStart, "Asia/Shanghai");
    expect(winStart).toEqual({
      sendDate: "2026-12-20",
      weekStartDate: "2026-12-21",
      weekEndDate: "2026-12-27",
      scheduledAt: atStart,
      windowEnd: atEnd,
      timeZone: "Asia/Shanghai",
    });

    const winMid = currentWeeklyScheduleWindow(mid, "Asia/Shanghai");
    expect(winMid?.weekStartDate).toBe("2026-12-21");
    expect(winMid?.weekEndDate).toBe("2026-12-27");
    expect(weeklyScheduleIsoWeekday("2026-12-20")).toBe(7);
    expect(weeklyScheduleIsoWeekday("2026-12-21")).toBe(1);
    expect(addWeeklyScheduleDays("2026-12-20", 7)).toBe("2026-12-27");
  });

  it("handles DST time zones accurately when computing next wake timestamps", () => {
    // 2026-11-01 is Sunday (US DST fall-back day in America/New_York; 16:00 EST = 21:00 UTC).
    const beforeWake = Date.parse("2026-11-01T19:00:00.000Z");
    const expectedWake = Date.parse("2026-11-01T21:00:00.000Z");
    expect(
      computeNextWeeklyScheduleWakeMs(beforeWake, "America/New_York"),
    ).toBe(expectedWake);

    // Inside the active Sunday 16:00–17:00 window, returns nowMs immediately.
    const insideWindow = Date.parse("2026-11-01T21:20:00.000Z");
    expect(
      computeNextWeeklyScheduleWakeMs(insideWindow, "America/New_York"),
    ).toBe(insideWindow);

    // Immediately after 17:00, advances to next Sunday 16:00 EST (2026-11-08 21:00 UTC).
    const afterWindow = Date.parse("2026-11-01T22:00:00.000Z");
    expect(
      computeNextWeeklyScheduleWakeMs(afterWindow, "America/New_York"),
    ).toBe(Date.parse("2026-11-08T21:00:00.000Z"));
  });

  it("checks bounded due window and role destinations", () => {
    const scheduled = new Date("2026-12-20T08:00:00.000Z");
    expect(
      isWeeklyScheduleReminderDue(
        scheduled,
        new Date(scheduled.getTime() - 1),
      ),
    ).toBe(false);
    expect(isWeeklyScheduleReminderDue(scheduled, scheduled)).toBe(true);
    expect(
      isWeeklyScheduleReminderDue(
        scheduled,
        new Date(scheduled.getTime() + WEEKLY_SCHEDULE_WINDOW_MS - 1),
      ),
    ).toBe(true);
    expect(
      isWeeklyScheduleReminderDue(
        scheduled,
        new Date(scheduled.getTime() + WEEKLY_SCHEDULE_WINDOW_MS),
      ),
    ).toBe(false);

    expect(resolveWeeklyScheduleRoleScope([{ role: "tutor" }])).toBe("tutor");
    expect(resolveWeeklyScheduleRoleScope([{ role: "tutee" }])).toBe("tutee");
    expect(
      resolveWeeklyScheduleRoleScope([{ role: "tutor" }, { role: "tutee" }]),
    ).toBe("both");

    expect(weeklyScheduleDestination("tutor")).toBe("/schedule#sessions");
    expect(weeklyScheduleDestination("both")).toBe("/schedule#sessions");
    expect(weeklyScheduleDestination("tutee")).toBe(
      "/student?view=schedule#sessions",
    );
  });

  it("rejects empty-item or malformed contexts", () => {
    expect(
      parseWeeklyScheduleContext({
        kind: "weekly_schedule",
        sendDate: "2026-12-20",
        weekStartDate: "2026-12-21",
        weekEndDate: "2026-12-27",
        scheduledAt: "2026-12-20T08:00:00.000Z",
        timeZone: "Asia/Shanghai",
        roleScope: "tutor",
        items: [],
        truncatedCount: 0,
        calendarNotices: [],
        pendingRescheduleCount: 0,
        fingerprint: "a".repeat(64),
      }),
    ).toBeNull();
  });
});
