import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { DomainDb } from "~/server/transactions";
import {
  EXTRA_SOURCE_GENERATION_PREFIX,
  isExtraSourcePlan,
  plannedWindow,
} from "~/lib/session-planning";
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
    pairingEvidenceIds: vi.fn(async (_db: unknown, ids: readonly string[]) => [
      ...ids,
    ]),
  };
});

import {
  invalidateSessionPlansForPairings,
  previewSessionLocation,
  proposeSession,
  readSessionAgenda,
  readSessionAgendaHistory,
  respondSession,
} from "./index";

const TZ = "Asia/Shanghai";
// Christmas Day 2026, 10:30 Asia/Shanghai, in the middle of a multi-week winter break
const CHRISTMAS_NOW = new Date("2026-12-25T02:30:00Z");

type MutableRecord = Record<string, unknown>;

function makeWinterBreakFixture(options?: {
  termActive?: boolean;
  termEndDate?: Date | null;
  scheduleConfirmed?: boolean;
  groupNeedsRepair?: boolean;
  refreshExecuteAt?: Date | null;
  pausedBreak?: boolean;
}) {
  const term = {
    id: "term-q2",
    name: "26-27 Q2",
    schoolYear: "26-27",
    quarter: "Q2",
    active: options?.termActive ?? true,
    startDate: new Date("2026-11-02T00:00:00Z"),
    endDate:
      options?.termEndDate !== undefined
        ? options.termEndDate
        : new Date("2027-01-31T00:00:00Z"),
    createdAt: new Date("2026-10-20T00:00:00Z"),
  };

  const tutorUser = {
    id: "user-tutor-1",
    email: "tutor1@example.test",
    role: "TUTOR",
    tutorId: "tutor-1",
    studentId: null,
    tuteeMember: false,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    tutorAccessRevoked: false,
  };
  const tuteeUser = {
    id: "user-tutee-1",
    email: "tutee1@example.test",
    role: "USER",
    tutorId: null,
    studentId: "tutee-1",
    tuteeMember: true,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    tutorAccessRevoked: false,
  };
  const users = new Map<string, MutableRecord>([
    [tutorUser.id, tutorUser],
    [tuteeUser.id, tuteeUser],
  ]);

  const tutor = {
    id: "tutor-1",
    englishName: "Tutor Alice",
    status: "ACTIVE",
    user: tutorUser,
  };
  const tutee = {
    id: "tutee-1",
    englishName: "Student Bob",
    status: "ACTIVE",
  };

  const pairings: Array<{
    id: string;
    tutorId: string;
    termId: string;
    subject: string;
    dayOfWeek: number;
    startMin: number;
    endMin: number;
    roomId: string | null;
    timeSlotId: string | null;
    scheduleConfirmed: boolean;
    scheduleEffectiveFrom: string | null;
    groupId: string | null;
    group: { primaryPairingId: string } | null;
    term: typeof term;
    tutees: Array<{ tuteeId: string; tutee: typeof tutee }>;
  }> = [
    {
      id: "pairing-winter-1",
      tutorId: "tutor-1",
      termId: term.id,
      subject: "AP Calculus",
      dayOfWeek: 1,
      startMin: 900,
      endMin: 945,
      roomId: "room-101",
      timeSlotId: "slot-1",
      scheduleConfirmed: options?.scheduleConfirmed ?? true,
      scheduleEffectiveFrom: null,
      groupId: options?.groupNeedsRepair ? "broken-group" : null,
      group: options?.groupNeedsRepair
        ? { primaryPairingId: "pairing-winter-1" }
        : null,
      term,
      tutees: [{ tuteeId: "tutee-1", tutee }],
    },
  ];

  // Whole winter break (Dec 19 – Jan 10) is marked closed on the school calendar.
  const schoolCalendarDays: Array<{
    date: string;
    isSchoolDay: boolean;
    timetableWeekday: number | null;
    active: boolean;
    version: number;
    scheduleRevision: number;
  }> = [];
  for (let d = Date.parse("2026-12-19"); d <= Date.parse("2027-01-10"); d += 86_400_000) {
    schoolCalendarDays.push({
      date: new Date(d).toISOString().slice(0, 10),
      isSchoolDay: false,
      timetableWeekday: null,
      active: true,
      version: 1,
      scheduleRevision: 1,
    });
  }

  const programCalendarDays = options?.pausedBreak
    ? [
        {
          date: "2026-12-19",
          endDate: "2027-01-10",
          active: true,
          schedulingEffect: "PAUSE_REGULAR",
          reason: "Winter Break Pause",
        },
      ]
    : [];

  const refreshSchedules = options?.refreshExecuteAt
    ? [
        {
          sourceTermId: term.id,
          state: "SCHEDULED",
          executeAt: options.refreshExecuteAt,
          version: 1,
          updatedAt: new Date("2026-12-01T00:00:00Z"),
        },
      ]
    : [];

  const rooms = [{ id: "room-101", name: "Room 101", programOrder: 1 }];

  // In-memory store for plans, cohorts, participants, requests, offers, responses, notices, receipts
  const plans = new Map<string, MutableRecord>();
  const cohorts = new Map<string, MutableRecord>();
  const participants = new Map<string, MutableRecord>();
  const requests = new Map<string, MutableRecord>();
  const offers = new Map<string, MutableRecord>();
  const responses = new Map<string, MutableRecord>();
  const notices = new Map<string, MutableRecord>();
  const receipts = new Map<string, MutableRecord>();

  const hydratePlan = (planId: string): MutableRecord | null => {
    const plan = plans.get(planId);
    if (!plan) return null;
    return {
      ...plan,
      tutor,
      term,
      continuationMembers: [],
      participants: [...participants.values()]
        .filter((p) => p.planId === planId)
        .map((p) => ({ ...p, tutee })),
    };
  };

  const hydrateCohort = (cohortId: string): MutableRecord | null => {
    const cohort = cohorts.get(cohortId);
    if (!cohort) return null;
    return {
      ...cohort,
      plan: hydratePlan(cohort.planId as string),
      participants: [...participants.values()]
        .filter((p) => p.cohortId === cohortId)
        .map((p) => ({ ...p, tutee })),
      sessions: [],
    };
  };

  const hydrateRequest = (requestId: string): MutableRecord | null => {
    const req = requests.get(requestId);
    if (!req) return null;
    const reqOffers = [...offers.values()]
      .filter((o) => o.requestId === requestId)
      .sort((a, b) => (a.sequence as number) - (b.sequence as number))
      .map((o) => ({
        ...o,
        responses: [...responses.values()].filter((r) => r.offerId === o.id),
      }));
    return {
      ...req,
      offers: reqOffers,
      plan: hydratePlan(req.planId as string),
    };
  };

  const tx: Record<string, unknown> = {
    $queryRaw: vi.fn(async () => []),
    $executeRaw: vi.fn(async () => 0),
    programSettings: {
      findUnique: vi.fn(async () => ({ id: "program", timeZone: TZ })),
    },
    programTimingSettings: {
      findUnique: vi.fn(async () => null),
    },
    scheduledProgramRefresh: {
      findMany: vi.fn(async () => refreshSchedules),
    },
    schoolCalendarDay: {
      findMany: vi.fn(async () => schoolCalendarDays),
    },
    programCalendarDay: {
      findMany: vi.fn(async () => programCalendarDays),
    },
    schoolDeparture: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        users.get(where.id) ?? null,
      ),
      findFirst: vi.fn(
        async ({ where }: { where: { studentId?: string } }) =>
          [...users.values()].find((u) => u.studentId === where.studentId) ??
          null,
      ),
      findMany: vi.fn(async () => [...users.values()]),
    },
    tutor: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        where.id === tutor.id ? tutor : null,
      ),
      findMany: vi.fn(async () => [tutor]),
    },
    tutee: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        where.id === tutee.id ? tutee : null,
      ),
      findMany: vi.fn(async () => [tutee]),
    },
    studentProfileOwnership: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    room: {
      findUnique: vi.fn(
        async ({ where }: { where: { id: string } }) =>
          rooms.find((r) => r.id === where.id) ?? null,
      ),
      findMany: vi.fn(async () => rooms),
    },
    pairing: {
      findUnique: vi.fn(
        async ({ where }: { where: { id: string } }) =>
          pairings.find((p) => p.id === where.id) ?? null,
      ),
      findMany: vi.fn(async ({ where }: { where?: MutableRecord } = {}) => {
        return pairings.filter((p) => {
          if (where?.tutorId && p.tutorId !== where.tutorId) return false;
          if (where?.termId && p.termId !== where.termId) return false;
          if (
            where?.term &&
            typeof where.term === "object" &&
            (where.term as { active?: boolean }).active === true &&
            !p.term.active
          ) {
            return false;
          }
          if (
            where?.id &&
            typeof where.id === "object" &&
            Array.isArray((where.id as { in?: string[] }).in) &&
            !(where.id as { in: string[] }).in.includes(p.id)
          ) {
            return false;
          }
          return true;
        });
      }),
    },
    pairingExecutionSuccessor: {
      findMany: vi.fn(async () => []),
    },
    studentContinuationAssignment: {
      findMany: vi.fn(async () => []),
    },
    sessionPlanExecution: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    sessionParticipantExecution: {
      findMany: vi.fn(async () => []),
    },
    sessionResponseExecution: {
      findMany: vi.fn(async () => []),
    },
    sessionTuteeExcuse: {
      findMany: vi.fn(async () => []),
    },
    sessionPlanningSuggestion: {
      findMany: vi.fn(async () => []),
    },
    retiredHistoryOwnership: {
      findMany: vi.fn(async () => []),
    },
    historyRowOwnership: {
      findMany: vi.fn(async () => []),
    },
    auditLog: {
      create: vi.fn(async () => ({ id: "audit-1" })),
    },
    sessionPlanningReceipt: {
      findUnique: vi.fn(
        async ({
          where,
        }: {
          where: { actorId_clientKey: { actorId: string; clientKey: string } };
        }) =>
          receipts.get(
            `${where.actorId_clientKey.actorId}:${where.actorId_clientKey.clientKey}`,
          ) ?? null,
      ),
      create: vi.fn(
        async ({ data }: { data: { actorId: string; clientKey: string } }) => {
          receipts.set(`${data.actorId}:${data.clientKey}`, data);
          return data;
        },
      ),
    },
    sessionPlan: {
      findUnique: vi.fn(
        async ({
          where,
        }: {
          where: { id?: string; generationKey?: string };
        }) => {
          if (where.id) return hydratePlan(where.id);
          if (where.generationKey) {
            const found = [...plans.values()].find(
              (p) => p.generationKey === where.generationKey,
            );
            return found ? hydratePlan(found.id as string) : null;
          }
          return null;
        },
      ),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const plan = hydratePlan(where.id);
        if (!plan) throw new Error(`Missing plan ${where.id}`);
        return plan;
      }),
      findMany: vi.fn(async ({ where }: { where?: MutableRecord } = {}) =>
        [...plans.values()]
          .filter((p) => {
            if (where?.tutorId && p.tutorId !== where.tutorId) return false;
            return true;
          })
          .map((p) => hydratePlan(p.id as string)!),
      ),
      create: vi.fn(async ({ data }: { data: MutableRecord }) => {
        const planId = (data.id as string) ?? randomUUID();
        const createdAssignments = (
          (data.assignments as { create?: MutableRecord[] })?.create ?? []
        ).map((a) => ({ ...a, planId }));
        const planRow: MutableRecord = {
          id: planId,
          generationKey: data.generationKey,
          tutorId: data.tutorId,
          termId: data.termId,
          originalDate: data.originalDate,
          timeZone: data.timeZone,
          kind: data.kind ?? "REGULAR",
          sourceFingerprint: data.sourceFingerprint,
          sourceScheduleFingerprint: data.sourceScheduleFingerprint ?? "",
          assignments: createdAssignments,
          createdAt: new Date(),
        };
        plans.set(planId, planRow);
        const cohortCreate = (data.cohorts as { create?: MutableRecord })
          ?.create;
        if (cohortCreate) {
          const cohortId = (cohortCreate.id as string) ?? randomUUID();
          cohorts.set(cohortId, {
            id: cohortId,
            planId,
            ...cohortCreate,
            rescheduled: cohortCreate.rescheduled ?? false,
            sourceInvalidated: cohortCreate.sourceInvalidated ?? false,
            refreshSuppressed: cohortCreate.refreshSuppressed ?? false,
            version: 1,
            createdAt: new Date(),
            updatedAt: new Date(),
          });
        }
        const participantCreates =
          (data.participants as { create?: MutableRecord[] })?.create ?? [];
        for (const p of participantCreates) {
          const pid = randomUUID();
          participants.set(pid, {
            id: pid,
            planId,
            ...p,
            scheduleOverride: p.scheduleOverride ?? false,
            version: 1,
          });
        }
        return hydratePlan(planId);
      }),
      upsert: vi.fn(
        async ({
          where,
          create,
        }: {
          where: { generationKey: string };
          create: MutableRecord;
        }) => {
          const existing = [...plans.values()].find(
            (p) => p.generationKey === where.generationKey,
          );
          if (existing) return hydratePlan(existing.id as string);
          return (tx.sessionPlan as { create: (arg: { data: MutableRecord }) => Promise<unknown> }).create({
            data: create,
          });
        },
      ),
    },
    sessionPlanCohort: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        hydrateCohort(where.id),
      ),
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async ({ where }: { where?: MutableRecord } = {}) => {
        const idsIn =
          where?.id &&
          typeof where.id === "object" &&
          Array.isArray((where.id as { in?: string[] }).in)
            ? (where.id as { in: string[] }).in
            : null;
        const excludedPrefix = (() => {
          const planWhere = where?.plan as MutableRecord | undefined;
          const andClauses = [
            ...(Array.isArray(planWhere?.AND)
              ? (planWhere.AND as MutableRecord[])
              : []),
            ...(Array.isArray(where?.AND) ? (where.AND as MutableRecord[]) : []),
          ];
          for (const clause of andClauses) {
            const gen =
              (clause.generationKey as
                | { not?: { startsWith?: string } }
                | undefined)?.not?.startsWith ??
              ((clause.plan as MutableRecord | undefined)?.generationKey as
                | { not?: { startsWith?: string } }
                | undefined)?.not?.startsWith;
            if (gen) return gen;
          }
          return null;
        })();
        return [...cohorts.values()]
          .map((c) => hydrateCohort(c.id as string)!)
          .filter((c) => {
            if (idsIn && !idsIn.includes(c.id as string)) return false;
            const plan = c.plan as { generationKey?: string };
            if (
              excludedPrefix &&
              plan.generationKey?.startsWith(excludedPrefix)
            )
              return false;
            if (where?.status && c.status !== where.status) return false;
            return true;
          });
      }),
      create: vi.fn(async ({ data }: { data: MutableRecord }) => {
        const id = (data.id as string) ?? randomUUID();
        const row: MutableRecord = {
          id,
          ...data,
          status: data.status ?? "SCHEDULED",
          rescheduled: data.rescheduled ?? false,
          sourceInvalidated: data.sourceInvalidated ?? false,
          refreshSuppressed: data.refreshSuppressed ?? false,
          version: 1,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        cohorts.set(id, row);
        return row;
      }),
      update: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: MutableRecord;
        }) => {
          const current = cohorts.get(where.id)!;
          const next = { ...current, ...data };
          if (
            data.version &&
            typeof data.version === "object" &&
            "increment" in data.version
          ) {
            next.version =
              (current.version as number) +
              (data.version as { increment: number }).increment;
          }
          cohorts.set(where.id, next);
          return next;
        },
      ),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where?: MutableRecord;
          data: MutableRecord;
        }) => {
          let count = 0;
          for (const [id, current] of cohorts.entries()) {
            if (where?.planId && current.planId !== where.planId) continue;
            if (
              where?.sourceInvalidated !== undefined &&
              current.sourceInvalidated !== where.sourceInvalidated
            ) {
              continue;
            }
            const next = { ...current, ...data };
            if (
              data.version &&
              typeof data.version === "object" &&
              "increment" in data.version
            ) {
              next.version =
                (current.version as number) +
                (data.version as { increment: number }).increment;
            }
            cohorts.set(id, next);
            count++;
          }
          return { count };
        },
      ),
    },
    sessionPlanParticipant: {
      findMany: vi.fn(async ({ where }: { where?: MutableRecord } = {}) =>
        [...participants.values()].filter((p) => {
          if (where?.cohortId && p.cohortId !== where.cohortId) return false;
          if (where?.status && p.status !== where.status) return false;
          return true;
        }),
      ),
      create: vi.fn(async ({ data }: { data: MutableRecord }) => {
        const id = randomUUID();
        const row: MutableRecord = {
          id,
          ...data,
          status: data.status ?? "SCHEDULED",
          calendarSuppressed: false,
          tutoringPauseSuppressed: false,
          version: 1,
        };
        participants.set(id, row);
        return row;
      }),
    },
    sessionPlanningRequest: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        hydrateRequest(where.id),
      ),
      findMany: vi.fn(async ({ where }: { where?: MutableRecord } = {}) =>
        [...requests.values()]
          .filter((r) => {
            const statusIn = (where?.status as { in?: string[] } | undefined)
              ?.in;
            if (statusIn && !statusIn.includes(r.status as string))
              return false;
            return true;
          })
          .map((r) => hydrateRequest(r.id as string)!),
      ),
      create: vi.fn(async ({ data }: { data: MutableRecord }) => {
        const id = (data.id as string) ?? randomUUID();
        const row: MutableRecord = {
          id,
          ...data,
          status: data.status ?? "PENDING",
          stage: data.stage ?? 1,
          version: 1,
          currentOfferId: null,
          parentRequestId: data.parentRequestId ?? null,
          rejectionKeys: [],
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        requests.set(id, row);
        return row;
      }),
      update: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: MutableRecord;
        }) => {
          const current = requests.get(where.id)!;
          const next = { ...current, ...data };
          if (
            data.version &&
            typeof data.version === "object" &&
            "increment" in data.version
          ) {
            next.version =
              (current.version as number) +
              (data.version as { increment: number }).increment;
          }
          requests.set(where.id, next);
          return next;
        },
      ),
    },
    sessionPlanningOffer: {
      create: vi.fn(async ({ data }: { data: MutableRecord }) => {
        const id = (data.id as string) ?? randomUUID();
        const respCreates =
          (data.responses as { create?: MutableRecord[] })?.create ?? [];
        const rest = { ...data };
        delete rest.responses;
        offers.set(id, { id, ...rest, createdAt: new Date() });
        for (const r of respCreates) {
          const rid = randomUUID();
          responses.set(rid, {
            id: rid,
            offerId: id,
            deliveredAt: null,
            deadline: null,
            ...r,
          });
        }
        return offers.get(id);
      }),
    },
    sessionPlanningResponse: {
      update: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: MutableRecord;
        }) => {
          const current = responses.get(where.id)!;
          const next = { ...current, ...data };
          responses.set(where.id, next);
          return next;
        },
      ),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    sessionNotice: {
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      count: vi.fn(async () => 0),
      upsert: vi.fn(
        async ({
          where,
          create,
        }: {
          where: { dedupeKey: string };
          create: MutableRecord;
        }) => {
          if (!notices.has(where.dedupeKey)) {
            notices.set(where.dedupeKey, { id: randomUUID(), ...create });
          }
          return notices.get(where.dedupeKey);
        },
      ),
    },
  };

  const db = {
    $transaction: async <T>(fn: (client: unknown) => Promise<T>) => fn(tx),
  } as unknown as DomainDb;

  return {
    db,
    tx,
    tutorActor: { id: tutorUser.id, tutorId: tutor.id },
    tuteeActor: { id: tuteeUser.id, tutorId: null },
    plans,
    cohorts,
    participants,
    requests,
    offers,
    responses,
    notices,
    pairings,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(CHRISTMAS_NOW);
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
      response: { actorUserId: string; actorKey: string },
    ) => ({
      userId: response.actorUserId,
      actorKey: response.actorKey,
    }),
  );
  mocks.supersededPairingIds.mockResolvedValue([]);
  mocks.transferredPlanIsCurrent.mockResolvedValue(null);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("Pairing-backed extra sessions during a big break while the quarter continues", () => {
  it("returns active extraPairingSources on Christmas during a multi-week winter break when includeRecurringSchedule is true", async () => {
    const fx = makeWinterBreakFixture();
    const withSources = await readSessionAgenda(
      fx.db,
      fx.tutorActor,
      "tutor",
      CHRISTMAS_NOW,
      { includeRecurringSchedule: true },
    );
    expect(withSources.cohorts).toEqual([]);
    expect(withSources.extraPairingSources).toEqual([
      {
        id: "pairing-winter-1",
        primaryPairingId: "pairing-winter-1",
        pairingIds: ["pairing-winter-1"],
        subjects: ["AP Calculus"],
        tutees: [{ id: "tutee-1", name: "Student Bob" }],
        roomId: "room-101",
        roomName: "Room 101",
        recurringSchedule: {
          dayOfWeek: 1,
          startMin: 900,
          endMin: 945,
          scheduleConfirmed: true,
        },
        defaultDate: "2026-12-25",
        defaultStartMin: 900,
      },
    ]);

    // Callers omitting includeRecurringSchedule preserve the baseline response shape.
    const withoutFlag = await readSessionAgenda(
      fx.db,
      fx.tutorActor,
      "tutor",
      CHRISTMAS_NOW,
    );
    expect("extraPairingSources" in withoutFlag).toBe(false);
  });

  it("omits extraPairingSources when the term has ended, a scheduled refresh has closed, or a group needs repair", async () => {
    const ended = makeWinterBreakFixture({
      termEndDate: new Date("2026-12-20T00:00:00Z"),
    });
    const endedAgenda = await readSessionAgenda(
      ended.db,
      ended.tutorActor,
      "tutor",
      CHRISTMAS_NOW,
      { includeRecurringSchedule: true },
    );
    expect(endedAgenda.extraPairingSources).toEqual([]);

    const refreshingSoon = makeWinterBreakFixture({
      refreshExecuteAt: new Date(CHRISTMAS_NOW.getTime() + 15 * 60_000),
    });
    const refreshAgenda = await readSessionAgenda(
      refreshingSoon.db,
      refreshingSoon.tutorActor,
      "tutor",
      CHRISTMAS_NOW,
      { includeRecurringSchedule: true },
    );
    expect(refreshAgenda.extraPairingSources).toEqual([]);

    const brokenGroup = makeWinterBreakFixture({ groupNeedsRepair: true });
    const brokenAgenda = await readSessionAgenda(
      brokenGroup.db,
      brokenGroup.tutorActor,
      "tutor",
      CHRISTMAS_NOW,
      { includeRecurringSchedule: true },
    );
    expect(brokenAgenda.extraPairingSources).toEqual([]);
  });

  it("previews, proposes, counters to a later winter-break date without premature cutoff, accepts into a standard SCHEDULED EXTRA cohort, and keeps EXTRA_SOURCE out of history", async () => {
    const fx = makeWinterBreakFixture();

    // 1. Preview location for Christmas afternoon (2026-12-25 15:00 Asia/Shanghai)
    const preview = await previewSessionLocation(fx.db, fx.tutorActor, {
      mode: "propose",
      pairingId: "pairing-winter-1",
      expectedTuteeIds: ["tutee-1"],
      kind: "EXTRA",
      scope: "ALL",
      date: "2026-12-25",
      startMin: 900,
      online: false,
    });
    expect(preview).toMatchObject({
      roomId: "room-101",
      roomName: "Room 101",
      online: false,
      roomUnavailable: false,
      oddTime: false,
    });

    // 2. Reject stale expectedTuteeIds roster race
    await expect(
      previewSessionLocation(fx.db, fx.tutorActor, {
        mode: "propose",
        pairingId: "pairing-winter-1",
        expectedTuteeIds: ["tutee-stale"],
        kind: "EXTRA",
        scope: "ALL",
        date: "2026-12-25",
        startMin: 900,
        online: true,
      }),
    ).rejects.toThrow("The assignment or roster changed");

    // 3. Propose an extra session on Christmas Day (2026-12-25 15:00)
    const proposed = await proposeSession(fx.db, fx.tutorActor, {
      pairingId: "pairing-winter-1",
      expectedTuteeIds: ["tutee-1"],
      kind: "EXTRA",
      scope: "ALL",
      date: "2026-12-25",
      startMin: 900,
      online: true,
      clientKey: randomUUID(),
    });
    const req1 = fx.requests.get(proposed.id)!;
    const anchorPlan = fx.plans.get(req1.planId as string)!;
    const anchorCohort = fx.cohorts.get(req1.cohortId as string)!;
    expect(anchorPlan.kind).toBe("EXTRA");
    expect(
      isExtraSourcePlan(anchorPlan as { generationKey?: string }),
    ).toBe(true);
    expect(anchorPlan.generationKey).toBe(
      `${EXTRA_SOURCE_GENERATION_PREFIX}${proposed.id}`,
    );
    expect(anchorCohort.status).toBe("CANCELLED");

    // EXTRA_SOURCE anchors never leak into History / All.
    const historyDuringNegotiation = await readSessionAgendaHistory(
      fx.db,
      fx.tutorActor,
      { role: "tutor", view: "all" },
      CHRISTMAS_NOW,
    );
    expect(historyDuringNegotiation.cohorts).toEqual([]);

    // 4. Tutee previews an alternative on a LATER date (2026-12-29 16:00)
    const offer1Id = req1.currentOfferId as string;
    const altPreview = await previewSessionLocation(fx.db, fx.tuteeActor, {
      mode: "alternative",
      cohortId: req1.cohortId as string,
      expectedVersion: anchorCohort.version as number,
      requestId: proposed.id,
      requestVersion: req1.version as number,
      offerId: offer1Id,
      kind: "EXTRA",
      scope: "ALL",
      date: "2026-12-29",
      startMin: 960,
      online: true,
    });
    expect(altPreview).toMatchObject({ online: true, roomId: null });

    // 5. Tutee counters to 2026-12-29 16:00 — anchor cohort advances so cutoff is Dec 29, not Dec 25!
    await respondSession(fx.db, fx.tuteeActor, {
      requestId: proposed.id,
      offerId: offer1Id,
      expectedVersion: req1.version as number,
      decision: "REJECT",
      alternative: {
        date: "2026-12-29",
        startMin: 960,
        online: true,
      },
      clientKey: randomUUID(),
    });
    const req2 = fx.requests.get(proposed.id)!;
    const offer2 = fx.offers.get(req2.currentOfferId as string)!;
    const expectedDec29 = plannedWindow(
      { date: "2026-12-29", startMin: 960, online: true },
      TZ,
    );
    expect((offer2.cutoffAt as Date).getTime()).toBe(
      expectedDec29.startsAt.getTime(),
    );
    expect(
      (fx.cohorts.get(req1.cohortId as string)!.startsAt as Date).getTime(),
    ).toBe(expectedDec29.startsAt.getTime());

    // 6. Tutor accepts on Dec 26 (AFTER the original Dec 25 proposal time!)
    vi.setSystemTime(new Date("2026-12-26T04:00:00Z"));
    await respondSession(fx.db, fx.tutorActor, {
      requestId: proposed.id,
      offerId: req2.currentOfferId as string,
      expectedVersion: req2.version as number,
      decision: "ACCEPT",
      clientKey: randomUUID(),
    });
    expect(fx.requests.get(proposed.id)!.status).toBe("ACCEPTED");

    // A real SCHEDULED EXTRA plan & cohort was materialized on 2026-12-29.
    const agreedExtraPlan = [...fx.plans.values()].find(
      (p) =>
        p.kind === "EXTRA" &&
        !isExtraSourcePlan(p as { generationKey?: string }),
    );
    expect(agreedExtraPlan).toBeDefined();
    const agreedExtraCohort = [...fx.cohorts.values()].find(
      (c) => c.planId === agreedExtraPlan!.id,
    );
    expect(agreedExtraCohort).toMatchObject({
      date: "2026-12-29",
      startMin: 960,
      endMin: 1005,
      online: true,
      status: "SCHEDULED",
    });
  });

  it("enforces explicit acceptance when proposing a pairing-backed extra session on a PAUSE_REGULAR winter break date", async () => {
    const fx = makeWinterBreakFixture({ pausedBreak: true });
    const proposed = await proposeSession(fx.db, fx.tutorActor, {
      pairingId: "pairing-winter-1",
      expectedTuteeIds: ["tutee-1"],
      kind: "EXTRA",
      scope: "ALL",
      date: "2026-12-26",
      startMin: 900,
      online: true,
      clientKey: randomUUID(),
    });
    const agenda = await readSessionAgenda(
      fx.db,
      fx.tutorActor,
      "tutor",
      CHRISTMAS_NOW,
      { includeRecurringSchedule: true },
    );
    const req = agenda.requests.find((r) => r.id === proposed.id);
    expect(req?.currentOffer?.requiresExplicitAcceptance).toBe(true);
    expect(req?.currentOffer?.schoolClosed).toBe(true);
  });

  it("rejects unauthorized foreign or inactive pairings with FORBIDDEN", async () => {
    const fx = makeWinterBreakFixture({ termActive: false });
    await expect(
      proposeSession(fx.db, fx.tutorActor, {
        pairingId: "pairing-winter-1",
        kind: "EXTRA",
        scope: "ALL",
        date: "2026-12-26",
        startMin: 900,
        online: true,
        clientKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    const activeFx = makeWinterBreakFixture();
    await expect(
      previewSessionLocation(activeFx.db, activeFx.tutorActor, {
        mode: "propose",
        pairingId: "nonexistent-pairing",
        kind: "EXTRA",
        scope: "ALL",
        date: "2026-12-26",
        startMin: 900,
        online: true,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("invalidates a pending pairing-backed extra request when the pairing roster changes", async () => {
    const fx = makeWinterBreakFixture();
    const proposed = await proposeSession(fx.db, fx.tutorActor, {
      pairingId: "pairing-winter-1",
      expectedTuteeIds: ["tutee-1"],
      kind: "EXTRA",
      scope: "ALL",
      date: "2026-12-26",
      startMin: 900,
      online: true,
      clientKey: randomUUID(),
    });
    const req = fx.requests.get(proposed.id)!;
    // Simulate removing the learner from the pairing before agreement completes.
    fx.pairings[0]!.tutees = [];
    await invalidateSessionPlansForPairings(
      fx.tx as never,
      ["pairing-winter-1"],
      CHRISTMAS_NOW,
      { prelockedUsers: true },
    );
    expect(fx.requests.get(proposed.id)!.status).toBe("STALE");
    expect(fx.cohorts.get(req.cohortId as string)!.sourceInvalidated).toBe(
      true,
    );
  });

  it("rejects past pairing-backed extra proposals with BAD_REQUEST instead of an anchor conflict, and scopes ONE proposals strictly to the invited learner", async () => {
    const fx = makeWinterBreakFixture();
    // Add a second learner to the pairing so we can verify scope: "ONE" isolation.
    const peer = {
      id: "tutee-2",
      englishName: "Student Carol",
      status: "ACTIVE",
    };
    fx.pairings[0]!.tutees.push({ tuteeId: peer.id, tutee: peer });

    // Past time on Christmas morning (09:00 < 10:30 now) fails with BAD_REQUEST.
    await expect(
      proposeSession(fx.db, fx.tutorActor, {
        pairingId: "pairing-winter-1",
        expectedTuteeIds: ["tutee-1", "tutee-2"],
        kind: "EXTRA",
        scope: "ONE",
        tuteeId: "tutee-1",
        date: "2026-12-25",
        startMin: 540,
        online: true,
        clientKey: randomUUID(),
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "The proposed lesson must start in the future.",
    });

    // Propose scope: "ONE" strictly for tutee-1; tutee-2 must NOT have a participant row on the anchor plan.
    const proposed = await proposeSession(fx.db, fx.tutorActor, {
      pairingId: "pairing-winter-1",
      expectedTuteeIds: ["tutee-1", "tutee-2"],
      kind: "EXTRA",
      scope: "ONE",
      tuteeId: "tutee-1",
      date: "2026-12-26",
      startMin: 900,
      online: true,
      clientKey: randomUUID(),
    });
    const req = fx.requests.get(proposed.id)!;
    const anchorParticipants = [...fx.participants.values()].filter(
      (p) => p.planId === req.planId,
    );
    expect(anchorParticipants.map((p) => p.tuteeId)).toEqual(["tutee-1"]);
  });

  it("advances defaultDate to tomorrow when today's default slot has already passed and omits the pairing after 23:15 on termEndDate", async () => {
    const fx = makeWinterBreakFixture();
    // 16:00 Asia/Shanghai on Dec 25 (past defaultStartMin 15:00) -> prefills Dec 26.
    const lateAfternoon = new Date("2026-12-25T08:00:00Z");
    vi.setSystemTime(lateAfternoon);
    const afternoonAgenda = await readSessionAgenda(
      fx.db,
      fx.tutorActor,
      "tutor",
      lateAfternoon,
      { includeRecurringSchedule: true },
    );
    expect(afternoonAgenda.extraPairingSources?.[0]?.defaultDate).toBe(
      "2026-12-26",
    );

    // 23:20 Asia/Shanghai on termEndDate (2026-12-25) -> no future 45-min slot remains in term.
    const finalNightFx = makeWinterBreakFixture({
      termEndDate: new Date("2026-12-25T00:00:00Z"),
    });
    const finalNight = new Date("2026-12-25T15:20:00Z");
    vi.setSystemTime(finalNight);
    const finalAgenda = await readSessionAgenda(
      finalNightFx.db,
      finalNightFx.tutorActor,
      "tutor",
      finalNight,
      { includeRecurringSchedule: true },
    );
    expect(finalAgenda.extraPairingSources).toEqual([]);
  });
});
