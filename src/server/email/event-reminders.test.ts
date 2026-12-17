import { describe, expect, it, vi } from "vitest";
import type { DomainDb } from "~/server/transactions";
import {
  MEETING_EXCUSE_CUTOFF_MS,
  canExcusePersonalMeeting,
} from "~/lib/personal-schedule";
import {
  REMINDER_LATE_MS,
  queueEventReminders,
  reminderIsDue,
  reminderKey,
  validateEventReminder,
} from "./event-reminders";

vi.mock("~/server/db", () => ({ db: {} }));

const start = new Date("2026-10-28T07:30:00.000Z");
const hourBefore = new Date(start.getTime() - 3_600_000);
type Delivery = {
  destination: string;
  userId: string;
  recipient: string;
  event: string;
  context: Record<string, unknown>;
  reminderKey: string;
  status: string;
  leaseUntil: Date | null;
};

function fixture(kind: "meeting" | "interview" | "tutoring" = "meeting") {
  const settings = {
    emailNotificationsEnabled: true,
    notificationLocks: {} as Record<string, { emailLocked: boolean }>,
    timeZone: "Asia/Shanghai",
  };
  const features: {
    key: string;
    enabled: boolean;
    pendingEnabled: boolean | null;
  }[] = [];
  const user = {
    id: "user",
    email: "recipient@example.test",
    emailEventReminders: true,
    emailSecondaryRecipients: false,
    role: "TUTOR",
    suspendedAt: null,
    mergedIntoId: null,
    schoolDeparture: null,
    tutorAccessRevoked: false,
    tutorId: "tutor",
    tutor: { status: "ACTIVE", englishName: "Alice Tutor" },
    emails: [
      { email: "recipient@example.test", verifiedAt: new Date() },
      { email: "secondary@example.test", verifiedAt: new Date() },
    ],
  };
  const meeting = { id: "meeting", title: "Team meeting", date: start };
  const interview = {
    id: "interview",
    name: "Alex Applicant",
    status: "INTERVIEW",
    interviewAt: start,
    invalidatedAt: null as Date | null,
    interviewCompletedAt: null as Date | null,
    requestedTutorId: "applicant",
    interviewers: [{ tutorId: "tutor" }],
  };
  const pairing = {
    id: "pairing",
    groupId: null as string | null,
    subject: "Mathematics",
    scheduleConfirmed: true,
    tutorId: "tutor",
    tutor: { status: "ACTIVE", englishName: "Alice Tutor" },
    termId: "term",
    term: {
      active: true,
      startDate: null as Date | null,
      endDate: null as Date | null,
    },
    dayOfWeek: 3,
    startMin: 930,
    endMin: 990,
    roomId: "room",
    room: { name: "Room A" },
    tutees: [
      {
        tuteeId: "student",
        tutee: {
          id: "student",
          englishName: "Emma Tutee",
          status: "ACTIVE",
          user: { id: "student-user" },
        },
      },
    ],
  };
  const rows = new Map<string, Delivery>();
  const successors: { sourcePairingId: string; targetPairingId: string }[] = [];
  const publishedPairingIds: string[] = [];
  const state = {
    sourceExists: true,
    eligible: true,
    holiday: false,
    noTutoring: false,
    absent: false,
  };
  const client = {
    programFeature: { findMany: vi.fn(async () => features) },
    programSettings: { findUnique: vi.fn(async () => settings) },
    user: {
      findMany: vi.fn(async () => (state.eligible ? [user] : [])),
      findFirst: vi.fn(async () => (state.eligible ? user : null)),
    },
    tutorMeeting: {
      findMany: vi.fn(async () => (kind === "meeting" ? [meeting] : [])),
      findUnique: vi.fn(async () => (state.sourceExists ? meeting : null)),
    },
    tutorApplication: {
      findMany: vi.fn(async () => (kind === "interview" ? [interview] : [])),
      findUnique: vi.fn(async () => (state.sourceExists ? interview : null)),
    },
    pairing: {
      findMany: vi.fn(
        async (args: {
          include?: unknown;
          where: {
            dayOfWeek?: number;
            id?: string | { notIn?: string[] };
            AND?: { id?: string | { notIn?: string[] } }[];
          };
        }) =>
          kind !== "tutoring" ||
          !state.sourceExists ||
          (typeof args.where.id === "object" &&
            args.where.id.notIn?.includes(pairing.id)) ||
          args.where.AND?.some(
            (clause) =>
              typeof clause.id === "object" &&
              clause.id.notIn?.includes(pairing.id),
          )
            ? []
            : args.include
              ? [pairing]
              : args.where.dayOfWeek === pairing.dayOfWeek
                ? [pairing]
                : [],
      ),
    },
    pairingExecutionSuccessor: {
      findMany: vi.fn(
        async (args?: {
          where?: {
            sourcePairingId?: { in: string[] };
            targetPairingId?: { in: string[] };
          };
        }) =>
          successors.filter((row) => {
            if (args?.where?.sourcePairingId) {
              return args.where.sourcePairingId.in.includes(row.sourcePairingId);
            }
            if (args?.where?.targetPairingId) {
              return args.where.targetPairingId.in.includes(row.targetPairingId);
            }
            return true;
          }),
      ),
    },
    schoolCalendarDay: {
      findUnique: vi.fn(async () =>
        state.holiday ? { isSchoolDay: false } : null,
      ),
    },
    programCalendarDay: {
      count: vi.fn(async () => (state.noTutoring ? 1 : 0)),
    },
    session: { count: vi.fn(async () => (state.absent ? 1 : 0)) },
    sessionPlan: { count: vi.fn(async ({ where }: { where: { assignments: { some: { pairingId: { in: string[] } } } } }) =>
      publishedPairingIds.filter(id => where.assignments.some.pairingId.in.includes(id)).length) },
    sessionPlanCohort: { findMany: vi.fn(async () => []) },
    studentProfileOwnership: {
      findMany: vi.fn(async () => [{ userId: "retained-owner" }]),
    },
    emailDelivery: {
      createMany: vi.fn(async ({ data }: { data: Delivery[] }) => {
        let count = 0;
        for (const item of data)
          if (!rows.has(item.reminderKey)) {
            rows.set(item.reminderKey, {
              ...item,
              status: "PENDING",
              leaseUntil: null,
            });
            count++;
          }
        return { count };
      }),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { reminderKey: string; NOT: { context: { equals: string } } };
          data: Partial<Delivery>;
        }) => {
          const row = rows.get(where.reminderKey);
          if (
            !row ||
            !["PENDING", "SKIPPED"].includes(row.status) ||
            row.leaseUntil ||
            row.context.fingerprint === where.NOT.context.equals
          )
            return { count: 0 };
          Object.assign(row, data);
          return { count: 1 };
        },
      ),
    },
  };
  return {
    features,
    client,
    db: client as unknown as DomainDb,
    settings,
    user,
    meeting,
    interview,
    pairing,
    state,
    rows,
    successors,
    publishedPairingIds,
  };
}

describe("upcoming event reminders", () => {
  it("fast-exits in one SQL probe during a live term when no non-recurring or recurring slot touches a reminder window", async () => {
    const f = fixture("tutoring");
    const queryRaw = vi.fn(async () => [
      { enabled: true, hasDueNonRecurring: false, hasDueRecurring: false },
    ]);
    const dbWithRaw = Object.assign({}, f.client, { $queryRaw: queryRaw }) as unknown as DomainDb;
    expect(await queueEventReminders(dbWithRaw, hourBefore)).toBe(0);
    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(f.client.programSettings.findUnique).not.toHaveBeenCalled();
    expect(f.client.pairing.findMany).not.toHaveBeenCalled();
  });

  it("includes opted-out reminder candidates only while required and keeps the global gate authoritative", async () => {
    const f = fixture();
    f.user.emailEventReminders = false;
    f.settings.notificationLocks = { reminders: { emailLocked: true } };
    expect(await queueEventReminders(f.db, hourBefore)).toBe(1);
    expect(JSON.stringify(f.client.user.findMany.mock.calls[0])).not.toContain("emailEventReminders");
    const row = [...f.rows.values()][0]!;
    expect(await validateEventReminder(f.db, row, hourBefore)).toBe(true);
    f.settings.notificationLocks = {};
    expect(await validateEventReminder(f.db, row, hourBefore)).toBe(false);
    f.settings.notificationLocks = { reminders: { emailLocked: true } };
    f.settings.emailNotificationsEnabled = false;
    expect(await validateEventReminder(f.db, row, hourBefore)).toBe(false);
  });
  it.each(["interview", "meeting"] as const)(
    "honors the effective %s module gate at queue and preflight, not staged changes",
    async (kind) => {
      const f = fixture(kind);
      const feature = {
        key: kind === "interview" ? "INTERVIEWS" : "MEETINGS",
        enabled: true,
        pendingEnabled: false,
      };
      f.features.push(feature);
      await queueEventReminders(f.db, hourBefore);
      const row = [...f.rows.values()][0]!;
      expect(await validateEventReminder(f.db, row, hourBefore)).toBe(true);
      feature.enabled = false;
      feature.pendingEnabled = true;
      expect(await validateEventReminder(f.db, row, hourBefore)).toBe(false);
      f.rows.clear();
      expect(await queueEventReminders(f.db, hourBefore)).toBe(0);
    },
  );

  it("routes a dual tutor/tutee account to its student assignment without disclosing peers", async () => {
    const f = fixture("tutoring");
    f.user.tutorId = "unrelated-tutor";
    await queueEventReminders(f.db, hourBefore);
    const row = [...f.rows.values()][0]!;
    expect(row.destination).toBe("/student?view=schedule#sessions");
    expect(JSON.stringify(row.context.emailDetail)).not.toContain("Emma Tutee");
    expect(await validateEventReminder(f.db, row, hourBefore)).toBe(true);
  });
  it.each([1440, 60])(
    "has exact %imin boundaries and a ten-minute grace, with no after-start catch-up",
    (lead) => {
      const due = new Date(start.getTime() - lead * 60_000);
      expect(reminderIsDue(start, lead, new Date(due.getTime() - 1))).toBe(
        false,
      );
      expect(reminderIsDue(start, lead, due)).toBe(true);
      expect(
        reminderIsDue(start, lead, new Date(due.getTime() + 600_000)),
      ).toBe(true);
      expect(
        reminderIsDue(start, lead, new Date(due.getTime() + 600_001)),
      ).toBe(false);
      expect(reminderIsDue(start, lead, start)).toBe(false);
    },
  );

  it("queues both thresholds independently and deduplicates repeated/concurrent sweeps", async () => {
    const f = fixture();
    await Promise.all([
      queueEventReminders(f.db, hourBefore),
      queueEventReminders(f.db, hourBefore),
    ]);
    expect(f.rows.size).toBe(1);
    await queueEventReminders(f.db, new Date(start.getTime() - 86_400_000));
    expect(
      [...f.rows.values()].map((row) => row.context.leadMinutes).sort(),
    ).toEqual([1440, 60]);
    expect(f.client.emailDelivery.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ skipDuplicates: true }),
    );
  });

  it("uses separate keys for occurrence, threshold, account and delivery address", () => {
    const context = {
      kind: "meeting" as const,
      sourceId: "meeting",
      startsAt: start.toISOString(),
      leadMinutes: 60 as const,
    };
    const key = reminderKey(context, "user", "primary@example.test");
    expect(
      new Set([
        key,
        reminderKey(
          { ...context, leadMinutes: 1440 },
          "user",
          "primary@example.test",
        ),
        reminderKey(context, "user", "secondary@example.test"),
        reminderKey(context, "other", "primary@example.test"),
        reminderKey(
          { ...context, startsAt: "2026-10-29T07:30:00.000Z" },
          "user",
          "primary@example.test",
        ),
      ]).size,
    ).toBe(5);
  });

  it("honors the global gate, optional preference and secondary-address switch", async () => {
    const f = fixture();
    f.settings.emailNotificationsEnabled = false;
    expect(await queueEventReminders(f.db, hourBefore)).toBe(0);
    f.settings.emailNotificationsEnabled = true;
    f.user.emailEventReminders = false;
    expect(await queueEventReminders(f.db, hourBefore)).toBe(0);
    f.user.emailEventReminders = true;
    f.user.emailSecondaryRecipients = true;
    expect(await queueEventReminders(f.db, hourBefore)).toBe(2);
  });

  it("rechecks source deletion/rescheduling, opt-out, participant eligibility and verified-address ownership", async () => {
    const f = fixture();
    await queueEventReminders(f.db, hourBefore);
    const row = [...f.rows.values()][0]!;
    expect(await validateEventReminder(f.db, row, hourBefore)).toBe(true);
    f.state.sourceExists = false;
    expect(await validateEventReminder(f.db, row, hourBefore)).toBe(false);
    f.state.sourceExists = true;
    f.meeting.date = new Date(start.getTime() + 60_000);
    expect(await validateEventReminder(f.db, row, hourBefore)).toBe(false);
    f.meeting.date = start;
    f.user.emailEventReminders = false;
    expect(await validateEventReminder(f.db, row, hourBefore)).toBe(false);
    f.user.emailEventReminders = true;
    f.state.eligible = false;
    expect(await validateEventReminder(f.db, row, hourBefore)).toBe(false);
    f.state.eligible = true;
    f.user.emails = [];
    expect(await validateEventReminder(f.db, row, hourBefore)).toBe(false);
  });

  it("rejects late sends, changed timezones and tampered email detail", async () => {
    const f = fixture();
    await queueEventReminders(f.db, hourBefore);
    const row = [...f.rows.values()][0]!;
    expect(
      await validateEventReminder(
        f.db,
        row,
        new Date(hourBefore.getTime() + 600_001),
      ),
    ).toBe(false);
    f.settings.timeZone = "America/New_York";
    expect(await validateEventReminder(f.db, row, hourBefore)).toBe(false);
    f.settings.timeZone = "Asia/Shanghai";
    expect(
      await validateEventReminder(
        f.db,
        {
          ...row,
          context: {
            ...row.context,
            emailDetail: { en: "Injected", zh: "注入" },
          },
        },
        hourBefore,
      ),
    ).toBe(false);
  });

  it("refreshes a changed unsent occurrence without resending accepted or changing leased mail", async () => {
    const f = fixture();
    await queueEventReminders(f.db, hourBefore);
    const row = [...f.rows.values()][0]!;
    f.meeting.title = "Updated team meeting";
    expect(await validateEventReminder(f.db, row, hourBefore)).toBe(false);
    await queueEventReminders(f.db, hourBefore);
    expect(f.rows.size).toBe(1);
    expect(await validateEventReminder(f.db, row, hourBefore)).toBe(true);
    row.status = "SENT";
    f.meeting.title = "Another title";
    await queueEventReminders(f.db, hourBefore);
    expect(row.status).toBe("SENT");
    expect(JSON.stringify(row.context)).not.toContain("Another title");
    row.status = "PENDING";
    row.leaseUntil = new Date();
    await queueEventReminders(f.db, hourBefore);
    expect(JSON.stringify(row.context)).not.toContain("Another title");
  });

  it("includes the full interview panel and linked qualification applicant, never a raw application email", async () => {
    const f = fixture("interview");
    await queueEventReminders(f.db, hourBefore);
    expect(f.rows.size).toBe(1);
    expect(JSON.stringify(f.client.user.findMany.mock.calls[0])).toContain(
      '"in":["applicant","tutor"]',
    );
    f.interview.invalidatedAt = new Date();
    expect(
      await validateEventReminder(f.db, [...f.rows.values()][0]!, hourBefore),
    ).toBe(false);
  });

  it("excludes excused meeting attendees and inactive/departed/merged accounts in the database audience", async () => {
    const f = fixture();
    await queueEventReminders(f.db, hourBefore);
    const query = JSON.stringify(f.client.user.findMany.mock.calls[0]);
    expect(query).toContain("EXCUSED_ABSENT");
    expect(query).toContain("schoolDeparture");
    expect(query).toContain("mergedIntoId");
    expect(query).toContain('"status":"ACTIVE"');
  });

  it("derives a confirmed recurring occurrence in program local time with explicit owners", async () => {
    const f = fixture("tutoring");
    await queueEventReminders(f.db, hourBefore);
    expect(f.rows.size).toBe(1);
    const row = [...f.rows.values()][0]!;
    expect(row.context.startsAt).toBe(start.toISOString());
    expect(row.event).toBe("tutoring_upcoming");
    expect(JSON.stringify(f.client.user.findMany.mock.calls[0])).toContain(
      "retained-owner",
    );
    f.pairing.scheduleConfirmed = false;
    expect(await validateEventReminder(f.db, row, hourBefore)).toBe(false);
  });

  it.each(["holiday", "noTutoring", "absent"] as const)(
    "suppresses the whole tutoring occurrence when %s becomes known after queuing",
    async (flag) => {
      const f = fixture("tutoring");
      await queueEventReminders(f.db, hourBefore);
      const row = [...f.rows.values()][0]!;
      f.state[flag] = true;
      expect(await validateEventReminder(f.db, row, hourBefore)).toBe(false);
      f.rows.clear();
      expect(await queueEventReminders(f.db, hourBefore)).toBe(0);
    },
  );

  it("queries explicit tutor and assigned tutee absence on the exact school date and overlapping or 00:00–00:00 non-held block", async () => {
    const f = fixture("tutoring");
    await queueEventReminders(f.db, hourBefore);
    expect(f.client.session.count).toHaveBeenCalledWith({
      where: {
        pairingId: { in: ["pairing"] },
        tutorId: "tutor",
        date: {
          gte: new Date("2026-10-28T00:00:00Z"),
          lt: new Date("2026-10-29T00:00:00Z"),
        },
        AND: [
          {
            OR: [
              {
                startMin: { lt: 990 },
                endMin: { gt: 930 },
              },
              { startMin: 0, endMin: 0 },
            ],
          },
          {
            OR: [
              { tutorStatus: { in: ["TUTOR_ABSENT", "RESCHEDULED"] } },
              {
                tutees: {
                  some: {
                    tuteeId: { in: ["student"] },
                    status: { in: ["EXCUSED_ABSENT", "UNEXCUSED_ABSENT"] },
                  },
                },
              },
            ],
          },
        ],
      },
    });
  });

  it("honors optional term date bounds", async () => {
    const f = fixture("tutoring");
    f.pairing.term.endDate = new Date(start.getTime() - 1);
    expect(await queueEventReminders(f.db, hourBefore)).toBe(0);
    f.pairing.term.endDate = null;
    f.pairing.term.startDate = new Date(start.getTime() + 1);
    expect(await queueEventReminders(f.db, hourBefore)).toBe(0);
  });

  it("does not queue or deliver a superseded recurring assignment", async () => {
    const f = fixture("tutoring");
    await queueEventReminders(f.db, hourBefore);
    const original = [...f.rows.values()][0]!;
    expect(await validateEventReminder(f.db, original, hourBefore)).toBe(true);
    f.successors.push({ sourcePairingId: f.pairing.id, targetPairingId: "successor" });
    expect(await validateEventReminder(f.db, original, hourBefore)).toBe(false);
    f.rows.clear();
    expect(await queueEventReminders(f.db, hourBefore)).toBe(0);
    expect(f.rows.size).toBe(0);
  });

  it("lets a transitive predecessor publication suppress the successor's old weekly reminder", async () => {
    const f = fixture("tutoring");
    f.successors.push(
      { sourcePairingId: "original", targetPairingId: "intermediate" },
      { sourcePairingId: "intermediate", targetPairingId: f.pairing.id },
      { sourcePairingId: "unrelated", targetPairingId: "other-current" },
    );
    f.publishedPairingIds.push("unrelated");
    expect(await queueEventReminders(f.db, hourBefore)).toBe(1);
    const queued = [...f.rows.values()][0]!;
    f.publishedPairingIds.push("original");
    expect(await validateEventReminder(f.db, queued, hourBefore)).toBe(false);
    f.rows.clear();
    expect(await queueEventReminders(f.db, hourBefore)).toBe(0);
    expect(f.client.sessionPlan.count).toHaveBeenLastCalledWith({ where: {
      originalDate: "2026-10-28", kind: "REGULAR",
      assignments: { some: { pairingId: { in: [f.pairing.id, "intermediate", "original"] } } },
    } });
  });

  it("deduplicates a combined tutoring group's tutor across its member pairings", async () => {
    const f = fixture("tutoring");
    f.pairing.groupId = "group";
    const members = [
      f.pairing,
      { ...f.pairing, id: "second", subject: "Physics" },
    ];
    f.client.pairing.findMany.mockImplementation(async (args) =>
      args.include || args.where.dayOfWeek === 3 ? members : [],
    );
    await queueEventReminders(f.db, hourBefore);
    expect(f.rows.size).toBe(1);
    const row = [...f.rows.values()][0]!;
    expect(row.context.kind).toBe("tutoring_group");
    expect(row.context.sourceId).toBe("group");
    expect(JSON.stringify(row.context.emailDetail)).toContain(
      "Mathematics / Physics",
    );
  });

  it.each([
    ["2026-03-08T06:30:00Z", 150],
    ["2026-11-01T05:30:00Z", 90],
  ])(
    "skips nonexistent or ambiguous DST wall time at %s",
    async (now, minutes) => {
      const f = fixture("tutoring");
      f.settings.timeZone = "America/New_York";
      f.pairing.dayOfWeek = 7;
      f.pairing.startMin = minutes;
      expect(await queueEventReminders(f.db, new Date(now))).toBe(0);
    },
  );

  it("continues through source pages rather than starving the 101st due event", async () => {
    const f = fixture();
    const meetings = Array.from({ length: 101 }, (_, index) => ({
      ...f.meeting,
      id: `meeting-${String(index).padStart(3, "0")}`,
    }));
    f.client.tutorMeeting.findMany.mockImplementation(
      async (...args: unknown[]) => {
        const options = args[0] as { cursor?: { id: string } };
        return options.cursor ? meetings.slice(100) : meetings.slice(0, 100);
      },
    );
    f.client.tutorMeeting.findUnique.mockImplementation(
      async (...args: unknown[]) => {
        const options = args[0] as { where: { id: string } };
        return meetings.find((row) => row.id === options.where.id) ?? null;
      },
    );
    await queueEventReminders(f.db, hourBefore);
    expect(f.rows.size).toBe(101);
  });

  it("excludes recovery-voided accounts in the audience query filter", async () => {
    const f = fixture("meeting");
    await queueEventReminders(f.db, hourBefore);
    const calls = f.client.user.findMany.mock.calls as unknown[][];
    const callArg = calls[0]?.[0] as
      | {
          where?: {
            AND?: Array<{
              suspendedAt?: unknown;
              mergedIntoId?: unknown;
              recoveryVoidedAt?: unknown;
            }>;
          };
        }
      | undefined;
    const accountFilter = callArg?.where?.AND?.[0];
    expect(accountFilter?.suspendedAt).toBeNull();
    expect(accountFilter?.mergedIntoId).toBeNull();
    expect(accountFilter?.recoveryVoidedAt).toBeNull();
  });

  it("leaves an excuse window after the 1-hour meeting reminder delivery window", () => {
    const endOfReminderWindow = new Date(
      hourBefore.getTime() + REMINDER_LATE_MS,
    );
    const cutoff = new Date(start.getTime() - MEETING_EXCUSE_CUTOFF_MS);
    expect(reminderIsDue(start, 60, hourBefore)).toBe(true);
    expect(reminderIsDue(start, 60, endOfReminderWindow)).toBe(true);
    expect(canExcusePersonalMeeting(start, hourBefore)).toBe(true);
    expect(canExcusePersonalMeeting(start, endOfReminderWindow)).toBe(true);
    expect(cutoff.getTime()).toBeGreaterThan(endOfReminderWindow.getTime());
    expect(canExcusePersonalMeeting(start, cutoff)).toBe(true);
    expect(
      canExcusePersonalMeeting(start, new Date(cutoff.getTime() + 1)),
    ).toBe(false);
  });

  it("candidate-filters supersededPairingIds for standalone and grouped tutoring occurrences", async () => {
    const f = fixture("tutoring");
    await queueEventReminders(f.db, hourBefore);
    const row = [...f.rows.values()][0]!;
    f.client.pairingExecutionSuccessor.findMany.mockClear();
    expect(await validateEventReminder(f.db, row, hourBefore)).toBe(true);
    expect(f.client.pairingExecutionSuccessor.findMany).toHaveBeenCalledWith({
      where: { sourcePairingId: { in: ["pairing"] } },
      select: { sourcePairingId: true },
    });

    // Grouped occurrence also filters strictly by group member IDs.
    f.pairing.groupId = "group-1";
    const groupMembers = [
      f.pairing,
      { ...f.pairing, id: "pairing-2", subject: "Physics" },
    ];
    f.client.pairing.findMany.mockImplementation(async (args) =>
      args.include || args.where.dayOfWeek === 3 ? groupMembers : [],
    );
    f.rows.clear();
    f.client.pairingExecutionSuccessor.findMany.mockClear();
    await queueEventReminders(f.db, hourBefore);
    expect(f.client.pairingExecutionSuccessor.findMany).toHaveBeenCalledWith({
      where: { sourcePairingId: { in: ["pairing", "pairing-2"] } },
      select: { sourcePairingId: true },
    });
  });

  it("batches createMany once per page and avoids updateMany churn on unchanged repeat sweeps", async () => {
    const f = fixture("meeting");
    const secondUser = {
      ...f.user,
      id: "user-2",
      email: "user2@example.test",
      emails: [{ email: "user2@example.test", verifiedAt: new Date() }],
    };
    f.client.user.findMany.mockResolvedValue([f.user, secondUser]);
    const findManyDeliveries = vi.fn(
      async ({
        where,
      }: {
        where: {
          reminderKey: { in: string[] };
          NOT: { context: { equals: string } };
        };
      }) =>
        where.reminderKey.in
          .map((key) => f.rows.get(key))
          .filter(
            (row): row is Delivery =>
              !!row &&
              ["PENDING", "SKIPPED"].includes(row.status) &&
              row.leaseUntil === null &&
              row.context.fingerprint !== where.NOT.context.equals,
          )
          .map((row) => ({ reminderKey: row.reminderKey })),
    );
    const dbWithFindMany = Object.assign({}, f.client, {
      emailDelivery: {
        ...f.client.emailDelivery,
        findMany: findManyDeliveries,
      },
    }) as unknown as DomainDb;

    // First sweep queues both users in ONE createMany call.
    expect(await queueEventReminders(dbWithFindMany, hourBefore)).toBe(2);
    expect(f.client.emailDelivery.createMany).toHaveBeenCalledTimes(1);
    expect(f.client.emailDelivery.updateMany).not.toHaveBeenCalled();

    // Second sweep during the grace window with unchanged fingerprint does 0 updateMany calls.
    f.client.emailDelivery.createMany.mockClear();
    findManyDeliveries.mockClear();
    expect(await queueEventReminders(dbWithFindMany, hourBefore)).toBe(0);
    expect(f.client.emailDelivery.createMany).toHaveBeenCalledTimes(1);
    expect(findManyDeliveries).toHaveBeenCalledTimes(1);
    expect(f.client.emailDelivery.updateMany).not.toHaveBeenCalled();

    // Changing the title updates ONLY stale rows.
    f.meeting.title = "Renamed meeting";
    f.client.emailDelivery.updateMany.mockClear();
    expect(await queueEventReminders(dbWithFindMany, hourBefore)).toBe(2);
    expect(f.client.emailDelivery.updateMany).toHaveBeenCalledTimes(2);
  });
});
