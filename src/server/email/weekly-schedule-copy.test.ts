// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { renderEmail } from "./template";
import { weeklyScheduleEmailCopy } from "./weekly-schedule-copy";
import type { WeeklyScheduleItem } from "~/lib/weekly-schedule-reminder";

const link = "https://school.example/signin?callbackUrl=%2Fschedule%23sessions";
const tuteeLink =
  "https://school.example/signin?callbackUrl=%2Fstudent%3Fview%3Dschedule%23sessions";
const unsubscribeUrl = "https://school.example/unsubscribe?token=synthetic";
const createdAt = new Date("2026-12-20T08:05:00.000Z");

const tutorItems: WeeklyScheduleItem[] = [
  {
    id: "cohort:1:tutor",
    kind: "tutoring",
    role: "tutor",
    date: "2026-12-21",
    startsAt: "2026-12-21T07:30:00.000Z",
    endsAt: "2026-12-21T08:15:00.000Z",
    title: "Mathematics",
    partnerLabel: "Alex Chen, Jamie Wu",
    location: { online: false, roomName: "204" },
    tag: null,
  },
  {
    id: "cohort:2:tutor",
    kind: "tutoring",
    role: "tutor",
    date: "2026-12-23",
    startsAt: "2026-12-23T08:00:00.000Z",
    endsAt: "2026-12-23T08:45:00.000Z",
    title: "Physics",
    partnerLabel: "Sam Li",
    location: { online: true, roomName: null },
    tag: "rescheduled",
  },
  {
    id: "meeting:1",
    kind: "meeting",
    role: "tutor",
    date: "2026-12-24",
    startsAt: "2026-12-24T04:15:00.000Z",
    endsAt: null,
    title: "Weekly Tutor Sync",
    partnerLabel: null,
    location: null,
    tag: null,
  },
  {
    id: "interview:1",
    kind: "interview",
    role: "tutor",
    date: "2026-12-25",
    startsAt: "2026-12-25T07:00:00.000Z",
    endsAt: null,
    title: "Morgan Park",
    partnerLabel: null,
    location: null,
    tag: null,
  },
];

const tuteeItems: WeeklyScheduleItem[] = [
  {
    id: "cohort:1:tutee",
    kind: "tutoring",
    role: "tutee",
    date: "2026-12-21",
    startsAt: "2026-12-21T07:30:00.000Z",
    endsAt: "2026-12-21T08:15:00.000Z",
    title: "Mathematics",
    partnerLabel: "Taylor Lin",
    location: { online: false, roomName: "204" },
    tag: null,
  },
  {
    id: "cohort:3:tutee",
    kind: "tutoring",
    role: "tutee",
    date: "2026-12-24",
    startsAt: "2026-12-24T08:30:00.000Z",
    endsAt: "2026-12-24T09:15:00.000Z",
    title: "Chemistry",
    partnerLabel: "Jordan Wu",
    location: { online: true, roomName: null },
    tag: "extra",
  },
];

describe("weeklyScheduleEmailCopy", () => {
  it.each(["en", "zh"] as const)(
    "renders tutor weekly digest in %s with calendar shifts, pending notice, and tutor reschedule guidance",
    (locale) => {
      const copy = weeklyScheduleEmailCopy({
        weekStartDate: "2026-12-21",
        weekEndDate: "2026-12-27",
        roleScope: "tutor",
        items: tutorItems,
        calendarNotices: [
          {
            kind: "school_day_override",
            date: "2026-12-23",
            isSchoolDay: true,
            timetableWeekday: 1,
          },
          {
            kind: "tutoring_pause",
            startDate: "2026-12-24",
            endDate: "2026-12-25",
            schedulingEffect: "PAUSE_REGULAR",
          },
        ],
        pendingRescheduleCount: 2,
        link,
        createdAt,
        timeZone: "Asia/Shanghai",
        locale,
        unsubscribeUrl,
      });

      const html = renderEmail({
        brand: "SHBS Peer Tutoring",
        ...copy,
      });
      const doc = new DOMParser().parseFromString(html, "text/html");

      // Privacy-safe inbox preview never leaks participant names, subjects, or rooms.
      const preheader = doc.querySelector(".preheader")?.textContent ?? "";
      expect(preheader).not.toMatch(/Alex|Jamie|Sam|Morgan|204|Mathematics|Physics/);

      // Structured schedule + notices + reschedule callout render cleanly.
      const text = doc.body.textContent ?? "";
      expect(text).toContain("Mathematics");
      expect(text).toContain("Alex Chen, Jamie Wu");
      expect(text).toContain("Weekly Tutor Sync");
      expect(text).toContain("Morgan Park");
      expect(copy.text).toContain(link);
      expect(copy.text).toContain(unsubscribeUrl);

      if (locale === "en") {
        expect(copy.subject).toBe("Next Week's Schedule");
        expect(text).toContain("Dec 21–27");
        expect(text).toContain("24 hours to reply");
        expect(text).toContain("45 minutes before it starts");
        expect(text).toContain("2 pending schedule requests await review or reply.");
        expect(text).toContain("Follows Monday timetable");
        expect(text).toContain("Rescheduled");
      } else {
        expect(copy.subject).toBe("下周日程安排");
        expect(text).toContain("12月21日–27日");
        expect(text).toContain("24 小时回复时间");
        expect(text).toContain("45 分钟");
        expect(text).toContain("2 项待处理的时间调整请求");
        // Strictly adheres to peer terminology glossary.
        expect(text).not.toMatch(/导师|辅导员|学员|授课|在职/);
      }
    },
  );

  it.each(["en", "zh"] as const)(
    "renders tutee weekly digest in %s with tutee-accurate suggestion guidance and no meeting/tutor copy",
    (locale) => {
      const copy = weeklyScheduleEmailCopy({
        weekStartDate: "2026-12-21",
        weekEndDate: "2026-12-27",
        roleScope: "tutee",
        items: tuteeItems,
        calendarNotices: [],
        pendingRescheduleCount: 0,
        link: tuteeLink,
        createdAt,
        timeZone: "Asia/Shanghai",
        locale,
        unsubscribeUrl,
        requiredByProgram: true,
      });

      const html = renderEmail({
        brand: "SHBS Peer Tutoring",
        ...copy,
      });
      const doc = new DOMParser().parseFromString(html, "text/html");
      const text = doc.body.textContent ?? "";

      expect(text).toContain("Taylor Lin");
      expect(text).toContain("Chemistry");
      expect(text).not.toContain("45 minutes");
      expect(text).not.toContain("45 分钟");
      if (locale === "en") {
        expect(text).toContain("Suggest a new time");
        expect(doc.querySelector(".footer-unsubscribe")?.textContent).toBe(
          "Manage email preferences",
        );
      } else {
        expect(text).toContain("建议新的时间");
        expect(doc.querySelector(".footer-unsubscribe")?.textContent).toBe(
          "管理邮件偏好",
        );
        expect(text).not.toMatch(/导师|辅导员|学员|授课|在职/);
      }
    },
  );

  it("splits dual-role accounts into As Tutor and As Tutee sections in one unified email", () => {
    const copy = weeklyScheduleEmailCopy({
      weekStartDate: "2026-12-28",
      weekEndDate: "2027-01-03",
      roleScope: "both",
      items: [tutorItems[0]!, tuteeItems[0]!],
      truncatedCount: 3,
      calendarNotices: [],
      pendingRescheduleCount: 0,
      link,
      createdAt,
      timeZone: "Asia/Shanghai",
      locale: "en",
      unsubscribeUrl,
    });

    expect(copy.subject).toBe("Next Week's Schedule");
    expect(copy.text).toContain("Dec 28–Jan 3");
    expect(copy.text).toContain("As Tutor:");
    expect(copy.text).toContain("As Tutee:");
    expect(copy.text).toContain("+3 more scheduled items");
  });

  it("escapes untrusted subject, partner, and room labels without creating executable HTML", () => {
    const copy = weeklyScheduleEmailCopy({
      weekStartDate: "2026-12-21",
      weekEndDate: "2026-12-27",
      roleScope: "tutor",
      items: [
        {
          id: "cohort:xss:tutor",
          kind: "tutoring",
          role: "tutor",
          date: "2026-12-21",
          startsAt: "2026-12-21T07:30:00.000Z",
          endsAt: "2026-12-21T08:15:00.000Z",
          title: '<script>alert("s")</script> Math',
          partnerLabel: '<img src=x onerror="alert(1)">',
          location: { online: false, roomName: '204" onclick="x()' },
          tag: "exception",
        },
      ],
      calendarNotices: [],
      pendingRescheduleCount: 0,
      link,
      createdAt,
      timeZone: "Asia/Shanghai",
      locale: "en",
      unsubscribeUrl,
    });
    const html = renderEmail({ brand: "SHBS Peer Tutoring", ...copy });
    const doc = new DOMParser().parseFromString(html, "text/html");
    expect(doc.querySelector("script,img,[onerror],[onclick]")).toBeNull();
    expect(doc.body.textContent).toContain('<script>alert("s")</script> Math');
  });

  it("gates tutoring reschedule text on tutoring items and omits the callout for interview-only weeks", () => {
    const meetingOnly = weeklyScheduleEmailCopy({
      weekStartDate: "2026-12-21",
      weekEndDate: "2026-12-27",
      roleScope: "tutor",
      items: [tutorItems[2]!],
      calendarNotices: [],
      pendingRescheduleCount: 0,
      link,
      createdAt,
      timeZone: "Asia/Shanghai",
      locale: "en",
      unsubscribeUrl,
    });
    expect(meetingOnly.text).toContain("Can't make a meeting?");
    expect(meetingOnly.text).toContain("45 minutes before it starts");
    expect(meetingOnly.text).not.toContain("24 hours to reply");

    const interviewOnly = weeklyScheduleEmailCopy({
      weekStartDate: "2026-12-21",
      weekEndDate: "2026-12-27",
      roleScope: "tutor",
      items: [tutorItems[3]!],
      calendarNotices: [],
      pendingRescheduleCount: 0,
      link,
      createdAt,
      timeZone: "Asia/Shanghai",
      locale: "en",
      unsubscribeUrl,
    });
    expect(interviewOnly.text).not.toContain("Can't make a");
    expect(interviewOnly.text).not.toContain("Interview: Morgan Park");
    expect(interviewOnly.text).toContain("(Interview): Morgan Park");
  });
});
