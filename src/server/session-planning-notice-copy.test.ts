import { expect, it } from "vitest";
import {
  sessionNoticeContext,
  sessionPlanningNoticeCopy,
} from "./session-planning-notice-copy";

it.each(["en", "zh"] as const)(
  "describes cancellation agreement and rejection explicitly in %s",
  (locale) => {
    const context = {
      kind: "CANCEL",
      isActionable: true,
      startsAt: "2026-11-04T07:00:00.000Z",
      endsAt: "2026-11-04T07:45:00.000Z",
      timeZone: "Asia/Shanghai",
    };
    const proposed = sessionPlanningNoticeCopy(
      "proposed",
      context,
      false,
      locale,
    );
    expect(proposed.subject).toBe(
      locale === "en" ? "Reply Needed: Cancel Session" : "请回复取消辅导提议",
    );
    expect(proposed.text).toContain(
      locale === "en" ? "stays scheduled unless" : "所有相关成员同意前",
    );
    expect(proposed.text).toContain(
      locale === "en" ? "24-hour window" : "24 小时回复期",
    );
    expect(proposed.presentation.action.label).toBe(
      locale === "en" ? "Respond to cancellation" : "回复取消提议",
    );
    expect(proposed.text).toContain(
      locale === "en" ? "Session time:" : "辅导时间",
    );
    expect(proposed.text).not.toContain("Proposed time:");
    const rejected = sessionPlanningNoticeCopy(
      "cancellation_rejected",
      context,
      false,
      locale,
    );
    expect(rejected.text).toContain(
      locale === "en"
        ? "remains scheduled at its confirmed time"
        : "仍按原确认时间进行",
    );
    const explicit = sessionPlanningNoticeCopy(
      "proposed",
      { ...context, requiresExplicitAcceptance: true },
      false,
      locale,
    );
    expect(explicit.text).toContain(
      locale === "en" ? "no response will not accept" : "未回复不会视为接受",
    );
    expect(explicit.text).not.toContain("24-hour window");
  },
);

it.each(["proposed", "countered"])(
  "asks the recipient to reply to %s in each maintained language",
  (event) => {
    const english = sessionPlanningNoticeCopy(event, { isActionable: true });
    const chinese = sessionPlanningNoticeCopy(
      event,
      { isActionable: true },
      false,
      "zh",
    );
    expect(english.subject).toContain("Reply Needed:");
    expect(chinese.subject).toContain("请回复");
    expect(english.text).toContain("waiting for your reply");
    expect(chinese.text).toContain("等你回复");
  },
);

it.each(["en", "zh"] as const)(
  "requires affirmative agreement in %s for paused-date offers without advertising a silence timer",
  (locale) => {
    const copy = sessionPlanningNoticeCopy(
      "proposed",
      { isActionable: true, requiresExplicitAcceptance: true },
      false,
      locale,
    );
    expect(copy.text).toContain(
      locale === "en" ? "no response will not accept it" : "未回复不会视为接受",
    );
    expect(copy.text).not.toContain("24-hour window");
    expect(copy.text).not.toContain("accepted automatically");
    // The admitted terms remain explicit-only even if management removes the pause.
    expect(copy.text).not.toContain("on a paused tutoring date");
    expect(copy.text).not.toContain("暂停日期");
    expect(
      sessionNoticeContext({
        requiresExplicitAcceptance: "true",
        privateData: "secret",
      }),
    ).toEqual({});
    expect(sessionNoticeContext({ requiresExplicitAcceptance: true })).toEqual({
      requiresExplicitAcceptance: true,
    });
  },
);

it.each(["en", "zh"] as const)(
  "uses only maintained state guidance in the %s session inbox preview",
  (locale) => {
    const context = {
      isActionable: true,
      subjectLabel: "PRIVATE LESSON",
      roomLabel: "PRIVATE ROOM",
      reason: "PRIVATE REASON",
    };
    const ordinary = sessionPlanningNoticeCopy(
      "proposed",
      context,
      false,
      locale,
    );
    const explicit = sessionPlanningNoticeCopy(
      "proposed",
      { ...context, requiresExplicitAcceptance: true },
      false,
      locale,
    );
    const obsolete = sessionPlanningNoticeCopy(
      "countered",
      context,
      true,
      locale,
    );
    for (const copy of [ordinary, explicit, obsolete]) {
      expect(copy.presentation.preview).not.toMatch(
        /PRIVATE|https:|proposed|countered/,
      );
      expect(copy.presentation.preview).not.toBe(copy.subject);
    }
    expect(ordinary.presentation.preview).toContain(
      locale === "en" ? "exact response deadline" : "准确的回复截止时间",
    );
    expect(explicit.presentation.preview).toContain(
      locale === "en" ? "no response will not accept" : "未回复不会视为接受",
    );
    expect(obsolete.presentation.preview).toContain(
      locale === "en" ? "out of date" : "已过期",
    );
  },
);

it("distinguishes a missed delivered deadline from ordinary short-notice expiry", () => {
  const copy = sessionPlanningNoticeCopy("deadline_missed", {
    startsAt: "2026-11-04T07:00:00.000Z",
    originalStartsAt: "2026-11-03T07:00:00.000Z",
    timeZone: "Asia/Shanghai",
    isActionable: false,
  });
  expect(copy.text).toContain(
    "reply deadline passed while automatic scheduling was temporarily unavailable",
  );
  expect(copy.text).toContain("No session was moved");
  expect(copy.text).not.toContain("automatically accepted");
  expect(copy.subject).toBe("Response Deadline Missed");
});

it("keeps action and delivery-qualified timing explicit without copying private context", () => {
  const copy = sessionPlanningNoticeCopy("proposed", {
    startsAt: "2026-11-02T04:00:00.000Z",
    endsAt: "2026-11-02T04:45:00.000Z",
    originalStartsAt: "2026-11-01T04:00:00.000Z",
    subjectLabel: "Mathematics / Chemistry",
    roomLabel: "Room 101",
    online: false,
    timeZone: "Asia/Shanghai",
    stage: "A",
    isActionable: true,
    reason: "PRIVATE REASON",
    tutees: ["PRIVATE STUDENT"],
    deadlineAt: "fabricated",
  });
  expect(copy.text).toContain("24-hour window starts when the notice is sent");
  expect(copy.text).toContain("Asia/Shanghai");
  expect(copy.text).toContain("Subjects: Mathematics / Chemistry");
  expect(copy.text).toContain("Original start:");
  expect(copy.text).toContain("Room: Room 101");
  expect(copy.text).not.toMatch(/Stage|阶段/);
  expect(copy.text).toContain("accepted automatically");
  expect(copy.text).toContain("Replying to this email won't be recorded");
  expect(copy.text).not.toContain("PRIVATE");
  expect(copy.text).not.toContain("fabricated");
  expect(copy.text.indexOf("accepted automatically")).toBeLessThan(
    copy.text.indexOf("Subjects:"),
  );
  expect(copy.presentation.action.label).toBe("Respond to proposal");
});

it("makes a superseded actionable transition historical instead of inviting stale agreement", () => {
  const copy = sessionPlanningNoticeCopy(
    "countered",
    { isActionable: true, stage: "B" },
    true,
  );
  expect(copy.text).toContain("this offer is no longer open");
  expect(copy.text).not.toContain("Action required:");
  expect(copy.text).not.toContain("waiting for your reply");
  expect(copy.text.startsWith("This earlier notice is out of date")).toBe(true);
  expect(copy.subject).toBe("Outdated Session Notice");
  expect(copy.presentation.action.label).toBe("View current schedule");
});

it("rejects invalid clock context and unknown events without echoing arbitrary text", () => {
  expect(
    sessionNoticeContext({
      startsAt: "2026-02-31T00:00:00.000Z",
      timeZone: "invalid",
      stage: "PRIVATE",
    }),
  ).toEqual({});
  const copy = sessionPlanningNoticeCopy("PRIVATE SUBJECT", {
    text: "PRIVATE BODY",
  });
  expect(copy.text).not.toContain("PRIVATE");
  expect(copy.subject).not.toContain("PRIVATE");
});

it.each([
  ["en", "tutor", "your tutee"],
  ["en", "tutee", "your tutor"],
  ["zh", "tutor", "学习伙伴"],
  ["zh", "tutee", "辅导伙伴"],
] as const)(
  "explains a pause cancellation and extra coordination in %s for a %s",
  (locale, recipientRole, counterpart) => {
    const copy = sessionPlanningNoticeCopy(
      "cancelled",
      {
        outcomeReason: "TUTORING_PAUSE",
        pauseStartDate: "2026-11-19",
        pauseEndDate: "2026-11-26",
        recipientRole,
        startsAt: "2026-11-19T07:50:00.000Z",
        endsAt: "2026-11-19T08:35:00.000Z",
        timeZone: "Asia/Shanghai",
        isActionable: false,
        reason: "PRIVATE PAUSE REASON",
        participantName: "PRIVATE PARTICIPANT",
      },
      false,
      locale,
    );
    expect(copy.text).toContain(counterpart);
    expect(copy.text).toContain(
      locale === "en" ? "November 19, 2026" : "2026年11月19日",
    );
    expect(copy.text).toContain(
      locale === "en" ? "November 26, 2026" : "2026年11月26日",
    );
    expect(copy.text).toContain(locale === "en" ? "(inclusive)" : "含首尾两日");
    expect(copy.text).toContain(
      locale === "en"
        ? "your regular session has been cancelled"
        : "常规辅导已取消",
    );
    expect(copy.text).toContain(
      locale === "en"
        ? "Confirmed extra sessions and agreed rescheduled sessions still go ahead"
        : "已确认的额外辅导和已同意改期的辅导照常进行",
    );
    expect(copy.text).not.toContain("PRIVATE");
    expect(copy.text).not.toContain(
      locale === "en" ? "accepted automatically" : "自动接受",
    );
    expect(copy.subject).toBe(
      locale === "en" ? "Session Cancelled" : "辅导已取消",
    );
    expect(copy.presentation.action.label).toBe(
      locale === "en" ? "View current schedule" : "查看当前安排",
    );
    expect(copy.text).toContain(
      locale === "en"
        ? "check the website for your current confirmed sessions"
        : "当前已确认的辅导安排请以网站为准",
    );
    expect(copy.text).not.toContain(
      locale === "en" ? "response deadline" : "回复截止时间",
    );
  },
);

it.each(["en", "zh"] as const)(
  "retains the ordinary cancellation footer and session action in %s",
  (locale) => {
    const copy = sessionPlanningNoticeCopy("cancelled", {}, false, locale);
    expect(copy.presentation.action.label).toBe(
      locale === "en" ? "View session" : "查看辅导安排",
    );
    expect(copy.text).toContain(
      locale === "en"
        ? "latest schedule and deadlines"
        : "最新安排和回复截止时间请以网站为准",
    );
  },
);

it("renders a single pause date without shifting it into a recipient's previous day", () => {
  const copy = sessionPlanningNoticeCopy("cancelled", {
    outcomeReason: "TUTORING_PAUSE",
    pauseStartDate: "2026-11-19",
    pauseEndDate: "2026-11-19",
    timeZone: "America/Los_Angeles",
    recipientRole: "tutor",
  });
  expect(copy.text).toContain(
    "Regular tutoring is paused on November 19, 2026,",
  );
  expect(copy.text).not.toContain("November 18");
  expect(copy.text).not.toContain("through");
});

it.each([
  { pauseStartDate: "2026-02-30", pauseEndDate: "2026-03-02" },
  { pauseStartDate: "2026-11-26", pauseEndDate: "2026-11-19" },
  { pauseStartDate: "PRIVATE\nDATE", pauseEndDate: "2026-11-26" },
  { pauseStartDate: "2026-11-19" },
])(
  "rejects incomplete, invalid or reversed pause policy facts: %j",
  (range) => {
    const input = {
      outcomeReason: "TUTORING_PAUSE",
      recipientRole: "tutor",
      ...range,
    };
    expect(sessionNoticeContext(input)).toEqual({});
    const copy = sessionPlanningNoticeCopy("cancelled", input);
    expect(copy.subject).toBe("Session Cancelled");
    expect(copy.text).not.toContain("PRIVATE");
    expect(copy.text).not.toContain("Regular tutoring is paused");
  },
);

it("keeps pause metadata out of unrelated schedule events and ignores unknown roles", () => {
  const context = {
    outcomeReason: "TUTORING_PAUSE",
    pauseStartDate: "2026-11-19",
    pauseEndDate: "2026-11-26",
    recipientRole: "PRIVATE ROLE",
  };
  expect(sessionNoticeContext(context)).toEqual({
    outcomeReason: "TUTORING_PAUSE",
    pauseStartDate: "2026-11-19",
    pauseEndDate: "2026-11-26",
  });
  expect(
    sessionPlanningNoticeCopy("schedule_updated", context).text,
  ).not.toContain("Your scheduled regular session has been cancelled");
  expect(sessionPlanningNoticeCopy("cancelled", context).text).toContain(
    "your tutoring partner",
  );
});

it("keeps bounded single-line subject/room labels and distinguishes an online lesson", () => {
  expect(
    sessionNoticeContext({
      subjectLabel: "PRIVATE\nNOTES",
      roomLabel: "x".repeat(121),
    }),
  ).toEqual({});
  const copy = sessionPlanningNoticeCopy("proposed", {
    subjectLabel: "Mathematics",
    roomLabel: "Ignored room",
    online: true,
  });
  expect(copy.text).toContain("Location: Online");
  expect(copy.text).not.toContain("Ignored room");
});

it.each([
  ["suggestion", "Time Suggested"],
  ["schedule_updated", "Schedule Updated"],
  ["proposed", "Reply Needed: Time Proposal"],
  ["countered", "Reply Needed: New Time"],
  ["response_accepted", "Time Reply Received"],
  ["response_autoaccepted", "Time Reply Auto-Accepted"],
  ["accepted", "Session Time Confirmed"],
  ["autoaccepted", "Session Time Auto-Accepted"],
  ["split_requested", "Separate Times Requested"],
  ["split", "Group Session Split"],
  ["cancelled", "Session Cancelled"],
  ["expired", "Time Request Expired"],
  ["deadline_missed", "Response Deadline Missed"],
  ["stale", "Time Request Inactive"],
] as const)(
  "gives %s a concise maintained subject in each language without appending course labels",
  (event, subject) => {
    const copy = sessionPlanningNoticeCopy(event, {
      subjectLabel: "AP Language & Composition - G12",
    });
    expect(copy.subject).toBe(subject);
    expect(copy.subject).not.toContain("AP Language");
    expect(copy.text).toContain("Subjects: AP Language & Composition - G12");
    expect(copy.subject).not.toMatch(/\b[a-z]+_[a-z_]+\b/);
    const withoutLesson = sessionPlanningNoticeCopy(event, {});
    expect(withoutLesson.subject).toBe(subject);
    expect(withoutLesson.subject.length).toBeLessThanOrEqual(32);
    expect(withoutLesson.subject).not.toMatch(/\p{Script=Han}/u);
    const chinese = sessionPlanningNoticeCopy(event, {}, false, "zh");
    expect(chinese.subject).toContain("辅导");
    expect(chinese.subject).not.toMatch(/\b[a-z]+_[a-z_]+\b|Session|Time|Reply/);
    expect(chinese.presentation.locale).toBe("zh");
  },
);

it("preserves group agreement and ordinary-expiry consequences", () => {
  expect(sessionPlanningNoticeCopy("response_accepted", {}).text).toContain(
    "only when everyone accepts the same time",
  );
  expect(sessionPlanningNoticeCopy("response_autoaccepted", {}).text).toContain(
    "group time is not confirmed until everyone agrees",
  );
  expect(sessionPlanningNoticeCopy("expired", {}).text).toContain(
    "keeps its original time",
  );
});

const dated = {
  startsAt: "2026-11-02T04:00:00.000Z",
  endsAt: "2026-11-02T04:45:00.000Z",
  timeZone: "Asia/Shanghai",
};

it("condenses same-local-day ranges in each language and states the zone once", () => {
  const copy = sessionPlanningNoticeCopy("proposed", {
    ...dated,
    originalStartsAt: dated.startsAt,
  });
  expect(copy.text).toContain(
    "Proposed time: November 2, 2026, 12:00 PM–12:45 PM",
  );
  const chinese = sessionPlanningNoticeCopy("proposed", dated, false, "zh");
  expect(chinese.text).toContain("提议时间：2026年11月2日 12:00–12:45");
  expect(chinese.text).not.toContain("November");
  expect(copy.text.match(/November 2, 2026/g)).toHaveLength(1);
  expect(copy.text.match(/Asia\/Shanghai/g)).toHaveLength(1);
  expect(copy.text).not.toContain("Original start:");
});

it("retains both local dates for a range crossing the program-zone midnight", () => {
  const copy = sessionPlanningNoticeCopy("accepted", {
    ...dated,
    startsAt: "2026-11-02T15:30:00.000Z",
    endsAt: "2026-11-02T16:15:00.000Z",
  });
  expect(copy.text).toContain(
    "November 2, 2026, 11:30 PM – November 3, 2026, 12:15 AM",
  );
  expect(
    sessionPlanningNoticeCopy(
      "accepted",
      {
        ...dated,
        startsAt: "2026-11-02T15:30:00.000Z",
        endsAt: "2026-11-02T16:15:00.000Z",
      },
      false,
      "zh",
    ).text,
  ).toContain("2026年11月2日 23:30 – 2026年11月3日 00:15");
});

it.each(["response_accepted", "response_autoaccepted", "deadline_missed"])(
  "does not label %s as a confirmed group move",
  (event) => {
    const copy = sessionPlanningNoticeCopy(event, dated);
    expect(copy.text).toContain("Proposed time:");
    expect(copy.text).not.toContain("Confirmed time:");
    expect(copy.presentation.action.label).toBe("View session");
  },
);

it.each(["accepted", "autoaccepted", "schedule_updated"])(
  "identifies %s as confirmed time",
  (event) => {
    const copy = sessionPlanningNoticeCopy(event, dated);
    expect(copy.text).toContain("Confirmed time:");
    expect(sessionPlanningNoticeCopy(event, dated, false, "zh").text).toContain(
      "确认时间：",
    );
  },
);

it("labels superseded proposals as historical without repeating an open reply prompt", () => {
  const copy = sessionPlanningNoticeCopy(
    "countered",
    { ...dated, isActionable: true },
    true,
  );
  expect(copy.text).toContain("Earlier proposed time:");
  expect(
    sessionPlanningNoticeCopy("countered", dated, true, "zh").text,
  ).toContain("此前提议时间：");
  expect(copy.text).toContain("this offer is no longer open");
  expect(copy.text).not.toContain("waiting for your reply");
});

it.each(["en", "zh"] as const)(
  "keeps ordinary and obsolete proposal copy entirely in %s with the right action and silence rule",
  (locale) => {
    const ordinary = sessionPlanningNoticeCopy(
      "proposed",
      { ...dated, isActionable: true },
      false,
      locale,
    );
    expect(ordinary.text).toContain(
      locale === "en" ? "accepted automatically" : "自动接受",
    );
    expect(ordinary.text).toContain(
      locale === "en" ? "short-notice cutoff" : "临近开课限制",
    );
    expect(ordinary.presentation.action.label).toBe(
      locale === "en" ? "Respond to proposal" : "回复时间提议",
    );
    const obsolete = sessionPlanningNoticeCopy(
      "countered",
      { ...dated, isActionable: true },
      true,
      locale,
    );
    expect(obsolete.presentation.action.label).toBe(
      locale === "en" ? "View current schedule" : "查看当前安排",
    );
    expect(obsolete.text).not.toContain(
      locale === "en" ? "accepted automatically" : "自动接受",
    );
    if (locale === "en") expect(ordinary.text).not.toMatch(/\p{Script=Han}/u);
    else
      expect(ordinary.text).not.toMatch(
        /Reply on the website|Time zone|Subscribed calendars/,
      );
  },
);

it.each([1, 12, 24, 48] as const)(
  "interpolates responseWindowHours=%i across all 4 reply-window templates in EN and ZH (#1464)",
  (hours) => {
    const cases = [
      {
        event: "proposed",
        context: { isActionable: true, responseWindowHours: hours },
        enExpected: `the ${hours}-hour window starts when the notice is sent`,
        zhExpected: `${hours} 小时回复期自通知发出起算`,
      },
      {
        event: "proposed",
        context: { kind: "CANCEL", isActionable: true, responseWindowHours: hours },
        enExpected: `the ${hours}-hour window starts when the notice is sent`,
        zhExpected: `${hours} 小时回复期自通知发出起算`,
      },
      {
        event: "autoaccepted",
        context: { responseWindowHours: hours },
        enExpected: `The ${hours}-hour reply window ended after the notice was sent`,
        zhExpected: `通知发出后的 ${hours} 小时回复期限已过`,
      },
      {
        event: "response_autoaccepted",
        context: { responseWindowHours: hours },
        enExpected: `A participant's ${hours}-hour reply window ended after the notice was sent`,
        zhExpected: `通知发出后的 ${hours} 小时回复期限已过`,
      },
      {
        event: "response_autoaccepted",
        context: { kind: "CANCEL", responseWindowHours: hours },
        enExpected: `A participant's ${hours}-hour reply window ended after the notice was sent`,
        zhExpected: `通知发出后的 ${hours} 小时回复期限已过`,
      },
    ] as const;

    for (const item of cases) {
      const en = sessionPlanningNoticeCopy(item.event, item.context, false, "en");
      const zh = sessionPlanningNoticeCopy(item.event, item.context, false, "zh");
      expect(en.text).toContain(item.enExpected);
      expect(zh.text).toContain(item.zhExpected);
      if (hours !== 24) {
        expect(en.text).not.toContain("24-hour");
        expect(zh.text).not.toContain("24 小时");
      }

      // Also verify live fallback parameter when context omits responseWindowHours.
      const legacyContext = Object.fromEntries(
        Object.entries(item.context).filter(([k]) => k !== "responseWindowHours"),
      );
      const enFallback = sessionPlanningNoticeCopy(
        item.event,
        legacyContext,
        false,
        "en",
        hours,
      );
      const zhFallback = sessionPlanningNoticeCopy(
        item.event,
        legacyContext,
        false,
        "zh",
        hours,
      );
      expect(enFallback.text).toContain(item.enExpected);
      expect(zhFallback.text).toContain(item.zhExpected);
    }
  },
);

it.each(["en", "zh"] as const)(
  "distinguishes stage-3 reschedule cancellation from failed extra-session requests and preserves agreed extra cancellations in %s (#1505)",
  (locale) => {
    const nov2Start = "2026-11-02T07:00:00.000Z";
    const nov2End = "2026-11-02T07:45:00.000Z";
    const nov5Start = "2026-11-05T07:00:00.000Z";
    const nov5End = "2026-11-05T07:45:00.000Z";

    // 1) Stage-3 rejected RESCHEDULE: Nov 2 was cancelled; Nov 5 was only proposed.
    const reschedule = sessionPlanningNoticeCopy(
      "cancelled",
      {
        kind: "RESCHEDULE",
        startsAt: nov2Start,
        endsAt: nov2End,
        originalStartsAt: nov2Start,
        proposedStartsAt: nov5Start,
        proposedEndsAt: nov5End,
        timeZone: "Asia/Shanghai",
      },
      false,
      locale,
    );
    expect(reschedule.subject).toBe(
      locale === "en" ? "Session Cancelled" : "辅导已取消",
    );
    expect(reschedule.text).toContain(
      locale === "en"
        ? "Cancelled session time: November 2, 2026, 3:00 PM–3:45 PM"
        : "已取消辅导时间：2026年11月2日 15:00–15:45",
    );
    expect(reschedule.text).toContain(
      locale === "en"
        ? "Proposed time: November 5, 2026, 3:00 PM–3:45 PM"
        : "提议时间：2026年11月5日 15:00–15:45",
    );
    expect(reschedule.text).not.toContain(
      locale === "en"
        ? "Cancelled session time: November 5"
        : "已取消辅导时间：2026年11月5日",
    );

    // 2) Legacy stored RESCHEDULE cancelled notice where startsAt held the rejected Nov 5 offer
    // and originalStartsAt held the actual Nov 2 session.
    const legacyReschedule = sessionPlanningNoticeCopy(
      "cancelled",
      {
        kind: "RESCHEDULE",
        startsAt: nov5Start,
        endsAt: nov5End,
        originalStartsAt: nov2Start,
        timeZone: "Asia/Shanghai",
      },
      false,
      locale,
    );
    expect(legacyReschedule.text).toContain(
      locale === "en"
        ? "Cancelled session start: November 2, 2026, 3:00 PM"
        : "已取消辅导开始时间：2026年11月2日 15:00",
    );
    expect(legacyReschedule.text).toContain(
      locale === "en"
        ? "Proposed time: November 5, 2026, 3:00 PM–3:45 PM"
        : "提议时间：2026年11月5日 15:00–15:45",
    );
    expect(legacyReschedule.text).not.toContain(
      locale === "en"
        ? "Cancelled session time: November 5"
        : "已取消辅导时间：2026年11月5日",
    );

    // 3) Stage-3 rejected EXTRA request: no appointment was cancelled; Nov 5 was only proposed.
    const extraRejected = sessionPlanningNoticeCopy(
      "cancelled",
      {
        kind: "EXTRA",
        startsAt: nov5Start,
        endsAt: nov5End,
        originalStartsAt: nov2Start,
        timeZone: "Asia/Shanghai",
      },
      false,
      locale,
    );
    expect(extraRejected.subject).toBe(
      locale === "en" ? "Extra Session Not Scheduled" : "额外辅导未安排",
    );
    expect(extraRejected.text).toContain(
      locale === "en"
        ? "Proposed time: November 5, 2026, 3:00 PM–3:45 PM"
        : "提议时间：2026年11月5日 15:00–15:45",
    );
    expect(extraRejected.text).not.toContain(
      locale === "en" ? "Cancelled session time:" : "已取消辅导时间：",
    );
    expect(extraRejected.text).not.toContain(
      locale === "en" ? "Original start:" : "原开始时间：",
    );

    // 4) Genuine agreed extra-session cancellation (kind: "CANCEL") stays a cancelled session.
    const agreedExtraCancel = sessionPlanningNoticeCopy(
      "cancelled",
      {
        kind: "CANCEL",
        startsAt: nov5Start,
        endsAt: nov5End,
        timeZone: "Asia/Shanghai",
      },
      false,
      locale,
    );
    expect(agreedExtraCancel.subject).toBe(
      locale === "en" ? "Session Cancelled" : "辅导已取消",
    );
    expect(agreedExtraCancel.text).toContain(
      locale === "en"
        ? "Cancelled session time: November 5, 2026, 3:00 PM–3:45 PM"
        : "已取消辅导时间：2026年11月5日 15:00–15:45",
    );
  },
);

it("validates responseWindowHours bounds and falls back cleanly to 24 when omitted or invalid (#1464)", () => {
  expect(sessionNoticeContext({ responseWindowHours: 1 })).toEqual({
    responseWindowHours: 1,
  });
  expect(sessionNoticeContext({ responseWindowHours: 168 })).toEqual({
    responseWindowHours: 168,
  });
  for (const invalid of [0, -1, 169, 12.5, Number.NaN, Number.POSITIVE_INFINITY, "12", null]) {
    expect(sessionNoticeContext({ responseWindowHours: invalid })).toEqual({});
    const en = sessionPlanningNoticeCopy(
      "autoaccepted",
      { responseWindowHours: invalid },
      false,
      "en",
      invalid as unknown as number,
    );
    const zh = sessionPlanningNoticeCopy(
      "autoaccepted",
      { responseWindowHours: invalid },
      false,
      "zh",
      invalid as unknown as number,
    );
    expect(en.text).toContain("The 24-hour reply window ended");
    expect(zh.text).toContain("通知发出后的 24 小时回复期限已过");
  }

  // Context value takes precedence over fallback arg; invalid context falls back to valid fallback arg.
  expect(
    sessionPlanningNoticeCopy(
      "autoaccepted",
      { responseWindowHours: 12 },
      false,
      "en",
      48,
    ).text,
  ).toContain("The 12-hour reply window ended");
  expect(
    sessionPlanningNoticeCopy(
      "autoaccepted",
      { responseWindowHours: 0 },
      false,
      "en",
      48,
    ).text,
  ).toContain("The 48-hour reply window ended");
});

it.each(["en", "zh"] as const)(
  "omits Subjects line cleanly when subjectLabel is empty or whitespace in %s (#1463)",
  (locale) => {
    for (const subjectLabel of ["", "   "]) {
      expect(sessionNoticeContext({ subjectLabel })).toEqual({});
      const copy = sessionPlanningNoticeCopy(
        "cancelled",
        {
          subjectLabel,
          startsAt: "2026-11-02T04:00:00.000Z",
          endsAt: "2026-11-02T04:45:00.000Z",
          timeZone: "Asia/Shanghai",
        },
        false,
        locale,
      );
      expect(copy.text).not.toContain("Subjects:");
      expect(copy.text).not.toContain("辅导科目：");
    }
  },
);
