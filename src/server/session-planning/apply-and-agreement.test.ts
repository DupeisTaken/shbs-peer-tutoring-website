import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainDb } from "~/server/transactions";
import { SCHEDULING_MAINTENANCE_VERSION } from "./maintenance";
import { renderSessionCalendar } from "~/lib/session-calendar";
import type * as ParticipantExecutionModule from "~/server/participant-execution";

const mocks = vi.hoisted(() => ({
  ownedStudentIds: vi.fn(),
  findAccountPolicy: vi.fn(),
  lockPolicy: vi.fn(),
  requirePolicy: vi.fn(),
  requireSchoolParticipation: vi.fn(),
  executionPairingId: vi.fn(),
  executionParticipantId: vi.fn(),
  executionPlanTutorId: vi.fn(),
  executionResponseActor: vi.fn(),
  supersededPairingIds: vi.fn(),
  transferredPlanIsCurrent: vi.fn(),
}));

vi.mock("~/server/student-ownership", () => ({
  ownedStudentIds: mocks.ownedStudentIds,
}));

vi.mock("~/server/policy-acceptance", () => ({
  findAccountPolicy: mocks.findAccountPolicy,
  lockPolicy: mocks.lockPolicy,
  requirePolicy: mocks.requirePolicy,
}));

vi.mock("~/server/school-departure", () => ({
  requireSchoolParticipation: mocks.requireSchoolParticipation,
}));

vi.mock("~/server/school-departure-guards", () => ({
  requireSchoolParticipation: mocks.requireSchoolParticipation,
}));

vi.mock("~/server/participant-source-restrictions", () => ({
  requireParticipantSourceParticipation: vi.fn().mockResolvedValue(undefined),
  participantSourceRestrictions: vi.fn().mockResolvedValue({ restricted: false }),
}));

vi.mock("~/server/participant-execution", async (importOriginal) => {
  const actual = await importOriginal<typeof ParticipantExecutionModule>();
  return {
    ...actual,
    executionPairingId: mocks.executionPairingId,
    executionParticipantId: mocks.executionParticipantId,
    executionPlanTutorId: mocks.executionPlanTutorId,
    executionResponseActor: mocks.executionResponseActor,
    supersededPairingIds: mocks.supersededPairingIds,
    transferredPlanIsCurrent: mocks.transferredPlanIsCurrent,
    pairingEvidenceIds: vi.fn(async (_db: unknown, ids: readonly string[]) => [...ids]),
  };
});

import {
  applyNewSessionSchedule,
  markSessionResponseDelivered,
  proposeSession,
  proposeSessionCancellation,
  readSessionAgenda,
  resolveSessionNoticeSubjectLabel,
  respondSession,
  suggestSessionTime,
  sweepSessionPlanning,
  syncContinuationPlanMembership,
} from "./index";

const now = new Date("2026-10-26T04:00:00Z"); // Monday 12:00 Asia/Shanghai

function filterMockPairings<
  T extends { id: string; dayOfWeek: number; scheduleEffectiveFrom: string | null },
>(
  rows: readonly T[],
  args?: {
    where?: {
      id?: { notIn?: string[] };
      dayOfWeek?: number;
      OR?: Array<{ scheduleEffectiveFrom?: null | { lte?: string } }>;
      AND?: Array<{
        id?: { notIn?: string[] };
        OR?: Array<{ scheduleEffectiveFrom?: null | { lte?: string } }>;
      }>;
    };
  },
): T[] {
  const where = args?.where;
  if (!where) return [...rows];
  const notIn = [
    ...(where.id?.notIn ?? []),
    ...(where.AND?.flatMap((clause) => clause.id?.notIn ?? []) ?? []),
  ];
  const orClauses = [
    ...(where.OR ?? []),
    ...(where.AND?.flatMap((clause) => clause.OR ?? []) ?? []),
  ];
  const effectiveLte = orClauses.find(
    (entry) => typeof entry.scheduleEffectiveFrom === "object" && entry.scheduleEffectiveFrom?.lte,
  )?.scheduleEffectiveFrom?.lte;
  return rows.filter((row) => {
    if (notIn.includes(row.id)) return false;
    if (typeof where.dayOfWeek === "number" && row.dayOfWeek !== where.dayOfWeek) return false;
    if (effectiveLte && row.scheduleEffectiveFrom && row.scheduleEffectiveFrom > effectiveLte) {
      return false;
    }
    return true;
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  mocks.ownedStudentIds.mockResolvedValue(["tutee-1"]);
  mocks.findAccountPolicy.mockResolvedValue({ id: "pa-1" });
  mocks.lockPolicy.mockResolvedValue(undefined);
  mocks.requirePolicy.mockResolvedValue(undefined);
  mocks.requireSchoolParticipation.mockResolvedValue(undefined);
  mocks.executionPairingId.mockImplementation(
    async (_tx: unknown, id: string) => id,
  );
  mocks.executionParticipantId.mockImplementation(
    async (_tx: unknown, _kind: string, id: string) => id,
  );
  mocks.executionPlanTutorId.mockImplementation(
    async (_tx: unknown, _planId: string, tutorId: string) => tutorId,
  );
  mocks.executionResponseActor.mockImplementation(
    async (
      _tx: unknown,
      response: { actorKey: string; actorUserId: string },
    ) => ({
      actorKey: response.actorKey,
      userId: response.actorUserId,
    }),
  );
  mocks.supersededPairingIds.mockResolvedValue([]);
  mocks.transferredPlanIsCurrent.mockResolvedValue(null);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("applyNewSessionSchedule in-place participant versioning (#1029)", () => {
  it("increments SessionPlanParticipant.version on in-place cohort move and advances tutee .ics SEQUENCE", async () => {
    const participantVersions = new Map<string, number>([
      ["tutee-1", 2],
      ["tutee-2", 5],
    ]);
    const participantUpdates: Array<{
      where: { planId_tuteeId: { planId: string; tuteeId: string } };
      data: Record<string, unknown>;
    }> = [];
    const insertedNotices: Array<Record<string, unknown>> = [];

    const initialCohort = {
      id: "cohort-1",
      planId: "plan-1",
      date: "2026-10-28", // Wed
      startMin: 900,
      endMin: 945,
      startsAt: new Date("2026-10-28T07:00:00Z"),
      endsAt: new Date("2026-10-28T07:45:00Z"),
      roomId: "room-1",
      online: false,
      status: "SCHEDULED",
      rescheduled: false,
      sourceInvalidated: false,
      refreshSuppressed: false,
      version: 1,
      updatedAt: now,
      sessions: [],
      plan: {
        id: "plan-1",
        termId: "term-1",
        tutorId: "tutor-1",
        tutor: {
          id: "tutor-1",
          status: "ACTIVE",
          user: { id: "tutor-user", email: "tutor@example.test" },
        },
        kind: "REGULAR",
        originalDate: "2026-10-28",
        timeZone: "Asia/Shanghai",
        createdAt: now,
        continuationMembers: [],
        term: { id: "term-1", active: true, startDate: null, endDate: null },
        assignments: [
          {
            pairingId: "pairing-1",
            subject: "Math",
            primary: true,
            tuteeIds: ["tutee-1", "tutee-2"],
            pairing: {
              id: "pairing-1",
              tutorId: "tutor-1",
              termId: "term-1",
              subject: "Math",
              groupId: null,
              scheduleConfirmed: true,
              dayOfWeek: 2, // Moved recurring slot to Tuesday
              startMin: 1040,
              endMin: 1085,
              roomId: "room-1",
              roomMode: "FIXED",
              scheduleEffectiveFrom: "2026-11-02",
              tutees: [{ tuteeId: "tutee-1" }, { tuteeId: "tutee-2" }],
            },
          },
        ],
        participants: [
          {
            id: "part-1",
            planId: "plan-1",
            tuteeId: "tutee-1",
            cohortId: "cohort-1",
            status: "SCHEDULED",
            scheduleOverride: false,
            calendarSuppressed: false,
            tutoringPauseSuppressed: false,
            version: 2,
          },
          {
            id: "part-2",
            planId: "plan-1",
            tuteeId: "tutee-2",
            cohortId: "cohort-1",
            status: "SCHEDULED",
            scheduleOverride: false,
            calendarSuppressed: false,
            tutoringPauseSuppressed: false,
            version: 5,
          },
        ],
        cohorts: [],
        requests: [],
      },
    };
    const updatedCohort = {
      ...initialCohort,
      date: "2026-10-27",
      startMin: 1040,
      endMin: 1085,
      startsAt: new Date("2026-10-27T09:20:00Z"),
      endsAt: new Date("2026-10-27T10:05:00Z"),
      version: 2,
    };

    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      $executeRaw: vi.fn().mockResolvedValue(0),
      user: {
        findUnique: vi.fn().mockResolvedValue({
          id: "tutor-user",
          email: "tutor@example.test",
          role: "TUTOR",
          tutorId: "tutor-1",
          studentId: null,
          tuteeMember: false,
          tutorAccessRevoked: false,
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
          schoolDeparture: null,
          tutor: { status: "ACTIVE" },
          emails: [{ email: "tutor@example.test", verifiedAt: now }],
        }),
        findMany: vi.fn().mockImplementation(({ where }: { where?: { tutorId?: unknown } }) => {
          if (where?.tutorId) {
            return Promise.resolve([
              {
                id: "tutor-user",
                email: "tutor@example.test",
                tutorId: "tutor-1",
                studentId: null,
                suspendedAt: null,
                mergedIntoId: null,
                recoveryVoidedAt: null,
                tutorAccessRevoked: false,
                schoolDeparture: null,
                emails: [{ email: "tutor@example.test", verifiedAt: now }],
              },
            ]);
          }
          return Promise.resolve([
            {
              id: "student-user-1",
              email: "s1@example.test",
              tutorId: "dual-tutor",
              studentId: "tutee-1",
              tuteeMember: true,
              suspendedAt: null,
              mergedIntoId: null,
              recoveryVoidedAt: null,
              schoolDeparture: null,
              emails: [{ email: "s1@example.test", verifiedAt: now }],
            },
            {
              id: "student-user-2",
              email: "s2@example.test",
              tutorId: null,
              studentId: "tutee-2",
              tuteeMember: true,
              suspendedAt: null,
              mergedIntoId: null,
              recoveryVoidedAt: null,
              schoolDeparture: null,
              emails: [{ email: "s2@example.test", verifiedAt: now }],
            },
          ]);
        }),
      },
      studentProfileOwnership: {
        findUnique: vi.fn().mockImplementation(({ where }: { where: { tuteeId: string } }) =>
          Promise.resolve({ tuteeId: where.tuteeId, userId: where.tuteeId === "tutee-1" ? "student-user-1" : "student-user-2" }),
        ),
        findMany: vi.fn().mockResolvedValue([]),
      },
      sessionPlanningReceipt: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({}),
      },
      sessionPlanCohort: {
        findUnique: vi.fn().mockResolvedValue(initialCohort),
        findFirst: vi.fn().mockResolvedValue(null), // !shared -> in-place update!
        findMany: vi.fn().mockResolvedValue([]),
        update: vi.fn().mockResolvedValue(updatedCohort),
      },
      sessionPlan: {
        findUniqueOrThrow: vi.fn().mockResolvedValue(updatedCohort.plan),
      },
      sessionPlanAssignment: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      sessionPlanExecution: {
        findUnique: vi.fn().mockResolvedValue(null),
      },
      sessionParticipantExecution: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      sessionPlanParticipant: {
        findMany: vi.fn().mockResolvedValue([
          { tuteeId: "tutee-1" },
          { tuteeId: "tutee-2" },
        ]),
        update: vi.fn().mockImplementation(
          (args: {
            where: { planId_tuteeId: { planId: string; tuteeId: string } };
            data: Record<string, unknown>;
          }) => {
            participantUpdates.push(args);
            const tuteeId = args.where.planId_tuteeId.tuteeId;
            const current = participantVersions.get(tuteeId) ?? 1;
            participantVersions.set(tuteeId, current + 1);
            return Promise.resolve({ tuteeId, version: current + 1 });
          },
        ),
      },
      sessionPlanningRequest: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      pairing: {
        findUnique: vi.fn().mockResolvedValue({
          dayOfWeek: 2,
          startMin: 1040,
          endMin: 1085,
          scheduleConfirmed: true,
          roomId: "room-1",
          scheduleEffectiveFrom: "2026-11-02",
        }),
        findMany: vi.fn().mockImplementation((args?: Parameters<typeof filterMockPairings>[1]) =>
          Promise.resolve(
            filterMockPairings(
              [
                {
                  id: "pairing-1",
                  tutorId: "tutor-1",
                  termId: "term-1",
                  subject: "Math",
                  groupId: null,
                  scheduleConfirmed: true,
                  dayOfWeek: 2,
                  startMin: 1040,
                  endMin: 1085,
                  roomId: "room-1",
                  roomMode: "FIXED",
                  scheduleEffectiveFrom: "2026-11-02",
                  tutees: [
                    { tuteeId: "tutee-1", tutee: { status: "ACTIVE" } },
                    { tuteeId: "tutee-2", tutee: { status: "ACTIVE" } },
                  ],
                },
              ],
              args,
            ),
          ),
        ),
      },
      term: {
        findFirst: vi.fn().mockResolvedValue({ id: "term-1", active: true, startDate: null, endDate: null }),
        findUnique: vi.fn().mockResolvedValue({ id: "term-1", active: true, startDate: null, endDate: null }),
      },
      schoolCalendarDay: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      programCalendarDay: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      scheduledProgramRefresh: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      room: {
        findMany: vi.fn().mockResolvedValue([{ id: "room-1", name: "A101" }]),
        findUnique: vi.fn().mockResolvedValue({ name: "A101" }),
      },
      roomUnavailability: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      tutor: {
        findUnique: vi.fn().mockResolvedValue({ id: "tutor-1", status: "ACTIVE" }),
      },
      tutee: {
        findMany: vi.fn().mockResolvedValue([
          { id: "tutee-1", status: "ACTIVE" },
          { id: "tutee-2", status: "ACTIVE" },
        ]),
      },
      sessionNotice: {
        findFirst: vi.fn().mockResolvedValue(null),
        findMany: vi.fn().mockResolvedValue([]),
        createMany: vi.fn().mockImplementation(({ data }: { data: Array<Record<string, unknown>> }) => {
          insertedNotices.push(...data);
          return Promise.resolve({ count: data.length });
        }),
      },
      schoolDeparture: {
        findUnique: vi.fn().mockResolvedValue(null),
      },
      studentContinuationAssignment: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      auditLog: {
        create: vi.fn().mockResolvedValue({}),
      },
    };

    const icsBefore = renderSessionCalendar([
      {
        uid: "commitment-part-1@shbs-session",
        revision: participantVersions.get("tutee-1")!,
        startsAt: initialCohort.startsAt,
        endsAt: initialCohort.endsAt,
        updatedAt: now,
        cancelled: false,
        location: "A101",
      },
    ]);
    expect(icsBefore).toContain("SEQUENCE:2");

    const result = await applyNewSessionSchedule(
      tx as unknown as DomainDb,
      { id: "tutor-user", tutorId: "tutor-1" },
      { cohortId: "cohort-1", expectedVersion: 1, clientKey: "apply-in-place-1" },
      now,
    );

    // Whole-cohort in-place move kept cohortId identical, yet MUST increment every participant version.
    expect(result.cohortId).toBe("cohort-1");
    expect(participantUpdates).toEqual([
      {
        where: { planId_tuteeId: { planId: "plan-1", tuteeId: "tutee-1" } },
        data: { version: { increment: 1 } },
      },
      {
        where: { planId_tuteeId: { planId: "plan-1", tuteeId: "tutee-2" } },
        data: { version: { increment: 1 } },
      },
    ]);
    expect(participantVersions.get("tutee-1")).toBe(3);
    expect(participantVersions.get("tutee-2")).toBe(6);

    const icsAfter = renderSessionCalendar([
      {
        uid: "commitment-part-1@shbs-session",
        revision: participantVersions.get("tutee-1")!,
        startsAt: updatedCohort.startsAt,
        endsAt: updatedCohort.endsAt,
        updatedAt: now,
        cancelled: false,
        location: "A101",
      },
    ]);
    expect(icsAfter).toContain("SEQUENCE:3");

    // Emitted schedule_updated notices carry explicit recipientRole for both tutor and tutee.
    const tutorUpdatedNotice = insertedNotices.find(
      (n) => n.recipientUserId === "tutor-user" && n.event === "schedule_updated",
    );
    const student1UpdatedNotice = insertedNotices.find(
      (n) => n.recipientUserId === "student-user-1" && n.event === "schedule_updated",
    );
    const student2UpdatedNotice = insertedNotices.find(
      (n) => n.recipientUserId === "student-user-2" && n.event === "schedule_updated",
    );
    expect(tutorUpdatedNotice?.context).toMatchObject({ recipientRole: "tutor" });
    expect(student1UpdatedNotice?.context).toMatchObject({ recipientRole: "tutee" });
    expect(student2UpdatedNotice?.context).toMatchObject({ recipientRole: "tutee" });
  });
});

describe("finishAgreement executionPairingId resolution (#1063) & suggestSessionTime recipientRole (#1029)", () => {
  async function runFinishAgreementScenario(options: {
    oldPairingDayOfWeek: number;
    successorPairingDayOfWeek: number;
  }) {
    const requestStatusUpdates: Array<Record<string, unknown>> = [];
    const upsertedNotices: Array<Record<string, unknown>> = [];

    mocks.executionPairingId.mockImplementation(
      async (_tx: unknown, id: string) =>
        id === "pairing-old" ? "pairing-new" : id,
    );
    mocks.transferredPlanIsCurrent.mockResolvedValue(true);

    const sourceCohort = {
      id: "cohort-1",
      planId: "plan-1",
      date: "2026-10-26", // Monday (weekday 1)
      startMin: 900,
      endMin: 945,
      startsAt: new Date("2026-10-26T07:00:00Z"),
      endsAt: new Date("2026-10-26T07:45:00Z"),
      roomId: "room-1",
      online: false,
      status: "CANCELLED",
      rescheduled: false,
      sourceInvalidated: false,
      refreshSuppressed: false,
      version: 2,
      sessions: [],
      plan: {
        id: "plan-1",
        termId: "term-1",
        tutorId: "tutor-1",
        tutor: {
          id: "tutor-1",
          status: "ACTIVE",
          user: { id: "tutor-user", email: "tutor@example.test" },
        },
        kind: "REGULAR",
        originalDate: "2026-10-26", // Monday (weekday 1)
        timeZone: "Asia/Shanghai",
        term: { id: "term-1", active: true, startDate: null, endDate: null },
        assignments: [
          {
            pairingId: "pairing-old",
            subject: "Math",
            primary: true,
          },
        ],
        participants: [
          {
            id: "part-1",
            planId: "plan-1",
            tuteeId: "tutee-1",
            cohortId: "cohort-1",
            status: "CANCELLED",
            scheduleOverride: false,
            calendarSuppressed: true,
            tutoringPauseSuppressed: false,
            version: 2,
          },
        ],
        cohorts: [],
        requests: [],
      },
    };

    const offer = {
      id: "offer-1",
      requestId: "req-1",
      date: "2026-10-29",
      startMin: 900,
      endMin: 945,
      startsAt: new Date("2026-10-29T07:00:00Z"),
      endsAt: new Date("2026-10-29T07:45:00Z"),
      roomId: "room-1",
      online: false,
      cutoffAt: new Date("2026-10-29T07:00:00Z"),
      responses: [
        {
          id: "resp-tutor",
          offerId: "offer-1",
          actorKey: "tutor:tutor-1",
          actorUserId: "tutor-user",
          state: "ACCEPTED",
          acceptedBy: "AUTHOR",
        },
        {
          id: "resp-tutee",
          offerId: "offer-1",
          actorKey: "tutee:tutee-1",
          actorUserId: "tutee-user",
          state: "PENDING",
          acceptedBy: null,
        },
      ],
    };

    let tuteeAccepted = false;
    const makeRequest = () => ({
      id: "req-1",
      planId: "plan-1",
      cohortId: "cohort-1",
      kind: "RESCHEDULE",
      scope: "ONE",
      stage: 1,
      status: "PENDING",
      version: 1,
      parentRequestId: null,
      currentOfferId: "offer-1",
      participantIds: ["tutee-1"],
      plan: sourceCohort.plan,
      offers: [
        {
          ...offer,
          responses: offer.responses.map((r) =>
            r.id === "resp-tutee" && tuteeAccepted
              ? { ...r, state: "ACCEPTED", acceptedBy: "EXPLICIT" }
              : r,
          ),
        },
      ],
    });

    const pairingLookupIds: string[] = [];
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      $executeRaw: vi.fn().mockResolvedValue(0),
      sessionPlanningReceipt: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({}),
      },
      sessionPlanningRequest: {
        findUnique: vi.fn().mockImplementation(() => Promise.resolve(makeRequest())),
        findMany: vi.fn().mockResolvedValue([]),
        update: vi.fn().mockImplementation(({ data }: { data: Record<string, unknown> }) => {
          requestStatusUpdates.push(data);
          return Promise.resolve({ ...makeRequest(), ...data });
        }),
      },
      sessionPlanningResponse: {
        update: vi.fn().mockImplementation(() => {
          tuteeAccepted = true;
          return Promise.resolve({});
        }),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      sessionPlanCohort: {
        findUnique: vi.fn().mockResolvedValue(sourceCohort),
        findFirst: vi.fn().mockResolvedValue(null),
        findMany: vi.fn().mockResolvedValue([]),
        update: vi.fn().mockResolvedValue({ ...sourceCohort, status: "SCHEDULED", version: 3 }),
      },
      sessionPlan: {
        findUniqueOrThrow: vi.fn().mockResolvedValue(sourceCohort.plan),
      },
      sessionPlanAssignment: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      sessionPlanParticipant: {
        update: vi.fn().mockResolvedValue({}),
        findMany: vi.fn().mockResolvedValue([]),
      },
      sessionPlanExecution: {
        findUnique: vi.fn().mockResolvedValue({
          planId: "plan-1",
          tutorId: "tutor-1",
          receiptId: "rcpt-1",
          assignments: [
            {
              sourcePairingId: "pairing-old",
              targetPairingId: "pairing-new",
              subject: "Math",
            },
          ],
        }),
      },
      sessionParticipantExecution: {
        findMany: vi.fn().mockResolvedValue([
          {
            participantId: "part-1",
            tuteeId: "tutee-1",
            sourceSurveyIds: [],
            receiptId: "rcpt-1",
          },
        ]),
      },
      sessionResponseExecution: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      pairing: {
        findUnique: vi.fn().mockImplementation(({ where }: { where: { id: string } }) => {
          pairingLookupIds.push(where.id);
          if (where.id === "pairing-new") {
            return Promise.resolve({ dayOfWeek: options.successorPairingDayOfWeek });
          }
          if (where.id === "pairing-old") {
            return Promise.resolve({ dayOfWeek: options.oldPairingDayOfWeek });
          }
          return Promise.resolve(null);
        }),
        findMany: vi.fn().mockImplementation((args?: Parameters<typeof filterMockPairings>[1]) =>
          Promise.resolve(
            filterMockPairings(
              [
                {
                  id: "pairing-new",
                  tutorId: "tutor-1",
                  termId: "term-1",
                  subject: "Math",
                  groupId: null,
                  scheduleConfirmed: true,
                  dayOfWeek: options.successorPairingDayOfWeek,
                  startMin: 900,
                  endMin: 945,
                  roomId: "room-1",
                  roomMode: "FIXED",
                  scheduleEffectiveFrom: null,
                  tutees: [{ tuteeId: "tutee-1", tutee: { status: "ACTIVE" } }],
                },
              ],
              args,
            ),
          ),
        ),
      },
      term: {
        findFirst: vi.fn().mockResolvedValue({ id: "term-1", active: true, startDate: null, endDate: null }),
        findUnique: vi.fn().mockResolvedValue({ id: "term-1", active: true, startDate: null, endDate: null }),
      },
      schoolCalendarDay: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      programCalendarDay: {
        findMany: vi.fn().mockResolvedValue([]),
        count: vi.fn().mockResolvedValue(0),
      },
      scheduledProgramRefresh: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      room: {
        findUnique: vi.fn().mockResolvedValue({ id: "room-1", name: "A101", active: true }),
      },
      roomUnavailability: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      roomAllowedSlot: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      tutor: {
        findUnique: vi.fn().mockResolvedValue({ id: "tutor-1", status: "ACTIVE" }),
      },
      tutee: {
        findUnique: vi.fn().mockResolvedValue({ id: "tutee-1", status: "ACTIVE" }),
        findMany: vi.fn().mockResolvedValue([{ id: "tutee-1", status: "ACTIVE" }]),
      },
      user: {
        findUnique: vi.fn().mockImplementation(({ where }: { where: { id?: string; tutorId?: string } }) => {
          if (where.id === "tutor-user" || where.tutorId === "tutor-1") {
            return Promise.resolve({
              id: "tutor-user",
              email: "tutor@example.test",
              role: "TUTOR",
              tutorId: "tutor-1",
              studentId: null,
              tuteeMember: false,
              tutorAccessRevoked: false,
              suspendedAt: null,
              mergedIntoId: null,
              recoveryVoidedAt: null,
              schoolDeparture: null,
              tutor: { status: "ACTIVE" },
              emails: [{ email: "tutor@example.test", verifiedAt: now }],
            });
          }
          return Promise.resolve({
            id: "tutee-user",
            email: "tutee@example.test",
            role: "STUDENT",
            tutorId: null,
            studentId: "tutee-1",
            tuteeMember: true,
            tutorAccessRevoked: false,
            suspendedAt: null,
            mergedIntoId: null,
            recoveryVoidedAt: null,
            schoolDeparture: null,
            tutor: null,
            emails: [{ email: "tutee@example.test", verifiedAt: now }],
          });
        }),
        findMany: vi.fn().mockImplementation(({ where }: { where?: { tutorId?: unknown } }) => {
          if (where?.tutorId) {
            return Promise.resolve([
              {
                id: "tutor-user",
                email: "tutor@example.test",
                tutorId: "tutor-1",
                studentId: null,
                suspendedAt: null,
                mergedIntoId: null,
                recoveryVoidedAt: null,
                tutorAccessRevoked: false,
                schoolDeparture: null,
                emails: [{ email: "tutor@example.test", verifiedAt: now }],
              },
            ]);
          }
          return Promise.resolve([
            {
              id: "tutee-user",
              email: "tutee@example.test",
              tutorId: null,
              studentId: "tutee-1",
              tuteeMember: true,
              suspendedAt: null,
              mergedIntoId: null,
              recoveryVoidedAt: null,
              schoolDeparture: null,
              emails: [{ email: "tutee@example.test", verifiedAt: now }],
            },
          ]);
        }),
      },
      studentProfileOwnership: {
        findUnique: vi.fn().mockResolvedValue({ tuteeId: "tutee-1", userId: "tutee-user" }),
        findMany: vi.fn().mockResolvedValue([{ tuteeId: "tutee-1", userId: "tutee-user" }]),
      },
      sessionNotice: {
        findFirst: vi.fn().mockResolvedValue(null),
        count: vi.fn().mockResolvedValue(0),
        upsert: vi.fn().mockImplementation(({ create }: { create: Record<string, unknown> }) => {
          upsertedNotices.push(create);
          return Promise.resolve(create);
        }),
      },
      schoolDeparture: {
        findUnique: vi.fn().mockResolvedValue(null),
      },
      studentContinuationAssignment: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      auditLog: {
        create: vi.fn().mockResolvedValue({}),
      },
    };

    await respondSession(
      tx as unknown as DomainDb,
      { id: "tutee-user", tutorId: null },
      {
        requestId: "req-1",
        offerId: "offer-1",
        expectedVersion: 1,
        decision: "ACCEPT",
        clientKey: "accept-1",
      },
    );

    return { pairingLookupIds, requestStatusUpdates, upsertedNotices };
  }

  it("resolves primary pairing via executionPairingId before checking calendarSuppressed in finishAgreement", async () => {
    // Successor pairing moved from Monday (1) to Wednesday (3): Monday originalDate is calendarSuppressed -> ACCEPTED.
    const accepted = await runFinishAgreementScenario({
      oldPairingDayOfWeek: 1,
      successorPairingDayOfWeek: 3,
    });
    expect(mocks.executionPairingId).toHaveBeenCalledWith(
      expect.anything(),
      "pairing-old",
    );
    expect(accepted.pairingLookupIds).toContain("pairing-new");
    expect(accepted.pairingLookupIds).not.toContain("pairing-old");
    expect(accepted.requestStatusUpdates).toContainEqual(
      expect.objectContaining({ status: "ACCEPTED" }),
    );
    // Accepted notices carry explicit recipientRole for both tutor and tutee.
    const tutorAcceptedNotice = accepted.upsertedNotices.find(
      (n) => n.recipientUserId === "tutor-user" && n.event === "accepted",
    );
    const tuteeAcceptedNotice = accepted.upsertedNotices.find(
      (n) => n.recipientUserId === "tutee-user" && n.event === "accepted",
    );
    expect(tutorAcceptedNotice?.context).toMatchObject({ recipientRole: "tutor" });
    expect(tuteeAcceptedNotice?.context).toMatchObject({ recipientRole: "tutee" });

    // Converse: old pairing was Wednesday (3) but successor pairing is Monday (1) -> NOT calendarSuppressed -> STALE.
    const stale = await runFinishAgreementScenario({
      oldPairingDayOfWeek: 3,
      successorPairingDayOfWeek: 1,
    });
    expect(stale.pairingLookupIds).toContain("pairing-new");
    expect(stale.pairingLookupIds).not.toContain("pairing-old");
    expect(stale.requestStatusUpdates).toContainEqual(
      expect.objectContaining({ status: "STALE" }),
    );
  });

  it("writes explicit recipientRole on suggestion notices in suggestSessionTime (#1029)", async () => {
    const createdNotices: Array<Record<string, unknown>> = [];
    const cohort = {
      id: "cohort-1",
      planId: "plan-1",
      date: "2026-10-28",
      startMin: 900,
      endMin: 945,
      startsAt: new Date("2026-10-28T07:00:00Z"),
      endsAt: new Date("2026-10-28T07:45:00Z"),
      roomId: "room-1",
      online: false,
      status: "SCHEDULED",
      rescheduled: false,
      sourceInvalidated: false,
      refreshSuppressed: false,
      version: 1,
      sessions: [],
      plan: {
        id: "plan-1",
        termId: "term-1",
        tutorId: "tutor-1",
        tutor: {
          id: "tutor-1",
          status: "ACTIVE",
          user: { id: "tutor-user", email: "tutor@example.test" },
        },
        kind: "REGULAR",
        originalDate: "2026-10-28",
        timeZone: "Asia/Shanghai",
        createdAt: now,
        continuationMembers: [],
        term: { id: "term-1", active: true, startDate: null, endDate: null },
        assignments: [{ pairingId: "pairing-1", subject: "Math", primary: true, tuteeIds: ["tutee-1"] }],
        participants: [
          {
            id: "part-1",
            planId: "plan-1",
            tuteeId: "tutee-1",
            cohortId: "cohort-1",
            status: "SCHEDULED",
            scheduleOverride: false,
            calendarSuppressed: false,
            tutoringPauseSuppressed: false,
            version: 1,
          },
        ],
        cohorts: [],
        requests: [],
      },
    };
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      $executeRaw: vi.fn().mockResolvedValue(0),
      sessionPlanningReceipt: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({}),
      },
      sessionPlanCohort: {
        findUnique: vi.fn().mockResolvedValue(cohort),
        findMany: vi.fn().mockResolvedValue([]),
      },
      sessionPlan: {
        findUniqueOrThrow: vi.fn().mockResolvedValue(cohort.plan),
      },
      sessionPlanAssignment: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      sessionPlanParticipant: {
        findMany: vi.fn().mockResolvedValue([{ tuteeId: "tutee-1" }]),
      },
      sessionPlanExecution: {
        findUnique: vi.fn().mockResolvedValue(null),
      },
      sessionParticipantExecution: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      sessionPlanningSuggestion: {
        create: vi.fn().mockResolvedValue({ id: "sug-1" }),
      },
      sessionNotice: {
        create: vi.fn().mockImplementation(({ data }: { data: Record<string, unknown> }) => {
          createdNotices.push(data);
          return Promise.resolve(data);
        }),
      },
      pairing: {
        findMany: vi.fn().mockImplementation((args?: Parameters<typeof filterMockPairings>[1]) =>
          Promise.resolve(
            filterMockPairings(
              [
                {
                  id: "pairing-1",
                  tutorId: "tutor-1",
                  termId: "term-1",
                  subject: "Math",
                  groupId: null,
                  scheduleConfirmed: true,
                  dayOfWeek: 3,
                  startMin: 900,
                  endMin: 945,
                  roomId: "room-1",
                  roomMode: "FIXED",
                  scheduleEffectiveFrom: null,
                  tutees: [{ tuteeId: "tutee-1", tutee: { status: "ACTIVE" } }],
                },
              ],
              args,
            ),
          ),
        ),
      },
      term: {
        findFirst: vi.fn().mockResolvedValue({ id: "term-1", active: true, startDate: null, endDate: null }),
        findUnique: vi.fn().mockResolvedValue({ id: "term-1", active: true, startDate: null, endDate: null }),
      },
      schoolCalendarDay: { findMany: vi.fn().mockResolvedValue([]) },
      schoolDeparture: { findUnique: vi.fn().mockResolvedValue(null) },
      studentContinuationAssignment: { findMany: vi.fn().mockResolvedValue([]) },
      programCalendarDay: { findMany: vi.fn().mockResolvedValue([]) },
      scheduledProgramRefresh: { findMany: vi.fn().mockResolvedValue([]) },
      room: { findUnique: vi.fn().mockResolvedValue({ id: "room-1", name: "A101", active: true }) },
      roomUnavailability: { findMany: vi.fn().mockResolvedValue([]) },
      roomAllowedSlot: { findMany: vi.fn().mockResolvedValue([]) },
      tutor: { findUnique: vi.fn().mockResolvedValue({ id: "tutor-1", status: "ACTIVE" }) },
      tutee: {
        findUnique: vi.fn().mockResolvedValue({ id: "tutee-1", status: "ACTIVE" }),
        findMany: vi.fn().mockResolvedValue([{ id: "tutee-1", status: "ACTIVE" }]),
      },
      user: {
        findUnique: vi.fn().mockResolvedValue({
          id: "tutee-user",
          email: "tutee@example.test",
          role: "STUDENT",
          tutorId: null,
          studentId: "tutee-1",
          tuteeMember: true,
          tutorAccessRevoked: false,
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
          schoolDeparture: null,
          tutor: null,
          emails: [{ email: "tutee@example.test", verifiedAt: now }],
        }),
        findMany: vi.fn().mockImplementation(({ where }: { where?: { tutorId?: unknown } }) => {
          if (where?.tutorId) {
            return Promise.resolve([
              {
                id: "tutor-user",
                email: "tutor@example.test",
                tutorId: "tutor-1",
                studentId: null,
                suspendedAt: null,
                mergedIntoId: null,
                recoveryVoidedAt: null,
                tutorAccessRevoked: false,
                schoolDeparture: null,
                emails: [{ email: "tutor@example.test", verifiedAt: now }],
              },
            ]);
          }
          return Promise.resolve([
            {
              id: "tutee-user",
              email: "tutee@example.test",
              tutorId: null,
              studentId: "tutee-1",
              tuteeMember: true,
              suspendedAt: null,
              mergedIntoId: null,
              recoveryVoidedAt: null,
              schoolDeparture: null,
              emails: [{ email: "tutee@example.test", verifiedAt: now }],
            },
          ]);
        }),
      },
      studentProfileOwnership: {
        findUnique: vi.fn().mockResolvedValue({ tuteeId: "tutee-1", userId: "tutee-user" }),
        findMany: vi.fn().mockResolvedValue([{ tuteeId: "tutee-1", userId: "tutee-user" }]),
      },
      auditLog: { create: vi.fn().mockResolvedValue({}) },
    };

    await suggestSessionTime(
      tx as unknown as DomainDb,
      { id: "tutee-user", tutorId: null },
      {
        cohortId: "cohort-1",
        expectedVersion: 1,
        date: "2026-10-29",
        startMin: 900,
        roomId: null,
        online: true,
        clientKey: "suggest-1",
      },
    );

    const tutorSuggestionNotice = createdNotices.find(
      (n) => n.recipientUserId === "tutor-user" && n.event === "suggestion",
    );
    const tuteeSuggestionNotice = createdNotices.find(
      (n) => n.recipientUserId === "tutee-user" && n.event === "suggestion",
    );
    expect(tutorSuggestionNotice?.context).toMatchObject({ recipientRole: "tutor" });
    expect(tuteeSuggestionNotice?.context).toMatchObject({ recipientRole: "tutee" });
  });

  it("scopes subjectLabel per tutee across group suggestion, proposal (ONE/ALL), and cohort-update notices and captures responseWindowHours (#1463, #1464)", async () => {
    // 1. Pure helper edge cases (multi-subject tutee, sibling isolation, released continuation exclusion, fail-closed)
    const samplePlan = {
      assignments: [
        { pairingId: "pair-math", subject: "Mathematics", tuteeIds: ["tutee-a"] },
        { pairingId: "pair-chem", subject: "Chemistry", tuteeIds: ["tutee-a"] },
        { pairingId: "pair-phys", subject: "Physics", tuteeIds: ["tutee-b"] },
        { pairingId: "pair-bio", subject: "Biology", tuteeIds: ["tutee-a"] },
      ],
      continuationMembers: [
        { pairingId: "pair-bio", tuteeId: "tutee-a", releasedAt: now },
      ],
    };
    expect(
      resolveSessionNoticeSubjectLabel(samplePlan, "tutee:tutee-a", ["tutee-a", "tutee-b"]),
    ).toBe("Mathematics / Chemistry");
    expect(
      resolveSessionNoticeSubjectLabel(samplePlan, "tutee:tutee-b", ["tutee-a", "tutee-b"]),
    ).toBe("Physics");
    expect(
      resolveSessionNoticeSubjectLabel(samplePlan, "tutee:tutee-unknown", ["tutee-a", "tutee-b"]),
    ).toBe("");
    expect(
      resolveSessionNoticeSubjectLabel(samplePlan, "tutor:tutor-1", ["tutee-a", "tutee-b"]),
    ).toBe("Mathematics / Chemistry / Physics");
    expect(
      resolveSessionNoticeSubjectLabel(samplePlan, "tutor:tutor-1", ["tutee-a"]),
    ).toBe("Mathematics / Chemistry");

    // 2. Shared group cohort fixture: tutee-a (Math + Chem; Bio released) and tutee-b (Physics).
    const makeGroupFixture = () => {
      const createdNotices: Array<Record<string, unknown>> = [];
      const upsertedNotices: Array<Record<string, unknown>> = [];
      const insertedBatchNotices: Array<Record<string, unknown>> = [];

      const plan = {
        id: "plan-group",
        termId: "term-1",
        tutorId: "tutor-1",
        tutor: {
          id: "tutor-1",
          status: "ACTIVE",
          user: { id: "tutor-user", email: "tutor@example.test" },
        },
        kind: "REGULAR",
        originalDate: "2026-10-28",
        timeZone: "Asia/Shanghai",
        createdAt: now,
        sourceFingerprint: "fp-group",
        sourceScheduleFingerprint: "sfp-group",
        continuationMembers: [
          { pairingId: "pair-bio", tuteeId: "tutee-a", releasedAt: now },
        ],
        term: { id: "term-1", active: true, startDate: null, endDate: null },
        assignments: [
          { pairingId: "pair-math", subject: "Mathematics", primary: true, tuteeIds: ["tutee-a"] },
          { pairingId: "pair-chem", subject: "Chemistry", primary: false, tuteeIds: ["tutee-a"] },
          { pairingId: "pair-phys", subject: "Physics", primary: false, tuteeIds: ["tutee-b"] },
          { pairingId: "pair-bio", subject: "Biology", primary: false, tuteeIds: ["tutee-a"] },
        ],
        participants: [
          {
            id: "part-a",
            planId: "plan-group",
            tuteeId: "tutee-a",
            cohortId: "cohort-group",
            status: "SCHEDULED",
            scheduleOverride: false,
            calendarSuppressed: false,
            tutoringPauseSuppressed: false,
            version: 1,
            tutee: { id: "tutee-a", englishName: "Alice", status: "ACTIVE" },
          },
          {
            id: "part-b",
            planId: "plan-group",
            tuteeId: "tutee-b",
            cohortId: "cohort-group",
            status: "SCHEDULED",
            scheduleOverride: false,
            calendarSuppressed: false,
            tutoringPauseSuppressed: false,
            version: 1,
            tutee: { id: "tutee-b", englishName: "Bob", status: "ACTIVE" },
          },
        ],
        cohorts: [],
        requests: [],
      };
      const cohort = {
        id: "cohort-group",
        planId: "plan-group",
        date: "2026-10-28",
        startMin: 900,
        endMin: 945,
        startsAt: new Date("2026-10-28T07:00:00Z"),
        endsAt: new Date("2026-10-28T07:45:00Z"),
        roomId: "room-1",
        online: false,
        status: "SCHEDULED",
        rescheduled: false,
        sourceInvalidated: false,
        refreshSuppressed: false,
        version: 1,
        sessions: [],
        plan,
      };
      const users = [
        {
          id: "tutor-user",
          email: "tutor@example.test",
          role: "TUTOR",
          tutorId: "tutor-1",
          studentId: null,
          tuteeMember: false,
          tutorAccessRevoked: false,
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
          schoolDeparture: null,
          emails: [{ email: "tutor@example.test", verifiedAt: now }],
        },
        {
          id: "user-a",
          email: "alice@example.test",
          role: "STUDENT",
          tutorId: null,
          studentId: "tutee-a",
          tuteeMember: true,
          tutorAccessRevoked: false,
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
          schoolDeparture: null,
          emails: [{ email: "alice@example.test", verifiedAt: now }],
        },
        {
          id: "user-b",
          email: "bob@example.test",
          role: "STUDENT",
          tutorId: null,
          studentId: "tutee-b",
          tuteeMember: true,
          tutorAccessRevoked: false,
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
          schoolDeparture: null,
          emails: [{ email: "bob@example.test", verifiedAt: now }],
        },
      ];
      const ownerships = [
        { tuteeId: "tutee-a", userId: "user-a" },
        { tuteeId: "tutee-b", userId: "user-b" },
      ];
      const pairings = [
        {
          id: "pair-math",
          tutorId: "tutor-1",
          termId: "term-1",
          subject: "Mathematics",
          groupId: "grp-1",
          scheduleConfirmed: true,
          dayOfWeek: 4, // Thursday (for applyNewSessionSchedule) / matches effective
          startMin: 960,
          endMin: 1005,
          roomId: "room-1",
          roomMode: "FIXED",
          scheduleEffectiveFrom: "2026-11-02",
          tutees: [{ tuteeId: "tutee-a", tutee: { status: "ACTIVE" } }],
        },
        {
          id: "pair-chem",
          tutorId: "tutor-1",
          termId: "term-1",
          subject: "Chemistry",
          groupId: "grp-1",
          scheduleConfirmed: true,
          dayOfWeek: 4,
          startMin: 960,
          endMin: 1005,
          roomId: "room-1",
          roomMode: "FIXED",
          scheduleEffectiveFrom: "2026-11-02",
          tutees: [{ tuteeId: "tutee-a", tutee: { status: "ACTIVE" } }],
        },
        {
          id: "pair-phys",
          tutorId: "tutor-1",
          termId: "term-1",
          subject: "Physics",
          groupId: "grp-1",
          scheduleConfirmed: true,
          dayOfWeek: 4,
          startMin: 960,
          endMin: 1005,
          roomId: "room-1",
          roomMode: "FIXED",
          scheduleEffectiveFrom: "2026-11-02",
          tutees: [{ tuteeId: "tutee-b", tutee: { status: "ACTIVE" } }],
        },
        {
          id: "pair-bio",
          tutorId: "tutor-1",
          termId: "term-1",
          subject: "Biology",
          groupId: "grp-1",
          scheduleConfirmed: true,
          dayOfWeek: 4,
          startMin: 960,
          endMin: 1005,
          roomId: "room-1",
          roomMode: "FIXED",
          scheduleEffectiveFrom: "2026-11-02",
          tutees: [],
        },
      ];
      let savedRequest: Record<string, unknown> | null = null;
      const tx = {
        $queryRaw: vi.fn().mockResolvedValue([]),
        $executeRaw: vi.fn().mockResolvedValue(0),
        sessionPlanningReceipt: {
          findUnique: vi.fn().mockResolvedValue(null),
          create: vi.fn().mockResolvedValue({}),
        },
        sessionPlanCohort: {
          findUnique: vi.fn().mockResolvedValue(cohort),
          findFirst: vi.fn().mockResolvedValue(null),
          findMany: vi.fn().mockResolvedValue([]),
          update: vi.fn().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
            ...cohort,
            ...data,
            version: cohort.version + 1,
          })),
        },
        sessionPlan: {
          findUniqueOrThrow: vi.fn().mockResolvedValue(plan),
        },
        sessionPlanAssignment: {
          findMany: vi.fn().mockResolvedValue([]),
        },
        sessionPlanParticipant: {
          findMany: vi.fn().mockResolvedValue(plan.participants),
          update: vi.fn().mockResolvedValue({}),
          updateMany: vi.fn().mockResolvedValue({ count: 2 }),
        },
        sessionPlanExecution: { findUnique: vi.fn().mockResolvedValue(null) },
        sessionParticipantExecution: { findMany: vi.fn().mockResolvedValue([]) },
        sessionResponseExecution: { findMany: vi.fn().mockResolvedValue([]) },
        sessionPlanningSuggestion: {
          create: vi.fn().mockResolvedValue({ id: "sug-group" }),
        },
        sessionPlanningRequest: {
          findMany: vi.fn().mockResolvedValue([]),
          count: vi.fn().mockResolvedValue(0),
          create: vi.fn().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
            savedRequest = {
              id: "req-group",
              version: 1,
              status: "PENDING",
              stage: 1,
              currentOfferId: null,
              rejectionKeys: [],
              offers: [],
              plan,
              ...data,
            };
            return savedRequest;
          }),
          update: vi.fn().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
            if (savedRequest) {
              Object.assign(savedRequest, data, { version: Number(savedRequest.version) + 1 });
            }
            return savedRequest;
          }),
          findUnique: vi.fn().mockImplementation(async () => savedRequest),
        },
        sessionPlanningOffer: {
          create: vi.fn().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
            const responsesData = (
              (data.responses as { create: Array<Record<string, unknown>> } | undefined)?.create ?? []
            ).map((r, index) => ({ id: `resp-${index + 1}`, ...r }));
            const offer = {
              id: (data.id as string | undefined) ?? "offer-group-1",
              ...data,
              responses: responsesData,
            };
            if (savedRequest) {
              savedRequest.offers = [offer];
              savedRequest.currentOfferId = offer.id;
            }
            return offer;
          }),
        },
        sessionNotice: {
          findFirst: vi.fn().mockResolvedValue(null),
          findMany: vi.fn().mockResolvedValue([]),
          count: vi.fn().mockResolvedValue(0),
          create: vi.fn().mockImplementation(({ data }: { data: Record<string, unknown> }) => {
            createdNotices.push(data);
            return Promise.resolve(data);
          }),
          upsert: vi.fn().mockImplementation(({ create }: { create: Record<string, unknown> }) => {
            upsertedNotices.push(create);
            return Promise.resolve(create);
          }),
          createMany: vi.fn().mockImplementation(({ data }: { data: Array<Record<string, unknown>> }) => {
            insertedBatchNotices.push(...data);
            return Promise.resolve({ count: data.length });
          }),
        },
        pairing: {
          findUnique: vi.fn().mockImplementation(async ({ where }: { where: { id: string } }) =>
            pairings.find((p) => p.id === where.id) ?? null,
          ),
          findMany: vi.fn().mockImplementation((args?: Parameters<typeof filterMockPairings>[1]) =>
            Promise.resolve(filterMockPairings(pairings, args)),
          ),
        },
        term: {
          findFirst: vi.fn().mockResolvedValue({ id: "term-1", active: true, startDate: null, endDate: null }),
          findUnique: vi.fn().mockResolvedValue({ id: "term-1", active: true, startDate: null, endDate: null }),
        },
        programSettings: {
          findUnique: vi.fn().mockResolvedValue({
            timeZone: "Asia/Shanghai",
            sessionResponseWindowHours: 12,
          }),
        },
        schoolCalendarDay: { findMany: vi.fn().mockResolvedValue([]) },
        schoolDeparture: { findUnique: vi.fn().mockResolvedValue(null) },
        studentContinuationAssignment: { findMany: vi.fn().mockResolvedValue([]) },
        programCalendarDay: { findMany: vi.fn().mockResolvedValue([]) },
        scheduledProgramRefresh: { findMany: vi.fn().mockResolvedValue([]) },
        room: {
          findUnique: vi.fn().mockResolvedValue({ id: "room-1", name: "A101", active: true }),
          findMany: vi.fn().mockResolvedValue([{ id: "room-1", name: "A101" }]),
        },
        roomUnavailability: { findMany: vi.fn().mockResolvedValue([]) },
        roomAllowedSlot: { findMany: vi.fn().mockResolvedValue([]) },
        tutor: { findUnique: vi.fn().mockResolvedValue({ id: "tutor-1", status: "ACTIVE" }) },
        tutee: {
          findUnique: vi.fn().mockImplementation(async ({ where }: { where: { id: string } }) => ({
            id: where.id,
            status: "ACTIVE",
          })),
          findMany: vi.fn().mockResolvedValue([
            { id: "tutee-a", status: "ACTIVE" },
            { id: "tutee-b", status: "ACTIVE" },
          ]),
        },
        user: {
          findUnique: vi.fn().mockImplementation(async ({ where }: { where: { id: string } }) =>
            users.find((u) => u.id === where.id) ?? null,
          ),
          findMany: vi.fn().mockImplementation(
            async ({ where }: { where?: { tutorId?: unknown; OR?: Array<{ id?: { in: string[] }; studentId?: { in: string[] } }> } }) => {
              if (where?.tutorId) return [users[0]!];
              if (where?.OR) {
                return users.filter((u) =>
                  where.OR!.some(
                    (cond) =>
                      cond.id?.in.includes(u.id) === true ||
                      (u.studentId !== null && cond.studentId?.in.includes(u.studentId) === true),
                  ),
                );
              }
              return users;
            },
          ),
        },
        studentProfileOwnership: {
          findUnique: vi.fn().mockImplementation(async ({ where }: { where: { tuteeId: string } }) =>
            ownerships.find((o) => o.tuteeId === where.tuteeId) ?? null,
          ),
          findMany: vi.fn().mockImplementation(async ({ where }: { where: { tuteeId: { in: string[] } } }) =>
            ownerships.filter((o) => where.tuteeId.in.includes(o.tuteeId)),
          ),
        },
        auditLog: { create: vi.fn().mockResolvedValue({}) },
      };
      return { tx, createdNotices, upsertedNotices, insertedBatchNotices };
    };

    // 2a. Suggestion notice: tutee-a sees only Math/Chem (never Physics or released Bio); tutor sees Math/Chem/Physics.
    mocks.ownedStudentIds.mockResolvedValue(["tutee-a"]);
    const suggestFx = makeGroupFixture();
    await suggestSessionTime(
      suggestFx.tx as unknown as DomainDb,
      { id: "user-a", tutorId: null },
      {
        cohortId: "cohort-group",
        expectedVersion: 1,
        date: "2026-10-30",
        startMin: 900,
        roomId: null,
        online: true,
        clientKey: "suggest-group",
      },
    );
    expect(
      suggestFx.createdNotices.find((n) => n.recipientUserId === "user-a")?.context,
    ).toMatchObject({ subjectLabel: "Mathematics / Chemistry" });
    expect(
      suggestFx.createdNotices.find((n) => n.recipientUserId === "tutor-user")?.context,
    ).toMatchObject({ subjectLabel: "Mathematics / Chemistry / Physics" });

    // 2b. Proposal (scope: "ALL"): each tutee sees only own active subjects; tutor sees active union; responseWindowHours=12 captured.
    const proposeAllFx = makeGroupFixture();
    await proposeSession(
      proposeAllFx.tx as unknown as DomainDb,
      { id: "tutor-user", tutorId: "tutor-1" },
      {
        cohortId: "cohort-group",
        expectedVersion: 1,
        scope: "ALL",
        kind: "RESCHEDULE",
        date: "2026-10-30",
        startMin: 900,
        roomId: null,
        online: true,
        clientKey: "propose-all",
      },
    );
    expect(
      proposeAllFx.upsertedNotices.find((n) => n.recipientUserId === "user-a")?.context,
    ).toMatchObject({
      subjectLabel: "Mathematics / Chemistry",
      responseWindowHours: 12,
    });
    expect(
      proposeAllFx.upsertedNotices.find((n) => n.recipientUserId === "user-b")?.context,
    ).toMatchObject({
      subjectLabel: "Physics",
      responseWindowHours: 12,
    });
    expect(
      proposeAllFx.upsertedNotices.find((n) => n.recipientUserId === "tutor-user")?.context,
    ).toMatchObject({
      subjectLabel: "Mathematics / Chemistry / Physics",
      responseWindowHours: 12,
    });

    // 2c. Proposal (scope: "ONE" for tutee-b): both tutee-b and tutor see Physics (never sibling Math/Chem or released Bio).
    const proposeOneFx = makeGroupFixture();
    await proposeSession(
      proposeOneFx.tx as unknown as DomainDb,
      { id: "tutor-user", tutorId: "tutor-1" },
      {
        cohortId: "cohort-group",
        expectedVersion: 1,
        scope: "ONE",
        tuteeId: "tutee-b",
        kind: "RESCHEDULE",
        date: "2026-10-30",
        startMin: 900,
        roomId: null,
        online: true,
        clientKey: "propose-one",
      },
    );
    expect(
      proposeOneFx.upsertedNotices.find((n) => n.recipientUserId === "user-b")?.context,
    ).toMatchObject({ subjectLabel: "Physics", responseWindowHours: 12 });
    expect(
      proposeOneFx.upsertedNotices.find((n) => n.recipientUserId === "tutor-user")?.context,
    ).toMatchObject({ subjectLabel: "Physics", responseWindowHours: 12 });
    expect(
      proposeOneFx.upsertedNotices.find((n) => n.recipientUserId === "user-a"),
    ).toBeUndefined();

    // 2d. Cohort-update notice (applyNewSessionSchedule -> notifyPlanChange): each tutee sees own active subjects; tutor sees active union.
    const updateFx = makeGroupFixture();
    await applyNewSessionSchedule(
      updateFx.tx as unknown as DomainDb,
      { id: "tutor-user", tutorId: "tutor-1" },
      {
        cohortId: "cohort-group",
        expectedVersion: 1,
        clientKey: "apply-group",
      },
    );
    expect(
      updateFx.insertedBatchNotices.find((n) => n.recipientUserId === "user-a")?.context,
    ).toMatchObject({ subjectLabel: "Mathematics / Chemistry" });
    expect(
      updateFx.insertedBatchNotices.find((n) => n.recipientUserId === "user-b")?.context,
    ).toMatchObject({ subjectLabel: "Physics" });
    expect(
      updateFx.insertedBatchNotices.find((n) => n.recipientUserId === "tutor-user")?.context,
    ).toMatchObject({ subjectLabel: "Mathematics / Chemistry / Physics" });

    // 2e. Cancellation proposal (proposeSessionCancellation): captures responseWindowHours=12 & scopes subjectLabel per tutee.
    const cancelFx = makeGroupFixture();
    // Override plan.kind = EXTRA and session.count = 0 so cancellation proposal is allowed.
    const extraCohort = (await cancelFx.tx.sessionPlanCohort.findUnique()) as Record<string, unknown>;
    (extraCohort.plan as Record<string, unknown>).kind = "EXTRA";
    (cancelFx.tx as Record<string, unknown>).session = { count: vi.fn().mockResolvedValue(0) };
    await proposeSessionCancellation(
      cancelFx.tx as unknown as DomainDb,
      { id: "tutor-user", tutorId: "tutor-1" },
      {
        cohortId: "cohort-group",
        expectedVersion: 1,
        scope: "ALL",
        clientKey: "cancel-all",
      },
    );
    expect(
      cancelFx.upsertedNotices.find((n) => n.recipientUserId === "user-a")?.context,
    ).toMatchObject({
      kind: "CANCEL",
      subjectLabel: "Mathematics / Chemistry",
      responseWindowHours: 12,
    });
    expect(
      cancelFx.upsertedNotices.find((n) => n.recipientUserId === "user-b")?.context,
    ).toMatchObject({
      kind: "CANCEL",
      subjectLabel: "Physics",
      responseWindowHours: 12,
    });
    expect(
      cancelFx.upsertedNotices.find((n) => n.recipientUserId === "tutor-user")?.context,
    ).toMatchObject({
      kind: "CANCEL",
      subjectLabel: "Mathematics / Chemistry / Physics",
      responseWindowHours: 12,
    });
  });

  it("honors admittedResponseWindowHours in markSessionResponseDelivered and preserves governing window on auto-accept notices (#1464)", async () => {
    const updatedDeadlines: Array<Date | null> = [];
    const responseDeliveredAt = new Date("2026-10-26T04:00:00Z");
    const cohort = {
      id: "cohort-1",
      planId: "plan-1",
      date: "2026-10-30",
      startMin: 900,
      endMin: 945,
      startsAt: new Date("2026-10-30T07:00:00Z"),
      endsAt: new Date("2026-10-30T07:45:00Z"),
      roomId: "room-1",
      online: false,
      status: "SCHEDULED",
      rescheduled: false,
      sourceInvalidated: false,
      refreshSuppressed: false,
      version: 1,
      sessions: [],
      plan: {
        id: "plan-1",
        termId: "term-1",
        tutorId: "tutor-1",
        tutor: {
          id: "tutor-1",
          status: "ACTIVE",
          user: {
            id: "tutor-user",
            email: "tutor@example.test",
            role: "TUTOR",
            tutorId: "tutor-1",
            tutorAccessRevoked: false,
            suspendedAt: null,
            mergedIntoId: null,
            recoveryVoidedAt: null,
          },
        },
        kind: "REGULAR",
        originalDate: "2026-10-30",
        timeZone: "Asia/Shanghai",
        createdAt: now,
        continuationMembers: [],
        term: { id: "term-1", active: true, startDate: null, endDate: null },
        assignments: [{ pairingId: "pair-1", subject: "Math", primary: true, tuteeIds: ["tutee-1"] }],
        participants: [
          {
            id: "part-1",
            planId: "plan-1",
            tuteeId: "tutee-1",
            cohortId: "cohort-1",
            status: "SCHEDULED",
            scheduleOverride: false,
            calendarSuppressed: false,
            tutoringPauseSuppressed: false,
            version: 1,
          },
        ],
      },
    };
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      $executeRaw: vi.fn().mockResolvedValue(0),
      sessionPlanningResponse: {
        findUnique: vi.fn().mockResolvedValue({
          id: "resp-1",
          offerId: "offer-1",
          state: "PENDING",
          deliveredAt: null,
          deadline: null,
          offer: {
            id: "offer-1",
            date: "2026-10-31",
            startsAt: new Date("2026-10-31T07:00:00Z"),
            endsAt: new Date("2026-10-31T07:45:00Z"),
            cutoffAt: new Date("2026-10-31T05:00:00Z"),
            request: {
              id: "req-1",
              cohortId: "cohort-1",
              kind: "RESCHEDULE",
              status: "PENDING",
              currentOfferId: "offer-1",
              plan: { termId: "term-1" },
            },
          },
        }),
        update: vi.fn().mockImplementation(async ({ data }: { data: { deadline: Date | null } }) => {
          updatedDeadlines.push(data.deadline);
          return {};
        }),
      },
      sessionPlanCohort: { findUnique: vi.fn().mockResolvedValue(cohort) },
      scheduledProgramRefresh: { findMany: vi.fn().mockResolvedValue([]) },
      programCalendarDay: { findMany: vi.fn().mockResolvedValue([]) },
      sessionNotice: { count: vi.fn().mockResolvedValue(0) },
      // Live setting was lowered to 12h, but admittedResponseWindowHours=48 must win!
      programSettings: { findUnique: vi.fn().mockResolvedValue({ sessionResponseWindowHours: 12 }) },
    };

    const ok = await markSessionResponseDelivered(
      tx as unknown as Parameters<typeof markSessionResponseDelivered>[0],
      "resp-1",
      responseDeliveredAt,
      false,
      48,
    );
    expect(ok).toBe(true);
    expect(updatedDeadlines[0]?.getTime()).toBe(
      responseDeliveredAt.getTime() + 48 * 3_600_000,
    );

    // Verify settleRequest -> response_autoaccepted uses the offer's admitted notice window (12h)
    // even after live ProgramTimingSettings was raised to 48h.
    const autoNotices: Array<Record<string, unknown>> = [];
    const autoOffer = {
      id: "offer-auto",
      date: "2026-10-31",
      startMin: 900,
      endMin: 945,
      startsAt: new Date("2026-10-31T07:00:00Z"),
      endsAt: new Date("2026-10-31T07:45:00Z"),
      cutoffAt: new Date("2026-10-31T05:00:00Z"),
      roomId: null,
      online: true,
      responses: [
        {
          id: "r-tutor",
          actorKey: "tutor:tutor-1",
          actorUserId: "tutor-user",
          state: "ACCEPTED",
          acceptedBy: "AUTHOR",
          deliveredAt: null,
          deadline: null,
        },
        {
          id: "r-a",
          actorKey: "tutee:tutee-1",
          actorUserId: "user-1",
          state: "PENDING",
          acceptedBy: null,
          deliveredAt: new Date("2026-10-25T10:00:00Z"),
          deadline: new Date("2026-10-25T22:00:00Z"), // 12h window elapsed before now
        },
        {
          id: "r-b",
          actorKey: "tutee:tutee-2",
          actorUserId: "user-2",
          state: "PENDING",
          acceptedBy: null,
          deliveredAt: new Date("2026-10-26T00:00:00Z"),
          deadline: new Date("2026-10-26T12:00:00Z"), // still pending -> request stays PENDING
        },
      ],
    };
    const autoPlan = {
      ...cohort.plan,
      assignments: [
        { pairingId: "pair-1", subject: "Math", primary: true, tuteeIds: ["tutee-1"] },
        { pairingId: "pair-2", subject: "Physics", primary: false, tuteeIds: ["tutee-2"] },
      ],
      participants: [
        ...cohort.plan.participants,
        {
          id: "part-2",
          planId: "plan-1",
          tuteeId: "tutee-2",
          cohortId: "cohort-1",
          status: "SCHEDULED",
          scheduleOverride: false,
          calendarSuppressed: false,
          tutoringPauseSuppressed: false,
          version: 1,
        },
      ],
    };
    const autoRequest = {
      id: "req-auto",
      version: 1,
      planId: "plan-1",
      cohortId: "cohort-1",
      kind: "RESCHEDULE",
      scope: "ALL",
      status: "PENDING",
      stage: 1,
      currentOfferId: "offer-auto",
      participantIds: ["tutee-1", "tutee-2"],
      rejectionKeys: [],
      updatedAt: new Date("2026-10-25T00:00:00Z"),
      offers: [autoOffer],
      plan: autoPlan,
    };
    const sweepTx: Record<string, unknown> = {
      $queryRaw: vi.fn().mockImplementation(
        async (
          strings: TemplateStringsArray | { strings: readonly string[] },
        ) => {
          const sql =
            "strings" in strings
              ? strings.strings.join("?")
              : strings.join("?");
        if (sql.includes("scheduling_verify_maintenance_triggers")) {
          return [
            {
              valid: true,
              id: "program",
              settlementVersion: SCHEDULING_MAINTENANCE_VERSION,
              settlementBatchActive: false,
              stateRevision: "1",
              eventIds: [],
              retryPending: false,
            },
          ];
        }
        if (sql.includes('FROM "SessionPlanningRequest"')) {
          return [{ id: "req-auto" }];
        }
        return [];
      }),
      $executeRaw: vi.fn().mockResolvedValue(0),
      $transaction: vi.fn(async (fn: (client: unknown) => Promise<unknown>) => fn(sweepTx)),
      schedulingMaintenanceState: {
        findUnique: vi.fn().mockResolvedValue({ id: "program", settlementVersion: SCHEDULING_MAINTENANCE_VERSION, settlementBatchActive: false }),
      },
      schedulingDirtyEvent: {
        findMany: vi.fn().mockResolvedValue([]),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      pairingExecutionSuccessor: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      sessionPlanningRequest: {
        findMany: vi.fn().mockResolvedValue([{ id: "req-auto" }]),
        findUnique: vi.fn().mockImplementation(async () => autoRequest),
        update: vi.fn().mockImplementation(async () => {
          autoRequest.version += 1;
          return autoRequest;
        }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      sessionPlanningResponse: {
        updateMany: vi.fn().mockImplementation(async () => {
          autoOffer.responses[1]!.state = "ACCEPTED";
          autoOffer.responses[1]!.acceptedBy = "TIMEOUT";
          return { count: 1 };
        }),
      },
      sessionPlan: { findUniqueOrThrow: vi.fn().mockResolvedValue(autoPlan) },
      sessionPlanCohort: { findUnique: vi.fn().mockResolvedValue({ ...cohort, plan: autoPlan }) },
      sessionPlanExecution: { findUnique: vi.fn().mockResolvedValue(null) },
      sessionParticipantExecution: { findMany: vi.fn().mockResolvedValue([]) },
      sessionResponseExecution: { findMany: vi.fn().mockResolvedValue([]) },
      scheduledProgramRefresh: { findMany: vi.fn().mockResolvedValue([]) },
      programCalendarDay: { findMany: vi.fn().mockResolvedValue([]) },
      schoolCalendarDay: { findMany: vi.fn().mockResolvedValue([]) },
      schoolDeparture: { findUnique: vi.fn().mockResolvedValue(null) },
      auditLog: { create: vi.fn().mockResolvedValue({}) },
      studentContinuationAssignment: { findMany: vi.fn().mockResolvedValue([]) },
      pairing: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "pair-1",
            tutorId: "tutor-1",
            termId: "term-1",
            subject: "Math",
            groupId: "grp-1",
            tutees: [{ tuteeId: "tutee-1" }],
          },
          {
            id: "pair-2",
            tutorId: "tutor-1",
            termId: "term-1",
            subject: "Physics",
            groupId: "grp-1",
            tutees: [{ tuteeId: "tutee-2" }],
          },
        ]),
      },
      tutor: { findUnique: vi.fn().mockResolvedValue({ id: "tutor-1", status: "ACTIVE" }) },
      tutee: { findUnique: vi.fn().mockResolvedValue({ status: "ACTIVE" }) },
      user: {
        findUnique: vi.fn().mockImplementation(async ({ where }: { where: { id: string } }) => ({
          id: where.id,
          email: `${where.id}@example.test`,
          role: "STUDENT",
          tuteeMember: true,
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
        })),
        findMany: vi.fn().mockResolvedValue([
          { id: "user-1", email: "user-1@example.test", studentId: "tutee-1" },
          { id: "user-2", email: "user-2@example.test", studentId: "tutee-2" },
        ]),
      },
      studentProfileOwnership: {
        findUnique: vi.fn().mockImplementation(async ({ where }: { where: { tuteeId: string } }) => ({
          tuteeId: where.tuteeId,
          userId: where.tuteeId === "tutee-1" ? "user-1" : "user-2",
        })),
        findMany: vi.fn().mockResolvedValue([
          { tuteeId: "tutee-1", userId: "user-1" },
          { tuteeId: "tutee-2", userId: "user-2" },
        ]),
      },
      sessionNotice: {
        count: vi.fn().mockResolvedValue(0),
        findFirst: vi.fn().mockImplementation(async ({ where }: { where?: { offerId?: string } }) =>
          where?.offerId === "offer-auto"
            ? { context: { responseWindowHours: 12 } }
            : { context: { originalStartsAt: cohort.startsAt.toISOString() } },
        ),
        upsert: vi.fn().mockImplementation(async ({ create }: { create: Record<string, unknown> }) => {
          autoNotices.push(create);
          return create;
        }),
      },
      // Live setting was raised to 48h, but admitted offer window (12h) must govern!
      programSettings: { findUnique: vi.fn().mockResolvedValue({ sessionResponseWindowHours: 48 }) },
    };

    await sweepSessionPlanning(sweepTx as unknown as DomainDb, now);
    const autoForTutee1 = autoNotices.find(
      (n) => n.event === "response_autoaccepted" && n.recipientUserId === "user-1",
    );
    expect(autoForTutee1?.context).toMatchObject({
      responseWindowHours: 12,
      subjectLabel: "Math",
    });
  });

  it("preserves the just-released pairing subject on release cancellation and excludes released pairings from active agenda cohorts (#1463)", async () => {
    // 1. syncContinuationPlanMembership release cancellation preserves the just-released pairing's subject
    //    while still excluding previously-released pairings and sibling subjects.
    const insertedReleaseNotices: Array<Record<string, unknown>> = [];
    const basePlan = {
      id: "plan-rel",
      generationKey: "term-1:tutor-1:2026-10-30:continuation:0",
      termId: "term-1",
      tutorId: "tutor-1",
      tutor: { id: "tutor-1", status: "ACTIVE", user: { id: "tutor-user", email: "tutor@example.test" } },
      kind: "REGULAR",
      originalDate: "2026-10-30",
      timeZone: "Asia/Shanghai",
      assignments: [
        { pairingId: "pair-prior-released", subject: "History", primary: false, tuteeIds: ["tutee-a"] },
        { pairingId: "pair-releasing", subject: "Chemistry", primary: true, tuteeIds: ["tutee-a"] },
        { pairingId: "pair-sibling", subject: "Physics", primary: false, tuteeIds: ["tutee-b"] },
      ],
      continuationMembers: [
        { pairingId: "pair-prior-released", tuteeId: "tutee-a", releasedAt: new Date("2026-10-20T00:00:00Z") },
        { pairingId: "pair-releasing", tuteeId: "tutee-a", releasedAt: now },
      ],
      participants: [
        { id: "part-a", planId: "plan-rel", cohortId: "cohort-rel", tuteeId: "tutee-a", status: "SCHEDULED" },
        { id: "part-b", planId: "plan-rel", cohortId: "cohort-rel", tuteeId: "tutee-b", status: "SCHEDULED" },
      ],
      cohorts: [
        {
          id: "cohort-rel",
          planId: "plan-rel",
          date: "2026-10-30",
          startMin: 900,
          endMin: 945,
          startsAt: new Date("2026-10-30T07:00:00Z"),
          endsAt: new Date("2026-10-30T07:45:00Z"),
          roomId: null,
          online: false,
          status: "SCHEDULED",
          version: 1,
        },
      ],
    };
    const relTx = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      $executeRaw: vi.fn().mockResolvedValue(0),
      sessionPlan: {
        findMany: vi.fn().mockResolvedValue([basePlan]),
        findUniqueOrThrow: vi.fn().mockResolvedValue(basePlan),
      },
      sessionPlanExecution: { findUnique: vi.fn().mockResolvedValue(null) },
      sessionParticipantExecution: { findMany: vi.fn().mockResolvedValue([]) },
      sessionPlanContinuationMember: { upsert: vi.fn().mockResolvedValue({}) },
      sessionPlanParticipant: {
        update: vi.fn().mockResolvedValue({}),
        count: vi.fn().mockResolvedValue(1),
      },
      sessionPlanCohort: {
        update: vi.fn().mockResolvedValue({ ...basePlan.cohorts[0], version: 2 }),
      },
      sessionTuteeExcuse: { findMany: vi.fn().mockResolvedValue([]) },
      sessionPlanningRequest: { findMany: vi.fn().mockResolvedValue([]) },
      sessionNotice: {
        findMany: vi.fn().mockResolvedValue([]),
        createMany: vi.fn().mockImplementation(async ({ data }: { data: Array<Record<string, unknown>> }) => {
          insertedReleaseNotices.push(...data);
          return { count: data.length };
        }),
      },
      programCalendarDay: { findMany: vi.fn().mockResolvedValue([]) },
      schoolCalendarDay: { findMany: vi.fn().mockResolvedValue([]) },
      studentProfileOwnership: {
        findMany: vi.fn().mockResolvedValue([{ tuteeId: "tutee-a", userId: "user-a" }]),
      },
      user: {
        findMany: vi.fn().mockResolvedValue([{ id: "user-a", email: "alice@example.test", studentId: "tutee-a" }]),
      },
    };

    await syncContinuationPlanMembership(
      relTx as unknown as Parameters<typeof syncContinuationPlanMembership>[0],
      {
        assignmentId: "assign-releasing",
        pairingId: "pair-releasing",
        tuteeId: "tutee-a",
        joinedAt: new Date("2026-10-01T00:00:00Z"),
        releasedAt: now,
      },
      now,
    );
    expect(
      insertedReleaseNotices.find((n) => n.recipientUserId === "user-a")?.context,
    ).toMatchObject({ subjectLabel: "Chemistry" });
    expect(
      insertedReleaseNotices.find((n) => n.recipientUserId === "tutor-user")?.context,
    ).toMatchObject({ subjectLabel: "Chemistry" });

    // 2. readSessionAgenda active view excludes released pairing from tutee's cohort subjects/pairingIds.
    mocks.ownedStudentIds.mockResolvedValue(["tutee-a"]);
    const agendaPlan = {
      id: "plan-agenda",
      termId: "term-1",
      tutorId: "tutor-1",
      tutor: { id: "tutor-1", englishName: "Tutor One", user: { id: "tutor-user", email: "tutor@example.test" } },
      kind: "REGULAR",
      originalDate: "2026-10-30",
      timeZone: "Asia/Shanghai",
      term: { id: "term-1", active: true, startDate: null, endDate: null },
      assignments: [
        { pairingId: "pair-math", subject: "Mathematics", primary: true, tuteeIds: ["tutee-a"] },
        { pairingId: "pair-bio", subject: "Biology", primary: false, tuteeIds: ["tutee-a"] },
        { pairingId: "pair-phys", subject: "Physics", primary: false, tuteeIds: ["tutee-b"] },
      ],
      continuationMembers: [
        { pairingId: "pair-bio", tuteeId: "tutee-a", releasedAt: now },
      ],
      participants: [
        {
          id: "part-a",
          planId: "plan-agenda",
          cohortId: "cohort-agenda",
          tuteeId: "tutee-a",
          status: "SCHEDULED",
          scheduleOverride: false,
          calendarSuppressed: false,
          tutoringPauseSuppressed: false,
          tutee: { id: "tutee-a", englishName: "Alice" },
        },
        {
          id: "part-b",
          planId: "plan-agenda",
          cohortId: "cohort-agenda",
          tuteeId: "tutee-b",
          status: "SCHEDULED",
          scheduleOverride: false,
          calendarSuppressed: false,
          tutoringPauseSuppressed: false,
          tutee: { id: "tutee-b", englishName: "Bob" },
        },
      ],
    };
    const agendaCohort = {
      id: "cohort-agenda",
      planId: "plan-agenda",
      date: "2026-10-30",
      startMin: 900,
      endMin: 945,
      startsAt: new Date("2026-10-30T07:00:00Z"),
      endsAt: new Date("2026-10-30T07:45:00Z"),
      roomId: null,
      online: false,
      status: "SCHEDULED",
      rescheduled: false,
      sourceInvalidated: false,
      refreshSuppressed: false,
      version: 1,
      sessions: [],
      participants: agendaPlan.participants,
      plan: agendaPlan,
    };
    const agendaTx: Record<string, unknown> = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      $executeRaw: vi.fn().mockResolvedValue(0),
      $transaction: vi.fn(async (fn: (client: unknown) => Promise<unknown>) => fn(agendaTx)),
      programSettings: { findUnique: vi.fn().mockResolvedValue({ timeZone: "Asia/Shanghai" }) },
      user: {
        findUnique: vi.fn().mockResolvedValue({
          id: "user-a",
          email: "alice@example.test",
          role: "STUDENT",
          tutorId: null,
          tuteeMember: true,
          tutorAccessRevoked: false,
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
        }),
      },
      tutee: {
        findMany: vi.fn().mockResolvedValue([{ id: "tutee-a", englishName: "Alice" }]),
      },
      tutor: { findMany: vi.fn().mockResolvedValue([]) },
      sessionPlanParticipant: {
        findMany: vi.fn().mockResolvedValue([{ id: "part-a", tuteeId: "tutee-a" }]),
      },
      sessionParticipantExecution: { findMany: vi.fn().mockResolvedValue([]) },
      sessionPlanExecution: { findMany: vi.fn().mockResolvedValue([]) },
      sessionResponseExecution: { findMany: vi.fn().mockResolvedValue([]) },
      sessionPlanCohort: { findMany: vi.fn().mockResolvedValue([agendaCohort]) },
      sessionPlanningRequest: { findMany: vi.fn().mockResolvedValue([]) },
      sessionPlanningSuggestion: { findMany: vi.fn().mockResolvedValue([]) },
      sessionTuteeExcuse: { findMany: vi.fn().mockResolvedValue([]) },
      sessionNotice: { findMany: vi.fn().mockResolvedValue([]) },
      room: { findMany: vi.fn().mockResolvedValue([]) },
      schoolCalendarDay: { findMany: vi.fn().mockResolvedValue([]) },
      programCalendarDay: { findMany: vi.fn().mockResolvedValue([]) },
      scheduledProgramRefresh: { findMany: vi.fn().mockResolvedValue([]) },
      pairing: { findMany: vi.fn().mockResolvedValue([]) },
      session: { findMany: vi.fn().mockResolvedValue([]) },
    };

    const agenda = await readSessionAgenda(
      agendaTx as unknown as DomainDb,
      { id: "user-a", tutorId: null },
      "tutee",
      now,
    );
    expect(agenda.cohorts).toHaveLength(1);
    expect(agenda.cohorts[0]?.subjects).toEqual(["Mathematics"]);
    expect(agenda.cohorts[0]?.pairingIds).toEqual(["pair-math"]);
  });

  it("excludes obsolete suggestions whose cohort version advanced (including past the 100-row page boundary) (#1504)", async () => {
    const now = new Date("2026-10-26T00:00:00Z");
    const plan = {
      id: "plan-split-sugg",
      tutorId: "tutor-1",
      tutor: { id: "tutor-1", englishName: "Tutor One" },
      termId: "term-1",
      kind: "REGULAR",
      timeZone: "Asia/Shanghai",
      durationMin: 45,
      assignments: [
        { pairingId: "pair-1", subject: "Mathematics", primary: true, tuteeIds: ["tutee-a", "tutee-b"] },
      ],
      continuationMembers: [],
      participants: [
        {
          id: "part-b",
          planId: "plan-split-sugg",
          cohortId: "cohort-split-v2",
          tuteeId: "tutee-b",
          status: "SCHEDULED",
          scheduleOverride: false,
          calendarSuppressed: false,
          tutoringPauseSuppressed: false,
          tutee: { id: "tutee-b", englishName: "Learner B" },
        },
      ],
    };
    const splitCohortV2 = {
      id: "cohort-split-v2",
      planId: "plan-split-sugg",
      date: "2026-11-02",
      startMin: 900,
      endMin: 945,
      startsAt: new Date("2026-11-02T07:00:00Z"),
      endsAt: new Date("2026-11-02T07:45:00Z"),
      roomId: null,
      online: false,
      status: "SCHEDULED",
      rescheduled: false,
      sourceInvalidated: false,
      refreshSuppressed: false,
      version: 2,
      sessions: [],
      participants: plan.participants,
      plan,
    };
    const validCohortV1 = {
      ...splitCohortV2,
      id: "cohort-valid-v1",
      date: "2026-11-05",
      startsAt: new Date("2026-11-05T07:00:00Z"),
      endsAt: new Date("2026-11-05T07:45:00Z"),
      version: 1,
      participants: [
        { ...plan.participants[0]!, id: "part-b-valid", cohortId: "cohort-valid-v1" },
      ],
      plan: {
        ...plan,
        id: "plan-valid-sugg",
        participants: [
          { ...plan.participants[0]!, id: "part-b-valid", cohortId: "cohort-valid-v1" },
        ],
      },
    };
    const obsoleteSuggestions = Array.from({ length: 105 }, (_, i) => ({
      id: `sugg-obsolete-${String(i).padStart(3, "0")}`,
      planId: "plan-split-sugg",
      cohortId: "cohort-split-v2",
      tuteeId: "tutee-b",
      actorUserId: "user-b",
      sourceVersion: 1, // stale: cohort is now at version 2!
      date: "2026-11-04",
      startMin: 900,
      roomId: null,
      online: true,
      version: 1,
      usedAt: null,
      createdAt: new Date(Date.UTC(2026, 9, 25, 12, 0, 105 - i)),
    }));
    const validSuggestion = {
      id: "sugg-valid-older",
      planId: "plan-valid-sugg",
      cohortId: "cohort-valid-v1",
      tuteeId: "tutee-b",
      actorUserId: "user-b",
      sourceVersion: 1,
      date: "2026-11-06",
      startMin: 900,
      roomId: null,
      online: true,
      version: 1,
      usedAt: null,
      createdAt: new Date(Date.UTC(2026, 9, 25, 10, 0, 0)),
    };
    const allSuggestions = [...obsoleteSuggestions, validSuggestion];
    let suggestionCursorOffset = 0;

    const agendaTx: Record<string, unknown> = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      $executeRaw: vi.fn().mockResolvedValue(0),
      $transaction: vi.fn(async (fn: (client: unknown) => Promise<unknown>) => fn(agendaTx)),
      programSettings: { findUnique: vi.fn().mockResolvedValue({ timeZone: "Asia/Shanghai" }) },
      user: {
        findUnique: vi.fn().mockResolvedValue({
          id: "tutor-user",
          email: "tutor@example.test",
          role: "TUTOR",
          tutorId: "tutor-1",
          tuteeMember: false,
          tutorAccessRevoked: false,
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
        }),
      },
      tutor: {
        findUnique: vi.fn().mockResolvedValue({ id: "tutor-1", status: "ACTIVE" }),
        findMany: vi.fn().mockResolvedValue([]),
      },
      tutee: { findMany: vi.fn().mockResolvedValue([]) },
      sessionPlan: {
        findMany: vi.fn().mockResolvedValue([{ id: "plan-split-sugg" }, { id: "plan-valid-sugg" }]),
      },
      sessionPlanParticipant: { findMany: vi.fn().mockResolvedValue([]) },
      sessionParticipantExecution: { findMany: vi.fn().mockResolvedValue([]) },
      sessionPlanExecution: { findMany: vi.fn().mockResolvedValue([]) },
      sessionResponseExecution: { findMany: vi.fn().mockResolvedValue([]) },
      sessionPlanCohort: {
        findMany: vi.fn().mockImplementation(async (args?: { where?: { id?: { in?: string[] } } }) => {
          const all = [splitCohortV2, validCohortV1];
          const ids = args?.where?.id?.in;
          return ids ? all.filter((c) => ids.includes(c.id)) : all;
        }),
      },
      sessionPlanningRequest: { findMany: vi.fn().mockResolvedValue([]) },
      sessionPlanningSuggestion: {
        findMany: vi.fn().mockImplementation(async (args?: { take?: number }) => {
          const take = args?.take ?? 100;
          const slice = allSuggestions.slice(
            suggestionCursorOffset,
            suggestionCursorOffset + take,
          );
          suggestionCursorOffset += slice.length;
          return slice;
        }),
      },
      sessionTuteeExcuse: { findMany: vi.fn().mockResolvedValue([]) },
      sessionNotice: { findMany: vi.fn().mockResolvedValue([]) },
      room: { findMany: vi.fn().mockResolvedValue([]) },
      schoolCalendarDay: { findMany: vi.fn().mockResolvedValue([]) },
      programCalendarDay: { findMany: vi.fn().mockResolvedValue([]) },
      scheduledProgramRefresh: { findMany: vi.fn().mockResolvedValue([]) },
      pairing: { findMany: vi.fn().mockResolvedValue([]) },
      session: { findMany: vi.fn().mockResolvedValue([]) },
    };

    const agenda = await readSessionAgenda(
      agendaTx as unknown as DomainDb,
      { id: "tutor-user", tutorId: "tutor-1" },
      "tutor",
      now,
    );
    expect(agenda.suggestions.map((s) => s.id)).toEqual(["sugg-valid-older"]);
  });

  it("retains out-of-window pending request cohorts even when also cached by an obsolete suggestion (#1504)", async () => {
    const now = new Date("2026-10-26T00:00:00Z");
    const outOfWindowPlan = {
      id: "plan-oow",
      tutorId: "tutor-1",
      tutor: { id: "tutor-1", englishName: "Tutor One" },
      termId: "term-1",
      kind: "REGULAR",
      timeZone: "Asia/Shanghai",
      durationMin: 45,
      assignments: [
        { pairingId: "pair-oow", subject: "Chemistry", primary: true, tuteeIds: ["tutee-b"] },
      ],
      continuationMembers: [],
      participants: [
        {
          id: "part-oow-b",
          planId: "plan-oow",
          cohortId: "cohort-oow",
          tuteeId: "tutee-b",
          status: "SCHEDULED",
          scheduleOverride: false,
          calendarSuppressed: false,
          tutoringPauseSuppressed: false,
          tutee: { id: "tutee-b", englishName: "Learner B" },
        },
      ],
    };
    const outOfWindowCohort = {
      id: "cohort-oow",
      planId: "plan-oow",
      date: "2026-12-01",
      startMin: 900,
      endMin: 945,
      startsAt: new Date("2026-12-01T07:00:00Z"),
      endsAt: new Date("2026-12-01T07:45:00Z"),
      roomId: null,
      online: false,
      status: "SCHEDULED",
      rescheduled: false,
      sourceInvalidated: false,
      refreshSuppressed: false,
      version: 2,
      sessions: [],
      participants: outOfWindowPlan.participants,
      plan: outOfWindowPlan,
    };
    const pendingReq = {
      id: "req-oow",
      version: 1,
      planId: "plan-oow",
      cohortId: "cohort-oow",
      kind: "RESCHEDULE",
      scope: "ONE",
      status: "PENDING",
      stage: 1,
      participantIds: ["tutee-b"],
      rejectionKeys: [],
      currentOfferId: "offer-oow",
      createdAt: now,
      plan: outOfWindowPlan,
      offers: [
        {
          id: "offer-oow",
          date: "2026-12-02",
          startMin: 900,
          endMin: 945,
          roomId: null,
          online: true,
          startsAt: new Date("2026-12-02T07:00:00Z"),
          endsAt: new Date("2026-12-02T07:45:00Z"),
          cutoffAt: new Date("2026-12-01T07:00:00Z"),
          responses: [
            {
              id: "resp-oow-tutor",
              actorKey: "tutor:tutor-1",
              actorUserId: "tutor-user",
              state: "ACCEPTED",
              acceptedBy: "AUTHOR",
              deadline: null,
              deliveredAt: null,
            },
          ],
        },
      ],
    };

    const agendaTx: Record<string, unknown> = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      $executeRaw: vi.fn().mockResolvedValue(0),
      $transaction: vi.fn(async (fn: (client: unknown) => Promise<unknown>) => fn(agendaTx)),
      programSettings: { findUnique: vi.fn().mockResolvedValue({ timeZone: "Asia/Shanghai" }) },
      user: {
        findUnique: vi.fn().mockResolvedValue({
          id: "tutor-user",
          email: "tutor@example.test",
          role: "TUTOR",
          tutorId: "tutor-1",
          tuteeMember: false,
          tutorAccessRevoked: false,
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
        }),
      },
      tutor: {
        findUnique: vi.fn().mockResolvedValue({ id: "tutor-1", status: "ACTIVE" }),
        findMany: vi.fn().mockResolvedValue([]),
      },
      tutee: { findMany: vi.fn().mockResolvedValue([]) },
      sessionPlan: { findMany: vi.fn().mockResolvedValue([{ id: "plan-oow" }]) },
      sessionPlanParticipant: { findMany: vi.fn().mockResolvedValue([]) },
      sessionParticipantExecution: { findMany: vi.fn().mockResolvedValue([]) },
      sessionPlanExecution: { findMany: vi.fn().mockResolvedValue([]) },
      sessionResponseExecution: { findMany: vi.fn().mockResolvedValue([]) },
      sessionPlanCohort: {
        findMany: vi.fn().mockImplementation(async (args?: { where?: { id?: { in?: string[] } } }) => {
          // Only explicit ID lookups return outOfWindowCohort (window/backlog/futureExtra do not).
          return args?.where?.id?.in?.includes("cohort-oow")
            ? [outOfWindowCohort]
            : [];
        }),
      },
      sessionPlanningRequest: { findMany: vi.fn().mockResolvedValue([pendingReq]) },
      sessionPlanningSuggestion: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "sugg-oow-obsolete",
            planId: "plan-oow",
            cohortId: "cohort-oow",
            tuteeId: "tutee-b",
            actorUserId: "user-b",
            sourceVersion: 1, // obsolete vs version 2
            date: "2026-12-03",
            startMin: 900,
            roomId: null,
            online: true,
            version: 1,
            usedAt: null,
            createdAt: now,
          },
        ]),
      },
      sessionTuteeExcuse: { findMany: vi.fn().mockResolvedValue([]) },
      sessionNotice: { findMany: vi.fn().mockResolvedValue([]) },
      room: { findMany: vi.fn().mockResolvedValue([]) },
      schoolCalendarDay: { findMany: vi.fn().mockResolvedValue([]) },
      programCalendarDay: { findMany: vi.fn().mockResolvedValue([]) },
      scheduledProgramRefresh: { findMany: vi.fn().mockResolvedValue([]) },
      pairing: { findMany: vi.fn().mockResolvedValue([]) },
      session: { findMany: vi.fn().mockResolvedValue([]) },
    };

    const agenda = await readSessionAgenda(
      agendaTx as unknown as DomainDb,
      { id: "tutor-user", tutorId: "tutor-1" },
      "tutor",
      now,
    );
    expect(agenda.suggestions).toEqual([]);
    expect(agenda.requests.map((r) => r.id)).toEqual(["req-oow"]);
    expect(agenda.cohorts.map((c) => c.id)).toContain("cohort-oow");
  });
});
