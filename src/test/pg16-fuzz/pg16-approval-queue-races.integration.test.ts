import { randomUUID } from "node:crypto";
import type { Session } from "next-auth";
import { TRPCError } from "@trpc/server";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { createCaller } from "~/server/api/root";
import { ApprovalQueued } from "~/server/approvals";
import { db } from "~/server/db";
import { databaseScope } from "~/server/db-scope";
import { emailSender } from "~/server/email/sender";
import {
  isLockDagEnforcementEnabled,
  LockDagViolationError,
} from "~/server/lock-dag";
import { walkErrorChain } from "~/server/pg-errors";
import { currentPolicy } from "~/server/policy-acceptance";
import type { TransactionDb } from "~/server/transactions";
import { resetTestDatabase } from "~/test/db-reset";
import { hashPasswordForTest } from "~/test/password-fixture";

// ============================================================================
// Synchronization Barriers, SQL Observer, and Concurrency Oracles
// ============================================================================

const STAFF_PASSWORD = "Pg16-Approval-Queue-Password-2026!";

function createGate<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * True Promise start-latch barrier: all `count` workers schedule, arrive at the
 * latch, and release together on the exact same microtask flush so all `count`
 * operations contend concurrently across distinct PostgreSQL 16 connections.
 */
function createStartBarrier(count: number) {
  let arrived = 0;
  const open = createGate<void>();
  return {
    async arrive(): Promise<void> {
      arrived += 1;
      if (arrived >= count) {
        open.resolve();
      }
      await open.promise;
    },
  };
}

/** Run `tasks` behind a synchronized start barrier and return settled results. */
async function runAtBarrier<
  const T extends readonly (() => Promise<unknown>)[],
>(
  tasks: T,
): Promise<{
  [K in keyof T]: PromiseSettledResult<Awaited<ReturnType<T[K]>>>;
}> {
  const barrier = createStartBarrier(tasks.length);
  const settled = await Promise.allSettled(
    tasks.map(async (task) => {
      await barrier.arrive();
      return task();
    }),
  );
  return settled as {
    [K in keyof T]: PromiseSettledResult<Awaited<ReturnType<T[K]>>>;
  };
}

type SqlObservation = {
  sql: string;
  parameters: readonly unknown[];
  phase: "before" | "after";
};

function extractSqlAndParams(
  query:
    | TemplateStringsArray
    | { text?: string; strings?: readonly string[]; values?: unknown[] },
  values: unknown[],
): { sql: string; parameters: readonly unknown[] } {
  if (Array.isArray(query)) {
    return { sql: query.join("?"), parameters: values };
  }
  const sql =
    "text" in query && typeof query.text === "string"
      ? query.text
      : "strings" in query && Array.isArray(query.strings)
        ? query.strings.join("?")
        : "";
  const parameters =
    "values" in query && Array.isArray(query.values) ? query.values : values;
  return { sql, parameters };
}

/**
 * Transparent SQL observer over real PostgreSQL 16 transactions. Preserves
 * Prisma 7's `PRISMA_TX_SCOPE_SYMBOL` (`scopeState`) so `SHBS_LOCK_DAG_ASSERT=1`
 * continues tracking every real advisory lock without mutating lock semantics.
 */
function observedDatabase(
  observe: (query: SqlObservation) => Promise<void> | void,
): typeof db {
  const wrapTx = (tx: TransactionDb): TransactionDb =>
    new Proxy(tx, {
      get(target, key) {
        const value: unknown = databaseScope.exit(() => {
          const delegate: unknown = Reflect.get(target, key);
          return delegate;
        });
        if (key === "$executeRaw" || key === "$queryRaw") {
          return async (
            query:
              | TemplateStringsArray
              | {
                  text?: string;
                  strings?: readonly string[];
                  values?: unknown[];
                },
            ...values: unknown[]
          ) => {
            const { sql, parameters } = extractSqlAndParams(query, values);
            await observe({ sql, parameters, phase: "before" });
            const result: unknown = await Reflect.apply(
              value as (...args: unknown[]) => Promise<unknown>,
              target,
              [query, ...values],
            );
            await observe({ sql, parameters, phase: "after" });
            return result;
          };
        }
        return typeof value === "function"
          ? ((value as (...args: unknown[]) => unknown).bind(target) as unknown)
          : value;
      },
    });
  return new Proxy(db, {
    get(target, key) {
      if (key === "$transaction") {
        return (
          work: (tx: TransactionDb) => Promise<unknown>,
          options?: {
            isolationLevel?:
              | "ReadCommitted"
              | "RepeatableRead"
              | "Serializable";
            timeout?: number;
            maxWait?: number;
          },
        ) =>
          target.$transaction((tx) => work(wrapTx(tx)), {
            timeout: 15_000,
            ...options,
          });
      }
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function"
        ? (value.bind(target) as unknown)
        : value;
    },
  });
}

function findConcurrencyHazard(error: unknown): string | null {
  let hazard: string | null = null;
  walkErrorChain(error, (node) => {
    if (node instanceof LockDagViolationError) {
      hazard = `LockDagViolationError(${node.violation.code}): ${node.message}`;
      return true;
    }
    if (node && typeof node === "object") {
      const rec = node as Record<string, unknown>;
      const msg = typeof rec.message === "string" ? rec.message : "";
      if (rec.name === "LockDagViolationError") {
        hazard = `LockDagViolationError: ${msg}`;
        return true;
      }
      const code = typeof rec.code === "string" ? rec.code : "";
      const metaCode =
        rec.meta &&
        typeof rec.meta === "object" &&
        typeof (rec.meta as Record<string, unknown>).code === "string"
          ? ((rec.meta as Record<string, unknown>).code as string)
          : "";
      if (
        code === "40P01" ||
        metaCode === "40P01" ||
        /deadlock detected/i.test(msg)
      ) {
        hazard = `PostgreSQL 40P01 deadlock: ${msg}`;
        return true;
      }
      if (code === "P2028") {
        hazard = `Prisma P2028 transaction timeout: ${msg}`;
        return true;
      }
      if (node instanceof TRPCError && node.code === "INTERNAL_SERVER_ERROR") {
        hazard = `TRPC INTERNAL_SERVER_ERROR: ${node.message}`;
        return true;
      }
    }
    return false;
  });
  return hazard;
}

function assertNoConcurrencyHazards(
  results: readonly PromiseSettledResult<unknown>[],
  context: string,
): void {
  const hazards: string[] = [];
  for (const [idx, res] of results.entries()) {
    if (res.status === "rejected") {
      const h = findConcurrencyHazard(res.reason);
      if (h) hazards.push(`[worker ${idx}] ${h}`);
    }
  }
  expect(hazards, `${context}: unexpected concurrency hazards`).toEqual([]);
}

function getTrpcErrorCode(reason: unknown): string | null {
  if (reason instanceof TRPCError) return reason.code;
  if (
    reason &&
    typeof reason === "object" &&
    "code" in reason &&
    typeof (reason as { code?: unknown }).code === "string"
  ) {
    return (reason as { code: string }).code;
  }
  return null;
}

function extractApprovalQueuedId(reason: unknown): string | null {
  if (reason instanceof TRPCError && reason.cause instanceof ApprovalQueued) {
    return reason.cause.approvalId;
  }
  return null;
}

async function queueProposalViaCaller(
  fn: () => Promise<unknown>,
): Promise<string> {
  try {
    await fn();
    throw new Error("Expected call to queue ApprovalRequest");
  } catch (err) {
    const queuedId = extractApprovalQueuedId(err);
    if (queuedId !== null) {
      return queuedId;
    }
    throw err;
  }
}

/** Return a UTC-midnight date guaranteed to be in the past on the requested ISO weekday (1=Mon..7=Sun). */
function pastWeekdayUtcDate(minDaysAgo: number, targetDow = 1): Date {
  const now = new Date();
  const utc = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  );
  utc.setUTCDate(utc.getUTCDate() - minDaysAgo);
  while (((utc.getUTCDay() + 6) % 7) + 1 !== targetDow) {
    utc.setUTCDate(utc.getUTCDate() - 1);
  }
  return utc;
}

function isoDateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

// ============================================================================
// Session & Fixture Helpers
// ============================================================================

function makeSession(params: {
  id: string;
  role: Session["role"];
  name: string;
  email: string;
  tutorId?: string | null;
}): Session {
  return {
    user: { id: params.id, name: params.name, email: params.email },
    role: params.role,
    tutorId: params.tutorId ?? null,
    expires: "2099-01-01T00:00:00.000Z",
  };
}

function callerFor(session: Session, database: typeof db = db) {
  return createCaller({ db: database, session, headers: new Headers() });
}

interface QueueFixture {
  term: { id: string; schoolYear: string; quarter: "Q1" };
  subjects: [{ id: string; name: string }, { id: string; name: string }];
  slots: [
    { id: string; dayOfWeek: number; startMin: number; endMin: number },
    { id: string; dayOfWeek: number; startMin: number; endMin: number },
  ];
  rooms: [{ id: string; name: string }, { id: string; name: string }];
  head: Session;
  admin1: Session;
  admin2: Session;
  coord1: Session;
  coord2: Session;
  tutor1: { session: Session; tutorId: string };
  tutee1: { session: Session; tuteeId: string };
  tutee2: { session: Session; tuteeId: string };
  tuteePolicyRevision: string;
  tutorPolicyRevision: string;
}

async function seedQueueFixture(): Promise<QueueFixture> {
  const now = new Date();
  const passwordHash = hashPasswordForTest(STAFF_PASSWORD);

  const [term, , , [subj1, subj2], [slot1, slot2], [room1, room2]] =
    await Promise.all([
      db.term.create({
        data: {
          schoolYear: "26-27",
          quarter: "Q1",
          name: "26-27 Q1",
          active: true,
          signupEnabled: true,
          signupOpensAt: new Date(now.getTime() - 86_400_000),
          signupClosesAt: new Date(now.getTime() + 30 * 86_400_000),
        },
        select: { id: true, schoolYear: true, quarter: true },
      }),
      db.programFeature.createMany({
        data: [
          { key: "SERVICE_HOURS", enabled: true },
          { key: "CREW", enabled: true },
          { key: "MEETINGS", enabled: true },
          { key: "DISCIPLINE", enabled: true },
          { key: "QUARTER_SYSTEM", enabled: true },
        ],
      }),
      db.policyDocument.createMany({
        data: [
          {
            slug: "tutor-policy",
            locale: "en",
            title: "Tutor Policy",
            body: "Follow all tutoring rules.",
            version: "1",
          },
          {
            slug: "tutee-policy",
            locale: "en",
            title: "Tutee Policy",
            body: "Attend tutoring sessions responsibly.",
            version: "1",
          },
        ],
      }),
      Promise.all([
        db.subject.create({
          data: { name: "Calculus", baseName: "Calculus", active: true },
          select: { id: true, name: true },
        }),
        db.subject.create({
          data: { name: "Physics", baseName: "Physics", active: true },
          select: { id: true, name: true },
        }),
      ]),
      Promise.all([
        db.timeSlot.create({
          data: {
            label: "Mon 15:00-15:45",
            dayOfWeek: 1,
            startMin: 900,
            endMin: 945,
            active: true,
          },
          select: { id: true, dayOfWeek: true, startMin: true, endMin: true },
        }),
        db.timeSlot.create({
          data: {
            label: "Tue 15:00-15:45",
            dayOfWeek: 2,
            startMin: 900,
            endMin: 945,
            active: true,
          },
          select: { id: true, dayOfWeek: true, startMin: true, endMin: true },
        }),
      ]),
      Promise.all([
        db.room.create({
          data: { name: "Room 101", programOrder: 1, patrolOrder: 1 },
          select: { id: true, name: true },
        }),
        db.room.create({
          data: { name: "Room 102", programOrder: 2, patrolOrder: 2 },
          select: { id: true, name: true },
        }),
      ]),
    ]);

  const [tutorPol, tuteePol, tutorRow1, tuteeRow1, tuteeRow2] =
    await Promise.all([
      currentPolicy(db as unknown as TransactionDb, "tutor-policy"),
      currentPolicy(db as unknown as TransactionDb, "tutee-policy"),
      db.tutor.create({
        data: {
          englishName: "Alice Tutor",
          status: "ACTIVE",
          email: "tutor1@example.test",
        },
        select: { id: true },
      }),
      db.tutee.create({
        data: {
          englishName: "Charlie Tutee",
          status: "ACTIVE",
          intakeTermId: term.id,
          firstChoiceId: subj1.id,
          email: "tutee1@example.test",
          gradeLevel: "10",
        },
        select: { id: true },
      }),
      db.tutee.create({
        data: {
          englishName: "Dana Tutee",
          status: "ACTIVE",
          intakeTermId: term.id,
          firstChoiceId: subj2.id,
          email: "tutee2@example.test",
          gradeLevel: "10",
        },
        select: { id: true },
      }),
    ]);

  await db.tutorSubjectWillingness.createMany({
    data: [
      { tutorId: tutorRow1.id, subjectId: subj1.id, willing: true },
      { tutorId: tutorRow1.id, subjectId: subj2.id, willing: true },
    ],
  });

  const head = makeSession({
    id: "pg16-q-head-1",
    role: "HEAD",
    name: "Head One",
    email: "q-head@example.test",
  });
  const admin1 = makeSession({
    id: "pg16-q-admin-1",
    role: "ADMIN",
    name: "Admin One",
    email: "q-admin1@example.test",
  });
  const admin2 = makeSession({
    id: "pg16-q-admin-2",
    role: "ADMIN",
    name: "Admin Two",
    email: "q-admin2@example.test",
  });
  const coord1 = makeSession({
    id: "pg16-q-coord-1",
    role: "COORDINATOR",
    name: "Coordinator One",
    email: "q-coord1@example.test",
  });
  const coord2 = makeSession({
    id: "pg16-q-coord-2",
    role: "COORDINATOR",
    name: "Coordinator Two",
    email: "q-coord2@example.test",
  });
  const tutor1Session = makeSession({
    id: "pg16-q-tutor-1",
    role: "TUTOR",
    name: "Alice Tutor",
    email: "tutor1@example.test",
    tutorId: tutorRow1.id,
  });
  const tutee1Session = makeSession({
    id: "pg16-q-tutee-1",
    role: "STUDENT",
    name: "Charlie Tutee",
    email: "tutee1@example.test",
  });
  const tutee2Session = makeSession({
    id: "pg16-q-tutee-2",
    role: "STUDENT",
    name: "Dana Tutee",
    email: "tutee2@example.test",
  });

  await db.user.createMany({
    data: [
      {
        id: head.user.id,
        name: head.user.name,
        email: head.user.email!,
        role: "HEAD",
        passwordHash,
        emailVerifiedAt: now,
      },
      {
        id: admin1.user.id,
        name: admin1.user.name,
        email: admin1.user.email!,
        role: "ADMIN",
        passwordHash,
        emailVerifiedAt: now,
      },
      {
        id: admin2.user.id,
        name: admin2.user.name,
        email: admin2.user.email!,
        role: "ADMIN",
        passwordHash,
        emailVerifiedAt: now,
      },
      {
        id: coord1.user.id,
        name: coord1.user.name,
        email: coord1.user.email!,
        role: "COORDINATOR",
        passwordHash,
        emailVerifiedAt: now,
      },
      {
        id: coord2.user.id,
        name: coord2.user.name,
        email: coord2.user.email!,
        role: "COORDINATOR",
        passwordHash,
        emailVerifiedAt: now,
      },
      {
        id: tutor1Session.user.id,
        name: tutor1Session.user.name,
        email: tutor1Session.user.email!,
        role: "TUTOR",
        tutorId: tutorRow1.id,
        passwordHash,
        emailVerifiedAt: now,
      },
      {
        id: tutee1Session.user.id,
        name: tutee1Session.user.name,
        email: tutee1Session.user.email!,
        role: "STUDENT",
        studentId: tuteeRow1.id,
        tuteeMember: true,
        passwordHash,
        emailVerifiedAt: now,
      },
      {
        id: tutee2Session.user.id,
        name: tutee2Session.user.name,
        email: tutee2Session.user.email!,
        role: "STUDENT",
        studentId: tuteeRow2.id,
        tuteeMember: true,
        passwordHash,
        emailVerifiedAt: now,
      },
    ],
  });

  await db.tutorQualification.createMany({
    data: [
      {
        tutorId: tutorRow1.id,
        subjectId: subj1.id,
        approvedById: admin1.user.id,
        status: "APPROVED",
      },
      {
        tutorId: tutorRow1.id,
        subjectId: subj2.id,
        approvedById: admin1.user.id,
        status: "APPROVED",
      },
    ],
  });
  await db.qualificationGrant.createMany({
    data: [
      {
        tutorId: tutorRow1.id,
        sourceSubjectId: subj1.id,
        subjectId: subj1.id,
      },
      {
        tutorId: tutorRow1.id,
        sourceSubjectId: subj2.id,
        subjectId: subj2.id,
      },
    ],
  });

  await db.policyAcceptance.createMany({
    data: [
      {
        userId: tutor1Session.user.id,
        slug: "tutor-policy",
        revision: tutorPol.revision,
        snapshot: { documents: tutorPol.documents },
        signature: "Alice Tutor",
      },
      {
        userId: tutee1Session.user.id,
        slug: "tutee-policy",
        revision: tuteePol.revision,
        snapshot: { documents: tuteePol.documents },
        signature: "Charlie Tutee",
      },
      {
        userId: tutee2Session.user.id,
        slug: "tutee-policy",
        revision: tuteePol.revision,
        snapshot: { documents: tuteePol.documents },
        signature: "Dana Tutee",
      },
    ],
  });

  return {
    term: {
      id: term.id,
      schoolYear: term.schoolYear,
      quarter: term.quarter as "Q1",
    },
    subjects: [subj1, subj2],
    slots: [slot1, slot2],
    rooms: [room1, room2],
    head,
    admin1,
    admin2,
    coord1,
    coord2,
    tutor1: { session: tutor1Session, tutorId: tutorRow1.id },
    tutee1: { session: tutee1Session, tuteeId: tuteeRow1.id },
    tutee2: { session: tutee2Session, tuteeId: tuteeRow2.id },
    tuteePolicyRevision: tuteePol.revision,
    tutorPolicyRevision: tutorPol.revision,
  };
}

function clearRateLimitsForTest() {
  const store = (
    globalThis as unknown as { rateLimitStore?: { clear(): void } }
  ).rateLimitStore;
  store?.clear();
}

// ============================================================================
// Test Suite Setup
// ============================================================================

beforeEach(async () => {
  await resetTestDatabase(db);
  clearRateLimitsForTest();
  vi.spyOn(emailSender, "send").mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  try {
    await resetTestDatabase(db);
  } finally {
    await db.$disconnect();
  }
});

// ============================================================================
// Suite: PG16 Approval Queue, Replay Lock-DAG & Targetless Create Races
// ============================================================================

describe("PG16 Approval Queue, Replay Lock-DAG & Targetless Create Races", () => {
  it("1. dual-role reviewer approving corrections.correctAttendance races direct correction & cancel without User FOR SHARE->FOR UPDATE upgrade or Lock-DAG inversion", async () => {
    expect(isLockDagEnforcementEnabled()).toBe(true);
    const fx = await seedQueueFixture();

    // Link admin1 as active tutor of tutee1 so resolveTuteeLockPlan includes admin1.
    const adminTutor = await db.tutor.create({
      data: {
        englishName: "Admin One",
        status: "ACTIVE",
        email: fx.admin1.user.email!,
      },
      select: { id: true },
    });
    await db.user.update({
      where: { id: fx.admin1.user.id },
      data: { tutorId: adminTutor.id },
    });
    const dualAdmin1: Session = { ...fx.admin1, tutorId: adminTutor.id };

    const pairing = await db.pairing.create({
      data: {
        tutorId: adminTutor.id,
        termId: fx.term.id,
        timeSlotId: fx.slots[0].id,
        roomId: fx.rooms[0].id,
        subject: fx.subjects[0].name,
        scheduleConfirmed: true,
        dayOfWeek: fx.slots[0].dayOfWeek,
        startMin: fx.slots[0].startMin,
        endMin: fx.slots[0].endMin,
        tutees: { create: [{ tuteeId: fx.tutee1.tuteeId }] },
      },
    });

    const sessionDate = pastWeekdayUtcDate(7, 1);
    const sessionRow = await db.session.create({
      data: {
        pairingId: pairing.id,
        tutorId: adminTutor.id,
        timeSlotId: fx.slots[0].id,
        date: sessionDate,
        month: isoDateKey(sessionDate).slice(0, 7),
        schoolYear: fx.term.schoolYear,
        quarter: fx.term.quarter,
        startMin: 900,
        endMin: 945,
        durationMin: 45,
        shFactor: 2,
        shCount: 1.5,
        tutorStatus: "PRESENT",
        online: false,
        actualRoomId: fx.rooms[0].id,
        comments: "Initial attendance record",
        ratingPreparedness: 5,
        ratingParticipation: 5,
        ratingUnderstanding: 5,
        ratingBehavior: 5,
        ratingProgress: 5,
        tutees: {
          create: [{ tuteeId: fx.tutee1.tuteeId, status: "PRESENT" }],
        },
      },
    });

    const correctionBase = {
      id: sessionRow.id,
      expectedUpdatedAt: sessionRow.updatedAt,
      date: sessionDate,
      startMin: 900,
      endMin: 945,
      tutorStatus: "PRESENT" as const,
      tutorAbsentReason: null,
      online: false,
      actualRoomId: fx.rooms[0].id,
      ratingPreparedness: 5,
      ratingParticipation: 5,
      ratingUnderstanding: 5,
      ratingBehavior: 5,
      ratingProgress: 5,
    };

    const approvalId = await queueProposalViaCaller(() =>
      callerFor(fx.coord1).corrections.correctAttendance({
        ...correctionBase,
        reason: "Queued attendance correction",
        comments: "Queued update",
        tutees: [
          {
            tuteeId: fx.tutee1.tuteeId,
            status: "UNEXCUSED_ABSENT",
            absenceReason: null,
          },
        ],
      }),
    );

    const raceSqlEvents: string[] = [];
    const raceObserverDb = observedDatabase(({ sql, parameters, phase }) => {
      if (phase !== "before") return;
      const firstParam =
        typeof parameters[0] === "string" ? parameters[0] : "";
      if (sql.includes("pg_advisory_xact_lock")) {
        raceSqlEvents.push(`advisory:${firstParam}`);
      } else if (sql.includes('FROM "User"') && sql.includes("FOR UPDATE")) {
        raceSqlEvents.push(`user:UPDATE:${firstParam}`);
      } else if (sql.includes('FROM "User"') && sql.includes("FOR SHARE")) {
        raceSqlEvents.push(`user:SHARE:${firstParam}`);
      }
    });

    // 3-way synchronized barrier: dual-role admin1 approval vs direct edit vs coordinator cancel
    const raceResults = await runAtBarrier([
      () =>
        callerFor(dualAdmin1, raceObserverDb).approval.decide({
          id: approvalId,
          approve: true,
          note: "Approve queued correction",
        }),
      () =>
        callerFor(fx.admin2).corrections.correctAttendance({
          ...correctionBase,
          reason: "Direct concurrent correction",
          comments: "Direct update",
          tutees: [
            {
              tuteeId: fx.tutee1.tuteeId,
              status: "EXCUSED_ABSENT",
              absenceReason: "Verified note",
            },
          ],
        }),
      () => callerFor(fx.coord1).approval.cancel({ id: approvalId }),
    ]);

    assertNoConcurrencyHazards(
      raceResults,
      "dual-role correctAttendance approval vs direct correction vs cancel",
    );

    const approveOk = raceResults[0].status === "fulfilled";
    const directOk = raceResults[1].status === "fulfilled";
    const cancelOk = raceResults[2].status === "fulfilled";

    // Strictly at most one mutation winner on the session, and never both approve & cancel.
    expect(approveOk && directOk).toBe(false);
    expect(approveOk && cancelOk).toBe(false);
    expect(approveOk || directOk).toBe(true);
    for (const res of raceResults) {
      if (res.status === "rejected") {
        expect(getTrpcErrorCode(res.reason)).toBe("CONFLICT");
      }
    }

    // Zero User FOR SHARE -> FOR UPDATE upgrade on dual-role admin1 during approval.decide.
    const admin1ShareIdx = raceSqlEvents.indexOf(
      `user:SHARE:${dualAdmin1.user.id}`,
    );
    const admin1UpdateIdx = raceSqlEvents.indexOf(
      `user:UPDATE:${dualAdmin1.user.id}`,
    );
    expect(admin1UpdateIdx).toBeGreaterThan(-1);
    if (admin1ShareIdx !== -1) {
      expect(admin1UpdateIdx).toBeLessThan(admin1ShareIdx);
    }
    const raceApprovalIdx = raceSqlEvents.indexOf(
      `advisory:approval:${approvalId}`,
    );
    expect(raceApprovalIdx).toBeGreaterThan(-1);
    expect(
      raceSqlEvents.indexOf(`advisory:account-profile:${dualAdmin1.user.id}`),
    ).toBeLessThan(raceApprovalIdx);

    // Deterministic full replay pass where reviewer admin2 directly owns the tutee:
    // proves complete canonical lock order including lockCorrectionAssignments before
    // attendance-correction:<primaryId>.
    const ownedTutee = await db.tutee.create({
      data: {
        englishName: "Admin Two Tutee",
        status: "ACTIVE",
        intakeTermId: fx.term.id,
        firstChoiceId: fx.subjects[0].id,
        email: fx.admin2.user.email!,
        gradeLevel: "11",
      },
      select: { id: true },
    });
    await db.user.update({
      where: { id: fx.admin2.user.id },
      data: { studentId: ownedTutee.id, tuteeMember: true },
    });
    await db.policyAcceptance.create({
      data: {
        userId: fx.admin2.user.id,
        slug: "tutee-policy",
        revision: fx.tuteePolicyRevision,
        snapshot: {},
        signature: "Admin Two",
      },
    });
    const pairing2 = await db.pairing.create({
      data: {
        tutorId: fx.tutor1.tutorId,
        termId: fx.term.id,
        timeSlotId: fx.slots[1].id,
        roomId: fx.rooms[1].id,
        subject: fx.subjects[1].name,
        scheduleConfirmed: true,
        dayOfWeek: fx.slots[1].dayOfWeek,
        startMin: fx.slots[1].startMin,
        endMin: fx.slots[1].endMin,
        tutees: { create: [{ tuteeId: ownedTutee.id }] },
      },
    });
    const sessionDate2 = pastWeekdayUtcDate(14, 2);
    const session2 = await db.session.create({
      data: {
        pairingId: pairing2.id,
        tutorId: fx.tutor1.tutorId,
        timeSlotId: fx.slots[1].id,
        date: sessionDate2,
        month: isoDateKey(sessionDate2).slice(0, 7),
        schoolYear: fx.term.schoolYear,
        quarter: fx.term.quarter,
        startMin: 900,
        endMin: 945,
        durationMin: 45,
        shFactor: 2,
        shCount: 1.5,
        tutorStatus: "PRESENT",
        online: false,
        actualRoomId: fx.rooms[1].id,
        comments: "Before replay",
        ratingPreparedness: 5,
        ratingParticipation: 5,
        ratingUnderstanding: 5,
        ratingBehavior: 5,
        ratingProgress: 5,
        tutees: { create: [{ tuteeId: ownedTutee.id, status: "PRESENT" }] },
      },
    });
    const replayReqId = await queueProposalViaCaller(() =>
      callerFor(fx.coord1).corrections.correctAttendance({
        id: session2.id,
        expectedUpdatedAt: session2.updatedAt,
        reason: "Dual-role tutee owner approval test",
        date: sessionDate2,
        startMin: 900,
        endMin: 945,
        tutorStatus: "PRESENT",
        tutorAbsentReason: null,
        comments: "After replay",
        online: false,
        actualRoomId: fx.rooms[1].id,
        ratingPreparedness: 5,
        ratingParticipation: 5,
        ratingUnderstanding: 5,
        ratingBehavior: 5,
        ratingProgress: 5,
        tutees: [
          {
            tuteeId: ownedTutee.id,
            status: "UNEXCUSED_ABSENT",
            absenceReason: null,
          },
        ],
      }),
    );

    const replaySqlEvents: string[] = [];
    const replayObserverDb = observedDatabase(({ sql, parameters, phase }) => {
      if (phase !== "before") return;
      const firstParam =
        typeof parameters[0] === "string" ? parameters[0] : "";
      if (sql.includes("pg_advisory_xact_lock")) {
        replaySqlEvents.push(`advisory:${firstParam}`);
      } else if (sql.includes('FROM "User"') && sql.includes("FOR UPDATE")) {
        replaySqlEvents.push(`user:UPDATE:${firstParam}`);
      } else if (sql.includes('FROM "User"') && sql.includes("FOR SHARE")) {
        replaySqlEvents.push(`user:SHARE:${firstParam}`);
      }
    });

    const decided = await callerFor(fx.admin2, replayObserverDb).approval.decide(
      {
        id: replayReqId,
        approve: true,
        note: "Dual-role owner approves replay",
      },
    );
    expect(decided.state).toBe("APPROVED");

    const replayApprovalIdx = replaySqlEvents.indexOf(
      `advisory:approval:${replayReqId}`,
    );
    const admin2ProfileIdx = replaySqlEvents.indexOf(
      `advisory:account-profile:${fx.admin2.user.id}`,
    );
    const admin2UpdateIdx = replaySqlEvents.indexOf(
      `user:UPDATE:${fx.admin2.user.id}`,
    );
    const admin2ShareIdx = replaySqlEvents.indexOf(
      `user:SHARE:${fx.admin2.user.id}`,
    );
    const catalogueIdx = replaySqlEvents.indexOf("advisory:course-catalogue");
    const plannedRoomIdx = replaySqlEvents.indexOf(
      "advisory:planned-room-schedule",
    );
    const planningIdx = replaySqlEvents.indexOf("advisory:session-planning");
    const correctionIdx = replaySqlEvents.indexOf(
      `advisory:attendance-correction:${session2.id}`,
    );

    expect(admin2ProfileIdx).toBeGreaterThan(-1);
    expect(admin2ProfileIdx).toBeLessThan(admin2UpdateIdx);
    expect(admin2UpdateIdx).toBeLessThan(replayApprovalIdx);
    if (admin2ShareIdx !== -1) {
      expect(admin2UpdateIdx).toBeLessThan(admin2ShareIdx);
    }
    expect(catalogueIdx).toBeGreaterThan(replayApprovalIdx);
    expect(plannedRoomIdx).toBeGreaterThan(catalogueIdx);
    expect(planningIdx).toBeGreaterThan(plannedRoomIdx);
    expect(correctionIdx).toBeGreaterThan(planningIdx);
  }, 20_000);

  it("2. two-Coordinator duplicate proposals approved concurrently create strictly 1 announcement, 1 registration code, 1 adjustment, and cap departure requests at 1 across requesters", async () => {
    const fx = await seedQueueFixture();

    // 2a. admin.createAnnouncement duplicate approval race (+ unrelated announcement non-invalidation)
    const annReq1 = await queueProposalViaCaller(() =>
      callerFor(fx.coord1).admin.createAnnouncement({
        title: "Midterm Schedule Update",
        body: "All Friday tutoring sessions shift to Room 101.",
        pinned: false,
      }),
    );
    const annReq2 = await queueProposalViaCaller(() =>
      callerFor(fx.coord2).admin.createAnnouncement({
        title: "Midterm Schedule Update",
        body: "All Friday tutoring sessions shift to Room 101.",
        pinned: false,
      }),
    );
    expect(annReq1).not.toBe(annReq2);

    // Unrelated announcement published between submission and approval must NOT invalidate either proposal.
    await callerFor(fx.head).admin.createAnnouncement({
      title: "Unrelated Library Notice",
      body: "Library closes early on Wednesday.",
      pinned: false,
    });

    const annResults = await runAtBarrier([
      () =>
        callerFor(fx.admin1).approval.decide({
          id: annReq1,
          approve: true,
          note: "Admin 1 approves announcement",
        }),
      () =>
        callerFor(fx.admin2).approval.decide({
          id: annReq2,
          approve: true,
          note: "Admin 2 approves duplicate announcement",
        }),
    ]);
    assertNoConcurrencyHazards(annResults, "duplicate createAnnouncement race");
    expect(annResults.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const annRejected = annResults.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    expect(annRejected).toHaveLength(1);
    expect(getTrpcErrorCode(annRejected[0]!.reason)).toBe("CONFLICT");
    expect(
      await db.announcement.count({
        where: {
          title: "Midterm Schedule Update",
          body: "All Friday tutoring sessions shift to Room 101.",
        },
      }),
    ).toBe(1);

    // 2b. admin.issueRegistrationCode duplicate approval race
    const codeReq1 = await queueProposalViaCaller(() =>
      callerFor(fx.coord1).admin.issueRegistrationCode({
        kind: "TUTOR",
        tutorId: fx.tutor1.tutorId,
      }),
    );
    const codeReq2 = await queueProposalViaCaller(() =>
      callerFor(fx.coord2).admin.issueRegistrationCode({
        kind: "TUTOR",
        tutorId: fx.tutor1.tutorId,
      }),
    );
    expect(codeReq1).not.toBe(codeReq2);

    const codeResults = await runAtBarrier([
      () =>
        callerFor(fx.admin1).approval.decide({
          id: codeReq1,
          approve: true,
          note: "Admin 1 approves code",
        }),
      () =>
        callerFor(fx.admin2).approval.decide({
          id: codeReq2,
          approve: true,
          note: "Admin 2 approves duplicate code",
        }),
    ]);
    assertNoConcurrencyHazards(
      codeResults,
      "duplicate issueRegistrationCode race",
    );
    expect(codeResults.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const codeRejected = codeResults.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    expect(codeRejected).toHaveLength(1);
    expect(getTrpcErrorCode(codeRejected[0]!.reason)).toBe("CONFLICT");
    expect(
      await db.registrationCode.count({
        where: { tutorId: fx.tutor1.tutorId, usedAt: null },
      }),
    ).toBe(1);

    // 2c. admin.createAdjustment duplicate approval race
    const adjReq1 = await queueProposalViaCaller(() =>
      callerFor(fx.coord1).admin.createAdjustment({
        tutorId: fx.tutor1.tutorId,
        month: "2026-10",
        type: "EXTRA",
        amount: 2,
        reason: "Workshop preparation",
      }),
    );
    const adjReq2 = await queueProposalViaCaller(() =>
      callerFor(fx.coord2).admin.createAdjustment({
        tutorId: fx.tutor1.tutorId,
        month: "2026-10",
        type: "EXTRA",
        amount: 2,
        reason: "Workshop preparation",
      }),
    );
    expect(adjReq1).not.toBe(adjReq2);

    const adjResults = await runAtBarrier([
      () =>
        callerFor(fx.admin1).approval.decide({
          id: adjReq1,
          approve: true,
          note: "Admin 1 approves adjustment",
        }),
      () =>
        callerFor(fx.admin2).approval.decide({
          id: adjReq2,
          approve: true,
          note: "Admin 2 approves duplicate adjustment",
        }),
    ]);
    assertNoConcurrencyHazards(adjResults, "duplicate createAdjustment race");
    expect(adjResults.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const adjRejected = adjResults.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    expect(adjRejected).toHaveLength(1);
    expect(getTrpcErrorCode(adjRejected[0]!.reason)).toBe("CONFLICT");
    expect(
      await db.serviceHourAdjustment.count({
        where: { tutorId: fx.tutor1.tutorId, month: "2026-10" },
      }),
    ).toBe(1);

    // 2d. departure.request vs coordinator departure.setState cross-requester cap-at-1
    const departureResults = await runAtBarrier([
      () =>
        callerFor(fx.tutee1.session).departure.request({
          action: "GRADUATED",
          expectedRevision: 0,
          explanation: "Self-reported graduation",
        }),
      () =>
        callerFor(fx.coord1).departure.setState({
          userId: fx.tutee1.session.user.id,
          action: "GRADUATED",
          expectedRevision: 0,
          explanation: "Coordinator-filed graduation",
        }),
    ]);
    assertNoConcurrencyHazards(
      departureResults,
      "cross-requester departure cap-at-1 race",
    );

    const depSelf = departureResults[0];
    const depCoord = departureResults[1];
    const selfWon = depSelf.status === "fulfilled";
    const coordWon =
      depCoord.status === "rejected" &&
      extractApprovalQueuedId(depCoord.reason) !== null;
    expect(selfWon !== coordWon).toBe(true);
    if (selfWon) {
      expect(depCoord.status).toBe("rejected");
      if (depCoord.status === "rejected") {
        expect(getTrpcErrorCode(depCoord.reason)).toBe("CONFLICT");
      }
    } else {
      expect(depSelf.status).toBe("rejected");
      if (depSelf.status === "rejected") {
        expect(getTrpcErrorCode(depSelf.reason)).toBe("CONFLICT");
      }
    }
    expect(
      await db.approvalRequest.count({
        where: { operation: "departure.setState", state: "PENDING" },
      }),
    ).toBe(1);
  }, 20_000);

  it("3. concurrent admin.transferHead vs HEAD-only approval.decide & promoted-HEAD self-approval preserves singleton HEAD and exact authority fence", async () => {
    const fx = await seedQueueFixture();

    const nextSnapshot = await callerFor(fx.head).program.nextRecruitment();
    const scheduleReqId = await queueProposalViaCaller(() =>
      callerFor(fx.admin1).admin.scheduleRefresh({
        confirm: "REFRESH",
        expectedTermId: fx.term.id,
        expectedPreparation: nextSnapshot.refreshEvidence,
        executeAt: new Date(Date.now() + 3_600_000),
        expectedScheduleVersion: 0,
      }),
    );

    const results = await runAtBarrier([
      // Worker 0: Head transfers leadership to admin1
      () =>
        callerFor(fx.head).admin.transferHead({
          userId: fx.admin1.user.id,
          confirmPassword: STAFF_PASSWORD,
        }),
      // Worker 1: outgoing Head tries to approve HEAD-only scheduled refresh
      () =>
        callerFor(fx.head).approval.decide({
          id: scheduleReqId,
          approve: true,
          note: "Outgoing head approves schedule",
        }),
      // Worker 2: requester admin1 (promoted to HEAD by Worker 0) attempts self-approval
      () =>
        callerFor(fx.admin1).approval.decide({
          id: scheduleReqId,
          approve: true,
          note: "Promoted head self-approves schedule",
        }),
    ]);

    assertNoConcurrencyHazards(
      results,
      "transferHead vs HEAD-only approval.decide & promoted-HEAD self-approval",
    );

    // Singleton HEAD invariant: strictly 1 HEAD in DB and it is now admin1.
    expect(results[0].status).toBe("fulfilled");
    const heads = await db.user.findMany({
      where: { role: "HEAD" },
      select: { id: true },
    });
    expect(heads.map((h) => h.id)).toEqual([fx.admin1.user.id]);
    expect(
      (await db.user.findUniqueOrThrow({ where: { id: fx.head.user.id } }))
        .role,
    ).toBe("ADMIN");

    const oldHeadApproved = results[1].status === "fulfilled";
    const newHeadApproved = results[2].status === "fulfilled";
    expect(oldHeadApproved && newHeadApproved).toBe(false);

    for (const res of [results[1], results[2]]) {
      if (res.status === "rejected") {
        expect(["FORBIDDEN", "CONFLICT"]).toContain(
          getTrpcErrorCode(res.reason),
        );
      }
    }

    const reqAfter = await db.approvalRequest.findUniqueOrThrow({
      where: { id: scheduleReqId },
      select: { state: true, reviewerId: true },
    });
    if (reqAfter.state === "PENDING") {
      // If neither worker approved during the race (e.g., Worker 2 ran pre-transfer and
      // Worker 1 ran post-transfer), verify post-transfer authority deterministically:
      // demoted old Head is FORBIDDEN, while promoted Head CAN self-approve.
      await expect(
        callerFor(fx.head).approval.decide({
          id: scheduleReqId,
          approve: true,
          note: "Demoted head must be forbidden",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      const selfApproved = await callerFor({
        ...fx.admin1,
        role: "HEAD",
      }).approval.decide({
        id: scheduleReqId,
        approve: true,
        note: "Promoted head self-approves",
      });
      expect(selfApproved.state).toBe("APPROVED");
      const schedule = await db.scheduledProgramRefresh.findUniqueOrThrow({
        where: { sourceTermId: fx.term.id },
      });
      expect(schedule.authorizedById).toBe(fx.admin1.user.id);
    } else {
      expect(reqAfter.state).toBe("APPROVED");
      const expectedWinnerId = oldHeadApproved
        ? fx.head.user.id
        : fx.admin1.user.id;
      expect(reqAfter.reviewerId).toBe(expectedWinnerId);
      const schedule = await db.scheduledProgramRefresh.findUniqueOrThrow({
        where: { sourceTermId: fx.term.id },
      });
      expect(schedule.authorizedById).toBe(expectedWinnerId);
    }
  }, 20_000);

  it("4. live role demotion via admin.setUserRole races approval.decide(approve: true/false) and requester cancel cleanly", async () => {
    const fx = await seedQueueFixture();

    // 4a. Reviewer demotion racing approve:true and approve:false
    const reqApprove = await queueProposalViaCaller(() =>
      callerFor(fx.coord1).admin.createAdjustment({
        tutorId: fx.tutor1.tutorId,
        month: "2026-10",
        type: "EXTRA",
        amount: 1,
        reason: "Reviewer demote approve race",
      }),
    );
    const reqReject = await queueProposalViaCaller(() =>
      callerFor(fx.coord1).admin.createAdjustment({
        tutorId: fx.tutor1.tutorId,
        month: "2026-10",
        type: "EXTRA",
        amount: 2,
        reason: "Reviewer demote reject race",
      }),
    );

    const reviewerRace = await runAtBarrier([
      () =>
        callerFor(fx.head).admin.setUserRole({
          userId: fx.admin1.user.id,
          role: "COORDINATOR",
          confirmPassword: STAFF_PASSWORD,
        }),
      () =>
        callerFor(fx.admin1).approval.decide({
          id: reqApprove,
          approve: true,
          note: "Admin1 approve during demotion",
        }),
      () =>
        callerFor(fx.admin1).approval.decide({
          id: reqReject,
          approve: false,
          note: "Admin1 reject during demotion",
        }),
    ]);

    assertNoConcurrencyHazards(
      reviewerRace,
      "reviewer demotion vs approve/reject",
    );
    expect(reviewerRace[0].status).toBe("fulfilled");
    expect(
      (await db.user.findUniqueOrThrow({ where: { id: fx.admin1.user.id } }))
        .role,
    ).toBe("COORDINATOR");
    for (const res of [reviewerRace[1], reviewerRace[2]]) {
      if (res.status === "rejected") {
        expect(["FORBIDDEN", "CONFLICT"]).toContain(
          getTrpcErrorCode(res.reason),
        );
      }
    }

    // Deterministic post-demotion fence: stale ADMIN session is blocked on BOTH approve & reject.
    const reqAfterDemote = await queueProposalViaCaller(() =>
      callerFor(fx.coord1).admin.createAdjustment({
        tutorId: fx.tutor1.tutorId,
        month: "2026-10",
        type: "EXTRA",
        amount: 2.5,
        reason: "Post-demotion fence check",
      }),
    );
    await expect(
      callerFor(fx.admin1).approval.decide({
        id: reqAfterDemote,
        approve: true,
        note: "Stale admin cannot approve",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      callerFor(fx.admin1).approval.decide({
        id: reqAfterDemote,
        approve: false,
        note: "Stale admin cannot reject",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(
      (
        await db.approvalRequest.findUniqueOrThrow({
          where: { id: reqAfterDemote },
        })
      ).state,
    ).toBe("PENDING");

    // 4b. Requester demotion racing approval.decide(approve:true) and requester approval.cancel
    const reqByCoord2 = await queueProposalViaCaller(() =>
      callerFor(fx.coord2).admin.createAdjustment({
        tutorId: fx.tutor1.tutorId,
        month: "2026-11",
        type: "EXTRA",
        amount: 3,
        reason: "Requester demote race",
      }),
    );

    const requesterRace = await runAtBarrier([
      () =>
        callerFor(fx.head).admin.setUserRole({
          userId: fx.coord2.user.id,
          role: "VIEWER",
          confirmPassword: STAFF_PASSWORD,
        }),
      () =>
        callerFor(fx.admin2).approval.decide({
          id: reqByCoord2,
          approve: true,
          note: "Admin2 approves during requester demotion",
        }),
      () => callerFor(fx.coord2).approval.cancel({ id: reqByCoord2 }),
    ]);

    assertNoConcurrencyHazards(
      requesterRace,
      "requester demotion vs approve & cancel",
    );
    expect(requesterRace[0].status).toBe("fulfilled");
    expect(
      (await db.user.findUniqueOrThrow({ where: { id: fx.coord2.user.id } }))
        .role,
    ).toBe("VIEWER");

    const approvedOk = requesterRace[1].status === "fulfilled";
    const cancelledOk = requesterRace[2].status === "fulfilled";
    expect(approvedOk && cancelledOk).toBe(false);
    for (const res of [requesterRace[1], requesterRace[2]]) {
      if (res.status === "rejected") {
        expect(getTrpcErrorCode(res.reason)).toBe("CONFLICT");
      }
    }

    const reqCoord2State = (
      await db.approvalRequest.findUniqueOrThrow({
        where: { id: reqByCoord2 },
      })
    ).state;
    if (reqCoord2State === "PENDING") {
      // Demoted requester's pending proposal MUST reject approve with CONFLICT,
      // while the requester can still cancel cleanly.
      await expect(
        callerFor(fx.admin2).approval.decide({
          id: reqByCoord2,
          approve: true,
          note: "Demoted requester proposal must fail",
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(
        callerFor({ ...fx.coord2, role: "VIEWER" }).approval.cancel({
          id: reqByCoord2,
        }),
      ).resolves.toMatchObject({ ok: true });
      expect(
        (
          await db.approvalRequest.findUniqueOrThrow({
            where: { id: reqByCoord2 },
          })
        ).state,
      ).toBe("CANCELLED");
    } else if (approvedOk) {
      expect(reqCoord2State).toBe("APPROVED");
      expect(
        await db.serviceHourAdjustment.count({
          where: { tutorId: fx.tutor1.tutorId, month: "2026-11" },
        }),
      ).toBe(1);
    } else {
      expect(reqCoord2State).toBe("CANCELLED");
      expect(
        await db.serviceHourAdjustment.count({
          where: { tutorId: fx.tutor1.tutorId, month: "2026-11" },
        }),
      ).toBe(0);
    }
  }, 20_000);

  it("5. two distinct Coordinator proposals targeting the same mutable entity (setPairingRoom room1 vs room2; updateTutee vs setTuteeStatus) yield strictly 1 winner with zero silent overwrite", async () => {
    const fx = await seedQueueFixture();

    // 5a. admin.setPairingRoom (room1 vs room2)
    const pairing = await db.pairing.create({
      data: {
        tutorId: fx.tutor1.tutorId,
        termId: fx.term.id,
        timeSlotId: fx.slots[0].id,
        roomId: null,
        roomMode: "NONE",
        roomVersion: 0,
        subject: fx.subjects[0].name,
        scheduleConfirmed: true,
        dayOfWeek: fx.slots[0].dayOfWeek,
        startMin: fx.slots[0].startMin,
        endMin: fx.slots[0].endMin,
        tutees: { create: [{ tuteeId: fx.tutee1.tuteeId }] },
      },
    });

    const initialRoomVersion = (
      await db.pairing.findUniqueOrThrow({
        where: { id: pairing.id },
        select: { roomVersion: true },
      })
    ).roomVersion;

    const roomReq1 = await queueProposalViaCaller(() =>
      callerFor(fx.coord1).admin.setPairingRoom({
        id: pairing.id,
        expectedRoomVersion: initialRoomVersion,
        roomMode: "FIXED",
        roomId: fx.rooms[0].id,
      }),
    );
    const roomReq2 = await queueProposalViaCaller(() =>
      callerFor(fx.coord2).admin.setPairingRoom({
        id: pairing.id,
        expectedRoomVersion: initialRoomVersion,
        roomMode: "FIXED",
        roomId: fx.rooms[1].id,
      }),
    );

    const roomResults = await runAtBarrier([
      () =>
        callerFor(fx.admin1).approval.decide({
          id: roomReq1,
          approve: true,
          note: "Assign Room 101",
        }),
      () =>
        callerFor(fx.admin2).approval.decide({
          id: roomReq2,
          approve: true,
          note: "Assign Room 102",
        }),
    ]);

    assertNoConcurrencyHazards(roomResults, "setPairingRoom room1 vs room2");
    expect(roomResults.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const roomRejected = roomResults.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    expect(roomRejected).toHaveLength(1);
    expect(getTrpcErrorCode(roomRejected[0]!.reason)).toBe("CONFLICT");

    const updatedPairing = await db.pairing.findUniqueOrThrow({
      where: { id: pairing.id },
      select: { roomId: true, roomVersion: true },
    });
    expect(updatedPairing.roomVersion).toBe(initialRoomVersion + 1);
    expect(updatedPairing.roomId).toBe(
      roomResults[0].status === "fulfilled" ? fx.rooms[0].id : fx.rooms[1].id,
    );

    // 5b. admin.updateTutee vs admin.setTuteeStatus on the same tutee
    const targetTutee = await db.tutee.create({
      data: {
        englishName: "Original Learner",
        firstName: "Original",
        lastName: "Learner",
        status: "ACTIVE",
        intakeTermId: fx.term.id,
        firstChoiceId: fx.subjects[0].id,
        gradeLevel: "10",
      },
    });

    const editReq = await queueProposalViaCaller(() =>
      callerFor(fx.coord1).admin.updateTutee({
        id: targetTutee.id,
        expectedUpdatedAt: targetTutee.updatedAt,
        firstName: "Updated",
        lastName: "Learner",
        englishName: "Updated Learner",
        status: "ACTIVE",
        notes: "Updated by coord1",
      }),
    );
    const statusReq = await queueProposalViaCaller(() =>
      callerFor(fx.coord2).admin.setTuteeStatus({
        id: targetTutee.id,
        status: "INACTIVE",
        expectedUpdatedAt: targetTutee.updatedAt,
      }),
    );

    const tuteeResults = await runAtBarrier([
      () =>
        callerFor(fx.admin1).approval.decide({
          id: editReq,
          approve: true,
          note: "Approve tutee profile edit",
        }),
      () =>
        callerFor(fx.admin2).approval.decide({
          id: statusReq,
          approve: true,
          note: "Approve tutee status deactivation",
        }),
    ]);

    assertNoConcurrencyHazards(
      tuteeResults,
      "updateTutee vs setTuteeStatus concurrent approvals",
    );
    expect(tuteeResults.filter((r) => r.status === "fulfilled")).toHaveLength(
      1,
    );
    const tuteeRejected = tuteeResults.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    expect(tuteeRejected).toHaveLength(1);
    expect(getTrpcErrorCode(tuteeRejected[0]!.reason)).toBe("CONFLICT");

    const finalTutee = await db.tutee.findUniqueOrThrow({
      where: { id: targetTutee.id },
      select: { englishName: true, status: true, notes: true },
    });
    if (tuteeResults[0].status === "fulfilled") {
      expect(finalTutee).toMatchObject({
        englishName: "Updated Learner",
        status: "ACTIVE",
        notes: "Updated by coord1",
      });
    } else {
      expect(finalTutee).toMatchObject({
        englishName: "Original Learner",
        status: "INACTIVE",
        notes: null,
      });
    }
  }, 20_000);

  it("6. same-requester 3-way double-submit idempotency, concurrent cancel vs resubmit vs decide, and account.requestMemberships 1-pending cap", async () => {
    const fx = await seedQueueFixture();

    const adjPayload = {
      tutorId: fx.tutor1.tutorId,
      month: "2026-10",
      type: "EXTRA" as const,
      amount: 1.5,
      reason: "Idempotent 3-way submission",
    };

    // 6a. Same-requester 3-way double-submit returns identical approvalId
    const submitResults = await runAtBarrier([
      () =>
        queueProposalViaCaller(() =>
          callerFor(fx.coord1).admin.createAdjustment(adjPayload),
        ),
      () =>
        queueProposalViaCaller(() =>
          callerFor(fx.coord1).admin.createAdjustment(adjPayload),
        ),
      () =>
        queueProposalViaCaller(() =>
          callerFor(fx.coord1).admin.createAdjustment(adjPayload),
        ),
    ]);
    assertNoConcurrencyHazards(
      submitResults,
      "3-way double-submit idempotency",
    );
    const submittedIds = submitResults.flatMap((r) =>
      r.status === "fulfilled" ? [r.value] : [],
    );
    expect(submittedIds).toHaveLength(3);
    const sharedApprovalId = submittedIds[0]!;
    expect(new Set(submittedIds).size).toBe(1);
    expect(
      await db.approvalRequest.count({
        where: {
          requesterId: fx.coord1.user.id,
          operation: "admin.createAdjustment",
          state: "PENDING",
        },
      }),
    ).toBe(1);

    // 6b. Concurrent approval.cancel vs resubmit vs approval.decide on sharedApprovalId
    const lifecycleRace = await runAtBarrier([
      () => callerFor(fx.coord1).approval.cancel({ id: sharedApprovalId }),
      () =>
        queueProposalViaCaller(() =>
          callerFor(fx.coord1).admin.createAdjustment(adjPayload),
        ),
      () =>
        callerFor(fx.admin1).approval.decide({
          id: sharedApprovalId,
          approve: true,
          note: "Concurrent decision during cancel/resubmit",
        }),
    ]);
    assertNoConcurrencyHazards(
      lifecycleRace,
      "concurrent cancel vs resubmit vs decide",
    );

    const cancelResult = lifecycleRace[0];
    const resubmitResult = lifecycleRace[1];
    const decideResult = lifecycleRace[2];
    const cancelOk = cancelResult.status === "fulfilled";
    const resubmitOk = resubmitResult.status === "fulfilled";
    const decideOk = decideResult.status === "fulfilled";

    expect(cancelOk && decideOk).toBe(false);
    expect(cancelOk || decideOk).toBe(true);
    expect(resubmitOk).toBe(true);
    if (cancelResult.status === "rejected") {
      expect(getTrpcErrorCode(cancelResult.reason)).toBe("CONFLICT");
    }
    if (decideResult.status === "rejected") {
      expect(getTrpcErrorCode(decideResult.reason)).toBe("CONFLICT");
    }

    const sharedAfter = await db.approvalRequest.findUniqueOrThrow({
      where: { id: sharedApprovalId },
      select: { state: true },
    });
    const adjCount = await db.serviceHourAdjustment.count({
      where: { tutorId: fx.tutor1.tutorId, month: "2026-10" },
    });
    if (decideOk) {
      expect(sharedAfter.state).toBe("APPROVED");
      expect(adjCount).toBe(1);
    } else {
      expect(sharedAfter.state).toBe("CANCELLED");
      expect(adjCount).toBe(0);
    }

    // 6c. account.requestMemberships 1-pending cap across 3 distinct concurrent requests
    const membershipRace = await runAtBarrier([
      () =>
        callerFor(fx.tutee1.session).account.requestMemberships({
          rank: "NONE",
          viewer: false,
          tutor: false,
          tutee: true,
          translator: true,
          crew: false,
        }),
      () =>
        callerFor(fx.tutee1.session).account.requestMemberships({
          rank: "NONE",
          viewer: false,
          tutor: false,
          tutee: true,
          translator: false,
          crew: true,
        }),
      () =>
        callerFor(fx.tutee1.session).account.requestMemberships({
          rank: "NONE",
          viewer: false,
          tutor: false,
          tutee: true,
          translator: true,
          crew: true,
        }),
    ]);
    assertNoConcurrencyHazards(
      membershipRace,
      "account.requestMemberships 1-pending cap",
    );
    expect(membershipRace.filter((r) => r.status === "fulfilled")).toHaveLength(
      1,
    );
    const membershipRejected = membershipRace.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    expect(membershipRejected).toHaveLength(2);
    for (const rej of membershipRejected) {
      expect(getTrpcErrorCode(rej.reason)).toBe("CONFLICT");
    }
    expect(
      await db.approvalRequest.count({
        where: {
          requesterId: fx.tutee1.session.user.id,
          operation: "admin.setMemberships",
          state: "PENDING",
        },
      }),
    ).toBe(1);
  }, 20_000);

  it("7. cross-barrier attendance approvals (updateTimeSlot EXCLUSIVE vs correctAttendance SHARED) racing tutor.submitAttendance, plus HEAD-only recovery.restoreCheckpoint reject fence", async () => {
    const fx = await seedQueueFixture();

    // 7a. Cross-barrier attendance: updateTimeSlot (EXCLUSIVE) vs correctAttendance (SHARED) vs submitAttendance (SHARED)
    const pairing = await db.pairing.create({
      data: {
        tutorId: fx.tutor1.tutorId,
        termId: fx.term.id,
        timeSlotId: fx.slots[0].id,
        roomId: fx.rooms[0].id,
        subject: fx.subjects[0].name,
        scheduleConfirmed: true,
        dayOfWeek: fx.slots[0].dayOfWeek,
        startMin: fx.slots[0].startMin,
        endMin: fx.slots[0].endMin,
        tutees: { create: [{ tuteeId: fx.tutee1.tuteeId }] },
      },
    });
    const recordedDate = pastWeekdayUtcDate(14, 1);
    const newSessionDate = pastWeekdayUtcDate(7, 1);

    const existingSession = await db.session.create({
      data: {
        pairingId: pairing.id,
        tutorId: fx.tutor1.tutorId,
        timeSlotId: fx.slots[0].id,
        date: recordedDate,
        month: isoDateKey(recordedDate).slice(0, 7),
        schoolYear: fx.term.schoolYear,
        quarter: fx.term.quarter,
        startMin: 900,
        endMin: 945,
        durationMin: 45,
        shFactor: 2,
        shCount: 1.5,
        tutorStatus: "PRESENT",
        online: false,
        actualRoomId: fx.rooms[0].id,
        comments: "Original recorded session",
        ratingPreparedness: 5,
        ratingParticipation: 5,
        ratingUnderstanding: 5,
        ratingBehavior: 5,
        ratingProgress: 5,
        tutees: {
          create: [{ tuteeId: fx.tutee1.tuteeId, status: "PRESENT" }],
        },
      },
    });

    const slotReqId = await queueProposalViaCaller(() =>
      callerFor(fx.coord1).admin.updateTimeSlot({
        id: fx.slots[0].id,
        label: "Mon 15:00-16:00",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 960,
        active: true,
      }),
    );
    const corrReqId = await queueProposalViaCaller(() =>
      callerFor(fx.coord2).corrections.correctAttendance({
        id: existingSession.id,
        expectedUpdatedAt: existingSession.updatedAt,
        reason: "Clarify lesson notes",
        date: recordedDate,
        startMin: 900,
        endMin: 945,
        tutorStatus: "PRESENT",
        tutorAbsentReason: null,
        comments: "Corrected lesson notes",
        online: false,
        actualRoomId: fx.rooms[0].id,
        ratingPreparedness: 5,
        ratingParticipation: 5,
        ratingUnderstanding: 5,
        ratingBehavior: 5,
        ratingProgress: 5,
        tutees: [
          {
            tuteeId: fx.tutee1.tuteeId,
            status: "PRESENT",
            absenceReason: null,
          },
        ],
      }),
    );

    const attendanceBarrierResults = await runAtBarrier([
      () =>
        callerFor(fx.admin1).approval.decide({
          id: slotReqId,
          approve: true,
          note: "Approve slot resize propagation",
        }),
      () =>
        callerFor(fx.admin2).approval.decide({
          id: corrReqId,
          approve: true,
          note: "Approve attendance note correction",
        }),
      () =>
        callerFor(fx.tutor1.session).tutor.submitAttendance({
          pairingId: pairing.id,
          date: newSessionDate,
          tutorStatus: "PRESENT",
          tutees: [{ tuteeId: fx.tutee1.tuteeId, status: "PRESENT" }],
          startMin: 900,
          endMin: 945,
          actualRoomId: fx.rooms[0].id,
          online: false,
          ratingPreparedness: 5,
          ratingParticipation: 5,
          ratingUnderstanding: 5,
          ratingBehavior: 5,
          ratingProgress: 5,
          comments: "Concurrent tutor submission",
        }),
    ]);

    assertNoConcurrencyHazards(
      attendanceBarrierResults,
      "cross-barrier updateTimeSlot EXCLUSIVE vs correctAttendance SHARED vs submitAttendance",
    );

    const slotOk = attendanceBarrierResults[0].status === "fulfilled";
    const corrOk = attendanceBarrierResults[1].status === "fulfilled";
    const submitOk = attendanceBarrierResults[2].status === "fulfilled";

    // updateTimeSlot and correctAttendance mutate the same recorded session; at most 1 wins.
    expect(slotOk && corrOk).toBe(false);
    expect(submitOk).toBe(true);
    for (const res of [
      attendanceBarrierResults[0],
      attendanceBarrierResults[1],
    ]) {
      if (res.status === "rejected") {
        expect(getTrpcErrorCode(res.reason)).toBe("CONFLICT");
      }
    }

    const allSessions = await db.session.findMany({
      orderBy: { id: "asc" },
      select: { startMin: true, endMin: true, durationMin: true },
    });
    expect(allSessions).toHaveLength(2);
    for (const s of allSessions) {
      expect(s.endMin - s.startMin).toBe(s.durationMin);
    }

    // 7b. HEAD-only recovery.restoreCheckpoint (PROGRAM_REFRESH) reject fence:
    // regular ADMIN calling approval.decide(approve: false) MUST receive FORBIDDEN.
    const nextSnapshot = await callerFor(fx.head).program.nextRecruitment();
    await callerFor(fx.head).admin.refresh({
      confirm: "REFRESH",
      expectedTermId: fx.term.id,
      expectedPreparation: nextSnapshot.refreshEvidence,
    });
    const refreshCheckpoint = await db.recoveryCheckpoint.findFirstOrThrow({
      where: { adapter: "PROGRAM_REFRESH" },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    const inspected = await callerFor(fx.admin1).recovery.inspectCheckpoint({
      checkpointId: refreshCheckpoint.id,
    });
    expect(inspected.websiteEligible).toBe(true);

    const restoreReqId = await queueProposalViaCaller(() =>
      callerFor(fx.admin1).recovery.restoreCheckpoint({
        checkpointId: refreshCheckpoint.id,
        expectedFingerprint: inspected.fingerprint,
        clientKey: randomUUID(),
        reason: "Verify HEAD-only reject fence on PROGRAM_REFRESH restore",
      }),
    );

    await expect(
      callerFor(fx.admin2).approval.decide({
        id: restoreReqId,
        approve: false,
        note: "Regular admin must not reject HEAD-only restore",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      callerFor(fx.admin2).approval.decide({
        id: restoreReqId,
        approve: true,
        note: "Regular admin must not approve HEAD-only restore",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(
      (
        await db.approvalRequest.findUniqueOrThrow({
          where: { id: restoreReqId },
        })
      ).state,
    ).toBe("PENDING");

    const headRejected = await callerFor(fx.head).approval.decide({
      id: restoreReqId,
      approve: false,
      note: "Head properly rejects PROGRAM_REFRESH restore",
    });
    expect(headRejected.state).toBe("REJECTED");
  }, 20_000);
});
