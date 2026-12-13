import { afterEach, describe, expect, it, vi } from "vitest";
import { plannedWindow } from "~/lib/session-planning";
import { sessionPlanningNoticeCopy } from "~/server/session-planning-notice-copy";
import { transferredPlanIsCurrent } from "~/server/participant-execution";
import type { DomainDb, TransactionDb } from "~/server/transactions";
import { readPublicationValidationSnapshot } from "./publication-validation";
import {
  formalizeSeparateSessions,
  previewProgramCalendarImpact,
  proposeSession,
  requestSeparateSession,
  syncContinuationPlanMembership,
} from "./index";

afterEach(() => {
  vi.useRealTimers();
});

const TZ = "Asia/Shanghai";

function makeBaseTx(overrides: Record<string, unknown> = {}) {
  const rawQueries: string[] = [];
  const raw: Record<string, unknown> = {
    $executeRaw: vi.fn().mockResolvedValue(1),
    $queryRaw: vi.fn(
      async (strings: TemplateStringsArray) => {
        rawQueries.push(strings.join("?").replace(/\s+/g, " ").trim());
        return [];
      },
    ),
    $transaction: vi.fn(async (fn: (tx: TransactionDb) => Promise<unknown>) =>
      fn(raw as unknown as TransactionDb),
    ),
    auditLog: { create: vi.fn().mockResolvedValue({ id: "audit-1" }) },
    sessionPlanningReceipt: {
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({ id: "rcpt-1" }),
    },
    schoolDeparture: {
      findUnique: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
    },
    policyDocument: {
      findMany: vi.fn(async ({ where }: { where: { slug: string } }) => [
        {
          id: `doc-${where.slug}`,
          slug: where.slug,
          locale: "en",
          title: "Policy",
          body: "Synthetic policy content",
          version: 1,
          updatedAt: new Date("2026-01-01T00:00:00Z"),
        },
      ]),
    },
    policyAcceptance: {
      findFirst: vi.fn().mockResolvedValue({ id: "pol-1" }),
      findUnique: vi.fn().mockResolvedValue({ id: "pol-1" }),
    },
    participantConsolidation: {
      findUnique: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
    },
    pairingExecutionSuccessor: {
      findUnique: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
    },
    retiredHistoryOwnership: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    historyRowOwnership: {
      findUnique: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
    },
    personCombineReceipt: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    studentContinuationAssignment: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    studentProfileOwnership: {
      findUnique: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
    },
    tutorProfileOwnership: {
      findUnique: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
    },
    user: {
      findUnique: vi.fn().mockResolvedValue(null),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        mergedIntoId: null,
      })),
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
    },
    sessionPlanExecution: {
      findUnique: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
    },
    sessionParticipantExecution: {
      findUnique: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
    },
    sessionResponseExecution: {
      findUnique: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
    },
    scheduledProgramRefresh: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    schoolCalendarDay: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    programCalendarDay: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    programCalendarPolicyRevision: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    programSettings: {
      findUnique: vi.fn().mockResolvedValue({ timeZone: TZ }),
    },
    room: {
      findUnique: vi.fn().mockResolvedValue({ id: "room-1", name: "Room 101" }),
      findMany: vi.fn().mockResolvedValue([{ id: "room-1", name: "Room 101" }]),
    },
    sessionNotice: {
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(0),
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
      upsert: vi.fn().mockResolvedValue({ id: "notice-1" }),
    },
    ...overrides,
  };
  return { raw, rawQueries, db: raw as unknown as DomainDb, tx: raw as unknown as TransactionDb };
}

describe("#1080: source-invalidated REGULAR plans excluded from materialized conflict skips", () => {
  it("readPublicationValidationSnapshot SQL excludes sourceScheduleFingerprint = 'invalidated'", async () => {
    const { tx, rawQueries } = makeBaseTx();
    await readPublicationValidationSnapshot(tx, {
      tutorId: "tutor-1",
      termId: "term-1",
      originalDate: "2026-11-04",
      date: "2026-11-04",
      participantIds: ["tutee-1"],
      startsAt: new Date("2026-11-04T06:00:00Z"),
      endsAt: new Date("2026-11-04T06:45:00Z"),
      startMin: 840,
      endMin: 885,
      roomId: null,
    });
    expect(rawQueries.length).toBeGreaterThanOrEqual(1);
    const sql = rawQueries[0]!;
    expect(sql).toContain("plan.kind='REGULAR' AND plan.\"originalDate\"=a.date");
    expect(sql).toContain(
      "COALESCE(plan.\"sourceScheduleFingerprint\", '') <> 'invalidated'",
    );
  });

  it("validateTarget (via proposeSession) passes sourceScheduleFingerprint != 'invalidated' and rejects conflicts against live recurring pairings", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-01T00:00:00Z"));
    const sourceWindow = plannedWindow(
      { date: "2026-11-04", startMin: 840, roomId: null, online: true },
      TZ,
    );
    const targetWindow = plannedWindow(
      { date: "2026-11-05", startMin: 900, roomId: null, online: true },
      TZ,
    );
    const findAssignments = vi.fn().mockResolvedValue([]);
    const tutorUser: {
      id: string;
      role: string;
      tutorId: string | null;
      studentId: string | null;
      email: string;
      tuteeMember: boolean;
      suspendedAt: Date | null;
      mergedIntoId: string | null;
      recoveryVoidedAt: Date | null;
      tutorAccessRevoked: boolean;
      preferredLocale: string;
    } = {
      id: "user-tutor",
      role: "TUTOR",
      tutorId: "tutor-1",
      studentId: null,
      email: "tutor@example.test",
      tuteeMember: false,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      tutorAccessRevoked: false,
      preferredLocale: "en",
    };
    const plan = {
      id: "plan-1",
      tutorId: "tutor-1",
      termId: "term-1",
      originalDate: "2026-11-04",
      timeZone: TZ,
      kind: "REGULAR",
      assignments: [{ pairingId: "pair-1", subject: "Math", tuteeIds: ["tutee-1"], primary: true }],
      continuationMembers: [],
      participants: [
        { id: "part-1", planId: "plan-1", cohortId: "cohort-1", tuteeId: "tutee-1", status: "SCHEDULED", tutee: { id: "tutee-1", status: "ACTIVE" } },
      ],
      tutor: { id: "tutor-1", status: "ACTIVE", user: tutorUser },
      term: { id: "term-1", active: true, startDate: null, endDate: null },
    };
    const cohort = {
      id: "cohort-1",
      planId: "plan-1",
      ...sourceWindow,
      status: "SCHEDULED",
      sourceInvalidated: false,
      refreshSuppressed: false,
      rescheduled: false,
      version: 1,
      plan,
      participants: plan.participants,
    };
    const { db } = makeBaseTx({
      user: {
        findUnique: vi.fn().mockResolvedValue(tutorUser),
        findUniqueOrThrow: vi.fn().mockResolvedValue(tutorUser),
        findMany: vi.fn().mockResolvedValue([tutorUser]),
      },
      tutor: {
        findUnique: vi.fn().mockResolvedValue({ id: "tutor-1", status: "ACTIVE", user: tutorUser }),
      },
      tutee: {
        findUnique: vi.fn().mockResolvedValue({ id: "tutee-1", status: "ACTIVE" }),
      },
      pairing: {
        findMany: vi.fn(async ({ where }: { where?: Record<string, unknown> }) => {
          // Recurring query checks dayOfWeek: 4 (2026-11-05 is Thursday).
          if (where?.dayOfWeek === 4) {
            return [
              {
                id: "pair-invalidated-plan",
                tutorId: "tutor-1",
                roomId: null,
                startMin: targetWindow.startMin,
                dayOfWeek: 4,
                tutees: [{ tuteeId: "tutee-other" }],
              },
            ];
          }
          // Source freshness check for pair-1.
          return [
            {
              id: "pair-1",
              tutorId: "tutor-1",
              termId: "term-1",
              subject: "Math",
              groupId: null,
              scheduleConfirmed: true,
              dayOfWeek: 3,
              startMin: 840,
              tutees: [{ tuteeId: "tutee-1" }],
            },
          ];
        }),
      },
      sessionPlan: {
        findUniqueOrThrow: vi.fn().mockResolvedValue(plan),
      },
      sessionPlanCohort: {
        findUnique: vi.fn().mockResolvedValue(cohort),
        findUniqueOrThrow: vi.fn().mockResolvedValue(cohort),
        findMany: vi.fn().mockResolvedValue([]),
      },
      sessionPlanParticipant: {
        findMany: vi.fn().mockResolvedValue([{ tuteeId: "tutee-1" }]),
      },
      sessionPlanningRequest: {
        findMany: vi.fn().mockResolvedValue([]),
        create: vi.fn().mockResolvedValue({ id: "req-1", planId: "plan-1", cohortId: "cohort-1", kind: "RESCHEDULE", scope: "ONE", participantIds: ["tutee-1"] }),
        findUnique: vi.fn().mockResolvedValue({
          id: "req-1",
          planId: "plan-1",
          cohortId: "cohort-1",
          kind: "RESCHEDULE",
          scope: "ONE",
          status: "PENDING",
          stage: 1,
          participantIds: ["tutee-1"],
          rejectionKeys: [],
          currentOfferId: null,
          parentRequestId: null,
          offers: [],
          plan,
        }),
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "req-1",
          planId: "plan-1",
          cohortId: "cohort-1",
          kind: "RESCHEDULE",
          scope: "ONE",
          status: "PENDING",
          stage: 1,
          participantIds: ["tutee-1"],
          rejectionKeys: [],
          currentOfferId: null,
          parentRequestId: null,
          offers: [],
          plan,
        }),
      },
      sessionPlanAssignment: {
        findMany: findAssignments,
      },
    });

    await expect(
      proposeSession(db, { id: "user-tutor", tutorId: "tutor-1" }, {
        cohortId: "cohort-1",
        expectedVersion: 1,
        clientKey: "ck-1080",
        kind: "RESCHEDULE",
        scope: "ONE",
        tuteeId: "tutee-1",
        date: "2026-11-05",
        startMin: 900,
        online: true,
        roomId: null,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "That time conflicts with a recurring assignment.",
    });

    expect(findAssignments).toHaveBeenCalledTimes(1);
    const firstArg = findAssignments.mock.calls[0]?.[0] as
      | { where?: { plan?: Record<string, unknown> } }
      | undefined;
    expect(firstArg?.where?.plan).toEqual({
      originalDate: "2026-11-05",
      kind: "REGULAR",
      sourceScheduleFingerprint: { not: "invalidated" },
    });
  });
});

describe("#1081: formalizeSeparateSessions handles un-reusable parent offers without deadlock", () => {
  function buildSplitFixture(opts: {
    nowIso: string;
    offerDate: string;
    offerStartMin: number;
    blockingTuteeId?: string;
    parentKind?: "RESCHEDULE" | "EXTRA";
  }) {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(opts.nowIso));
    const sourceWindow = plannedWindow(
      { date: "2026-11-05", startMin: 840, roomId: null, online: true },
      TZ,
    );
    const parentOfferWindow = plannedWindow(
      { date: opts.offerDate, startMin: opts.offerStartMin, roomId: null, online: true },
      TZ,
    );
    const tutorUser: {
      id: string;
      role: string;
      tutorId: string | null;
      studentId: string | null;
      email: string;
      tuteeMember: boolean;
      suspendedAt: Date | null;
      mergedIntoId: string | null;
      recoveryVoidedAt: Date | null;
      tutorAccessRevoked: boolean;
      preferredLocale: string;
    } = {
      id: "user-tutor",
      role: "TUTOR",
      tutorId: "tutor-1",
      studentId: null,
      email: "tutor@example.test",
      tuteeMember: false,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      tutorAccessRevoked: false,
      preferredLocale: "en",
    };
    const studentUsers: Record<string, typeof tutorUser> = {
      "tutee-1": {
        ...tutorUser,
        id: "user-s1",
        tutorId: null,
        studentId: "tutee-1",
        email: "s1@example.test",
        tuteeMember: true,
      },
      "tutee-2": {
        ...tutorUser,
        id: "user-s2",
        tutorId: null,
        studentId: "tutee-2",
        email: "s2@example.test",
        tuteeMember: true,
      },
    };
    const plan = {
      id: "plan-1",
      tutorId: "tutor-1",
      termId: "term-1",
      originalDate: "2026-11-05",
      timeZone: TZ,
      kind: "REGULAR",
      assignments: [{ pairingId: "pair-1", subject: "Math", tuteeIds: ["tutee-1", "tutee-2"], primary: true }],
      continuationMembers: [],
      participants: [
        { id: "p1", planId: "plan-1", cohortId: "cohort-1", tuteeId: "tutee-1", status: "SCHEDULED", tutee: { id: "tutee-1", status: "ACTIVE" } },
        { id: "p2", planId: "plan-1", cohortId: "cohort-1", tuteeId: "tutee-2", status: "SCHEDULED", tutee: { id: "tutee-2", status: "ACTIVE" } },
      ],
      tutor: { id: "tutor-1", status: "ACTIVE", user: tutorUser },
      term: { id: "term-1", active: true, startDate: null, endDate: null },
    };
    const cohort = {
      id: "cohort-1",
      planId: "plan-1",
      ...sourceWindow,
      status: "SCHEDULED",
      sourceInvalidated: false,
      refreshSuppressed: false,
      rescheduled: false,
      version: 1,
      plan,
      participants: plan.participants,
    };
    const parentOffer = {
      id: "offer-parent",
      requestId: "req-parent",
      ...parentOfferWindow,
      cutoffAt: new Date(Math.min(sourceWindow.startsAt.getTime(), parentOfferWindow.startsAt.getTime())),
      responses: [
        { id: "r-tutor", actorKey: "tutor:tutor-1", actorUserId: "user-tutor", state: "ACCEPTED", acceptedBy: "AUTHOR", deadline: null },
        { id: "r-s1", actorKey: "tutee:tutee-1", actorUserId: "user-s1", state: "ACCEPTED", acceptedBy: "EXPLICIT", deadline: null },
        { id: "r-s2", actorKey: "tutee:tutee-2", actorUserId: "user-s2", state: "PENDING", acceptedBy: null, deadline: null },
      ],
    };
    const requests = new Map<string, Record<string, unknown>>();
    const parentRequest: Record<string, unknown> = {
      id: "req-parent",
      planId: "plan-1",
      cohortId: "cohort-1",
      kind: opts.parentKind ?? "RESCHEDULE",
      scope: "ALL",
      status: "SPLIT_REQUESTED",
      stage: 1,
      version: 3,
      participantIds: ["tutee-1", "tutee-2"],
      rejectionKeys: ["tutee:tutee-2"],
      currentOfferId: "offer-parent",
      parentRequestId: null,
      offers: [parentOffer],
      plan,
    };
    requests.set("req-parent", parentRequest);

    const createdChildren: Record<string, unknown>[] = [];
    const createdOffers: Record<string, unknown>[] = [];
    const notices: Array<{ event: string }> = [];
    let childSeq = 0;

    const blockingCohorts = opts.blockingTuteeId
      ? [
          {
            id: "blocking-cohort",
            planId: "other-plan",
            startsAt: parentOfferWindow.startsAt,
            endsAt: parentOfferWindow.endsAt,
            roomId: null,
            online: true,
            plan: { tutorId: "other-tutor" },
            participants: [{ tuteeId: opts.blockingTuteeId }],
          },
        ]
      : [];

    const { db } = makeBaseTx({
      $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
        const sql = strings.join("?");
        // readOverlappingCohorts query
        if (sql.includes('FROM "SessionPlanCohort" c')) {
          return blockingCohorts.map((c) => ({
            id: c.id,
            planId: c.planId,
            startsAt: c.startsAt,
            endsAt: c.endsAt,
            roomId: c.roomId,
            online: c.online,
            tutorId: c.plan.tutorId,
            participantIds: c.participants.map((p) => p.tuteeId),
          }));
        }
        // readOverlappingHolds query: return any PENDING child requests already created!
        if (sql.includes('FROM "SessionPlanningRequest" r')) {
          return createdChildren
            .filter((child) => child.status === "PENDING" && child.currentOfferId)
            .flatMap((child) => {
              const childOffer = (child.offers as Array<Record<string, unknown>>).find(
                (o) => o.id === child.currentOfferId,
              );
              if (!childOffer) return [];
              return [
                {
                  id: child.id,
                  currentOfferId: child.currentOfferId,
                  kind: child.kind,
                  parentRequestId: child.parentRequestId,
                  participantIds: child.participantIds,
                  tutorId: "tutor-1",
                  offerId: childOffer.id,
                  startsAt: childOffer.startsAt,
                  endsAt: childOffer.endsAt,
                  roomId: childOffer.roomId,
                  online: childOffer.online,
                },
              ];
            });
        }
        return [];
      }),
      user: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
          if (where.id === "user-tutor") return tutorUser;
          return Object.values(studentUsers).find((u) => u.id === where.id) ?? null;
        }),
        findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
          if (where.id === "user-tutor") return tutorUser;
          return Object.values(studentUsers).find((u) => u.id === where.id) ?? tutorUser;
        }),
        findFirst: vi.fn(async ({ where }: { where: { studentId?: string } }) => {
          return where.studentId ? (studentUsers[where.studentId] ?? null) : null;
        }),
        findMany: vi.fn().mockResolvedValue([tutorUser, ...Object.values(studentUsers)]),
      },
      tutor: {
        findUnique: vi.fn().mockResolvedValue({ id: "tutor-1", status: "ACTIVE", user: tutorUser }),
      },
      tutee: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({
          id: where.id,
          status: "ACTIVE",
        })),
      },
      pairing: {
        findMany: vi.fn(async ({ where }: { where?: Record<string, unknown> }) => {
          if (where?.dayOfWeek !== undefined) return [];
          return [
            {
              id: "pair-1",
              tutorId: "tutor-1",
              termId: "term-1",
              subject: "Math",
              groupId: null,
              scheduleConfirmed: true,
              dayOfWeek: 4,
              startMin: 840,
              tutees: [{ tuteeId: "tutee-1" }, { tuteeId: "tutee-2" }],
            },
          ];
        }),
        findUnique: vi.fn().mockResolvedValue({ dayOfWeek: 4, scheduleEffectiveFrom: null }),
      },
      sessionPlan: {
        findUnique: vi.fn().mockResolvedValue(null),
        findUniqueOrThrow: vi.fn().mockResolvedValue(plan),
      },
      sessionPlanCohort: {
        findUnique: vi.fn().mockResolvedValue(cohort),
        findUniqueOrThrow: vi.fn().mockResolvedValue(cohort),
        findFirst: vi.fn().mockResolvedValue(null),
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
          id: "moved-cohort",
          ...data,
          version: 1,
        })),
        update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
          ...cohort,
          ...data,
          version: 2,
        })),
      },
      sessionPlanParticipant: {
        findMany: vi.fn().mockResolvedValue([
          { tuteeId: "tutee-1" },
          { tuteeId: "tutee-2" },
        ]),
        update: vi.fn().mockResolvedValue({ id: "p1" }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        count: vi.fn().mockResolvedValue(1),
      },
      sessionPlanningRequest: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
          requests.get(where.id) ?? null,
        ),
        findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
          const found = requests.get(where.id);
          if (!found) throw new Error(`Missing request ${where.id}`);
          return found;
        }),
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          childSeq += 1;
          const child: Record<string, unknown> = {
            id: `child-${childSeq}`,
            status: "PENDING",
            stage: 1,
            version: 1,
            rejectionKeys: [],
            currentOfferId: null,
            offers: [],
            plan,
            ...data,
          };
          requests.set(child.id as string, child);
          createdChildren.push(child);
          return child;
        }),
        update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const row = requests.get(where.id)!;
          if (data.status !== undefined) row.status = data.status;
          if (data.currentOfferId !== undefined) row.currentOfferId = data.currentOfferId;
          row.version = (row.version as number) + 1;
          return row;
        }),
      },
      sessionPlanningOffer: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          const id = `offer-child-${createdOffers.length + 1}`;
          const responsesCreate = (data.responses as { create: Array<Record<string, unknown>> }).create.map(
            (r, i) => ({ id: `${id}-resp-${i}`, ...r }),
          );
          const created = {
            id,
            ...data,
            responses: responsesCreate,
          };
          createdOffers.push(created);
          const req = requests.get(data.requestId as string)!;
          (req.offers as Array<Record<string, unknown>>).push(created);
          return created;
        }),
      },
      sessionPlanningResponse: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      sessionNotice: {
        findFirst: vi.fn().mockResolvedValue(null),
        findMany: vi.fn().mockResolvedValue([]),
        count: vi.fn().mockResolvedValue(0),
        createMany: vi.fn(async ({ data }: { data: Array<{ event: string }> }) => {
          notices.push(...data);
          return { count: data.length };
        }),
        upsert: vi.fn(async ({ create }: { create: { event: string } }) => {
          notices.push({ event: create.event });
          return { id: `notice-${notices.length}` };
        }),
      },
    });

    return { db, parentRequest, createdChildren, createdOffers, notices };
  }

  it("unblocks mode 1: parent ALL offer overlapping source window closes cleanly without deadlock", async () => {
    // Source is 2026-11-05 14:00-14:45 (startMin 840); parent offer is 14:15-15:00 (startMin 855, overlaps source!).
    const f = buildSplitFixture({
      nowIso: "2026-11-01T00:00:00Z",
      offerDate: "2026-11-05",
      offerStartMin: 855,
    });
    const res = await formalizeSeparateSessions(
      f.db,
      { id: "user-tutor", tutorId: "tutor-1" },
      { requestId: "req-parent", expectedVersion: 3, clientKey: "ck-m1" },
    );
    expect(res).toEqual({
      id: "req-parent",
      childIds: [],
      skippedParticipantIds: ["tutee-1", "tutee-2"],
    });
    expect(f.parentRequest.status).toBe("STALE");
    expect(f.createdChildren).toHaveLength(0);
    // Must NEVER emit "cancelled" notice (session itself is intact).
    expect(f.notices.every((n) => n.event === "stale")).toBe(true);
  });

  it("unblocks mode 2: lost unheld slot for one learner skips only that learner and formalizes the valid sibling", async () => {
    // Parent offer is 2026-11-06 15:00-15:45; tutee-2 got booked elsewhere after SPLIT_REQUESTED released hold.
    const f = buildSplitFixture({
      nowIso: "2026-11-01T00:00:00Z",
      offerDate: "2026-11-06",
      offerStartMin: 900,
      blockingTuteeId: "tutee-2",
    });
    const res = await formalizeSeparateSessions(
      f.db,
      { id: "user-tutor", tutorId: "tutor-1" },
      { requestId: "req-parent", expectedVersion: 3, clientKey: "ck-m2" },
    );
    expect(res.childIds).toHaveLength(1);
    expect(res.skippedParticipantIds).toEqual(["tutee-2"]);
    expect(f.parentRequest.status).toBe("SPLIT");
    expect(f.createdChildren).toHaveLength(1);
    expect(f.createdChildren[0]?.participantIds).toEqual(["tutee-1"]);
  });

  it("unblocks mode 3: expired parent offer (offer.startsAt <= now < source.startsAt) closes as EXPIRED without deadlock", async () => {
    // Source is 2026-11-05 14:00 (06:00Z); parent offer was 2026-11-03 14:00 (06:00Z); now is 2026-11-04 00:00Z.
    const f = buildSplitFixture({
      nowIso: "2026-11-04T00:00:00Z",
      offerDate: "2026-11-03",
      offerStartMin: 840,
    });
    const res = await formalizeSeparateSessions(
      f.db,
      { id: "user-tutor", tutorId: "tutor-1" },
      { requestId: "req-parent", expectedVersion: 3, clientKey: "ck-m3" },
    );
    expect(res).toEqual({
      id: "req-parent",
      childIds: [],
      skippedParticipantIds: ["tutee-1", "tutee-2"],
    });
    expect(f.parentRequest.status).toBe("EXPIRED");
    expect(f.notices.every((n) => n.event === "expired")).toBe(true);
  });

  it("supports custom per-child childOffers without falsely carrying forward consent on changed times, and supports cancel: true", async () => {
    // Parent offer overlapped source (855), tutor supplies valid non-overlapping per-child times!
    const f1 = buildSplitFixture({
      nowIso: "2026-11-01T00:00:00Z",
      offerDate: "2026-11-05",
      offerStartMin: 855,
    });
    const res1 = await formalizeSeparateSessions(
      f1.db,
      { id: "user-tutor", tutorId: "tutor-1" },
      {
        requestId: "req-parent",
        expectedVersion: 3,
        clientKey: "ck-custom",
        childOffers: {
          "tutee-1": { date: "2026-11-06", startMin: 900, online: true, roomId: null },
          "tutee-2": { date: "2026-11-06", startMin: 960, online: true, roomId: null },
        },
      },
    );
    expect(res1.childIds).toHaveLength(2);
    expect(res1.skippedParticipantIds).toBeUndefined();
    expect(f1.parentRequest.status).toBe("SPLIT");
    // Mutual consent from parent offer (2026-11-05 855) must NOT carry forward onto changed custom time (2026-11-06 900).
    const tutee1Responses = f1.createdOffers[0]!.responses as Array<{ actorKey: string; state: string }>;
    expect(tutee1Responses.find((r) => r.actorKey === "tutee:tutee-1")?.state).toBe("PENDING");

    // Explicit cancel: true closes cleanly without creating children.
    const f2 = buildSplitFixture({
      nowIso: "2026-11-01T00:00:00Z",
      offerDate: "2026-11-06",
      offerStartMin: 900,
    });
    const res2 = await formalizeSeparateSessions(
      f2.db,
      { id: "user-tutor", tutorId: "tutor-1" },
      { requestId: "req-parent", expectedVersion: 3, clientKey: "ck-cancel", cancel: true },
    );
    expect(res2.childIds).toEqual([]);
    expect(f2.parentRequest.status).toBe("STALE");
    expect(f2.createdChildren).toHaveLength(0);
  });

  it("reloads source cohort per participant and resolves transferred participant execution owner during split formalization", async () => {
    const f = buildSplitFixture({
      nowIso: "2026-11-01T00:00:00Z",
      offerDate: "2026-11-06",
      offerStartMin: 900,
    });
    const cohortSpy = (
      f.db as unknown as {
        sessionPlanCohort: { findUnique: ReturnType<typeof vi.fn> };
      }
    ).sessionPlanCohort.findUnique;
    const res = await formalizeSeparateSessions(
      f.db,
      { id: "user-tutor", tutorId: "tutor-1" },
      { requestId: "req-parent", expectedVersion: 3, clientKey: "ck-reload" },
    );
    expect(res.childIds).toHaveLength(2);
    expect(res.skippedParticipantIds).toBeUndefined();
    // Initial check + reloaded per participant inside loop (+ makeOffer / finishAgreement reads).
    expect(cohortSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
  });
});

describe("#1082 & #1083: syncContinuationPlanMembership pre-cutover swap suppression and tutoring-pause notice copy", () => {
  function buildContinuationFixture(opts: {
    calendarDays: Array<{ date: string; isSchoolDay: boolean; timetableWeekday: number | null; active: boolean; version: number; scheduleRevision: number }>;
    pauses: Array<{ date: string; endDate: string; schedulingEffect: "PAUSE_REGULAR" | "NOTICE"; active: boolean }>;
    scheduleEffectiveFrom: string | null;
    pairingDayOfWeek: number;
  }) {
    const now = new Date("2026-11-01T00:00:00Z");
    const origWindow = plannedWindow(
      { date: "2026-11-04", startMin: 840, roomId: null, online: false },
      TZ,
    );
    const tutorUser = {
      id: "user-tutor",
      email: "tutor@example.test",
      role: "TUTOR",
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      tutorAccessRevoked: false,
      preferredLocale: "en",
    };
    const newTuteeUser = {
      id: "user-new-tutee",
      email: "new@example.test",
      role: "TUTOR",
      studentId: "tutee-new",
      tuteeMember: true,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      preferredLocale: "en",
    };
    const createdParticipants: Array<Record<string, unknown>> = [];
    const notices: Array<{ event: string; context: Record<string, unknown> }> = [];
    const cohort = {
      id: "cohort-wed",
      planId: "plan-wed",
      ...origWindow,
      status: "SCHEDULED",
      sourceInvalidated: false,
      refreshSuppressed: false,
      rescheduled: false,
      version: 1,
    };
    const plan = {
      id: "plan-wed",
      generationKey: "p:pair-1:2026-11-04",
      tutorId: "tutor-1",
      termId: "term-1",
      originalDate: "2026-11-04", // Wednesday (ISO weekday 3)
      timeZone: TZ,
      kind: "REGULAR",
      assignments: [{ pairingId: "pair-1", subject: "Math", tuteeIds: ["tutee-orig"], primary: true }],
      continuationMembers: [],
      participants: [
        { id: "part-orig", planId: "plan-wed", cohortId: "cohort-wed", tuteeId: "tutee-orig", status: "SCHEDULED", tutee: { id: "tutee-orig", status: "ACTIVE" } },
      ],
      cohorts: [cohort],
      tutor: { id: "tutor-1", status: "ACTIVE", user: tutorUser },
      term: { id: "term-1", active: true, startDate: null, endDate: null },
    };

    const { tx } = makeBaseTx({
      pairing: {
        findUnique: vi.fn().mockResolvedValue({
          id: "pair-1",
          tutorId: "tutor-1",
          termId: "term-1",
          subject: "Math",
          groupId: null,
          dayOfWeek: opts.pairingDayOfWeek,
          startMin: 840,
          roomId: null,
          scheduleEffectiveFrom: opts.scheduleEffectiveFrom,
        }),
        findMany: vi.fn().mockResolvedValue([
          {
            id: "pair-1",
            tutorId: "tutor-1",
            termId: "term-1",
            subject: "Math",
            groupId: null,
            tutees: [{ tuteeId: "tutee-orig" }, { tuteeId: "tutee-new" }],
          },
        ]),
      },
      schoolCalendarDay: { findMany: vi.fn().mockResolvedValue(opts.calendarDays) },
      programCalendarDay: { findMany: vi.fn().mockResolvedValue(opts.pauses) },
      sessionPlan: {
        findMany: vi.fn().mockResolvedValue([plan]),
        findUniqueOrThrow: vi.fn().mockResolvedValue(plan),
      },
      sessionPlanContinuationMember: {
        upsert: vi.fn().mockResolvedValue({ id: "cm-1" }),
      },
      sessionPlanParticipant: {
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          createdParticipants.push(data);
          return { id: "part-new", ...data };
        }),
      },
      sessionPlanCohort: {
        update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
          ...cohort,
          ...data,
          version: 2,
        })),
      },
      user: {
        findMany: vi.fn().mockResolvedValue([newTuteeUser]),
        findFirst: vi.fn().mockResolvedValue(newTuteeUser),
      },
      sessionNotice: {
        findFirst: vi.fn().mockResolvedValue(null),
        findMany: vi.fn().mockResolvedValue([]),
        count: vi.fn().mockResolvedValue(0),
        createMany: vi.fn(async ({ data }: { data: Array<{ event: string; context: Record<string, unknown> }> }) => {
          notices.push(...data);
          return { count: data.length };
        }),
      },
    });
    return { tx, now, createdParticipants, notices };
  }

  it("#1083: emits cancelled pause notice with pause range instead of schedule_updated on a tutoring-paused date", async () => {
    const f = buildContinuationFixture({
      calendarDays: [],
      pauses: [{ date: "2026-11-03", endDate: "2026-11-05", schedulingEffect: "PAUSE_REGULAR", active: true }],
      scheduleEffectiveFrom: null,
      pairingDayOfWeek: 3,
    });
    await syncContinuationPlanMembership(
      f.tx,
      {
        assignmentId: "cont-1",
        pairingId: "pair-1",
        tuteeId: "tutee-new",
        joinedAt: f.now,
      },
      f.now,
    );
    expect(f.createdParticipants).toHaveLength(1);
    expect(f.createdParticipants[0]).toMatchObject({
      tuteeId: "tutee-new",
      status: "CANCELLED",
      calendarSuppressed: false,
      tutoringPauseSuppressed: true,
    });
    expect(f.notices.length).toBeGreaterThanOrEqual(1);
    for (const notice of f.notices) {
      expect(notice.event).toBe("cancelled");
      expect(notice.context).toMatchObject({
        outcomeReason: "TUTORING_PAUSE",
        pauseStartDate: "2026-11-03",
        pauseEndDate: "2026-11-05",
      });
      const copy = sessionPlanningNoticeCopy(notice.event, notice.context, false, "en");
      expect(copy.text).toContain("Regular tutoring is paused");
      expect(copy.text).not.toContain("Confirmed time");
    }
  });

  it("#1082: marks continuation member calendarSuppressed on a pre-cutover date whose timetable weekday was swapped away", async () => {
    // Pairing edited to Friday (5) effective 2026-11-09; 2026-11-04 (Wed = 3) is pre-cutover,
    // and admin added a SchoolCalendarDay swap making 2026-11-04 follow Friday's timetable (5).
    const f = buildContinuationFixture({
      calendarDays: [
        {
          date: "2026-11-04",
          isSchoolDay: true,
          timetableWeekday: 5,
          active: true,
          version: 1,
          scheduleRevision: 1,
        },
      ],
      pauses: [],
      scheduleEffectiveFrom: "2026-11-09",
      pairingDayOfWeek: 5,
    });
    await syncContinuationPlanMembership(
      f.tx,
      {
        assignmentId: "cont-2",
        pairingId: "pair-1",
        tuteeId: "tutee-new",
        joinedAt: f.now,
      },
      f.now,
    );
    expect(f.createdParticipants).toHaveLength(1);
    expect(f.createdParticipants[0]).toMatchObject({
      tuteeId: "tutee-new",
      status: "CANCELLED",
      calendarSuppressed: true,
      tutoringPauseSuppressed: false,
    });
    expect(f.notices.every((n) => n.event === "cancelled")).toBe(true);
  });

  it("#1082: previewProgramCalendarImpact checks effectiveTimetableWeekday against originalDate for pre-cutover plans", async () => {
    const now = new Date("2026-11-01T00:00:00Z");
    const origWindow = plannedWindow(
      { date: "2026-11-04", startMin: 840, roomId: null, online: false },
      TZ,
    );
    const plan = {
      id: "plan-wed",
      tutorId: "tutor-1",
      termId: "term-1",
      originalDate: "2026-11-04", // Wednesday (3)
      timeZone: TZ,
      kind: "REGULAR",
      assignments: [{ pairingId: "pair-1", subject: "Math", tuteeIds: ["tutee-1"], primary: true }],
      continuationMembers: [],
      participants: [
        {
          id: "part-1",
          planId: "plan-wed",
          cohortId: "cohort-wed",
          tuteeId: "tutee-1",
          status: "CANCELLED",
          scheduleOverride: false,
          calendarSuppressed: false,
          tutoringPauseSuppressed: true,
          tutee: { id: "tutee-1", status: "ACTIVE" },
        },
      ],
      tutor: { id: "tutor-1", status: "ACTIVE", user: { id: "user-tutor" } },
      term: { id: "term-1", active: true, startDate: null, endDate: null },
    };
    const cohort = {
      id: "cohort-wed",
      planId: "plan-wed",
      ...origWindow,
      status: "CANCELLED",
      rescheduled: false,
      plan,
    };
    const { db } = makeBaseTx({
      programCalendarDay: {
        findMany: vi.fn().mockResolvedValue([
          {
            date: "2026-11-04",
            endDate: "2026-11-04",
            schedulingEffect: "PAUSE_REGULAR",
            active: true,
          },
        ]),
      },
      schoolCalendarDay: {
        findMany: vi.fn().mockResolvedValue([
          {
            date: "2026-11-04",
            isSchoolDay: true,
            timetableWeekday: 5, // Swapped to Friday (matches post-cutover pairing.dayOfWeek, NOT pre-cutover Wed!)
            active: true,
            version: 1,
            scheduleRevision: 1,
          },
        ]),
      },
      sessionPlanCohort: {
        findMany: vi.fn().mockResolvedValue([cohort]),
      },
      pairing: {
        findUnique: vi.fn().mockResolvedValue({
          scheduleConfirmed: true,
          dayOfWeek: 5,
          startMin: 900,
          roomId: null,
          scheduleEffectiveFrom: "2026-11-09",
        }),
        findMany: vi.fn().mockResolvedValue([
          {
            id: "pair-1",
            tutorId: "tutor-1",
            termId: "term-1",
            subject: "Math",
            groupId: null,
            tutees: [{ tuteeId: "tutee-1" }],
          },
        ]),
      },
      sessionPlanningRequest: { findMany: vi.fn().mockResolvedValue([]) },
    });

    const impact = await previewProgramCalendarImpact(
      db,
      { date: "2026-11-04", endDate: "2026-11-04", remove: true },
      now,
    );
    // Swapped Wed -> Fri blocks restoration of the pre-cutover Wed plan.
    expect(impact.restorationCount).toBe(0);
  });
});

describe("#1084: consolidated/transferred tutee split requests and transferredPlanIsCurrent lock ordering", () => {
  it("allows a consolidated/transferred tutee whose current response is ACCEPTED to call requestSeparateSession", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-01T00:00:00Z"));
    const sourceWindow = plannedWindow(
      { date: "2026-11-05", startMin: 840, roomId: null, online: true },
      TZ,
    );
    const offerWindow = plannedWindow(
      { date: "2026-11-06", startMin: 900, roomId: null, online: true },
      TZ,
    );
    const tutorUser: {
      id: string;
      role: string;
      tutorId: string | null;
      studentId: string | null;
      email: string;
      tuteeMember: boolean;
      suspendedAt: Date | null;
      mergedIntoId: string | null;
      recoveryVoidedAt: Date | null;
      tutorAccessRevoked: boolean;
      preferredLocale: string;
    } = {
      id: "user-tutor",
      role: "TUTOR",
      tutorId: "tutor-1",
      studentId: null,
      email: "tutor@example.test",
      tuteeMember: false,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      tutorAccessRevoked: false,
      preferredLocale: "en",
    };
    // tuteeA was consolidated/transferred to tuteeB (owned by userB).
    const userB = {
      id: "user-b",
      role: "TUTOR",
      tutorId: null,
      studentId: "tutee-b",
      email: "b@example.test",
      tuteeMember: true,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      tutorAccessRevoked: false,
      preferredLocale: "en",
    };
    const userPeer = {
      ...userB,
      id: "user-peer",
      studentId: "tutee-peer",
      email: "peer@example.test",
    };
    const plan = {
      id: "plan-1",
      tutorId: "tutor-1",
      termId: "term-1",
      originalDate: "2026-11-05",
      timeZone: TZ,
      kind: "REGULAR",
      assignments: [{ pairingId: "pair-1", subject: "Math", tuteeIds: ["tutee-a", "tutee-peer"], primary: true }],
      continuationMembers: [],
      participants: [
        { id: "part-a", planId: "plan-1", cohortId: "cohort-1", tuteeId: "tutee-a", status: "SCHEDULED", tutee: { id: "tutee-a", status: "ACTIVE" } },
        { id: "part-p", planId: "plan-1", cohortId: "cohort-1", tuteeId: "tutee-peer", status: "SCHEDULED", tutee: { id: "tutee-peer", status: "ACTIVE" } },
      ],
      tutor: { id: "tutor-1", status: "ACTIVE", user: tutorUser },
      term: { id: "term-1", active: true, startDate: null, endDate: null },
    };
    const cohort = {
      id: "cohort-1",
      planId: "plan-1",
      ...sourceWindow,
      status: "SCHEDULED",
      sourceInvalidated: false,
      refreshSuppressed: false,
      rescheduled: false,
      version: 1,
      plan,
      participants: plan.participants,
    };
    const request: Record<string, unknown> = {
      id: "req-1",
      planId: "plan-1",
      cohortId: "cohort-1",
      kind: "RESCHEDULE",
      scope: "ALL",
      status: "PENDING",
      stage: 1,
      version: 2,
      // Retains immutable original tutee-a; user-b already authored the counteroffer
      // so user-b's response is ACCEPTED (not PENDING) and rejectionKeys has "tutee:tutee-a".
      participantIds: ["tutee-a", "tutee-peer"],
      rejectionKeys: ["tutee:tutee-a"],
      currentOfferId: "offer-1",
      offers: [
        {
          id: "offer-1",
          requestId: "req-1",
          ...offerWindow,
          cutoffAt: sourceWindow.startsAt,
          responses: [
            { id: "resp-tutor", actorKey: "tutor:tutor-1", actorUserId: "user-tutor", state: "PENDING", deadline: null },
            { id: "resp-a", actorKey: "tutee:tutee-a", actorUserId: "user-b", state: "ACCEPTED", acceptedBy: "AUTHOR", deadline: null },
            { id: "resp-p", actorKey: "tutee:tutee-peer", actorUserId: "user-peer", state: "PENDING", deadline: null },
          ],
        },
      ],
      plan,
    };

    const { db } = makeBaseTx({
      user: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
          if (where.id === "user-b") return userB;
          if (where.id === "user-tutor") return tutorUser;
          if (where.id === "user-peer") return userPeer;
          return null;
        }),
        findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => ({
          id: where.id,
          mergedIntoId: null,
        })),
        findFirst: vi.fn(async ({ where }: { where: { studentId?: string } }) => {
          if (where.studentId === "tutee-b") return userB;
          if (where.studentId === "tutee-peer") return userPeer;
          return null;
        }),
        findMany: vi.fn().mockResolvedValue([tutorUser, userB, userPeer]),
      },
      tutee: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({
          id: where.id,
          status: "ACTIVE",
        })),
      },
      participantConsolidation: {
        findUnique: vi.fn(async ({ where }: { where: { kind_sourceId: { kind: string; sourceId: string } } }) =>
          where.kind_sourceId.kind === "TUTEE" && where.kind_sourceId.sourceId === "tutee-a"
            ? { kind: "TUTEE", sourceId: "tutee-a", targetId: "tutee-b", active: true }
            : null,
        ),
        findMany: vi.fn().mockResolvedValue([
          { kind: "TUTEE", sourceId: "tutee-a", targetId: "tutee-b", active: true },
        ]),
      },
      sessionParticipantExecution: {
        findUnique: vi.fn(async ({ where }: { where: { participantId: string } }) =>
          where.participantId === "part-a"
            ? { participantId: "part-a", tuteeId: "tutee-b" }
            : null,
        ),
        findMany: vi.fn().mockResolvedValue([
          { participantId: "part-a", tuteeId: "tutee-b" },
        ]),
      },
      sessionResponseExecution: {
        findUnique: vi.fn(async ({ where }: { where: { responseId: string } }) =>
          where.responseId === "resp-a"
            ? { responseId: "resp-a", userId: "user-b", profileKind: "TUTEE", profileId: "tutee-b" }
            : null,
        ),
        findMany: vi.fn().mockResolvedValue([
          { responseId: "resp-a", userId: "user-b", profileKind: "TUTEE", profileId: "tutee-b" },
        ]),
      },
      pairing: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "pair-1",
            tutorId: "tutor-1",
            termId: "term-1",
            subject: "Math",
            groupId: null,
            tutees: [{ tuteeId: "tutee-a" }, { tuteeId: "tutee-peer" }],
          },
        ]),
      },
      sessionPlan: {
        findUniqueOrThrow: vi.fn().mockResolvedValue(plan),
      },
      sessionPlanCohort: {
        findUnique: vi.fn().mockResolvedValue(cohort),
        findUniqueOrThrow: vi.fn().mockResolvedValue(cohort),
      },
      sessionPlanningRequest: {
        findUnique: vi.fn().mockResolvedValue(request),
        findUniqueOrThrow: vi.fn().mockResolvedValue(request),
        update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          request.status = data.status;
          request.version = (request.version as number) + 1;
          return request;
        }),
      },
      sessionPlanningResponse: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
    });

    await expect(
      requestSeparateSession(
        db,
        { id: "user-b", tutorId: null },
        { requestId: "req-1", expectedVersion: 2, clientKey: "ck-split-1084" },
      ),
    ).resolves.toEqual({ id: "req-1" });
    expect(request.status).toBe("SPLIT_REQUESTED");
  });

  it("falls through to remaining owned participant when a stale non-PENDING response profile was transferred away", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-01T00:00:00Z"));
    const sourceWindow = plannedWindow(
      { date: "2026-11-05", startMin: 840, roomId: null, online: true },
      TZ,
    );
    const offerWindow = plannedWindow(
      { date: "2026-11-06", startMin: 900, roomId: null, online: true },
      TZ,
    );
    const tutorUser = {
      id: "user-tutor",
      role: "TUTOR",
      tutorId: "tutor-1",
      studentId: null,
      email: "tutor@example.test",
      tuteeMember: false,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      tutorAccessRevoked: false,
      preferredLocale: "en",
    };
    const userB = {
      id: "user-b",
      role: "TUTOR",
      tutorId: null,
      studentId: "tutee-peer",
      email: "b@example.test",
      tuteeMember: true,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      tutorAccessRevoked: false,
      preferredLocale: "en",
    };
    const userOther = {
      ...userB,
      id: "user-other",
      studentId: "tutee-a",
      email: "other@example.test",
    };
    const plan = {
      id: "plan-1",
      tutorId: "tutor-1",
      termId: "term-1",
      originalDate: "2026-11-05",
      timeZone: TZ,
      kind: "REGULAR",
      assignments: [{ pairingId: "pair-1", subject: "Math", tuteeIds: ["tutee-a", "tutee-peer"], primary: true }],
      continuationMembers: [],
      participants: [
        { id: "part-a", planId: "plan-1", cohortId: "cohort-1", tuteeId: "tutee-a", status: "SCHEDULED", tutee: { id: "tutee-a", status: "ACTIVE" } },
        { id: "part-p", planId: "plan-1", cohortId: "cohort-1", tuteeId: "tutee-peer", status: "SCHEDULED", tutee: { id: "tutee-peer", status: "ACTIVE" } },
      ],
      tutor: { id: "tutor-1", status: "ACTIVE", user: tutorUser },
      term: { id: "term-1", active: true, startDate: null, endDate: null },
    };
    const cohort = {
      id: "cohort-1",
      planId: "plan-1",
      ...sourceWindow,
      status: "SCHEDULED",
      sourceInvalidated: false,
      refreshSuppressed: false,
      rescheduled: false,
      version: 1,
      plan,
      participants: plan.participants,
    };
    const request: Record<string, unknown> = {
      id: "req-fallthrough",
      planId: "plan-1",
      cohortId: "cohort-1",
      kind: "RESCHEDULE",
      scope: "ALL",
      status: "PENDING",
      stage: 1,
      version: 2,
      participantIds: ["tutee-a", "tutee-peer"],
      rejectionKeys: ["tutee:tutee-peer"],
      currentOfferId: "offer-1",
      offers: [
        {
          id: "offer-1",
          requestId: "req-fallthrough",
          ...offerWindow,
          cutoffAt: sourceWindow.startsAt,
          responses: [
            { id: "resp-tutor", actorKey: "tutor:tutor-1", actorUserId: "user-tutor", state: "PENDING", deadline: null },
            // Stale ACCEPTED response authored by user-b before tutee-a transferred to user-other.
            { id: "resp-a", actorKey: "tutee:tutee-a", actorUserId: "user-b", state: "ACCEPTED", acceptedBy: "AUTHOR", deadline: null },
            // user-b still owns tutee-peer (which has already been accepted too, so not caught by PENDING loop).
            { id: "resp-p", actorKey: "tutee:tutee-peer", actorUserId: "user-b", state: "ACCEPTED", acceptedBy: "EXPLICIT", deadline: null },
          ],
        },
      ],
      plan,
    };
    const { db } = makeBaseTx({
      user: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
          if (where.id === "user-b") return userB;
          if (where.id === "user-tutor") return tutorUser;
          if (where.id === "user-other") return userOther;
          return null;
        }),
        findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => ({
          id: where.id,
          mergedIntoId: null,
        })),
        findFirst: vi.fn(async ({ where }: { where: { studentId?: string } }) => {
          if (where.studentId === "tutee-a") return userOther;
          if (where.studentId === "tutee-peer") return userB;
          return null;
        }),
        findMany: vi.fn().mockResolvedValue([tutorUser, userB, userOther]),
      },
      tutee: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({
          id: where.id,
          status: "ACTIVE",
        })),
      },
      pairing: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "pair-1",
            tutorId: "tutor-1",
            termId: "term-1",
            subject: "Math",
            groupId: null,
            tutees: [{ tuteeId: "tutee-a" }, { tuteeId: "tutee-peer" }],
          },
        ]),
      },
      sessionPlan: { findUniqueOrThrow: vi.fn().mockResolvedValue(plan) },
      sessionPlanCohort: {
        findUnique: vi.fn().mockResolvedValue(cohort),
        findUniqueOrThrow: vi.fn().mockResolvedValue(cohort),
      },
      sessionPlanningRequest: {
        findUnique: vi.fn().mockResolvedValue(request),
        findUniqueOrThrow: vi.fn().mockResolvedValue(request),
        update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          request.status = data.status;
          request.version = (request.version as number) + 1;
          return request;
        }),
      },
      sessionPlanningResponse: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
    });

    // Before the fix, respondingActor threw FORBIDDEN on resp-a before settleRequest
    // could run. With fallthrough, respondingActor resolves tutee-peer and lets
    // settleRequest cleanly settle the owner-drifted request to STALE (CONFLICT).
    await expect(
      requestSeparateSession(
        db,
        { id: "user-b", tutorId: null },
        { requestId: "req-fallthrough", expectedVersion: 2, clientKey: "ck-fallthrough" },
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(request.status).toBe("STALE");
  });

  it("resolves SessionParticipantExecution for non-PENDING response when SessionResponseExecution is absent", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-01T00:00:00Z"));
    const sourceWindow = plannedWindow(
      { date: "2026-11-05", startMin: 840, roomId: null, online: true },
      TZ,
    );
    const offerWindow = plannedWindow(
      { date: "2026-11-06", startMin: 900, roomId: null, online: true },
      TZ,
    );
    const tutorUser = {
      id: "user-tutor",
      role: "TUTOR",
      tutorId: "tutor-1",
      studentId: null,
      email: "tutor@example.test",
      tuteeMember: false,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      tutorAccessRevoked: false,
      preferredLocale: "en",
    };
    const userB = {
      id: "user-b",
      role: "TUTOR",
      tutorId: null,
      studentId: "tutee-b",
      email: "b@example.test",
      tuteeMember: true,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      tutorAccessRevoked: false,
      preferredLocale: "en",
    };
    const userPeer = {
      ...userB,
      id: "user-peer",
      studentId: "tutee-peer",
      email: "peer@example.test",
    };
    const plan = {
      id: "plan-1",
      tutorId: "tutor-1",
      termId: "term-1",
      originalDate: "2026-11-05",
      timeZone: TZ,
      kind: "REGULAR",
      assignments: [{ pairingId: "pair-1", subject: "Math", tuteeIds: ["tutee-a", "tutee-peer"], primary: true }],
      continuationMembers: [],
      participants: [
        { id: "part-a", planId: "plan-1", cohortId: "cohort-1", tuteeId: "tutee-a", status: "SCHEDULED", tutee: { id: "tutee-a", status: "ACTIVE" } },
        { id: "part-p", planId: "plan-1", cohortId: "cohort-1", tuteeId: "tutee-peer", status: "SCHEDULED", tutee: { id: "tutee-peer", status: "ACTIVE" } },
      ],
      tutor: { id: "tutor-1", status: "ACTIVE", user: tutorUser },
      term: { id: "term-1", active: true, startDate: null, endDate: null },
    };
    const cohort = {
      id: "cohort-1",
      planId: "plan-1",
      ...sourceWindow,
      status: "SCHEDULED",
      sourceInvalidated: false,
      refreshSuppressed: false,
      rescheduled: false,
      version: 1,
      plan,
      participants: plan.participants,
    };
    const request: Record<string, unknown> = {
      id: "req-part-exec-only",
      planId: "plan-1",
      cohortId: "cohort-1",
      kind: "RESCHEDULE",
      scope: "ALL",
      status: "PENDING",
      stage: 1,
      version: 2,
      participantIds: ["tutee-a", "tutee-peer"],
      rejectionKeys: ["tutee:tutee-a"],
      currentOfferId: "offer-1",
      offers: [
        {
          id: "offer-1",
          requestId: "req-part-exec-only",
          ...offerWindow,
          cutoffAt: sourceWindow.startsAt,
          responses: [
            { id: "resp-tutor", actorKey: "tutor:tutor-1", actorUserId: "user-tutor", state: "PENDING", deadline: null },
            { id: "resp-a", actorKey: "tutee:tutee-a", actorUserId: "user-b", state: "ACCEPTED", acceptedBy: "AUTHOR", deadline: null },
            { id: "resp-p", actorKey: "tutee:tutee-peer", actorUserId: "user-peer", state: "PENDING", deadline: null },
          ],
        },
      ],
      plan,
    };
    const { db } = makeBaseTx({
      user: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
          if (where.id === "user-b") return userB;
          if (where.id === "user-tutor") return tutorUser;
          if (where.id === "user-peer") return userPeer;
          return null;
        }),
        findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => ({
          id: where.id,
          mergedIntoId: null,
        })),
        findFirst: vi.fn(async ({ where }: { where: { studentId?: string } }) => {
          if (where.studentId === "tutee-b") return userB;
          if (where.studentId === "tutee-peer") return userPeer;
          return null;
        }),
        findMany: vi.fn().mockResolvedValue([tutorUser, userB, userPeer]),
      },
      tutee: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({
          id: where.id,
          status: "ACTIVE",
        })),
      },
      participantConsolidation: {
        findUnique: vi.fn(async ({ where }: { where: { kind_sourceId: { kind: string; sourceId: string } } }) =>
          where.kind_sourceId.kind === "TUTEE" && where.kind_sourceId.sourceId === "tutee-a"
            ? { kind: "TUTEE", sourceId: "tutee-a", targetId: "tutee-b", active: true }
            : null,
        ),
        findMany: vi.fn().mockResolvedValue([
          { kind: "TUTEE", sourceId: "tutee-a", targetId: "tutee-b", active: true },
        ]),
      },
      sessionParticipantExecution: {
        findUnique: vi.fn(async ({ where }: { where: { participantId: string } }) =>
          where.participantId === "part-a"
            ? { participantId: "part-a", tuteeId: "tutee-b" }
            : null,
        ),
        findMany: vi.fn().mockResolvedValue([
          { participantId: "part-a", tuteeId: "tutee-b" },
        ]),
      },
      // Intentionally NO sessionResponseExecution row for resp-a!
      pairing: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "pair-1",
            tutorId: "tutor-1",
            termId: "term-1",
            subject: "Math",
            groupId: null,
            tutees: [{ tuteeId: "tutee-a" }, { tuteeId: "tutee-peer" }],
          },
        ]),
      },
      sessionPlan: { findUniqueOrThrow: vi.fn().mockResolvedValue(plan) },
      sessionPlanCohort: {
        findUnique: vi.fn().mockResolvedValue(cohort),
        findUniqueOrThrow: vi.fn().mockResolvedValue(cohort),
      },
      sessionPlanningRequest: {
        findUnique: vi.fn().mockResolvedValue(request),
        findUniqueOrThrow: vi.fn().mockResolvedValue(request),
        update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          request.status = data.status;
          request.version = (request.version as number) + 1;
          return request;
        }),
      },
      sessionPlanningResponse: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
    });

    await expect(
      requestSeparateSession(
        db,
        { id: "user-b", tutorId: null },
        { requestId: "req-part-exec-only", expectedVersion: 2, clientKey: "ck-part-exec-only" },
      ),
    ).resolves.toEqual({ id: "req-part-exec-only" });
    expect(request.status).toBe("SPLIT_REQUESTED");
  });

  it("transferredPlanIsCurrent never locks User FOR SHARE after lockSessionPlanning", async () => {
    const { db, rawQueries } = makeBaseTx({
      sessionPlanExecution: {
        findUnique: vi.fn().mockResolvedValue({
          planId: "plan-1",
          tutorId: "exec-tutor",
          assignments: [{ sourcePairingId: "pair-orig", targetPairingId: "pair-exec" }],
        }),
      },
      tutor: {
        findUnique: vi.fn().mockResolvedValue({
          id: "exec-tutor",
          status: "ACTIVE",
          user: {
            id: "user-exec-tutor",
            role: "TUTOR",
            suspendedAt: null,
            mergedIntoId: null,
            recoveryVoidedAt: null,
            tutorAccessRevoked: false,
            schoolDeparture: null,
          },
        }),
      },
      sessionParticipantExecution: {
        findMany: vi.fn().mockResolvedValue([
          { participantId: "part-1", tuteeId: "exec-tutee" },
        ]),
      },
      pairing: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "pair-exec",
            tutorId: "exec-tutor",
            termId: "term-1",
            subject: "Math",
            groupId: null,
            tutees: [{ tuteeId: "exec-tutee" }],
          },
        ]),
      },
      studentRequestExecutionAssignment: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      studentSurvey: {
        findMany: vi.fn().mockResolvedValue([]),
      },
    });

    const ok = await transferredPlanIsCurrent(
      db,
      {
        id: "plan-1",
        termId: "term-1",
        kind: "REGULAR",
        term: { active: true },
        assignments: [{ pairingId: "pair-orig", subject: "Math", tuteeIds: ["orig-tutee"] }],
        participants: [{ id: "part-1", tuteeId: "orig-tutee" }],
        continuationMembers: [],
      },
      false,
    );
    expect(ok).toBe(true);
    // Must lock Tutor, Tutee, Pairing, PairingTutee, and NEVER User!
    expect(rawQueries.some((sql) => sql.includes('FROM "User"'))).toBe(false);
    expect(rawQueries).toEqual([
      'SELECT id FROM "Tutor" WHERE id=? FOR SHARE',
      'SELECT id FROM "Tutee" WHERE id=ANY(?::text[]) ORDER BY id FOR SHARE',
      'SELECT id FROM "Pairing" WHERE id=ANY(?::text[]) ORDER BY id FOR UPDATE',
      'SELECT "pairingId","tuteeId" FROM "PairingTutee" WHERE "pairingId"=ANY(?::text[]) ORDER BY "pairingId","tuteeId" FOR SHARE',
    ]);
  });
});
