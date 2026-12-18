import {
  DEFAULT_EMAIL_LOCALE,
  emailText,
  normalizeEmailLocale,
  type EmailLocale,
} from "~/lib/email-locale";
import {
  DEFAULT_PROGRAM_TIMING_SETTINGS,
  PROGRAM_TIMING_BOUNDS,
} from "~/lib/program-timing";
import {
  resolveWeeklyScheduleRoleScope,
  type WeeklyScheduleCalendarNotice,
  type WeeklyScheduleItem,
  type WeeklyScheduleRoleScope,
} from "~/lib/weekly-schedule-reminder";
import type {
  EmailBlock,
  EmailPresentation,
  EmailScheduleRow,
} from "./template";

function civilDate(dateKey: string): Date {
  return new Date(`${dateKey}T12:00:00Z`);
}

function formatWeekRange(
  weekStartDate: string,
  weekEndDate: string,
  locale: EmailLocale,
): string {
  const start = civilDate(weekStartDate);
  const end = civilDate(weekEndDate);
  const sameMonth = weekStartDate.slice(0, 7) === weekEndDate.slice(0, 7);
  if (locale === "zh") {
    const startMonth = start.getUTCMonth() + 1;
    const startDay = start.getUTCDate();
    const endMonth = end.getUTCMonth() + 1;
    const endDay = end.getUTCDate();
    return sameMonth
      ? `${startMonth}月${startDay}日–${endDay}日`
      : `${startMonth}月${startDay}日–${endMonth}月${endDay}日`;
  }
  const monthDay = new Intl.DateTimeFormat("en", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
  return sameMonth
    ? `${monthDay.format(start)}–${end.getUTCDate()}`
    : `${monthDay.format(start)}–${monthDay.format(end)}`;
}

function formatDateLabel(dateKey: string, locale: EmailLocale): string {
  const date = civilDate(dateKey);
  if (locale === "zh") {
    const month = date.getUTCMonth() + 1;
    const day = date.getUTCDate();
    const weekday = new Intl.DateTimeFormat("zh-CN", {
      weekday: "short",
      timeZone: "UTC",
    }).format(date);
    return `${month}月${day}日 ${weekday}`;
  }
  return new Intl.DateTimeFormat("en", {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(date);
}

function formatWeekdayName(isoWeekday: number, locale: EmailLocale): string {
  // 2024-01-01 is Monday (ISO 1).
  const date = new Date(Date.UTC(2024, 0, isoWeekday, 12, 0, 0));
  return new Intl.DateTimeFormat(locale === "zh" ? "zh-CN" : "en", {
    weekday: "long",
    timeZone: "UTC",
  }).format(date);
}

function formatClock(iso: string, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone,
  }).formatToParts(new Date(iso));
  const hour = parts.find((part) => part.type === "hour")?.value ?? "00";
  const minute = parts.find((part) => part.type === "minute")?.value ?? "00";
  return `${hour === "24" ? "00" : hour}:${minute}`;
}

function formatItemTime(
  item: WeeklyScheduleItem,
  timeZone: string,
  locale: EmailLocale,
): string {
  const day = formatDateLabel(item.date, locale);
  const start = formatClock(item.startsAt, timeZone);
  const range = item.endsAt
    ? `${start}–${formatClock(item.endsAt, timeZone)}`
    : start;
  return `${day} · ${range}`;
}

function formatItemStateCue(
  item: WeeklyScheduleItem,
  locale: EmailLocale,
): string | undefined {
  if (item.kind === "meeting") {
    return emailText(locale, { en: "Meeting", zh: "会议" });
  }
  if (item.kind === "interview") {
    return emailText(locale, { en: "Interview", zh: "面试" });
  }
  if (item.tag === "rescheduled") {
    return emailText(locale, { en: "Rescheduled", zh: "已改期" });
  }
  if (item.tag === "extra") {
    return emailText(locale, { en: "Extra", zh: "额外辅导" });
  }
  if (item.tag === "exception") {
    return emailText(locale, { en: "Agreed exception", zh: "已同意例外" });
  }
  return undefined;
}

function formatItemTitle(item: WeeklyScheduleItem): string {
  return item.title;
}

function formatItemMeta(
  item: WeeklyScheduleItem,
  locale: EmailLocale,
): string | undefined {
  const parts: string[] = [];
  if (item.partnerLabel) {
    parts.push(
      item.role === "tutor"
        ? emailText(locale, {
            en: `with ${item.partnerLabel}`,
            zh: `学习伙伴：${item.partnerLabel}`,
          })
        : emailText(locale, {
            en: `with ${item.partnerLabel}`,
            zh: `辅导伙伴：${item.partnerLabel}`,
          }),
    );
  }
  if (item.location) {
    if (item.location.online) {
      parts.push(emailText(locale, { en: "Online", zh: "线上" }));
    } else if (item.location.roomName) {
      parts.push(
        emailText(locale, {
          en: `Room ${item.location.roomName}`,
          zh: `教室 ${item.location.roomName}`,
        }),
      );
    }
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

function formatCalendarNotice(
  notice: WeeklyScheduleCalendarNotice,
  locale: EmailLocale,
): string {
  if (notice.kind === "school_day_override") {
    const day = formatDateLabel(notice.date, locale);
    if (!notice.isSchoolDay || notice.timetableWeekday === null) {
      return emailText(locale, {
        en: `${day}: No school`,
        zh: `${day}：不上课`,
      });
    }
    const weekday = formatWeekdayName(notice.timetableWeekday, locale);
    return emailText(locale, {
      en: `${day}: Follows ${weekday} timetable`,
      zh: `${day}：采用${weekday}课表`,
    });
  }
  const range =
    notice.startDate === notice.endDate
      ? formatDateLabel(notice.startDate, locale)
      : formatWeekRange(notice.startDate, notice.endDate, locale);
  if (notice.schedulingEffect === "PAUSE_REGULAR") {
    return emailText(locale, {
      en: `${range}: Regular tutoring paused (agreed exceptions still meet)`,
      zh: `${range}：常规辅导暂停（已同意的例外辅导照常进行）`,
    });
  }
  return emailText(locale, {
    en: `${range}: No tutoring`,
    zh: `${range}：暂停辅导`,
  });
}

function formatSummaryLead(
  items: readonly WeeklyScheduleItem[],
  truncatedCount: number,
  weekRange: string,
  locale: EmailLocale,
): string {
  const tutoring = items.filter((item) => item.kind === "tutoring").length;
  const meetings = items.filter((item) => item.kind === "meeting").length;
  const interviews = items.filter((item) => item.kind === "interview").length;

  const parts: string[] = [];
  if (tutoring > 0) {
    parts.push(
      emailText(locale, {
        en: `${tutoring} tutoring ${tutoring === 1 ? "session" : "sessions"}`,
        zh: `${tutoring} 场辅导`,
      }),
    );
  }
  if (meetings > 0) {
    parts.push(
      emailText(locale, {
        en: `${meetings} ${meetings === 1 ? "meeting" : "meetings"}`,
        zh: `${meetings} 场会议`,
      }),
    );
  }
  if (interviews > 0) {
    parts.push(
      emailText(locale, {
        en: `${interviews} ${interviews === 1 ? "interview" : "interviews"}`,
        zh: `${interviews} 场面试`,
      }),
    );
  }
  if (truncatedCount > 0) {
    parts.push(
      emailText(locale, {
        en: `${truncatedCount} more on your schedule`,
        zh: `另有 ${truncatedCount} 项安排`,
      }),
    );
  }

  const list =
    locale === "zh"
      ? parts.join("、")
      : parts.length <= 1
        ? (parts[0] ?? "")
        : parts.length === 2
          ? `${parts[0]} and ${parts[1]}`
          : `${parts.slice(0, -1).join(", ")}, and ${parts.at(-1)}`;

  return emailText(locale, {
    en: `Here is your schedule for ${weekRange}: ${list}.`,
    zh: `以下是你 ${weekRange} 的日程安排：${list}。`,
  });
}

function buildScheduleRows(
  items: readonly WeeklyScheduleItem[],
  timeZone: string,
  locale: EmailLocale,
): EmailScheduleRow[] {
  return items.map((item) => ({
    time: formatItemTime(item, timeZone, locale),
    stateCue: formatItemStateCue(item, locale),
    title: formatItemTitle(item),
    meta: formatItemMeta(item, locale),
  }));
}

function resolveTimingSetting(
  value: number | undefined,
  bounds: { readonly min: number; readonly max: number },
  fallback: number,
): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < bounds.min ||
    value > bounds.max
  ) {
    return fallback;
  }
  return value;
}

function formatHours(hours: number, locale: EmailLocale): string {
  return emailText(locale, {
    en: `${hours} ${hours === 1 ? "hour" : "hours"}`,
    zh: `${hours} 小时`,
  });
}

function formatMinutes(minutes: number, locale: EmailLocale): string {
  return emailText(locale, {
    en: `${minutes} ${minutes === 1 ? "minute" : "minutes"}`,
    zh: `${minutes} 分钟`,
  });
}

function rescheduleGuidanceLines(
  tutoringRoleScope: WeeklyScheduleRoleScope | null,
  hasMeetings: boolean,
  includeMeetingGuidance: boolean,
  locale: EmailLocale,
  sessionResponseWindowHours: number,
  meetingExcuseCutoffMinutes: number,
): string[] {
  const lines: string[] = [];
  const responseWindow = formatHours(sessionResponseWindowHours, locale);
  if (tutoringRoleScope === "tutor") {
    lines.push(
      emailText(locale, {
        en: `Propose a new time on your schedule as early as possible. Formal reschedule requests give your partner ${responseWindow} to reply.`,
        zh: `请尽早在日程页面提交改期提议。正式改期请求会给学习伙伴留出 ${responseWindow}回复时间。`,
      }),
    );
  } else if (tutoringRoleScope === "tutee") {
    lines.push(
      emailText(locale, {
        en: "Suggest a new time on your schedule as early as possible so your tutor can send a formal reschedule request before the session.",
        zh: "请尽早在日程页面建议新的时间，以便辅导伙伴在辅导开始前发送正式改期请求。",
      }),
    );
  } else if (tutoringRoleScope === "both") {
    lines.push(
      emailText(locale, {
        en: `For sessions where you are the tutor, propose a new time early (your partner gets ${responseWindow} to reply). For sessions where you are the tutee, suggest a new time early so your tutor can arrange a formal reschedule.`,
        zh: `担任辅导伙伴的辅导请尽早提交改期提议（学习伙伴有 ${responseWindow}回复时间）；作为学习伙伴的辅导请尽早建议新时间，以便辅导伙伴发送正式改期请求。`,
      }),
    );
  }
  if (hasMeetings && includeMeetingGuidance) {
    if (meetingExcuseCutoffMinutes === 0) {
      lines.push(
        emailText(locale, {
          en: "Need to miss a tutor meeting? Submit an excused absence on your schedule before it starts.",
          zh: "如无法参加辅导伙伴会议，请在开始前于日程页面提交请假。",
        }),
      );
    } else {
      const excuseCutoff = formatMinutes(meetingExcuseCutoffMinutes, locale);
      lines.push(
        emailText(locale, {
          en: `Need to miss a tutor meeting? Submit an excused absence on your schedule at least ${excuseCutoff} before it starts.`,
          zh: `如无法参加辅导伙伴会议，请在开始前至少 ${excuseCutoff}在日程页面提交请假。`,
        }),
      );
    }
  }
  return lines;
}

/**
 * Render localized subject, plain-text fallback, and structured HTML presentation
 * for the weekly Sunday 16:00 upcoming-schedule reminder email.
 */
export function weeklyScheduleEmailCopy(input: {
  weekStartDate: string;
  weekEndDate: string;
  roleScope: WeeklyScheduleRoleScope;
  items: readonly WeeklyScheduleItem[];
  truncatedCount?: number;
  calendarNotices: readonly WeeklyScheduleCalendarNotice[];
  pendingRescheduleCount: number;
  link: string;
  createdAt: Date;
  timeZone: string;
  locale?: EmailLocale;
  unsubscribeUrl?: string;
  requiredByProgram?: boolean;
  sessionResponseWindowHours?: number;
  meetingExcuseCutoffMinutes?: number;
}) {
  const locale = normalizeEmailLocale(input.locale ?? DEFAULT_EMAIL_LOCALE);
  const truncatedCount = Math.max(0, input.truncatedCount ?? 0);
  const requiredByProgram = input.requiredByProgram === true;
  const sessionResponseWindowHours = resolveTimingSetting(
    input.sessionResponseWindowHours,
    PROGRAM_TIMING_BOUNDS.sessionResponseWindowHours,
    DEFAULT_PROGRAM_TIMING_SETTINGS.sessionResponseWindowHours,
  );
  const meetingExcuseCutoffMinutes = resolveTimingSetting(
    input.meetingExcuseCutoffMinutes,
    PROGRAM_TIMING_BOUNDS.meetingExcuseCutoffMinutes,
    DEFAULT_PROGRAM_TIMING_SETTINGS.meetingExcuseCutoffMinutes,
  );
  const weekRange = formatWeekRange(
    input.weekStartDate,
    input.weekEndDate,
    locale,
  );

  const subject = emailText(locale, {
    en: "Next Week's Schedule",
    zh: "下周日程安排",
  });

  const lead = formatSummaryLead(
    input.items,
    truncatedCount,
    weekRange,
    locale,
  );

  const headsUpLines: string[] = input.calendarNotices.map((notice) =>
    formatCalendarNotice(notice, locale),
  );
  if (input.pendingRescheduleCount > 0) {
    headsUpLines.push(
      emailText(locale, {
        en:
          input.pendingRescheduleCount === 1
            ? "1 pending schedule request awaits review or reply."
            : `${input.pendingRescheduleCount} pending schedule requests await review or reply.`,
        zh: `有 ${input.pendingRescheduleCount} 项待处理的时间调整请求等待查看或回复。`,
      }),
    );
  }

  const footnote =
    truncatedCount > 0
      ? emailText(locale, {
          en: `+${truncatedCount} more scheduled ${truncatedCount === 1 ? "item" : "items"}. Open your schedule to view everything.`,
          zh: `另有 ${truncatedCount} 项安排，请前往日程查看全部内容。`,
        })
      : undefined;

  const blocks: EmailBlock[] = [{ type: "paragraph", text: lead }];
  const textSections: string[] = [lead];

  if (headsUpLines.length > 0) {
    const headsUpTitle = emailText(locale, {
      en: "Heads up for next week",
      zh: "下周注意事项",
    });
    blocks.push({
      type: "callout",
      tone: "notice",
      title: headsUpTitle,
      lines: headsUpLines,
    });
    textSections.push(
      `${headsUpTitle}:\n${headsUpLines.map((line) => `- ${line}`).join("\n")}`,
    );
  }

  const appendScheduleText = (
    heading: string | undefined,
    rows: readonly EmailScheduleRow[],
    blockFootnote?: string,
  ) => {
    const lines = rows.map((row) => {
      const head = row.stateCue ? `${row.time} (${row.stateCue})` : row.time;
      return row.meta
        ? `- ${head}: ${row.title} (${row.meta})`
        : `- ${head}: ${row.title}`;
    });
    const section = heading
      ? `${heading}:\n${lines.join("\n")}`
      : lines.join("\n");
    textSections.push(
      blockFootnote ? `${section}\n${blockFootnote}` : section,
    );
  };

  if (input.roleScope === "both") {
    const tutorItems = input.items.filter((item) => item.role === "tutor");
    const tuteeItems = input.items.filter((item) => item.role === "tutee");
    if (tutorItems.length > 0) {
      const heading = emailText(locale, {
        en: "As Tutor",
        zh: "作为辅导伙伴",
      });
      const rows = buildScheduleRows(tutorItems, input.timeZone, locale);
      blocks.push({
        type: "schedule",
        heading,
        rows,
        ...(tuteeItems.length === 0 && footnote ? { footnote } : {}),
      });
      appendScheduleText(
        heading,
        rows,
        tuteeItems.length === 0 ? footnote : undefined,
      );
    }
    if (tuteeItems.length > 0) {
      const heading = emailText(locale, {
        en: "As Tutee",
        zh: "作为学习伙伴",
      });
      const rows = buildScheduleRows(tuteeItems, input.timeZone, locale);
      blocks.push({
        type: "schedule",
        heading,
        rows,
        ...(footnote ? { footnote } : {}),
      });
      appendScheduleText(heading, rows, footnote);
    }
  } else {
    const rows = buildScheduleRows(input.items, input.timeZone, locale);
    blocks.push({
      type: "schedule",
      rows,
      ...(footnote ? { footnote } : {}),
    });
    appendScheduleText(undefined, rows, footnote);
  }

  const tutoringItems = input.items.filter((item) => item.kind === "tutoring");
  const tutoringRoleScope =
    tutoringItems.length > 0
      ? resolveWeeklyScheduleRoleScope(tutoringItems)
      : null;
  const hasMeetings = input.items.some((item) => item.kind === "meeting");
  const rescheduleLines = rescheduleGuidanceLines(
    tutoringRoleScope,
    hasMeetings,
    input.roleScope !== "tutee",
    locale,
    sessionResponseWindowHours,
    meetingExcuseCutoffMinutes,
  );
  if (rescheduleLines.length > 0) {
    const rescheduleTitle = tutoringRoleScope
      ? emailText(locale, {
          en: "Can't make a session?",
          zh: "无法按时参加？",
        })
      : emailText(locale, {
          en: "Can't make a meeting?",
          zh: "无法按时参会？",
        });
    blocks.push({
      type: "callout",
      tone: "info",
      title: rescheduleTitle,
      lines: rescheduleLines,
    });
    textSections.push(`${rescheduleTitle}\n${rescheduleLines.join("\n")}`);
  }

  const sentTime = new Intl.DateTimeFormat(locale, {
    dateStyle: "long",
    timeStyle: "short",
    timeZone: input.timeZone,
  }).format(input.createdAt);
  const issued = emailText(locale, {
    en: `Sent: ${sentTime} (${input.timeZone})`,
    zh: `发送时间：${sentTime}（${input.timeZone}）`,
  });
  blocks.push({ type: "paragraph", text: issued, tone: "muted" });
  textSections.push(issued);

  if (requiredByProgram) {
    const requiredFooter = emailText(locale, {
      en: "This notification category is required by the program. You can manage optional emails in Account Settings.",
      zh: "此类别邮件为项目必发通知。你可以在账号设置中管理其他可选邮件。",
    });
    blocks.push({ type: "paragraph", text: requiredFooter, tone: "muted" });
    textSections.push(requiredFooter);
  }

  const preferenceLabel = emailText(
    locale,
    requiredByProgram
      ? { en: "Manage email preferences", zh: "管理邮件偏好" }
      : { en: "Unsubscribe", zh: "取消订阅" },
  );
  const actionLabel =
    input.roleScope === "tutee"
      ? emailText(locale, {
          en: "Review My Schedule",
          zh: "查看我的日程",
        })
      : emailText(locale, {
          en: "Review & Reschedule",
          zh: "查看并调整日程",
        });

  const textParts = [
    ...textSections,
    input.link,
    ...(input.unsubscribeUrl
      ? [`${preferenceLabel}: ${input.unsubscribeUrl}`]
      : []),
  ];

  return {
    subject,
    text: textParts.join("\n\n"),
    presentation: {
      locale,
      eyebrow: emailText(locale, {
        en: "WEEKLY SCHEDULE",
        zh: "每周日程",
      }),
      // Inbox preview stays generic: never expose names, subjects, rooms, or counts.
      preview: emailText(locale, {
        en: "Review your upcoming schedule for next week and reschedule early if you cannot make it.",
        zh: "查看下周即将到来的日程；如无法按时参加，请尽早调整时间。",
      }),
      blocks,
      action: {
        label: actionLabel,
        url: input.link,
      },
      ...(input.unsubscribeUrl
        ? {
            unsubscribeUrl: input.unsubscribeUrl,
            unsubscribeLabel: preferenceLabel,
          }
        : {}),
    } satisfies EmailPresentation,
  };
}
