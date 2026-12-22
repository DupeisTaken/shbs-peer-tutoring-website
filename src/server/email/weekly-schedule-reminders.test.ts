import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
    sessionResponseWindowHours?: number;
    meetingExcuseCutoffMinutes?: number;
  } | null;
  users?: unknown[];
  schoolOverrides?: unknown[];
  programRanges?: unknown[];
  cohorts?: Array<{
    id: string;
    date?: string;
    startsAt?: Date;
    endsAt?: Date;
    status?: string;
    version?: number;
    sourceInvalidated?: boolean;
    refreshSuppressed?: boolean;
    plan?: { termId: string };
  }>;
  tuteeExcuses?: Array<{
    cohortId: string;
    tuteeId: string;
    status: string;
  }>;
  refreshSchedules?: Array<{
    sourceTermId: string;
    state: string;
    executeAt: Date;
    version: number;
    updatedAt: Date;
  }>;
  pairings?: unknown[];
  groupSiblings?: unknown[];
  meetings?: unknown[];
  interviews?: unknown[];
  ownerships?: Array<{ tuteeId: string }>;
  ownedTutees?: Array<{ id: string }>;
  sessionCount?: number | ((args: { where?: unknown }) => number);
  sessionPlanCount?: number;
  pendingRequests?: unknown[];
  pendingSuggestions?: unknown[];
  planExecutions?: Array<{ planId: string; tutorId: string }>;
  participantExecutions?: Array<{ participantId: string; tuteeId: string }>;
  planParticipants?: Array<{ id: string; tuteeId: string }>;
  participantConsolidations?: Array<{
    kind: string;
    sourceId: string;
    targetId: string;
    active: boolean;
  }>;
  responseExecutions?: Array<{
    responseId: string;
    userId: string;
    profileKind?: string;
    profileId?: string;
  }>;
  roomById?: Record<string, { name: string }>;
  createdCount?: number;
  existingPending?: Array<{ reminderKey: string; context: unknown }>;
  policyAcceptances?: Array<{
    id: string;
    userId: string;
    slug: string;
    acceptedAt: Date;
  }>;
  retiredHistoryOwnerships?: Array<{
    readerUserId: string;
    sourceUserId: string;
    state: string;
  }>;
  extraUsers?: Array<{
    id: string;
    mergedIntoId: string | null;
    recoveryVoidedAt: Date | null;
  }>;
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

  const participantExecFindMany = vi
    .fn()
    .mockImplementation(
      (args?: {
        where?: {
          tuteeId?: { in?: string[] };
          participantId?: { in?: string[] };
        };
      }) => {
        const all = overrides.participantExecutions ?? [];
        if (args?.where?.tuteeId?.in) {
          const ids = new Set(args.where.tuteeId.in);
          return Promise.resolve(all.filter((row) => ids.has(row.tuteeId)));
        }
        if (args?.where?.participantId?.in) {
          const ids = new Set(args.where.participantId.in);
          return Promise.resolve(
            all.filter((row) => ids.has(row.participantId)),
          );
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

  const tuteeExcuseFindMany = vi
    .fn()
    .mockImplementation(
      (args?: {
        where?: {
          cohortId?: string;
          tuteeId?: { in?: string[] };
          status?: { in?: string[] };
        };
      }) => {
        const all = overrides.tuteeExcuses ?? [];
        return Promise.resolve(
          all.filter((row) => {
            if (args?.where?.cohortId && row.cohortId !== args.where.cohortId) {
              return false;
            }
            if (
              args?.where?.tuteeId?.in &&
              !args.where.tuteeId.in.includes(row.tuteeId)
            ) {
              return false;
            }
            if (
              args?.where?.status?.in &&
              !args.where.status.in.includes(row.status)
            ) {
              return false;
            }
            return true;
          }),
        );
      },
    );

  const consolidationFindMany = vi
    .fn()
    .mockImplementation(
      (args?: { where?: { kind?: string; active?: boolean } }) => {
        const all = overrides.participantConsolidations ?? [];
        return Promise.resolve(
          all.filter((row) => {
            if (args?.where?.kind && row.kind !== args.where.kind) return false;
            if (
              args?.where?.active !== undefined &&
              row.active !== args.where.active
            ) {
              return false;
            }
            return true;
          }),
        );
      },
    );

  const planParticipantFindMany = vi
    .fn()
    .mockImplementation((args?: { where?: { id?: { in?: string[] } } }) => {
      const all = overrides.planParticipants ?? [];
      if (args?.where?.id?.in) {
        const ids = new Set(args.where.id.in);
        return Promise.resolve(all.filter((row) => ids.has(row.id)));
      }
      return Promise.resolve(all);
    });

  const sessionCount = vi.fn().mockImplementation((args: { where?: unknown }) => {
    if (typeof overrides.sessionCount === "function") {
      return Promise.resolve(overrides.sessionCount(args));
    }
    return Promise.resolve(overrides.sessionCount ?? 0);
  });

  const allUsers = (overrides.users ?? []) as Array<{
    id: string;
    mergedIntoId?: string | null;
    recoveryVoidedAt?: Date | null;
  }>;
  const findKnownUser = (id: string) => {
    const matched = allUsers.find((row) => row.id === id);
    if (matched) return matched;
    return (overrides.extraUsers ?? []).find((row) => row.id === id) ?? null;
  };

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
    scheduledProgramRefresh: {
      findMany: vi.fn().mockResolvedValue(overrides.refreshSchedules ?? []),
    },
    user: {
      findMany: vi.fn().mockImplementation(
        (args?: {
          where?: {
            id?: { in?: string[] };
            mergedIntoId?: { not?: null };
            recoveryVoidedAt?: null;
          };
        }) => {
          if (args?.where?.id?.in && args.where.mergedIntoId?.not === null) {
            return Promise.resolve(
              args.where.id.in
                .map((id) => findKnownUser(id))
                .filter(
                  (row): row is NonNullable<typeof row> =>
                    !!row &&
                    (row.mergedIntoId ?? null) !== null &&
                    (row.recoveryVoidedAt ?? null) === null,
                )
                .map((row) => ({ id: row.id })),
            );
          }
          return Promise.resolve(overrides.users ?? []);
        },
      ),
      findFirst: vi
        .fn()
        .mockResolvedValue((overrides.users ?? [])[0] ?? null),
      findUnique: vi
        .fn()
        .mockImplementation((args?: { where?: { id?: string } }) =>
          Promise.resolve(
            args?.where?.id
              ? findKnownUser(args.where.id)
              : ((overrides.users ?? [])[0] ?? null),
          ),
        ),
      findUniqueOrThrow: vi
        .fn()
        .mockImplementation((args: { where: { id: string } }) => {
          const found = findKnownUser(args.where.id);
          if (!found) {
            return Promise.reject(new Error(`User not found: ${args.where.id}`));
          }
          return Promise.resolve(found);
        }),
    },
    retiredHistoryOwnership: {
      findMany: vi
        .fn()
        .mockImplementation(
          (args?: { where?: { readerUserId?: string; state?: string } }) =>
            Promise.resolve(
              (overrides.retiredHistoryOwnerships ?? []).filter(
                (row) =>
                  (!args?.where?.readerUserId ||
                    row.readerUserId === args.where.readerUserId) &&
                  (!args?.where?.state || row.state === args.where.state),
              ),
            ),
        ),
    },
    policyAcceptance: {
      findFirst: vi
        .fn()
        .mockImplementation(
          ({ where }: { where: { userId: { in: string[] }; slug: string } }) =>
            Promise.resolve(
              (overrides.policyAcceptances ?? [])
                .filter(
                  (row) =>
                    where.userId.in.includes(row.userId) &&
                    row.slug === where.slug,
                )
                .sort(
                  (a, b) => b.acceptedAt.getTime() - a.acceptedAt.getTime(),
                )[0] ?? null,
            ),
        ),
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
      findMany: participantExecFindMany,
    },
    sessionPlanParticipant: {
      findMany: planParticipantFindMany,
    },
    sessionResponseExecution: {
      findMany: responseExecFindMany,
    },
    participantConsolidation: {
      findMany: consolidationFindMany,
    },
    sessionTuteeExcuse: {
      findMany: tuteeExcuseFindMany,
    },
    sessionPlanCohort: {
      findMany: vi.fn().mockResolvedValue(overrides.cohorts ?? []),
    },
    sessionPlan: {
      count: vi.fn().mockResolvedValue(overrides.sessionPlanCount ?? 0),
    },
    session: {
      count: sessionCount,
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
          startsAt: new Date("2026-12-21T07:30:00.000Z"),
          endsAt: new Date("2026-12-21T08:15:00.000Z"),
          status: "SCHEDULED",
          version: 2,
          sourceInvalidated: false,
          refreshSuppressed: false,
          plan: { termId: "term-1" },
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
          plan: {
            id: "plan-1",
            tutorId: "tutor-1",
            originalDate: "2026-12-21",
            termId: "term-1",
            participants: [],
          },
          offers: [
            {
              id: "offer-1",
              date: "2026-12-21",
              startsAt: new Date("2026-12-21T07:30:00.000Z"),
              endsAt: new Date("2026-12-21T08:15:00.000Z"),
              cutoffAt: new Date("2026-12-21T07:30:00.000Z"),
              responses: [
                {
                  id: "res-old",
                  actorKey: "tutor:tutor-1",
                  actorUserId: "user-tutor-1",
                  deadline: null,
                },
              ],
            },
            {
              id: "offer-2",
              date: "2026-12-22",
              startsAt: new Date("2026-12-22T07:30:00.000Z"),
              endsAt: new Date("2026-12-22T08:15:00.000Z"),
              cutoffAt: new Date("2026-12-21T07:30:00.000Z"),
              responses: [
                {
                  id: "res-cur",
                  actorKey: "tutor:tutor-1",
                  actorUserId: "user-tutor-1",
                  deadline: new Date("2026-12-21T06:00:00.000Z"),
                },
              ],
            },
          ],
        },
        // Stale old-offer response only (currentOffer has no pending response for tutor) -> NOT counted
        {
          id: "req-stale-offer",
          status: "PENDING",
          cohortId: "cohort-1",
          currentOfferId: "offer-new",
          plan: {
            id: "plan-1",
            tutorId: "tutor-1",
            originalDate: "2026-12-21",
            termId: "term-1",
            participants: [],
          },
          offers: [
            {
              id: "offer-old",
              date: "2026-12-21",
              startsAt: new Date("2026-12-21T07:30:00.000Z"),
              endsAt: new Date("2026-12-21T08:15:00.000Z"),
              cutoffAt: new Date("2026-12-21T07:30:00.000Z"),
              responses: [
                {
                  id: "res-superseded",
                  actorKey: "tutor:tutor-1",
                  actorUserId: "user-tutor-1",
                  deadline: null,
                },
              ],
            },
            {
              id: "offer-new",
              date: "2026-12-22",
              startsAt: new Date("2026-12-22T07:30:00.000Z"),
              endsAt: new Date("2026-12-22T08:15:00.000Z"),
              cutoffAt: new Date("2026-12-21T07:30:00.000Z"),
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
          plan: {
            id: "plan-1",
            tutorId: "tutor-1",
            originalDate: "2026-12-21",
            termId: "term-1",
            participants: [],
          },
          offers: [
            {
              id: "offer-tx",
              date: "2026-12-22",
              startsAt: new Date("2026-12-22T07:30:00.000Z"),
              endsAt: new Date("2026-12-22T08:15:00.000Z"),
              cutoffAt: new Date("2026-12-21T07:30:00.000Z"),
              responses: [
                {
                  id: "res-tx",
                  actorKey: "tutor:tutor-1",
                  actorUserId: "user-tutor-1",
                  deadline: null,
                },
              ],
            },
          ],
        },
        // SPLIT_REQUESTED on tutor's plan -> counted (2)
        {
          id: "req-split",
          status: "SPLIT_REQUESTED",
          cohortId: "cohort-1",
          currentOfferId: null,
          plan: {
            id: "plan-1",
            tutorId: "tutor-1",
            originalDate: "2026-12-21",
            termId: "term-1",
            participants: [],
          },
          offers: [],
        },
      ],
      responseExecutions: [
        {
          responseId: "res-tx",
          userId: "other-user",
          profileKind: "TUTOR",
          profileId: "tutor-other",
        },
      ],
      pendingSuggestions: [
        // Valid matching sourceVersion -> counted (3)
        {
          id: "sug-valid",
          planId: "plan-1",
          cohortId: "cohort-1",
          sourceVersion: 2,
          date: "2026-12-23",
          plan: { tutorId: "tutor-1", originalDate: "2026-12-21", termId: "term-1" },
        },
        // Stale sourceVersion -> NOT counted
        {
          id: "sug-stale",
          planId: "plan-1",
          cohortId: "cohort-1",
          sourceVersion: 1,
          date: "2026-12-23",
          plan: { tutorId: "tutor-1", originalDate: "2026-12-21", termId: "term-1" },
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

  // --- #1347: Effective SessionTuteeExcuse on published cohorts ---

  it("excludes excused tutees from published cohorts, omits them from tutor partner labels, and suppresses tutor when none remain (#1347)", async () => {
    const tutorUser = {
      id: "user-tutor-exc",
      email: "tutor-exc@example.test",
      emailLocale: "en",
      emailSecondaryRecipients: false,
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
      notificationPreferences: [],
      emails: [
        {
          email: "tutor-exc@example.test",
          verifiedAt: new Date("2026-01-01T00:00:00Z"),
        },
      ],
    };
    const makeTuteeUser = (id: string, studentId: string, email: string) => ({
      id,
      email,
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
      studentId,
      schoolDeparture: null,
      tutor: null,
      student: { id: studentId, status: "ACTIVE" },
      notificationPreferences: [],
      emails: [{ email, verifiedAt: new Date("2026-01-01T00:00:00Z") }],
    });

    const tutee1User = makeTuteeUser(
      "user-t1",
      "tutee-1",
      "t1@example.test",
    );
    const tutee2User = makeTuteeUser(
      "user-t2",
      "tutee-2",
      "t2@example.test",
    );

    const makeTwoTuteeCohort = (id: string) => ({
      id,
      planId: `plan-${id}`,
      date: "2026-12-21",
      startMin: 930,
      endMin: 975,
      startsAt: new Date("2026-12-21T07:30:00.000Z"),
      endsAt: new Date("2026-12-21T08:15:00.000Z"),
      roomId: "room-204",
      online: false,
      rescheduled: false,
      evidence: { tutorId: "tutor-1", tuteeIds: ["tutee-1", "tutee-2"] },
      plan: {
        kind: "REGULAR",
        tutorId: "tutor-1",
        termId: "term-1",
        timeZone: "Asia/Shanghai",
        tutor: { englishName: "Taylor Lin" },
        assignments: [
          { pairingId: "p-math", subject: "Mathematics", tuteeIds: ["tutee-1"] },
          { pairingId: "p-phys", subject: "Physics", tuteeIds: ["tutee-2"] },
        ],
        continuationMembers: [],
        participants: [
          {
            id: "part-1",
            cohortId: id,
            tuteeId: "tutee-1",
            status: "SCHEDULED",
            calendarSuppressed: false,
            tutoringPauseSuppressed: false,
            tutee: { status: "ACTIVE", englishName: "Alex Chen" },
          },
          {
            id: "part-2",
            cohortId: id,
            tuteeId: "tutee-2",
            status: "SCHEDULED",
            calendarSuppressed: false,
            tutoringPauseSuppressed: false,
            tutee: { status: "ACTIVE", englishName: "Jamie Wu" },
          },
        ],
      },
    });

    // 1. Partial excuse: tutee-1 EXCUSED, tutee-2 active -> tutee-1 suppressed,
    //    tutee-2 reminded, tutor reminded with ONLY Jamie Wu / Physics.
    mocks.readCurrentSessionReminderCohort.mockResolvedValue(
      makeTwoTuteeCohort("cohort-partial"),
    );
    const partial = createStubDb({
      users: [tutorUser, tutee1User, tutee2User],
      cohorts: [{ id: "cohort-partial" }],
      roomById: { "room-204": { name: "204" } },
      tuteeExcuses: [
        { cohortId: "cohort-partial", tuteeId: "tutee-1", status: "EXCUSED" },
      ],
      createdCount: 2,
    });
    await queueWeeklyScheduleReminders(
      partial.client as never,
      SUNDAY_1610_SHANGHAI,
    );
    const partialRows = partial.createMany.mock.calls[0]![0].data;
    expect(partialRows.map((row) => row.userId)).toEqual([
      "user-tutor-exc",
      "user-t2",
    ]);
    expect(partialRows[0]!.context.items).toHaveLength(1);
    expect(partialRows[0]!.context.items[0]!.partnerLabel).toBe("Jamie Wu");
    expect(partialRows[0]!.context.items[0]!.title).toBe("Physics");
    expect(partialRows[1]!.context.items[0]!.title).toBe("Physics");

    // 2. All excused (EXCUSED + APPROVED) -> tutor and both tutees suppressed.
    mocks.readCurrentSessionReminderCohort.mockResolvedValue(
      makeTwoTuteeCohort("cohort-all"),
    );
    const allExcused = createStubDb({
      users: [tutorUser, tutee1User, tutee2User],
      cohorts: [{ id: "cohort-all" }],
      tuteeExcuses: [
        { cohortId: "cohort-all", tuteeId: "tutee-1", status: "EXCUSED" },
        { cohortId: "cohort-all", tuteeId: "tutee-2", status: "APPROVED" },
      ],
    });
    expect(
      await queueWeeklyScheduleReminders(
        allExcused.client as never,
        SUNDAY_1610_SHANGHAI,
      ),
    ).toBe(0);
    expect(allExcused.createMany).not.toHaveBeenCalled();

    // 3. Mixed attendance-suppressed + excused tutees: tutee-1 EXCUSED via
    //    SessionTuteeExcuse, tutee-2 marked EXCUSED_ABSENT in Session ->
    //    no unexcused active tutee remains, so tutor and tutees are suppressed.
    mocks.readCurrentSessionReminderCohort.mockResolvedValue(
      makeTwoTuteeCohort("cohort-mixed"),
    );
    const mixed = createStubDb({
      users: [tutorUser, tutee1User, tutee2User],
      cohorts: [{ id: "cohort-mixed" }],
      tuteeExcuses: [
        { cohortId: "cohort-mixed", tuteeId: "tutee-1", status: "EXCUSED" },
      ],
      sessionCount: (args) => {
        const serialized = JSON.stringify(args.where);
        return serialized.includes("tutee-2") ? 1 : 0;
      },
    });
    expect(
      await queueWeeklyScheduleReminders(
        mixed.client as never,
        SUNDAY_1610_SHANGHAI,
      ),
    ).toBe(0);
    expect(mixed.createMany).not.toHaveBeenCalled();

    // 4. Conversely, an attendance row ONLY for the already-excused tutee-1
    //    must NOT suppress the unexcused tutee-2 or the tutor.
    const excusedOnlyAttendance = createStubDb({
      users: [tutorUser, tutee1User, tutee2User],
      cohorts: [{ id: "cohort-mixed" }],
      tuteeExcuses: [
        { cohortId: "cohort-mixed", tuteeId: "tutee-1", status: "EXCUSED" },
      ],
      sessionCount: (args) => {
        const serialized = JSON.stringify(args.where);
        return serialized.includes("tutee-1") ? 1 : 0;
      },
      createdCount: 2,
    });
    await queueWeeklyScheduleReminders(
      excusedOnlyAttendance.client as never,
      SUNDAY_1610_SHANGHAI,
    );
    const remainingRows = excusedOnlyAttendance.createMany.mock.calls[0]![0].data;
    expect(remainingRows.map((row) => row.userId)).toEqual([
      "user-tutor-exc",
      "user-t2",
    ]);
    expect(remainingRows[0]!.context.items[0]!.partnerLabel).toBe("Jamie Wu");
  });

  it("matches effective excuses across SessionParticipantExecution transfers and keeps non-effective statuses reminding (#1347)", async () => {
    const tutorUser = {
      id: "user-tutor-tx",
      email: "tutor-tx@example.test",
      emailLocale: "en",
      emailSecondaryRecipients: false,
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
      notificationPreferences: [],
      emails: [
        {
          email: "tutor-tx@example.test",
          verifiedAt: new Date("2026-01-01T00:00:00Z"),
        },
      ],
    };
    const makeTutee = (id: string, studentId: string) => ({
      id,
      email: `${studentId}@example.test`,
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
      studentId,
      schoolDeparture: null,
      tutor: null,
      student: { id: studentId, status: "ACTIVE" },
      notificationPreferences: [],
      emails: [
        {
          email: `${studentId}@example.test`,
          verifiedAt: new Date("2026-01-01T00:00:00Z"),
        },
      ],
    });

    // Participant 1 was execution-transferred from tutee-orig-1 -> tutee-exec-1.
    // Excuse is recorded under tutee-orig-1 (standard excuseTuteeSession write).
    mocks.readCurrentSessionReminderCohort.mockResolvedValue({
      id: "cohort-exec",
      planId: "plan-exec",
      date: "2026-12-21",
      startMin: 930,
      endMin: 975,
      startsAt: new Date("2026-12-21T07:30:00.000Z"),
      endsAt: new Date("2026-12-21T08:15:00.000Z"),
      roomId: null,
      online: true,
      rescheduled: false,
      evidence: {
        tutorId: "tutor-1",
        tuteeIds: ["tutee-orig-1", "tutee-2", "tutee-3", "tutee-4"],
      },
      plan: {
        kind: "REGULAR",
        tutorId: "tutor-1",
        termId: "term-1",
        timeZone: "Asia/Shanghai",
        tutor: { englishName: "Taylor Lin" },
        assignments: [
          {
            pairingId: "p-1",
            subject: "Chemistry",
            tuteeIds: ["tutee-exec-1", "tutee-2", "tutee-3", "tutee-4"],
          },
        ],
        continuationMembers: [],
        participants: [
          {
            id: "part-1",
            cohortId: "cohort-exec",
            tuteeId: "tutee-exec-1",
            status: "SCHEDULED",
            calendarSuppressed: false,
            tutoringPauseSuppressed: false,
            tutee: { status: "ACTIVE", englishName: "Transferred Excused" },
          },
          {
            id: "part-2",
            cohortId: "cohort-exec",
            tuteeId: "tutee-2",
            status: "SCHEDULED",
            calendarSuppressed: false,
            tutoringPauseSuppressed: false,
            tutee: { status: "ACTIVE", englishName: "Cancelled Excuse" },
          },
          {
            id: "part-3",
            cohortId: "cohort-exec",
            tuteeId: "tutee-3",
            status: "SCHEDULED",
            calendarSuppressed: false,
            tutoringPauseSuppressed: false,
            tutee: { status: "ACTIVE", englishName: "Rejected Excuse" },
          },
          {
            id: "part-4",
            cohortId: "cohort-exec",
            tuteeId: "tutee-4",
            status: "SCHEDULED",
            calendarSuppressed: false,
            tutoringPauseSuppressed: false,
            tutee: { status: "ACTIVE", englishName: "Pending Tutor Excuse" },
          },
        ],
      },
    });

    const stub = createStubDb({
      users: [
        tutorUser,
        makeTutee("u-exec-1", "tutee-exec-1"),
        makeTutee("u-2", "tutee-2"),
        makeTutee("u-3", "tutee-3"),
        makeTutee("u-4", "tutee-4"),
      ],
      cohorts: [{ id: "cohort-exec" }],
      tuteeExcuses: [
        { cohortId: "cohort-exec", tuteeId: "tutee-orig-1", status: "EXCUSED" },
        { cohortId: "cohort-exec", tuteeId: "tutee-2", status: "CANCELLED" },
        { cohortId: "cohort-exec", tuteeId: "tutee-3", status: "REJECTED" },
        {
          cohortId: "cohort-exec",
          tuteeId: "tutee-4",
          status: "PENDING_TUTOR",
        },
      ],
      createdCount: 4,
    });

    await queueWeeklyScheduleReminders(
      stub.client as never,
      SUNDAY_1610_SHANGHAI,
    );
    const rows = stub.createMany.mock.calls[0]![0].data;
    // Transferred excused tutee is excluded; CANCELLED / REJECTED / PENDING_TUTOR all remain!
    expect(rows.map((row) => row.userId)).toEqual([
      "user-tutor-tx",
      "u-2",
      "u-3",
      "u-4",
    ]);
    expect(rows[0]!.context.items[0]!.partnerLabel).toBe(
      "Cancelled Excuse, Rejected Excuse, Pending Tutor Excuse",
    );
    expect(rows[0]!.context.items[0]!.partnerLabel).not.toContain(
      "Transferred Excused",
    );
  });

  it("resolves SessionParticipantExecution and SessionPlanParticipant fallbacks when evidence.tuteeIds is unaligned or no SessionPlanExecution exists (#1347)", async () => {
    const tutorUser = {
      id: "user-tutor-fallback",
      email: "tutor-fb@example.test",
      emailLocale: "en",
      emailSecondaryRecipients: false,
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
      notificationPreferences: [],
      emails: [
        {
          email: "tutor-fb@example.test",
          verifiedAt: new Date("2026-01-01T00:00:00Z"),
        },
      ],
    };
    const makeTutee = (id: string, studentId: string) => ({
      id,
      email: `${studentId}@example.test`,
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
      studentId,
      schoolDeparture: null,
      tutor: null,
      student: { id: studentId, status: "ACTIVE" },
      notificationPreferences: [],
      emails: [
        {
          email: `${studentId}@example.test`,
          verifiedAt: new Date("2026-01-01T00:00:00Z"),
        },
      ],
    });

    // 1. SessionParticipantExecution exists WITHOUT SessionPlanExecution:
    //    participant still has original tuteeId="tutee-orig-a", while
    //    SessionParticipantExecution maps part-a -> "tutee-exec-a" and the
    //    effective excuse is stored under "tutee-exec-a".
    mocks.readCurrentSessionReminderCohort.mockResolvedValue({
      id: "cohort-no-plan-exec",
      planId: "plan-no-plan-exec",
      date: "2026-12-21",
      startMin: 930,
      endMin: 975,
      startsAt: new Date("2026-12-21T07:30:00.000Z"),
      endsAt: new Date("2026-12-21T08:15:00.000Z"),
      roomId: null,
      online: true,
      rescheduled: false,
      evidence: {
        tutorId: "tutor-1",
        tuteeIds: ["tutee-orig-a", "tutee-b"],
      },
      plan: {
        kind: "REGULAR",
        tutorId: "tutor-1",
        termId: "term-1",
        timeZone: "Asia/Shanghai",
        tutor: { englishName: "Taylor Lin" },
        assignments: [
          {
            pairingId: "p-1",
            subject: "Chemistry",
            tuteeIds: ["tutee-orig-a", "tutee-b"],
          },
        ],
        continuationMembers: [],
        participants: [
          {
            id: "part-a",
            cohortId: "cohort-no-plan-exec",
            tuteeId: "tutee-orig-a",
            status: "SCHEDULED",
            calendarSuppressed: false,
            tutoringPauseSuppressed: false,
            tutee: { status: "ACTIVE", englishName: "Mapped Excused" },
          },
          {
            id: "part-b",
            cohortId: "cohort-no-plan-exec",
            tuteeId: "tutee-b",
            status: "SCHEDULED",
            calendarSuppressed: false,
            tutoringPauseSuppressed: false,
            tutee: { status: "ACTIVE", englishName: "Remaining Peer" },
          },
        ],
      },
    });

    const noPlanExec = createStubDb({
      users: [
        tutorUser,
        makeTutee("u-orig-a", "tutee-orig-a"),
        makeTutee("u-b", "tutee-b"),
      ],
      cohorts: [{ id: "cohort-no-plan-exec" }],
      participantExecutions: [
        { participantId: "part-a", tuteeId: "tutee-exec-a" },
      ],
      tuteeExcuses: [
        {
          cohortId: "cohort-no-plan-exec",
          tuteeId: "tutee-exec-a",
          status: "APPROVED",
        },
      ],
      createdCount: 2,
    });

    await queueWeeklyScheduleReminders(
      noPlanExec.client as never,
      SUNDAY_1610_SHANGHAI,
    );
    const noPlanExecRows = noPlanExec.createMany.mock.calls[0]![0].data;
    expect(noPlanExecRows.map((row) => row.userId)).toEqual([
      "user-tutor-fallback",
      "u-b",
    ]);
    expect(noPlanExecRows[0]!.context.items[0]!.partnerLabel).toBe(
      "Remaining Peer",
    );

    // 2. Unaligned cohort.evidence.tuteeIds (length differs from plan.participants):
    //    resolves original tuteeId via SessionPlanParticipant so excuse recorded
    //    under "tutee-orig-u" still excludes transferred participant "tutee-exec-u"
    //    and attendance query scopes to remaining participant "tutee-b".
    mocks.readCurrentSessionReminderCohort.mockResolvedValue({
      id: "cohort-unaligned",
      planId: "plan-unaligned",
      date: "2026-12-21",
      startMin: 930,
      endMin: 975,
      startsAt: new Date("2026-12-21T07:30:00.000Z"),
      endsAt: new Date("2026-12-21T08:15:00.000Z"),
      roomId: null,
      online: true,
      rescheduled: false,
      evidence: {
        tutorId: "tutor-1",
        tuteeIds: ["tutee-orig-u"], // deliberately unaligned length (1 vs 2)
      },
      plan: {
        kind: "REGULAR",
        tutorId: "tutor-1",
        termId: "term-1",
        timeZone: "Asia/Shanghai",
        tutor: { englishName: "Taylor Lin" },
        assignments: [
          {
            pairingId: "p-1",
            subject: "Chemistry",
            tuteeIds: ["tutee-exec-u", "tutee-b"],
          },
        ],
        continuationMembers: [],
        participants: [
          {
            id: "part-u",
            cohortId: "cohort-unaligned",
            tuteeId: "tutee-exec-u",
            status: "SCHEDULED",
            calendarSuppressed: false,
            tutoringPauseSuppressed: false,
            tutee: { status: "ACTIVE", englishName: "Unaligned Excused" },
          },
          {
            id: "part-b2",
            cohortId: "cohort-unaligned",
            tuteeId: "tutee-b",
            status: "SCHEDULED",
            calendarSuppressed: false,
            tutoringPauseSuppressed: false,
            tutee: { status: "ACTIVE", englishName: "Remaining Peer" },
          },
        ],
      },
    });

    const seenAttendanceWheres: string[] = [];
    const unaligned = createStubDb({
      users: [
        tutorUser,
        makeTutee("u-exec-u", "tutee-exec-u"),
        makeTutee("u-b", "tutee-b"),
      ],
      cohorts: [{ id: "cohort-unaligned" }],
      planParticipants: [
        { id: "part-u", tuteeId: "tutee-orig-u" },
        { id: "part-b2", tuteeId: "tutee-b" },
      ],
      tuteeExcuses: [
        {
          cohortId: "cohort-unaligned",
          tuteeId: "tutee-orig-u",
          status: "EXCUSED",
        },
      ],
      sessionCount: (args) => {
        seenAttendanceWheres.push(JSON.stringify(args.where));
        return 0;
      },
      createdCount: 2,
    });

    await queueWeeklyScheduleReminders(
      unaligned.client as never,
      SUNDAY_1610_SHANGHAI,
    );
    const unalignedRows = unaligned.createMany.mock.calls[0]![0].data;
    expect(unalignedRows.map((row) => row.userId)).toEqual([
      "user-tutor-fallback",
      "u-b",
    ]);
    expect(unalignedRows[0]!.context.items[0]!.partnerLabel).toBe(
      "Remaining Peer",
    );
    expect(seenAttendanceWheres.length).toBeGreaterThan(0);
    for (const whereJson of seenAttendanceWheres) {
      expect(whereJson).toContain("tutee-b");
      expect(whereJson).not.toContain("tutee-orig-u");
      expect(whereJson).not.toContain("tutee-exec-u");
    }

    // 3. Unaligned evidence where the excuse is recorded under the transferred
    //    ID ("tutee-exec-u") while evidence.tuteeIds still contains "tutee-orig-u":
    //    neither "tutee-exec-u" nor "tutee-orig-u" may leak into attendance query.
    const seenReverseWheres: string[] = [];
    const unalignedReverse = createStubDb({
      users: [
        tutorUser,
        makeTutee("u-exec-u", "tutee-exec-u"),
        makeTutee("u-b", "tutee-b"),
      ],
      cohorts: [{ id: "cohort-unaligned" }],
      planParticipants: [
        { id: "part-u", tuteeId: "tutee-orig-u" },
        { id: "part-b2", tuteeId: "tutee-b" },
      ],
      tuteeExcuses: [
        {
          cohortId: "cohort-unaligned",
          tuteeId: "tutee-exec-u",
          status: "APPROVED",
        },
      ],
      sessionCount: (args) => {
        seenReverseWheres.push(JSON.stringify(args.where));
        return 0;
      },
      createdCount: 2,
    });

    await queueWeeklyScheduleReminders(
      unalignedReverse.client as never,
      SUNDAY_1610_SHANGHAI,
    );
    const reverseRows = unalignedReverse.createMany.mock.calls[0]![0].data;
    expect(reverseRows.map((row) => row.userId)).toEqual([
      "user-tutor-fallback",
      "u-b",
    ]);
    expect(seenReverseWheres.length).toBeGreaterThan(0);
    for (const whereJson of seenReverseWheres) {
      expect(whereJson).toContain("tutee-b");
      expect(whereJson).not.toContain("tutee-orig-u");
      expect(whereJson).not.toContain("tutee-exec-u");
    }
  });

  // --- #1348: ScheduledProgramRefresh suppression for unpublished pairings ---

  it("suppresses unpublished recurring pairings exceeding a SCHEDULED refresh executeAt while preserving earlier occurrences (#1348)", async () => {
    const tutorUser = {
      id: "user-refresh",
      email: "refresh@example.test",
      emailLocale: "en",
      emailSecondaryRecipients: false,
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
      notificationPreferences: [],
      emails: [
        {
          email: "refresh@example.test",
          verifiedAt: new Date("2026-01-01T00:00:00Z"),
        },
      ],
    };

    const makePairing = (
      id: string,
      termId: string,
      subject: string,
      dayOfWeek: number,
      startMin: number,
      endMin: number,
    ) => ({
      id,
      groupId: null,
      tutorId: "tutor-1",
      termId,
      subject,
      dayOfWeek,
      startMin,
      endMin,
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
    });

    // Scheduled refresh executes Wednesday 2026-12-23 at 12:00 Asia/Shanghai = 2026-12-23T04:00:00Z.
    const executeAt = new Date("2026-12-23T04:00:00.000Z");
    const stub = createStubDb({
      users: [tutorUser],
      refreshSchedules: [
        {
          sourceTermId: "term-1",
          state: "SCHEDULED",
          executeAt,
          version: 1,
          updatedAt: new Date("2026-12-19T00:00:00.000Z"),
        },
        {
          sourceTermId: "term-cancelled",
          state: "CANCELLED",
          executeAt: new Date("2026-12-21T00:00:00.000Z"),
          version: 2,
          updatedAt: new Date("2026-12-19T00:00:00.000Z"),
        },
      ],
      pairings: [
        // Mon 15:00-15:45 (ends before executeAt) -> INCLUDED
        makePairing("p-mon", "term-1", "Before Refresh", 1, 900, 945),
        // Wed 11:15-12:00 (endsAt === executeAt, NOT > executeAt) -> INCLUDED
        makePairing("p-wed-exact", "term-1", "Ends At ExecuteAt", 3, 675, 720),
        // Wed 11:30-12:15 (straddles executeAt: endsAt > executeAt) -> SUPPRESSED
        makePairing("p-wed-straddle", "term-1", "Straddles Refresh", 3, 690, 735),
        // Thu 15:00-15:45 (after executeAt) -> SUPPRESSED
        makePairing("p-thu", "term-1", "After Refresh", 4, 900, 945),
        // Thu on term with CANCELLED refresh -> INCLUDED
        makePairing(
          "p-thu-cancelled",
          "term-cancelled",
          "Cancelled Refresh Term",
          4,
          960,
          1005,
        ),
      ],
    });

    await queueWeeklyScheduleReminders(
      stub.client as never,
      SUNDAY_1610_SHANGHAI,
    );
    const items = stub.createMany.mock.calls[0]![0].data[0]!.context.items;
    expect(items.map((item) => item.title)).toEqual([
      "Before Refresh",
      "Ends At ExecuteAt",
      "Cancelled Refresh Term",
    ]);
  });

  // --- #1350: countPendingReschedules cohort gating, expiry, refresh, active roles ---

  it("excludes invalid/expired/refresh-suppressed requests and suggestions from pendingRescheduleCount (#1350)", async () => {
    const tutorUser = {
      id: "user-tutor-1",
      email: "tutor@example.test",
      emailLocale: "en",
      emailSecondaryRecipients: false,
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
      notificationPreferences: [],
      emails: [
        {
          email: "tutor@example.test",
          verifiedAt: new Date("2026-01-01T00:00:00Z"),
        },
      ],
    };

    const futureStart = new Date("2026-12-22T07:30:00.000Z");
    const futureEnd = new Date("2026-12-22T08:15:00.000Z");
    const postRefreshStart = new Date("2026-12-24T07:30:00.000Z");
    const postRefreshEnd = new Date("2026-12-24T08:15:00.000Z");

    const stub = createStubDb({
      users: [tutorUser],
      // Provide one meeting so the digest is non-empty and countPendingReschedules runs.
      meetings: [
        {
          id: "meeting-1",
          title: "Weekly Tutor Sync",
          date: new Date("2026-12-24T04:15:00.000Z"),
        },
      ],
      refreshSchedules: [
        {
          sourceTermId: "term-1",
          state: "SCHEDULED",
          executeAt: new Date("2026-12-23T04:00:00.000Z"),
          version: 1,
          updatedAt: new Date("2026-12-19T00:00:00.000Z"),
        },
      ],
      cohorts: [
        {
          id: "c-live",
          date: "2026-12-22",
          startsAt: futureStart,
          endsAt: futureEnd,
          status: "SCHEDULED",
          version: 2,
          sourceInvalidated: false,
          refreshSuppressed: false,
          plan: { termId: "term-1" },
        },
        {
          id: "c-cancelled",
          date: "2026-12-22",
          startsAt: futureStart,
          endsAt: futureEnd,
          status: "CANCELLED",
          version: 2,
          sourceInvalidated: false,
          refreshSuppressed: false,
          plan: { termId: "term-1" },
        },
        {
          id: "c-invalidated",
          date: "2026-12-22",
          startsAt: futureStart,
          endsAt: futureEnd,
          status: "SCHEDULED",
          version: 2,
          sourceInvalidated: true,
          refreshSuppressed: false,
          plan: { termId: "term-1" },
        },
        {
          id: "c-refresh-flag",
          date: "2026-12-22",
          startsAt: futureStart,
          endsAt: futureEnd,
          status: "SCHEDULED",
          version: 2,
          sourceInvalidated: false,
          refreshSuppressed: true,
          plan: { termId: "term-1" },
        },
        {
          id: "c-refresh-schedule",
          date: "2026-12-24",
          startsAt: postRefreshStart,
          endsAt: postRefreshEnd,
          status: "SCHEDULED",
          version: 2,
          sourceInvalidated: false,
          refreshSuppressed: false,
          plan: { termId: "term-1" },
        },
        {
          id: "c-past",
          date: "2026-12-20",
          startsAt: SUNDAY_1610_SHANGHAI, // <= now
          endsAt: new Date(SUNDAY_1610_SHANGHAI.getTime() + 45 * 60_000),
          status: "SCHEDULED",
          version: 2,
          sourceInvalidated: false,
          refreshSuppressed: false,
          plan: { termId: "term-1" },
        },
      ],
      pendingRequests: [
        // 1. Valid live PENDING with future cutoff and null deadline -> COUNTED (1)
        {
          id: "req-valid",
          status: "PENDING",
          cohortId: "c-live",
          currentOfferId: "o-valid",
          plan: {
            id: "plan-1",
            tutorId: "tutor-1",
            originalDate: "2026-12-22",
            termId: "term-1",
            participants: [],
          },
          offers: [
            {
              id: "o-valid",
              date: "2026-12-22",
              startsAt: futureStart,
              endsAt: futureEnd,
              cutoffAt: futureStart,
              responses: [
                {
                  id: "r-valid",
                  actorKey: "tutor:tutor-1",
                  actorUserId: "user-tutor-1",
                  deadline: null,
                },
              ],
            },
          ],
        },
        // 2. Missing cohort -> NOT counted
        {
          id: "req-missing-cohort",
          status: "PENDING",
          cohortId: "c-missing",
          currentOfferId: "o-missing",
          plan: {
            id: "plan-1",
            tutorId: "tutor-1",
            originalDate: "2026-12-22",
            termId: "term-1",
            participants: [],
          },
          offers: [
            {
              id: "o-missing",
              date: "2026-12-22",
              startsAt: futureStart,
              endsAt: futureEnd,
              cutoffAt: futureStart,
              responses: [
                {
                  id: "r-missing",
                  actorKey: "tutor:tutor-1",
                  actorUserId: "user-tutor-1",
                  deadline: null,
                },
              ],
            },
          ],
        },
        // 3. Cancelled cohort -> NOT counted
        {
          id: "req-cancelled",
          status: "PENDING",
          cohortId: "c-cancelled",
          currentOfferId: "o-canc",
          plan: {
            id: "plan-1",
            tutorId: "tutor-1",
            originalDate: "2026-12-22",
            termId: "term-1",
            participants: [],
          },
          offers: [
            {
              id: "o-canc",
              date: "2026-12-22",
              startsAt: futureStart,
              endsAt: futureEnd,
              cutoffAt: futureStart,
              responses: [
                {
                  id: "r-canc",
                  actorKey: "tutor:tutor-1",
                  actorUserId: "user-tutor-1",
                  deadline: null,
                },
              ],
            },
          ],
        },
        // 4. sourceInvalidated SPLIT_REQUESTED -> NOT counted
        {
          id: "req-split-invalidated",
          status: "SPLIT_REQUESTED",
          cohortId: "c-invalidated",
          currentOfferId: null,
          plan: {
            id: "plan-1",
            tutorId: "tutor-1",
            originalDate: "2026-12-22",
            termId: "term-1",
            participants: [],
          },
          offers: [],
        },
        // 5. refreshSuppressed flag on cohort -> NOT counted
        {
          id: "req-split-refresh-flag",
          status: "SPLIT_REQUESTED",
          cohortId: "c-refresh-flag",
          currentOfferId: null,
          plan: {
            id: "plan-1",
            tutorId: "tutor-1",
            originalDate: "2026-12-22",
            termId: "term-1",
            participants: [],
          },
          offers: [],
        },
        // 6. Cohort suppressed by ScheduledProgramRefresh -> NOT counted
        {
          id: "req-split-refresh-sched",
          status: "SPLIT_REQUESTED",
          cohortId: "c-refresh-schedule",
          currentOfferId: null,
          plan: {
            id: "plan-1",
            tutorId: "tutor-1",
            originalDate: "2026-12-24",
            termId: "term-1",
            participants: [],
          },
          offers: [],
        },
        // 7. Cohort already started (startsAt <= now) SPLIT_REQUESTED -> NOT counted
        {
          id: "req-split-past",
          status: "SPLIT_REQUESTED",
          cohortId: "c-past",
          currentOfferId: null,
          plan: {
            id: "plan-1",
            tutorId: "tutor-1",
            originalDate: "2026-12-22",
            termId: "term-1",
            participants: [],
          },
          offers: [],
        },
        // 8. Expired offer cutoffAt === now -> NOT counted
        {
          id: "req-cutoff-eq-now",
          status: "PENDING",
          cohortId: "c-live",
          currentOfferId: "o-cutoff-now",
          plan: {
            id: "plan-1",
            tutorId: "tutor-1",
            originalDate: "2026-12-22",
            termId: "term-1",
            participants: [],
          },
          offers: [
            {
              id: "o-cutoff-now",
              date: "2026-12-22",
              startsAt: futureStart,
              endsAt: futureEnd,
              cutoffAt: SUNDAY_1610_SHANGHAI,
              responses: [
                {
                  id: "r-cutoff-now",
                  actorKey: "tutor:tutor-1",
                  actorUserId: "user-tutor-1",
                  deadline: null,
                },
              ],
            },
          ],
        },
        // 9. Expired response deadline === now -> NOT counted
        {
          id: "req-deadline-eq-now",
          status: "PENDING",
          cohortId: "c-live",
          currentOfferId: "o-deadline-now",
          plan: {
            id: "plan-1",
            tutorId: "tutor-1",
            originalDate: "2026-12-22",
            termId: "term-1",
            participants: [],
          },
          offers: [
            {
              id: "o-deadline-now",
              date: "2026-12-22",
              startsAt: futureStart,
              endsAt: futureEnd,
              cutoffAt: futureStart,
              responses: [
                {
                  id: "r-deadline-now",
                  actorKey: "tutor:tutor-1",
                  actorUserId: "user-tutor-1",
                  deadline: SUNDAY_1610_SHANGHAI,
                },
              ],
            },
          ],
        },
        // 10. Offer itself exceeds ScheduledProgramRefresh -> NOT counted
        {
          id: "req-offer-post-refresh",
          status: "PENDING",
          cohortId: "c-live",
          currentOfferId: "o-post-refresh",
          plan: {
            id: "plan-1",
            tutorId: "tutor-1",
            originalDate: "2026-12-22",
            termId: "term-1",
            participants: [],
          },
          offers: [
            {
              id: "o-post-refresh",
              date: "2026-12-24",
              startsAt: postRefreshStart,
              endsAt: postRefreshEnd,
              cutoffAt: futureStart,
              responses: [
                {
                  id: "r-post-refresh",
                  actorKey: "tutor:tutor-1",
                  actorUserId: "user-tutor-1",
                  deadline: null,
                },
              ],
            },
          ],
        },
      ],
      pendingSuggestions: [
        // Live cohort -> COUNTED (2)
        {
          id: "sug-live",
          planId: "plan-1",
          cohortId: "c-live",
          sourceVersion: 2,
          date: "2026-12-22",
          plan: {
            tutorId: "tutor-1",
            originalDate: "2026-12-22",
            termId: "term-1",
          },
        },
        // Cohort suppressed by ScheduledProgramRefresh -> NOT counted
        {
          id: "sug-refresh",
          planId: "plan-1",
          cohortId: "c-refresh-schedule",
          sourceVersion: 2,
          date: "2026-12-24",
          plan: {
            tutorId: "tutor-1",
            originalDate: "2026-12-24",
            termId: "term-1",
          },
        },
      ],
    });

    await queueWeeklyScheduleReminders(
      stub.client as never,
      SUNDAY_1610_SHANGHAI,
    );
    const ctx = stub.createMany.mock.calls[0]![0].data[0]!.context;
    expect(ctx.pendingRescheduleCount).toBe(2);
  });

  it("filters PENDING reschedule responses by active role actorKey across revoked dual-role accounts and execution transfers (#1350)", async () => {
    const futureStart = new Date("2026-12-22T07:30:00.000Z");
    const futureEnd = new Date("2026-12-22T08:15:00.000Z");

    const liveCohort = {
      id: "c-live",
      date: "2026-12-22",
      startsAt: futureStart,
      endsAt: futureEnd,
      status: "SCHEDULED",
      version: 1,
      sourceInvalidated: false,
      refreshSuppressed: false,
      plan: { termId: "term-1" },
    };

    // Case A: Dual-role user whose tutor role is REVOKED, tutee role is ACTIVE.
    // - tutor:tutor-revoked -> NOT counted
    // - tutee:tutee-active -> COUNTED (1)
    // - post-transfer participant execution tutee:tutee-orig -> mapped to tutee-active -> COUNTED (2)
    // - SessionResponseExecution transferring TUTOR role to this user -> NOT counted (tutor revoked)
    // - SessionResponseExecution transferring TUTEE role (tutee-active) to this user -> COUNTED (3)
    const revokedTutorActiveTutee = {
      id: "user-dual",
      email: "dual@example.test",
      emailLocale: "en",
      emailSecondaryRecipients: false,
      emailEventReminders: true,
      role: "STUDENT",
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      tutorId: "tutor-revoked",
      tutorAccessRevoked: true,
      tuteeMember: true,
      studentId: "tutee-active",
      schoolDeparture: null,
      tutor: { id: "tutor-revoked", status: "ACTIVE" },
      student: { id: "tutee-active", status: "ACTIVE" },
      notificationPreferences: [],
      emails: [
        {
          email: "dual@example.test",
          verifiedAt: new Date("2026-01-01T00:00:00Z"),
        },
      ],
    };

    const stubA = createStubDb({
      users: [revokedTutorActiveTutee],
      policyAcceptances: [
        {
          id: "pa-dual-1350",
          userId: "user-dual",
          slug: "tutee-policy",
          acceptedAt: SUNDAY_1610_SHANGHAI,
        },
      ],
      cohorts: [liveCohort],
      pairings: [
        {
          id: "p-active",
          groupId: null,
          tutorId: "tutor-other",
          termId: "term-1",
          subject: "Biology",
          dayOfWeek: 2,
          startMin: 930,
          endMin: 975,
          scheduleConfirmed: true,
          scheduleEffectiveFrom: null,
          term: { active: true, startDate: null, endDate: null },
          tutor: { status: "ACTIVE", englishName: "Other Tutor" },
          room: null,
          tutees: [
            {
              tuteeId: "tutee-active",
              tutee: {
                id: "tutee-active",
                englishName: "Dual Student",
                status: "ACTIVE",
              },
            },
          ],
        },
      ],
      participantExecutions: [
        { participantId: "part-tx", tuteeId: "tutee-active" },
      ],
      responseExecutions: [
        {
          responseId: "res-exec-tutor",
          userId: "user-dual",
          profileKind: "TUTOR",
          profileId: "tutor-revoked",
        },
        {
          responseId: "res-exec-tutee",
          userId: "user-dual",
          profileKind: "TUTEE",
          profileId: "tutee-active",
        },
      ],
      pendingRequests: [
        {
          id: "req-revoked-tutor",
          status: "PENDING",
          cohortId: "c-live",
          currentOfferId: "o-1",
          plan: {
            id: "plan-1",
            tutorId: "tutor-revoked",
            originalDate: "2026-12-22",
            termId: "term-1",
            participants: [],
          },
          offers: [
            {
              id: "o-1",
              date: "2026-12-22",
              startsAt: futureStart,
              endsAt: futureEnd,
              cutoffAt: futureStart,
              responses: [
                {
                  id: "r-revoked-tutor",
                  actorKey: "tutor:tutor-revoked",
                  actorUserId: "user-dual",
                  deadline: null,
                },
              ],
            },
          ],
        },
        {
          id: "req-active-tutee",
          status: "PENDING",
          cohortId: "c-live",
          currentOfferId: "o-2",
          plan: {
            id: "plan-2",
            tutorId: "tutor-other",
            originalDate: "2026-12-22",
            termId: "term-1",
            participants: [{ id: "part-direct", tuteeId: "tutee-active" }],
          },
          offers: [
            {
              id: "o-2",
              date: "2026-12-22",
              startsAt: futureStart,
              endsAt: futureEnd,
              cutoffAt: futureStart,
              responses: [
                {
                  id: "r-active-tutee",
                  actorKey: "tutee:tutee-active",
                  actorUserId: "user-dual",
                  deadline: null,
                },
              ],
            },
          ],
        },
        {
          id: "req-part-exec-tutee",
          status: "PENDING",
          cohortId: "c-live",
          currentOfferId: "o-3",
          plan: {
            id: "plan-3",
            tutorId: "tutor-other",
            originalDate: "2026-12-22",
            termId: "term-1",
            participants: [{ id: "part-tx", tuteeId: "tutee-orig" }],
          },
          offers: [
            {
              id: "o-3",
              date: "2026-12-22",
              startsAt: futureStart,
              endsAt: futureEnd,
              cutoffAt: futureStart,
              responses: [
                {
                  id: "r-part-exec",
                  actorKey: "tutee:tutee-orig",
                  actorUserId: "user-dual",
                  deadline: null,
                },
              ],
            },
          ],
        },
        {
          id: "req-res-exec-tutor",
          status: "PENDING",
          cohortId: "c-live",
          currentOfferId: "o-4",
          plan: {
            id: "plan-4",
            tutorId: "tutor-old",
            originalDate: "2026-12-22",
            termId: "term-1",
            participants: [],
          },
          offers: [
            {
              id: "o-4",
              date: "2026-12-22",
              startsAt: futureStart,
              endsAt: futureEnd,
              cutoffAt: futureStart,
              responses: [
                {
                  id: "res-exec-tutor",
                  actorKey: "tutor:tutor-old",
                  actorUserId: "user-old",
                  deadline: null,
                },
              ],
            },
          ],
        },
        {
          id: "req-res-exec-tutee",
          status: "PENDING",
          cohortId: "c-live",
          currentOfferId: "o-5",
          plan: {
            id: "plan-5",
            tutorId: "tutor-other",
            originalDate: "2026-12-22",
            termId: "term-1",
            participants: [],
          },
          offers: [
            {
              id: "o-5",
              date: "2026-12-22",
              startsAt: futureStart,
              endsAt: futureEnd,
              cutoffAt: futureStart,
              responses: [
                {
                  id: "res-exec-tutee",
                  actorKey: "tutee:tutee-old",
                  actorUserId: "user-old",
                  deadline: null,
                },
              ],
            },
          ],
        },
      ],
    });

    await queueWeeklyScheduleReminders(
      stubA.client as never,
      SUNDAY_1610_SHANGHAI,
    );
    expect(
      stubA.createMany.mock.calls[0]![0].data[0]!.context.pendingRescheduleCount,
    ).toBe(3);

    // Case B: Active tutor whose tutee role is INACTIVE.
    // - tutee:tutee-inactive -> NOT counted
    // - post-transfer plan execution tutor:tutor-orig -> mapped to tutor-active -> COUNTED (1)
    const activeTutorInactiveTutee = {
      id: "user-tutor-only",
      email: "tutor-only@example.test",
      emailLocale: "en",
      emailSecondaryRecipients: false,
      emailEventReminders: true,
      role: "TUTOR",
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      tutorId: "tutor-active",
      tutorAccessRevoked: false,
      tuteeMember: true,
      studentId: "tutee-inactive",
      schoolDeparture: null,
      tutor: { id: "tutor-active", status: "ACTIVE" },
      student: { id: "tutee-inactive", status: "INACTIVE" },
      notificationPreferences: [],
      emails: [
        {
          email: "tutor-only@example.test",
          verifiedAt: new Date("2026-01-01T00:00:00Z"),
        },
      ],
    };

    const stubB = createStubDb({
      users: [activeTutorInactiveTutee],
      cohorts: [liveCohort],
      meetings: [
        {
          id: "m-1",
          title: "Tutor Sync",
          date: new Date("2026-12-24T04:15:00.000Z"),
        },
      ],
      planExecutions: [{ planId: "plan-tx-tutor", tutorId: "tutor-active" }],
      pendingRequests: [
        {
          id: "req-inactive-tutee",
          status: "PENDING",
          cohortId: "c-live",
          currentOfferId: "o-tutee",
          plan: {
            id: "plan-tutee",
            tutorId: "tutor-other",
            originalDate: "2026-12-22",
            termId: "term-1",
            participants: [{ id: "part-inact", tuteeId: "tutee-inactive" }],
          },
          offers: [
            {
              id: "o-tutee",
              date: "2026-12-22",
              startsAt: futureStart,
              endsAt: futureEnd,
              cutoffAt: futureStart,
              responses: [
                {
                  id: "r-inact-tutee",
                  actorKey: "tutee:tutee-inactive",
                  actorUserId: "user-tutor-only",
                  deadline: null,
                },
              ],
            },
          ],
        },
        {
          id: "req-plan-exec-tutor",
          status: "PENDING",
          cohortId: "c-live",
          currentOfferId: "o-tx-tutor",
          plan: {
            id: "plan-tx-tutor",
            tutorId: "tutor-orig",
            originalDate: "2026-12-22",
            termId: "term-1",
            participants: [],
          },
          offers: [
            {
              id: "o-tx-tutor",
              date: "2026-12-22",
              startsAt: futureStart,
              endsAt: futureEnd,
              cutoffAt: futureStart,
              responses: [
                {
                  id: "r-tx-tutor",
                  actorKey: "tutor:tutor-orig",
                  actorUserId: "user-tutor-only",
                  deadline: null,
                },
              ],
            },
          ],
        },
      ],
    });

    await queueWeeklyScheduleReminders(
      stubB.client as never,
      SUNDAY_1610_SHANGHAI,
    );
    expect(
      stubB.createMany.mock.calls[0]![0].data[0]!.context.pendingRescheduleCount,
    ).toBe(1);
  });

  // --- #1351: Term.startDate / Term.endDate calendar-date comparison ---

  it("compares Term.startDate/endDate as calendar dates in Asia/Shanghai (early morning startDate & any time on endDate) (#1351)", async () => {
    const tutorUser = {
      id: "user-term-sh",
      email: "term-sh@example.test",
      emailLocale: "en",
      emailSecondaryRecipients: false,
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
      notificationPreferences: [],
      emails: [
        {
          email: "term-sh@example.test",
          verifiedAt: new Date("2026-01-01T00:00:00Z"),
        },
      ],
    };

    // Next week is Mon 2026-12-21 .. Sun 2026-12-27.
    // Term runs Tue 2026-12-22 through Thu 2026-12-24 (stored as UTC midnight).
    const term = {
      active: true,
      startDate: new Date("2026-12-22T00:00:00.000Z"),
      endDate: new Date("2026-12-24T00:00:00.000Z"),
    };
    const makePairing = (
      id: string,
      subject: string,
      dayOfWeek: number,
      startMin: number,
      endMin: number,
    ) => ({
      id,
      groupId: null,
      tutorId: "tutor-1",
      termId: "term-1",
      subject,
      dayOfWeek,
      startMin,
      endMin,
      scheduleConfirmed: true,
      scheduleEffectiveFrom: null,
      term,
      tutor: { status: "ACTIVE", englishName: "Taylor Lin" },
      room: null,
      tutees: [
        {
          tuteeId: "tutee-1",
          tutee: { id: "tutee-1", englishName: "Alex Chen", status: "ACTIVE" },
        },
      ],
    });

    const stub = createStubDb({
      users: [tutorUser],
      pairings: [
        // Mon 2026-12-21 (before startDate) -> EXCLUDED
        makePairing("p-mon", "Before Start", 1, 900, 945),
        // Tue 2026-12-22 07:30 CST = 2026-12-21T23:30:00Z (prior UTC day!) -> INCLUDED
        makePairing("p-tue-early", "Early Morning StartDate", 2, 450, 495),
        // Thu 2026-12-24 16:00 CST = 2026-12-24T08:00:00Z (after UTC midnight!) -> INCLUDED
        makePairing("p-thu-late", "Afternoon EndDate", 4, 960, 1005),
        // Fri 2026-12-25 07:30 CST = 2026-12-24T23:30:00Z (still Dec 24 UTC, but Dec 25 local!) -> EXCLUDED
        makePairing("p-fri-early", "After EndDate Early Morning", 5, 450, 495),
      ],
    });

    await queueWeeklyScheduleReminders(
      stub.client as never,
      SUNDAY_1610_SHANGHAI,
    );
    const items = stub.createMany.mock.calls[0]![0].data[0]!.context.items;
    expect(items.map((item) => item.title)).toEqual([
      "Early Morning StartDate",
      "Afternoon EndDate",
    ]);
  });

  it("compares Term.startDate/endDate without negative-offset day-shift across America/New_York spring-forward and fall-back DST (#1351)", async () => {
    const tutorUser = {
      id: "user-term-ny",
      email: "term-ny@example.test",
      emailLocale: "en",
      emailSecondaryRecipients: false,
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
      notificationPreferences: [],
      emails: [
        {
          email: "term-ny@example.test",
          verifiedAt: new Date("2026-01-01T00:00:00Z"),
        },
      ],
    };

    const makePairing = (
      id: string,
      subject: string,
      dayOfWeek: number,
      startMin: number,
      endMin: number,
      term: { active: boolean; startDate: Date; endDate: Date },
    ) => ({
      id,
      groupId: null,
      tutorId: "tutor-1",
      termId: "term-ny",
      subject,
      dayOfWeek,
      startMin,
      endMin,
      scheduleConfirmed: true,
      scheduleEffectiveFrom: null,
      term,
      tutor: { status: "ACTIVE", englishName: "Taylor Lin" },
      room: null,
      tutees: [
        {
          tuteeId: "tutee-1",
          tutee: { id: "tutee-1", englishName: "Alex Chen", status: "ACTIVE" },
        },
      ],
    });

    // 1. Spring-forward DST: Sunday 2026-03-08 16:10 EDT (UTC-4) = 2026-03-08T20:10:00Z.
    //    Next week: Mon 2026-03-09 .. Sun 2026-03-15.
    //    Term: Tue 2026-03-10 .. Thu 2026-03-12 (UTC midnight).
    //    If wrongly converted with programDateKey(utcMidnight, "America/New_York"),
    //    startDate would shift to 2026-03-09 and endDate would shift to 2026-03-11!
    const springTerm = {
      active: true,
      startDate: new Date("2026-03-10T00:00:00.000Z"),
      endDate: new Date("2026-03-12T00:00:00.000Z"),
    };
    const springStub = createStubDb({
      settings: {
        emailNotificationsEnabled: true,
        timeZone: "America/New_York",
        notificationLocks: {},
      },
      users: [tutorUser],
      pairings: [
        makePairing("p-mon", "Before Start (Mon)", 1, 540, 585, springTerm),
        makePairing("p-tue", "On StartDate (Tue)", 2, 480, 525, springTerm),
        // Thu 21:00 EDT = Fri 2026-03-13T01:00:00Z (next UTC day!) -> INCLUDED
        makePairing("p-thu", "Evening EndDate (Thu)", 4, 1260, 1305, springTerm),
        makePairing("p-fri", "After EndDate (Fri)", 5, 540, 585, springTerm),
      ],
    });
    await queueWeeklyScheduleReminders(
      springStub.client as never,
      new Date("2026-03-08T20:10:00.000Z"),
    );
    expect(
      springStub.createMany.mock.calls[0]![0].data[0]!.context.items.map(
        (item) => item.title,
      ),
    ).toEqual(["On StartDate (Tue)", "Evening EndDate (Thu)"]);

    // 2. Fall-back DST: Sunday 2026-11-01 16:10 EST (UTC-5) = 2026-11-01T21:10:00Z.
    //    Next week: Mon 2026-11-02 .. Sun 2026-11-08.
    //    Term: Tue 2026-11-03 .. Thu 2026-11-05 (UTC midnight).
    const fallTerm = {
      active: true,
      startDate: new Date("2026-11-03T00:00:00.000Z"),
      endDate: new Date("2026-11-05T00:00:00.000Z"),
    };
    const fallStub = createStubDb({
      settings: {
        emailNotificationsEnabled: true,
        timeZone: "America/New_York",
        notificationLocks: {},
      },
      users: [tutorUser],
      pairings: [
        makePairing("p-mon", "Before Start EST", 1, 540, 585, fallTerm),
        makePairing("p-tue", "On StartDate EST", 2, 480, 525, fallTerm),
        // Thu 20:00 EST = Fri 2026-11-06T01:00:00Z (next UTC day!) -> INCLUDED
        makePairing("p-thu", "Evening EndDate EST", 4, 1200, 1245, fallTerm),
        makePairing("p-fri", "After EndDate EST", 5, 540, 585, fallTerm),
      ],
    });
    await queueWeeklyScheduleReminders(
      fallStub.client as never,
      new Date("2026-11-01T21:10:00.000Z"),
    );
    expect(
      fallStub.createMany.mock.calls[0]![0].data[0]!.context.items.map(
        (item) => item.title,
      ),
    ).toEqual(["On StartDate EST", "Evening EndDate EST"]);
  });

  // --- #1419: Dual-role tutee-policy consent gate ---

  it("blocks tutee weekly schedule items for unconsented dual-role active tutors while preserving their tutor digest (#1419)", async () => {
    const dualActiveTutor = {
      id: "user-dual-active",
      email: "dual-active@example.test",
      emailLocale: "en",
      emailSecondaryRecipients: false,
      emailEventReminders: true,
      role: "TUTOR",
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      tutorId: "tutor-1",
      tutorAccessRevoked: false,
      tuteeMember: true,
      studentId: "tutee-1",
      schoolDeparture: null,
      tutor: { id: "tutor-1", status: "ACTIVE" },
      student: { id: "tutee-1", status: "ACTIVE" },
      notificationPreferences: [],
      emails: [
        {
          email: "dual-active@example.test",
          verifiedAt: new Date("2026-01-01T00:00:00Z"),
        },
      ],
    };

    const tutorPairing = {
      id: "p-as-tutor",
      groupId: null,
      tutorId: "tutor-1",
      termId: "term-1",
      subject: "Physics",
      dayOfWeek: 1,
      startMin: 900,
      endMin: 945,
      scheduleConfirmed: true,
      scheduleEffectiveFrom: null,
      term: { active: true, startDate: null, endDate: null },
      tutor: { status: "ACTIVE", englishName: "Dual Tutor" },
      room: null,
      tutees: [
        {
          tuteeId: "tutee-other",
          tutee: { id: "tutee-other", englishName: "Other Student", status: "ACTIVE" },
        },
      ],
    };
    const tuteePairing = {
      id: "p-as-tutee",
      groupId: null,
      tutorId: "tutor-other",
      termId: "term-1",
      subject: "Biology",
      dayOfWeek: 2,
      startMin: 960,
      endMin: 1005,
      scheduleConfirmed: true,
      scheduleEffectiveFrom: null,
      term: { active: true, startDate: null, endDate: null },
      tutor: { status: "ACTIVE", englishName: "Other Tutor" },
      room: null,
      tutees: [
        {
          tuteeId: "tutee-1",
          tutee: { id: "tutee-1", englishName: "Dual Student", status: "ACTIVE" },
        },
      ],
    };

    // 1. Active dual-role WITHOUT tutee-policy (only tutor-policy accepted):
    //    receives ONLY tutor-role items, roleScope "tutor", destination /schedule#sessions.
    const unconsentedBoth = createStubDb({
      users: [dualActiveTutor],
      pairings: [tutorPairing, tuteePairing],
      policyAcceptances: [
        {
          id: "pa-tutor-only",
          userId: "user-dual-active",
          slug: "tutor-policy",
          acceptedAt: SUNDAY_1610_SHANGHAI,
        },
      ],
    });
    expect(
      await queueWeeklyScheduleReminders(
        unconsentedBoth.client as never,
        SUNDAY_1610_SHANGHAI,
      ),
    ).toBe(1);
    const unconsentedRow = unconsentedBoth.createMany.mock.calls[0]![0].data[0]!;
    expect(unconsentedRow.context.roleScope).toBe("tutor");
    expect(unconsentedRow.destination).toBe("/schedule#sessions");
    expect(unconsentedRow.context.items.map((item) => [item.role, item.title])).toEqual([
      ["tutor", "Physics"],
    ]);

    // 2. Active dual-role WITHOUT tutee-policy and NO tutor sessions (only tutee sessions):
    //    queues 0 emails.
    const unconsentedTuteeOnly = createStubDb({
      users: [dualActiveTutor],
      pairings: [tuteePairing],
    });
    expect(
      await queueWeeklyScheduleReminders(
        unconsentedTuteeOnly.client as never,
        SUNDAY_1610_SHANGHAI,
      ),
    ).toBe(0);
    expect(unconsentedTuteeOnly.createMany).not.toHaveBeenCalled();

    // 3. Once tutee-policy is accepted: receives BOTH tutor and tutee items!
    const consentedBoth = createStubDb({
      users: [dualActiveTutor],
      pairings: [tutorPairing, tuteePairing],
      policyAcceptances: [
        {
          id: "pa-tutee-ok",
          userId: "user-dual-active",
          slug: "tutee-policy",
          acceptedAt: SUNDAY_1610_SHANGHAI,
        },
      ],
    });
    expect(
      await queueWeeklyScheduleReminders(
        consentedBoth.client as never,
        SUNDAY_1610_SHANGHAI,
      ),
    ).toBe(1);
    const consentedRow = consentedBoth.createMany.mock.calls[0]![0].data[0]!;
    expect(consentedRow.context.roleScope).toBe("both");
    expect(consentedRow.context.items.map((item) => [item.role, item.title])).toEqual([
      ["tutor", "Physics"],
      ["tutee", "Biology"],
    ]);
  });

  it.each([
    { label: "revoked tutor", tutorAccessRevoked: true, tutorStatus: "ACTIVE" },
    { label: "opted-out tutor", tutorAccessRevoked: false, tutorStatus: "OPTED_OUT" },
    { label: "archived tutor", tutorAccessRevoked: false, tutorStatus: "ARCHIVED" },
    { label: "pending tutor", tutorAccessRevoked: false, tutorStatus: "PENDING" },
  ])(
    "excludes unconsented dual-role ($label) accounts from tutee weekly digests until tutee-policy is accepted (#1419)",
    async ({ tutorAccessRevoked, tutorStatus }) => {
      const dualUser = {
        id: "user-dual-inactive",
        email: "dual-inactive@example.test",
        emailLocale: "en",
        emailSecondaryRecipients: false,
        emailEventReminders: true,
        role: "STUDENT",
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
        tutorId: "tutor-1",
        tutorAccessRevoked,
        tuteeMember: true,
        studentId: "tutee-1",
        schoolDeparture: null,
        tutor: { id: "tutor-1", status: tutorStatus },
        student: { id: "tutee-1", status: "ACTIVE" },
        notificationPreferences: [],
        emails: [
          {
            email: "dual-inactive@example.test",
            verifiedAt: new Date("2026-01-01T00:00:00Z"),
          },
        ],
      };
      const tuteePairing = {
        id: "p-tutee-only",
        groupId: null,
        tutorId: "tutor-other",
        termId: "term-1",
        subject: "Biology",
        dayOfWeek: 2,
        startMin: 960,
        endMin: 1005,
        scheduleConfirmed: true,
        scheduleEffectiveFrom: null,
        term: { active: true, startDate: null, endDate: null },
        tutor: { status: "ACTIVE", englishName: "Other Tutor" },
        room: null,
        tutees: [
          {
            tuteeId: "tutee-1",
            tutee: { id: "tutee-1", englishName: "Dual Student", status: "ACTIVE" },
          },
        ],
      };

      // Without tutee-policy -> completely excluded!
      const blocked = createStubDb({
        users: [dualUser],
        pairings: [tuteePairing],
      });
      expect(
        await queueWeeklyScheduleReminders(
          blocked.client as never,
          SUNDAY_1610_SHANGHAI,
        ),
      ).toBe(0);
      expect(blocked.createMany).not.toHaveBeenCalled();

      // With tutee-policy inherited via valid retired-account chain -> included!
      const consented = createStubDb({
        users: [dualUser],
        pairings: [tuteePairing],
        extraUsers: [
          {
            id: "retired-source-user",
            mergedIntoId: "user-dual-inactive",
            recoveryVoidedAt: null,
          },
        ],
        retiredHistoryOwnerships: [
          {
            readerUserId: "user-dual-inactive",
            sourceUserId: "retired-source-user",
            state: "ASSIGNED",
          },
        ],
        policyAcceptances: [
          {
            id: "pa-retired",
            userId: "retired-source-user",
            slug: "tutee-policy",
            acceptedAt: SUNDAY_1610_SHANGHAI,
          },
        ],
      });
      expect(
        await queueWeeklyScheduleReminders(
          consented.client as never,
          SUNDAY_1610_SHANGHAI,
        ),
      ).toBe(1);
      const row = consented.createMany.mock.calls[0]![0].data[0]!;
      expect(row.context.roleScope).toBe("tutee");
      expect(row.destination).toBe("/student?view=schedule#sessions");
      expect(row.context.items.map((item) => item.title)).toEqual(["Biology"]);
    },
  );

  it("excludes released continuation pairings and never falls back to sibling subjects in weekly cohort digests (#1418)", async () => {
    const tuteeUser = {
      id: "user-released-tutee",
      email: "released-tutee@example.test",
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
      studentId: "tutee-rel",
      schoolDeparture: null,
      tutor: null,
      student: { id: "tutee-rel", status: "ACTIVE" },
      notificationPreferences: [],
      emails: [
        {
          email: "released-tutee@example.test",
          verifiedAt: new Date("2026-01-01T00:00:00Z"),
        },
      ],
    };

    mocks.readCurrentSessionReminderCohort.mockResolvedValue({
      id: "cohort-rel-weekly",
      planId: "plan-rel-weekly",
      date: "2026-12-22",
      startMin: 930,
      endMin: 975,
      startsAt: new Date("2026-12-22T07:30:00.000Z"),
      endsAt: new Date("2026-12-22T08:15:00.000Z"),
      roomId: null,
      online: false,
      rescheduled: false,
      version: 1,
      status: "SCHEDULED",
      evidence: { tutorId: "tutor-1", tuteeIds: ["tutee-rel", "tutee-sib"] },
      plan: {
        id: "plan-rel-weekly",
        kind: "REGULAR",
        originalDate: "2026-12-22",
        timeZone: "Asia/Shanghai",
        termId: "term-1",
        tutorId: "tutor-1",
        tutor: { id: "tutor-1", englishName: "Alice Tutor", status: "ACTIVE" },
        participants: [
          {
            id: "part-rel",
            cohortId: "cohort-rel-weekly",
            status: "SCHEDULED",
            calendarSuppressed: false,
            tutoringPauseSuppressed: false,
            tuteeId: "tutee-rel",
            tutee: { id: "tutee-rel", englishName: "Rel Student", status: "ACTIVE" },
          },
          {
            id: "part-sib",
            cohortId: "cohort-rel-weekly",
            status: "SCHEDULED",
            calendarSuppressed: false,
            tutoringPauseSuppressed: false,
            tuteeId: "tutee-sib",
            tutee: { id: "tutee-sib", englishName: "Sib Student", status: "ACTIVE" },
          },
        ],
        assignments: [
          { pairingId: "p-rel", subject: "Physics", tuteeIds: ["tutee-rel"] },
          { pairingId: "p-sib", subject: "Sibling Secret Subject", tuteeIds: ["tutee-sib"] },
        ],
        continuationMembers: [
          {
            pairingId: "p-rel",
            tuteeId: "tutee-rel",
            releasedAt: new Date("2026-12-15T00:00:00Z"),
          },
        ],
      },
    });

    const stub = createStubDb({
      users: [tuteeUser],
      cohorts: [{ id: "cohort-rel-weekly" }],
    });
    expect(
      await queueWeeklyScheduleReminders(
        stub.client as never,
        SUNDAY_1610_SHANGHAI,
      ),
    ).toBe(1);
    const items = stub.createMany.mock.calls[0]![0].data[0]!.context.items;
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toBe("Tutoring");
    expect(items[0]!.title).not.toContain("Physics");
    expect(items[0]!.title).not.toContain("Sibling Secret Subject");
  });
});

describe("admitWeeklyScheduleDelivery", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(SUNDAY_1610_SHANGHAI);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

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

  it("loads ProgramTimingSettings and returns sessionResponseWindowHours and meetingExcuseCutoffMinutes on admission (#1349)", async () => {
    const leaseUntil = new Date("2026-12-20T08:15:00.000Z");
    const createdAt = new Date("2026-12-20T08:05:00.000Z");
    const recipient = "tutor@example.test";
    const key = weeklyScheduleReminderKey("2026-12-21", "user-tutor-1", recipient);

    const tutorUser = {
      id: "user-tutor-1",
      email: recipient,
      emailLocale: "en",
      emailSecondaryRecipients: false,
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
        { email: recipient, verifiedAt: new Date("2026-01-01T00:00:00Z") },
      ],
    };

    const storedContext: WeeklyScheduleContext = {
      kind: "weekly_schedule",
      sendDate: "2026-12-20",
      weekStartDate: "2026-12-21",
      weekEndDate: "2026-12-27",
      scheduledAt: "2026-12-20T08:00:00.000Z",
      timeZone: "Asia/Shanghai",
      roleScope: "tutor",
      items: [
        {
          id: "meeting:m-1",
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
      ],
      truncatedCount: 0,
      calendarNotices: [],
      pendingRescheduleCount: 0,
      fingerprint: "a".repeat(64),
    };

    const deliveryRow = {
      id: "delivery-ok",
      status: "PENDING",
      attempts: 0,
      attemptStartedAt: null,
      category: WEEKLY_SCHEDULE_CATEGORY,
      event: WEEKLY_SCHEDULE_EVENT,
      reminderKey: key,
      leaseUntil,
      attemptId: null,
      userId: "user-tutor-1",
      recipient,
      createdAt,
      context: storedContext,
    };

    const stub = createStubDb({
      settings: {
        emailNotificationsEnabled: true,
        timeZone: "Asia/Shanghai",
        notificationLocks: {},
        sessionResponseWindowHours: 12,
        meetingExcuseCutoffMinutes: 30,
      },
      users: [tutorUser],
      meetings: [
        {
          id: "m-1",
          title: "Weekly Tutor Sync",
          date: new Date("2026-12-24T04:15:00.000Z"),
        },
      ],
    });

    const tx = {
      ...stub.client,
      $executeRaw: vi.fn().mockResolvedValue(0),
      $queryRaw: vi.fn().mockImplementation((parts: TemplateStringsArray) => {
        const sql = parts.join("?");
        if (sql.includes("current_setting('lock_timeout')")) {
          return Promise.resolve([{ timeout: "0" }]);
        }
        if (sql.includes("pg_try_advisory_xact_lock_shared")) {
          return Promise.resolve([{ locked: true }]);
        }
        return Promise.resolve([]);
      }),
      historyRowOwnership: { findUnique: vi.fn().mockResolvedValue(null) },
      retiredHistoryOwnership: { findMany: vi.fn().mockResolvedValue([]) },
      emailDelivery: {
        ...stub.client.emailDelivery,
        findUnique: vi.fn().mockResolvedValue(deliveryRow),
        update: vi
          .fn()
          .mockImplementation(({ data }: { data: Record<string, unknown> }) =>
            Promise.resolve({ ...deliveryRow, ...data }),
          ),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };

    const outcome: { terminal?: boolean; deferred?: boolean } = {};
    const admitted = await admitWeeklyScheduleDelivery(
      tx as never,
      "delivery-ok",
      leaseUntil,
      null,
      outcome,
      SUNDAY_1610_SHANGHAI,
    );

    expect(admitted).not.toBeNull();
    expect(outcome.terminal).toBeUndefined();
    expect(outcome.deferred).toBeUndefined();
    expect(admitted!.sessionResponseWindowHours).toBe(12);
    expect(admitted!.meetingExcuseCutoffMinutes).toBe(30);
    expect(admitted!.recipient).toBe(recipient);
    expect(admitted!.evaluation.items).toHaveLength(1);
  });

  it("rejects pre-SMTP admission of a queued tutee weekly digest for an unconsented dual-role account (#1419)", async () => {
    const leaseUntil = new Date("2026-12-20T08:15:00.000Z");
    const createdAt = new Date("2026-12-20T08:05:00.000Z");
    const recipient = "dual-admit@example.test";
    const key = weeklyScheduleReminderKey(
      "2026-12-21",
      "user-dual-admit",
      recipient,
    );

    const dualUser = {
      id: "user-dual-admit",
      email: recipient,
      emailLocale: "en",
      emailSecondaryRecipients: false,
      emailEventReminders: true,
      role: "STUDENT",
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      tutorId: "tutor-revoked",
      tutorAccessRevoked: true,
      tuteeMember: true,
      studentId: "tutee-1",
      schoolDeparture: null,
      tutor: { id: "tutor-revoked", status: "ACTIVE" },
      student: { id: "tutee-1", status: "ACTIVE" },
      notificationPreferences: [
        { category: "reminders", badgeEnabled: true, emailEnabled: true },
      ],
      emails: [
        { email: recipient, verifiedAt: new Date("2026-01-01T00:00:00Z") },
      ],
    };

    const deliveryRow = {
      id: "delivery-dual-unconsented",
      status: "PENDING",
      attempts: 0,
      attemptStartedAt: null,
      category: WEEKLY_SCHEDULE_CATEGORY,
      event: WEEKLY_SCHEDULE_EVENT,
      reminderKey: key,
      leaseUntil,
      attemptId: null,
      userId: "user-dual-admit",
      recipient,
      createdAt,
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
            id: "pairing:single:p-1:2026-12-22:tutee",
            kind: "tutoring",
            role: "tutee",
            date: "2026-12-22",
            startsAt: "2026-12-22T08:00:00.000Z",
            endsAt: "2026-12-22T08:45:00.000Z",
            title: "Biology",
            partnerLabel: "Other Tutor",
            location: null,
            tag: null,
          },
        ],
        truncatedCount: 0,
        calendarNotices: [],
        pendingRescheduleCount: 0,
        fingerprint: "b".repeat(64),
      } satisfies WeeklyScheduleContext,
    };

    const tuteePairing = {
      id: "p-1",
      groupId: null,
      tutorId: "tutor-other",
      termId: "term-1",
      subject: "Biology",
      dayOfWeek: 2,
      startMin: 960,
      endMin: 1005,
      scheduleConfirmed: true,
      scheduleEffectiveFrom: null,
      term: { active: true, startDate: null, endDate: null },
      tutor: { status: "ACTIVE", englishName: "Other Tutor" },
      room: null,
      tutees: [
        {
          tuteeId: "tutee-1",
          tutee: { id: "tutee-1", englishName: "Dual Student", status: "ACTIVE" },
        },
      ],
    };

    const makeTx = (policyAcceptances: Array<{ id: string; userId: string; slug: string; acceptedAt: Date }>) => {
      const stub = createStubDb({
        users: [dualUser],
        pairings: [tuteePairing],
        policyAcceptances,
      });
      return {
        ...stub.client,
        $executeRaw: vi.fn().mockResolvedValue(0),
        $queryRaw: vi.fn().mockImplementation((parts: TemplateStringsArray) => {
          const sql = parts.join("?");
          if (sql.includes("current_setting('lock_timeout')")) {
            return Promise.resolve([{ timeout: "0" }]);
          }
          if (sql.includes("pg_try_advisory_xact_lock_shared")) {
            return Promise.resolve([{ locked: true }]);
          }
          return Promise.resolve([]);
        }),
        historyRowOwnership: { findUnique: vi.fn().mockResolvedValue(null) },
        emailDelivery: {
          ...stub.client.emailDelivery,
          findUnique: vi.fn().mockResolvedValue(deliveryRow),
          update: vi
            .fn()
            .mockImplementation(({ data }: { data: Record<string, unknown> }) =>
              Promise.resolve({ ...deliveryRow, ...data }),
            ),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
      };
    };

    // Unconsented: terminal refusal on admission!
    const deniedOutcome: { terminal?: boolean; deferred?: boolean } = {};
    expect(
      await admitWeeklyScheduleDelivery(
        makeTx([]) as never,
        "delivery-dual-unconsented",
        leaseUntil,
        null,
        deniedOutcome,
        SUNDAY_1610_SHANGHAI,
      ),
    ).toBeNull();
    expect(deniedOutcome.terminal).toBe(true);

    // Consented: admitted cleanly!
    const okOutcome: { terminal?: boolean; deferred?: boolean } = {};
    const admitted = await admitWeeklyScheduleDelivery(
      makeTx([
        {
          id: "pa-ok",
          userId: "user-dual-admit",
          slug: "tutee-policy",
          acceptedAt: SUNDAY_1610_SHANGHAI,
        },
      ]) as never,
      "delivery-dual-unconsented",
      leaseUntil,
      null,
      okOutcome,
      SUNDAY_1610_SHANGHAI,
    );
    expect(admitted).not.toBeNull();
    expect(admitted!.evaluation.roleScope).toBe("tutee");
  });
});
