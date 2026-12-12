import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainDb } from "~/server/transactions";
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
  respondSession,
  suggestSessionTime,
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
});
