import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  WEEKLY_SCHEDULE_CATEGORY,
  WEEKLY_SCHEDULE_EVENT,
  parseWeeklyScheduleContext,
  type WeeklyScheduleContext,
} from "~/lib/weekly-schedule-reminder";

const mocks = vi.hoisted(() => ({
  getFeatures: vi.fn(),
  supersededPairingIds: vi.fn(),
  pairingEvidenceIds: vi.fn(),
  readCurrentSessionReminderCohort: vi.fn(),
}));

vi.mock("~/server/program/features", () => ({
  getFeatures: mocks.getFeatures,
}));

vi.mock("~/server/participant-execution", () => ({
  supersededPairingIds: mocks.supersededPairingIds,
  pairingEvidenceIds: mocks.pairingEvidenceIds,
}));

vi.mock("~/server/session-planning", () => ({
  readCurrentSessionReminderCohort: mocks.readCurrentSessionReminderCohort,
}));

import {
  admitWeeklyScheduleDelivery,
  queueWeeklyScheduleReminders,
  weeklyScheduleReminderKey,
} from "./weekly-schedule-reminders";

// Sunday 2026-12-20 16:10 Asia/Shanghai (UTC+8) = 2026-12-20T08:10:00Z.
// Next week is Monday 2026-12-21 through Sunday 2026-12-27.
const SUNDAY_1610_SHANGHAI = new Date("2026-12-20T08:10:00.000Z");

type InsertedDeliveryRow = {
  userId: string;
  recipient: string;
  category: string;
  preferenceTopic: string;
  event: string;
  destination: string;
  reminderKey: string;
  context: WeeklyScheduleContext;
};

type CreateManyCall = { data: InsertedDeliveryRow[]; skipDuplicates?: boolean };
type UpdateManyCall = { where: Record<string, unknown>; data: Record<string, unknown> };

type StubOverrides = {
  settings?: {
    emailNotificationsEnabled: boolean;
    timeZone: string;
    notificationLocks?: unknown;
  } | null;
  users?: unknown[];
  schoolOverrides?: unknown[];
  programRanges?: unknown[];
  cohorts?: Array<{
    id: string;
    date?: string;
    status?: string;
    version?: number;
    sourceInvalidated?: boolean;
    refreshSuppressed?: boolean;
  }>;
  pairings?: unknown[];
  groupSiblings?: unknown[];
  meetings?: unknown[];
  interviews?: unknown[];
  ownerships?: Array<{ tuteeId: string }>;
  ownedTutees?: Array<{ id: string }>;
  sessionCount?: number;
  sessionPlanCount?: number;
  pendingRequests?: unknown[];
  pendingSuggestions?: unknown[];
  planExecutions?: Array<{ planId: string; tutorId: string }>;
  responseExecutions?: Array<{ responseId: string; userId: string }>;
  roomById?: Record<string, { name: string }>;
  createdCount?: number;
  existingPending?: Array<{ reminderKey: string; context: unknown }>;
};

function createStubDb(overrides: StubOverrides = {}) {
  const createMany = vi
    .fn<(args: CreateManyCall) => Promise<{ count: number }>>()
    .mockResolvedValue({
      count: overrides.createdCount ?? 1,
    });
  const updateMany = vi
    .fn<(args: UpdateManyCall) => Promise<{ count: number }>>()
    .mockResolvedValue({ count: 1 });
  const findManyDelivery = vi
    .fn()
    .mockResolvedValue(overrides.existingPending ?? []);

  const pairingFindMany = vi
    .fn()
    .mockImplementation((args?: { where?: { groupId?: unknown } }) => {
      if (args?.where && "groupId" in args.where) {
        return Promise.resolve(overrides.groupSiblings ?? []);
      }
      return Promise.resolve(overrides.pairings ?? []);
    });

  const planExecFindMany = vi
    .fn()
    .mockImplementation(
      (args?: { where?: { tutorId?: string; planId?: { in?: string[] } } }) => {
        const all = overrides.planExecutions ?? [];
        if (args?.where?.tutorId) {
          return Promise.resolve(
            all.filter((row) => row.tutorId === args.where?.tutorId),
          );
        }
        if (args?.where?.planId?.in) {
          const ids = new Set(args.where.planId.in);
          return Promise.resolve(all.filter((row) => ids.has(row.planId)));
        }
        return Promise.resolve(all);
      },
    );

  const responseExecFindMany = vi
    .fn()
    .mockImplementation(
      (args?: {
        where?: { userId?: string; responseId?: { in?: string[] } };
      }) => {
        const all = overrides.responseExecutions ?? [];
        if (args?.where?.userId) {
          return Promise.resolve(
            all.filter((row) => row.userId === args.where?.userId),
          );
        }
        if (args?.where?.responseId?.in) {
          const ids = new Set(args.where.responseId.in);
          return Promise.resolve(all.filter((row) => ids.has(row.responseId)));
        }
        return Promise.resolve(all);
      },
    );

  const client = {
    programSettings: {
      findUnique: vi.fn().mockResolvedValue(
        overrides.settings === undefined
          ? {
              emailNotificationsEnabled: true,
              timeZone: "Asia/Shanghai",
              notificationLocks: {},
            }
          : overrides.settings,
      ),
    },
    schoolCalendarDay: {
      findMany: vi.fn().mockResolvedValue(overrides.schoolOverrides ?? []),
    },
    programCalendarDay: {
      findMany: vi.fn().mockResolvedValue(overrides.programRanges ?? []),
    },
    user: {
      findMany: vi.fn().mockResolvedValue(overrides.users ?? []),
      findFirst: vi
        .fn()
        .mockResolvedValue((overrides.users ?? [])[0] ?? null),
      findUnique: vi
        .fn()
        .mockResolvedValue((overrides.users ?? [])[0] ?? null),
    },
    studentProfileOwnership: {
      findMany: vi.fn().mockResolvedValue(overrides.ownerships ?? []),
    },
    tutee: {
      findMany: vi.fn().mockResolvedValue(overrides.ownedTutees ?? []),
    },
    sessionPlanExecution: {
      findMany: planExecFindMany,
    },
    sessionParticipantExecution: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    sessionResponseExecution: {
      findMany: responseExecFindMany,
    },
    sessionPlanCohort: {
      findMany: vi.fn().mockResolvedValue(overrides.cohorts ?? []),
    },
    sessionPlan: {
      count: vi.fn().mockResolvedValue(overrides.sessionPlanCount ?? 0),
    },
    session: {
      count: vi.fn().mockResolvedValue(overrides.sessionCount ?? 0),
    },
    room: {
      findUnique: vi
        .fn()
        .mockImplementation(({ where }: { where: { id: string } }) => {
          return Promise.resolve(overrides.roomById?.[where.id] ?? null);
        }),
    },
    pairing: {
      findMany: pairingFindMany,
    },
    tutorMeeting: {
      findMany: vi.fn().mockResolvedValue(overrides.meetings ?? []),
    },
    tutorApplication: {
      findMany: vi.fn().mockResolvedValue(overrides.interviews ?? []),
    },
    sessionPlanningRequest: {
      findMany: vi.fn().mockResolvedValue(overrides.pendingRequests ?? []),
    },
    sessionPlanningSuggestion: {
      findMany: vi.fn().mockResolvedValue(overrides.pendingSuggestions ?? []),
    },
    emailDelivery: {
      createMany,
      findMany: findManyDelivery,
      updateMany,
    },
  };

  return { client, createMany, updateMany, findManyDelivery };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.getFeatures.mockResolvedValue({ MEETINGS: true, INTERVIEWS: true });
  mocks.supersededPairingIds.mockResolvedValue([]);
  mocks.pairingEvidenceIds.mockImplementation(
    async (_client: unknown, ids: string[]) => ids,
  );
  mocks.readCurrentSessionReminderCohort.mockResolvedValue(null);
});

describe("queueWeeklyScheduleReminders", () => {
  it("skips outside Sunday 16:00–17:00 or when program email is disabled", async () => {
    const outside = createStubDb();
    expect(
      await queueWeeklyScheduleReminders(
        outside.client as never,
        new Date("2026-12-20T07:55:00.000Z"),
      ),
    ).toBe(0);
    expect(outside.createMany).not.toHaveBeenCalled();

    const disabled = createStubDb({
      settings: {
        emailNotificationsEnabled: false,
        timeZone: "Asia/Shanghai",
        notificationLocks: {},
      },
    });
    expect(
      await queueWeeklyScheduleReminders(
        disabled.client as never,
        SUNDAY_1610_SHANGHAI,
      ),
    ).toBe(0);
    expect(disabled.createMany).not.toHaveBeenCalled();
  });

  it("enqueues combined tutor schedule with cohorts, meetings, interviews, calendar shifts, and accurate pending reschedules", async () => {
    const tutorUser = {
      id: "user-tutor-1",
      email: "tutor@example.test",
      emailLocale: "en",
      emailSecondaryRecipients: true,
      emailEventReminders: true,
      role: "TUTOR",
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      tutorId: "tutor-1",
      tutorAccessRevoked: false,
      tuteeMember: false,
      studentId: null,
      schoolDeparture: null,
      tutor: { id: "tutor-1", status: "ACTIVE" },
      student: null,
      notificationPreferences: [
        { category: "reminders", badgeEnabled: true, emailEnabled: true },
      ],
      emails: [
        {
          email: "tutor@example.test",
          verifiedAt: new Date("2026-01-01T00:00:00Z"),
        },
        {
          email: "tutor-alt@example.test",
          verifiedAt: new Date("2026-01-02T00:00:00Z"),
        },
        { email: "unverified@example.test", verifiedAt: null },
      ],
    };

    mocks.readCurrentSessionReminderCohort.mockResolvedValue({
      id: "cohort-1",
      planId: "plan-1",
      date: "2026-12-21",
      startMin: 930,
      endMin: 975,
      startsAt: new Date("2026-12-21T07:30:00.000Z"),
      endsAt: new Date("2026-12-21T08:15:00.000Z"),
      roomId: "room-204",
      online: false,
      rescheduled: true,
      evidence: { tutorId: "tutor-1", tuteeIds: ["tutee-1", "tutee-2"] },
      plan: {
        kind: "REGULAR",
        tutorId: "tutor-1",
        timeZone: "Asia/Shanghai",
        tutor: { englishName: "Taylor Lin" },
        assignments: [
          {
            pairingId: "pairing-1",
            subject: "Mathematics",
            tuteeIds: ["tutee-1", "tutee-2"],
          },
        ],
        continuationMembers: [],
        participants: [
          {
            cohortId: "cohort-1",
            tuteeId: "tutee-1",
            status: "SCHEDULED",
            calendarSuppressed: false,
            tutoringPauseSuppressed: false,
            tutee: { status: "ACTIVE", englishName: "Alex Chen" },
          },
          {
            cohortId: "cohort-1",
            tuteeId: "tutee-2",
            status: "SCHEDULED",
            calendarSuppressed: false,
            tutoringPauseSuppressed: false,
            tutee: { status: "ACTIVE", englishName: "Jamie Wu" },
          },
        ],
      },
    });

    const stub = createStubDb({
      users: [tutorUser],
      cohorts: [
        {
          id: "cohort-1",
          date: "2026-12-21",
          status: "SCHEDULED",
          version: 2,
          sourceInvalidated: false,
          refreshSuppressed: false,
        },
      ],
      roomById: { "room-204": { name: "204" } },
      schoolOverrides: [
        {
          date: "2026-12-23",
          isSchoolDay: true,
          timetableWeekday: 1,
          active: true,
        },
      ],
      meetings: [
        {
          id: "meeting-1",
          title: "Weekly Tutor Sync",
          date: new Date("2026-12-24T04:15:00.000Z"),
        },
      ],
      interviews: [
        {
          id: "app-1",
          name: "Morgan Park",
          interviewAt: new Date("2026-12-25T07:00:00.000Z"),
        },
      ],
      pendingRequests: [
        // Active current offer waiting on user-tutor-1 -> counted (1)
        {
          id: "req-active",
          status: "PENDING",
          cohortId: "cohort-1",
          currentOfferId: "offer-2",
          plan: { id: "plan-1", tutorId: "tutor-1", originalDate: "2026-12-21" },
          offers: [
            {
              id: "offer-1",
              date: "2026-12-21",
              responses: [{ id: "res-old", actorUserId: "user-tutor-1" }],
            },
            {
              id: "offer-2",
              date: "2026-12-22",
              responses: [{ id: "res-cur", actorUserId: "user-tutor-1" }],
            },
          ],
        },
        // Stale old-offer response only (currentOffer has no pending response for tutor) -> NOT counted
        {
          id: "req-stale-offer",
          status: "PENDING",
          cohortId: "cohort-1",
          currentOfferId: "offer-new",
          plan: { id: "plan-1", tutorId: "tutor-1", originalDate: "2026-12-21" },
          offers: [
            {
              id: "offer-old",
              date: "2026-12-21",
              responses: [{ id: "res-superseded", actorUserId: "user-tutor-1" }],
            },
            {
              id: "offer-new",
              date: "2026-12-22",
              responses: [],
            },
          ],
        },
        // Transferred away response -> NOT counted
        {
          id: "req-transferred-away",
          status: "PENDING",
          cohortId: "cohort-1",
          currentOfferId: "offer-tx",
          plan: { id: "plan-1", tutorId: "tutor-1", originalDate: "2026-12-21" },
          offers: [
            {
              id: "offer-tx",
              date: "2026-12-22",
              responses: [{ id: "res-tx", actorUserId: "user-tutor-1" }],
            },
          ],
        },
        // SPLIT_REQUESTED on tutor's plan -> counted (2)
        {
          id: "req-split",
          status: "SPLIT_REQUESTED",
          cohortId: "cohort-1",
          currentOfferId: null,
          plan: { id: "plan-1", tutorId: "tutor-1", originalDate: "2026-12-21" },
          offers: [],
        },
      ],
      responseExecutions: [{ responseId: "res-tx", userId: "other-user" }],
      pendingSuggestions: [
        // Valid matching sourceVersion -> counted (3)
        {
          id: "sug-valid",
          planId: "plan-1",
          cohortId: "cohort-1",
          sourceVersion: 2,
          date: "2026-12-23",
          plan: { tutorId: "tutor-1", originalDate: "2026-12-21" },
        },
        // Stale sourceVersion -> NOT counted
        {
          id: "sug-stale",
          planId: "plan-1",
          cohortId: "cohort-1",
          sourceVersion: 1,
          date: "2026-12-23",
          plan: { tutorId: "tutor-1", originalDate: "2026-12-21" },
        },
      ],
      createdCount: 2,
    });

    const queued = await queueWeeklyScheduleReminders(
      stub.client as never,
      SUNDAY_1610_SHANGHAI,
    );

    expect(queued).toBe(2);
    expect(stub.createMany).toHaveBeenCalledTimes(1);
    const inserted = stub.createMany.mock.calls[0]![0].data;

    expect(inserted.map((row) => row.recipient)).toEqual([
      "tutor@example.test",
      "tutor-alt@example.test",
    ]);
    expect(inserted[0]!.category).toBe(WEEKLY_SCHEDULE_CATEGORY);
    expect(inserted[0]!.preferenceTopic).toBe("reminders");
    expect(inserted[0]!.event).toBe(WEEKLY_SCHEDULE_EVENT);
    expect(inserted[0]!.destination).toBe("/schedule#sessions");
    expect(inserted[0]!.reminderKey).toBe(
      weeklyScheduleReminderKey("2026-12-21", "user-tutor-1", "tutor@example.test"),
    );
    expect(parseWeeklyScheduleContext(inserted[0]!.context)).not.toBeNull();
    expect(inserted[0]!.context.roleScope).toBe("tutor");
    expect(inserted[0]!.context.items.map((item) => item.kind)).toEqual([
      "tutoring",
      "meeting",
      "interview",
    ]);
    expect(inserted[0]!.context.items[0]!.partnerLabel).toBe(
      "Alex Chen, Jamie Wu",
    );
    expect(inserted[0]!.context.items[0]!.tag).toBe("rescheduled");
    expect(inserted[0]!.context.calendarNotices).toHaveLength(1);
    expect(inserted[0]!.context.pendingRescheduleCount).toBe(3);
  });

  it("enqueues tutee schedule omitting peer names and sibling subjects while respecting scheduleEffectiveFrom", async () => {
    const tuteeUser = {
      id: "user-tutee-1",
      email: "tutee@example.test",
      emailLocale: "zh",
      emailSecondaryRecipients: false,
      emailEventReminders: true,
      role: "STUDENT",
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      tutorId: null,
      tutorAccessRevoked: false,
      tuteeMember: true,
      studentId: "tutee-1",
      schoolDeparture: null,
      tutor: null,
      student: { id: "tutee-1", status: "ACTIVE" },
      notificationPreferences: [],
      emails: [
        {
          email: "tutee@example.test",
          verifiedAt: new Date("2026-01-01T00:00:00Z"),
        },
      ],
    };

    mocks.readCurrentSessionReminderCohort.mockResolvedValue({
      id: "cohort-shared",
      planId: "plan-shared",
      date: "2026-12-21",
      startMin: 930,
      endMin: 975,
      startsAt: new Date("2026-12-21T07:30:00.000Z"),
      endsAt: new Date("2026-12-21T08:15:00.000Z"),
      roomId: null,
      online: true,
      rescheduled: false,
      evidence: { tutorId: "tutor-1", tuteeIds: ["tutee-1", "tutee-2"] },
      plan: {
        kind: "REGULAR",
        tutorId: "tutor-1",
        timeZone: "Asia/Shanghai",
        tutor: { englishName: "Taylor Lin" },
        assignments: [
          {
            pairingId: "p-math",
            subject: "Mathematics",
            tuteeIds: ["tutee-1"],
          },
          {
            pairingId: "p-sibling",
            subject: "Secret Sibling Subject",
            tuteeIds: ["tutee-2"],
          },
        ],
        continuationMembers: [],
        participants: [
          {
            cohortId: "cohort-shared",
            tuteeId: "tutee-1",
            status: "SCHEDULED",
            calendarSuppressed: false,
            tutoringPauseSuppressed: false,
            tutee: { status: "ACTIVE", englishName: "Alex Chen" },
          },
          {
            cohortId: "cohort-shared",
            tuteeId: "tutee-2",
            status: "SCHEDULED",
            calendarSuppressed: false,
            tutoringPauseSuppressed: false,
            tutee: { status: "ACTIVE", englishName: "Secret Peer" },
          },
        ],
      },
    });

    const stub = createStubDb({
      users: [tuteeUser],
      cohorts: [{ id: "cohort-shared" }],
      pairings: [
        // Effective now -> included on Tuesday 2026-12-22
        {
          id: "pairing-1",
          groupId: null,
          tutorId: "tutor-1",
          termId: "term-1",
          subject: "Chemistry",
          dayOfWeek: 2,
          startMin: 930,
          endMin: 975,
          scheduleConfirmed: true,
          scheduleEffectiveFrom: "2026-12-21",
          term: { active: true, startDate: null, endDate: null },
          tutor: { status: "ACTIVE", englishName: "Taylor Lin" },
          room: { name: "Lab 3" },
          tutees: [
            {
              tuteeId: "tutee-1",
              tutee: { id: "tutee-1", englishName: "Alex Chen", status: "ACTIVE" },
            },
            {
              tuteeId: "tutee-2",
              tutee: {
                id: "tutee-2",
                englishName: "Secret Peer",
                status: "ACTIVE",
              },
            },
          ],
        },
        // Post-cutoff edit effective the week AFTER next -> must NOT appear next week
        {
          id: "pairing-future",
          groupId: null,
          tutorId: "tutor-1",
          termId: "term-1",
          subject: "Phantom Future Slot",
          dayOfWeek: 4,
          startMin: 930,
          endMin: 975,
          scheduleConfirmed: true,
          scheduleEffectiveFrom: "2026-12-28",
          term: { active: true, startDate: null, endDate: null },
          tutor: { status: "ACTIVE", englishName: "Taylor Lin" },
          room: null,
          tutees: [
            {
              tuteeId: "tutee-1",
              tutee: { id: "tutee-1", englishName: "Alex Chen", status: "ACTIVE" },
            },
          ],
        },
      ],
      meetings: [
        {
          id: "meeting-1",
          title: "Tutor Only Meeting",
          date: new Date("2026-12-24T04:15:00.000Z"),
        },
      ],
      createdCount: 1,
    });

    const queued = await queueWeeklyScheduleReminders(
      stub.client as never,
      SUNDAY_1610_SHANGHAI,
    );

    expect(queued).toBe(1);
    const row = stub.createMany.mock.calls[0]![0].data[0]!;
    expect(row.destination).toBe("/student?view=schedule#sessions");
    expect(row.context.roleScope).toBe("tutee");
    expect(row.context.items).toHaveLength(2);
    expect(row.context.items.map((item) => item.title)).toEqual([
      "Mathematics",
      "Chemistry",
    ]);
    const serialized = JSON.stringify(row.context);
    expect(serialized).not.toContain("Secret Peer");
    expect(serialized).not.toContain("Secret Sibling Subject");
    expect(serialized).not.toContain("Phantom Future Slot");
    expect(serialized).not.toContain("Tutor Only Meeting");
  });

  it("caps very long subject and partner labels so stored contexts always pass Zod admission", async () => {
    const tutorUser = {
      id: "user-long",
      email: "long@example.test",
      emailLocale: "en",
      emailSecondaryRecipients: false,
      emailEventReminders: true,
      role: "TUTOR",
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      tutorId: "tutor-long",
      tutorAccessRevoked: false,
      tuteeMember: false,
      studentId: null,
      schoolDeparture: null,
      tutor: { id: "tutor-long", status: "ACTIVE" },
      student: null,
      notificationPreferences: [],
      emails: [
        {
          email: "long@example.test",
          verifiedAt: new Date("2026-01-01T00:00:00Z"),
        },
      ],
    };

    const longSubject = (prefix: string) => `${prefix}-${"A".repeat(90)}`;
    const longName = (prefix: string) => `${prefix}-${"B".repeat(90)}`;

    const stub = createStubDb({
      users: [tutorUser],
      pairings: [
        {
          id: "p1",
          groupId: "grp-1",
          tutorId: "tutor-long",
          termId: "term-1",
          subject: longSubject("Sub1"),
          dayOfWeek: 1,
          startMin: 900,
          endMin: 945,
          scheduleConfirmed: true,
          scheduleEffectiveFrom: null,
          term: { active: true, startDate: null, endDate: null },
          tutor: { status: "ACTIVE", englishName: "Tutor" },
          room: null,
          tutees: [],
        },
      ],
      groupSiblings: [
        {
          id: "p1",
          groupId: "grp-1",
          tutorId: "tutor-long",
          termId: "term-1",
          subject: longSubject("Sub1"),
          dayOfWeek: 1,
          startMin: 900,
          endMin: 945,
          scheduleConfirmed: true,
          scheduleEffectiveFrom: null,
          term: { active: true, startDate: null, endDate: null },
          tutor: { status: "ACTIVE", englishName: "Tutor" },
          room: null,
          tutees: [
            { tuteeId: "t1", tutee: { id: "t1", englishName: longName("S1"), status: "ACTIVE" } },
            { tuteeId: "t2", tutee: { id: "t2", englishName: longName("S2"), status: "ACTIVE" } },
          ],
        },
        {
          id: "p2",
          groupId: "grp-1",
          tutorId: "tutor-long",
          termId: "term-1",
          subject: longSubject("Sub2"),
          dayOfWeek: 1,
          startMin: 900,
          endMin: 945,
          scheduleConfirmed: true,
          scheduleEffectiveFrom: null,
          term: { active: true, startDate: null, endDate: null },
          tutor: { status: "ACTIVE", englishName: "Tutor" },
          room: null,
          tutees: [
            { tuteeId: "t3", tutee: { id: "t3", englishName: longName("S3"), status: "ACTIVE" } },
            { tuteeId: "t4", tutee: { id: "t4", englishName: longName("S4"), status: "ACTIVE" } },
          ],
        },
        {
          id: "p3",
          groupId: "grp-1",
          tutorId: "tutor-long",
          termId: "term-1",
          subject: longSubject("Sub3"),
          dayOfWeek: 1,
          startMin: 900,
          endMin: 945,
          scheduleConfirmed: true,
          scheduleEffectiveFrom: null,
          term: { active: true, startDate: null, endDate: null },
          tutor: { status: "ACTIVE", englishName: "Tutor" },
          room: null,
          tutees: [],
        },
        {
          id: "p4",
          groupId: "grp-1",
          tutorId: "tutor-long",
          termId: "term-1",
          subject: longSubject("Sub4"),
          dayOfWeek: 1,
          startMin: 900,
          endMin: 945,
          scheduleConfirmed: true,
          scheduleEffectiveFrom: null,
          term: { active: true, startDate: null, endDate: null },
          tutor: { status: "ACTIVE", englishName: "Tutor" },
          room: null,
          tutees: [],
        },
      ],
    });

    await queueWeeklyScheduleReminders(stub.client as never, SUNDAY_1610_SHANGHAI);
    const ctx = stub.createMany.mock.calls[0]![0].data[0]!.context;
    expect(parseWeeklyScheduleContext(ctx)).not.toBeNull();
    expect(ctx.items[0]!.title.length).toBeLessThanOrEqual(160);
    expect(ctx.items[0]!.partnerLabel!.length).toBeLessThanOrEqual(200);
  });

  it("never enqueues an email when the user has zero upcoming sessions next week", async () => {
    const tuteeUser = {
      id: "user-empty",
      email: "empty@example.test",
      emailLocale: "en",
      emailSecondaryRecipients: false,
      emailEventReminders: true,
      role: "STUDENT",
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      tutorId: null,
      tutorAccessRevoked: false,
      tuteeMember: true,
      studentId: "tutee-empty",
      schoolDeparture: null,
      tutor: null,
      student: { id: "tutee-empty", status: "ACTIVE" },
      notificationPreferences: [],
      emails: [
        {
          email: "empty@example.test",
          verifiedAt: new Date("2026-01-01T00:00:00Z"),
        },
      ],
    };

    const stub = createStubDb({
      users: [tuteeUser],
      pairings: [],
      cohorts: [],
    });

    expect(
      await queueWeeklyScheduleReminders(
        stub.client as never,
        SUNDAY_1610_SHANGHAI,
      ),
    ).toBe(0);
    expect(stub.createMany).not.toHaveBeenCalled();
  });

  it("refreshes stale unsent PENDING snapshots when the schedule fingerprint changes", async () => {
    const tuteeUser = {
      id: "user-tutee-1",
      email: "tutee@example.test",
      emailLocale: "en",
      emailSecondaryRecipients: false,
      emailEventReminders: true,
      role: "STUDENT",
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      tutorId: null,
      tutorAccessRevoked: false,
      tuteeMember: true,
      studentId: "tutee-1",
      schoolDeparture: null,
      tutor: null,
      student: { id: "tutee-1", status: "ACTIVE" },
      notificationPreferences: [],
      emails: [
        {
          email: "tutee@example.test",
          verifiedAt: new Date("2026-01-01T00:00:00Z"),
        },
      ],
    };
    const key = weeklyScheduleReminderKey(
      "2026-12-21",
      "user-tutee-1",
      "tutee@example.test",
    );

    const stub = createStubDb({
      users: [tuteeUser],
      pairings: [
        {
          id: "pairing-1",
          groupId: null,
          tutorId: "tutor-1",
          termId: "term-1",
          subject: "Biology",
          dayOfWeek: 1,
          startMin: 930,
          endMin: 975,
          scheduleConfirmed: true,
          scheduleEffectiveFrom: null,
          term: { active: true, startDate: null, endDate: null },
          tutor: { status: "ACTIVE", englishName: "Taylor Lin" },
          room: null,
          tutees: [
            {
              tuteeId: "tutee-1",
              tutee: { id: "tutee-1", englishName: "Alex Chen", status: "ACTIVE" },
            },
          ],
        },
      ],
      createdCount: 0,
      existingPending: [
        {
          reminderKey: key,
          context: {
            kind: "weekly_schedule",
            sendDate: "2026-12-20",
            weekStartDate: "2026-12-21",
            weekEndDate: "2026-12-27",
            scheduledAt: "2026-12-20T08:00:00.000Z",
            timeZone: "Asia/Shanghai",
            roleScope: "tutee",
            items: [
              {
                id: "old",
                kind: "tutoring",
                role: "tutee",
                date: "2026-12-21",
                startsAt: "2026-12-21T07:30:00.000Z",
                endsAt: "2026-12-21T08:15:00.000Z",
                title: "Old Subject",
                partnerLabel: "Taylor Lin",
                location: null,
                tag: null,
              },
            ],
            truncatedCount: 0,
            calendarNotices: [],
            pendingRescheduleCount: 0,
            fingerprint: "0".repeat(64),
          },
        },
      ],
    });

    await queueWeeklyScheduleReminders(stub.client as never, SUNDAY_1610_SHANGHAI);
    expect(stub.updateMany).toHaveBeenCalledTimes(1);
    expect(stub.updateMany.mock.calls[0]![0].where).toMatchObject({
      reminderKey: key,
      status: "PENDING",
      leaseUntil: null,
      attemptStartedAt: null,
    });
  });
});

describe("admitWeeklyScheduleDelivery", () => {
  it("defers delivery by 30s without spending an attempt when a shared protocol lock is contended", async () => {
    const leaseUntil = new Date("2026-12-20T08:15:00.000Z");
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(0),
      $queryRaw: vi.fn().mockImplementation((parts: TemplateStringsArray) => {
        const sql = parts.join("?");
        if (sql.includes("current_setting('lock_timeout')")) {
          return Promise.resolve([{ timeout: "0" }]);
        }
        if (sql.includes("pg_try_advisory_xact_lock_shared")) {
          return Promise.resolve([{ locked: false }]);
        }
        if (sql.includes('SELECT DISTINCT "actionId"')) {
          return Promise.resolve([]);
        }
        return Promise.resolve([]);
      }),
      emailDelivery: {
        findUnique: vi.fn().mockResolvedValue({
          id: "delivery-busy",
          status: "PENDING",
          attemptStartedAt: null,
          category: WEEKLY_SCHEDULE_CATEGORY,
          leaseUntil,
          attemptId: null,
          userId: "user-1",
        }),
        updateMany,
      },
      user: { findUnique: vi.fn().mockResolvedValue(null) },
      historyRowOwnership: { findUnique: vi.fn().mockResolvedValue(null) },
    };

    const outcome: { terminal?: boolean; deferred?: boolean } = {};
    const result = await admitWeeklyScheduleDelivery(
      tx as never,
      "delivery-busy",
      leaseUntil,
      null,
      outcome,
      SUNDAY_1610_SHANGHAI,
    );

    expect(result).toBeNull();
    expect(outcome.deferred).toBe(true);
    expect(outcome.terminal).toBeUndefined();
    expect(updateMany).toHaveBeenCalledTimes(1);
  });
});
