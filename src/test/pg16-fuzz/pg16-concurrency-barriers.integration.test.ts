import { createHash, randomUUID } from "node:crypto";
import * as fc from "fast-check";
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
import { lockAttendanceSchedule } from "~/server/attendance-schedule-lock";
import { PATROL_HOURS } from "~/server/crew/patrol-credit";
import { db } from "~/server/db";
import { databaseScope } from "~/server/db-scope";
import { emailSender } from "~/server/email/sender";
import {
  isLockDagEnforcementEnabled,
  LockDagViolationError,
} from "~/server/lock-dag";
import { currentPolicy } from "~/server/policy-acceptance";
import {
  reserveSignupQuotas,
  resetSignupBurstsForTest,
  withSignupLease,
} from "~/server/signup-admission";
import { serviceHoursSummary } from "~/server/service-hours-summary";
import { editOwnedStudentSignup } from "~/server/student-signup-editor";
import { stageStudentSignupIntent } from "~/server/student-signup-intents";
import {
  inTransaction,
  lockEntity,
  type TransactionDb,
} from "~/server/transactions";
import { walkErrorChain } from "~/server/pg-errors";
import { resetTestDatabase } from "~/test/db-reset";

// ============================================================================
// Synchronization Barriers, SQL Overlap Observation, and Error Oracles
// ============================================================================

function createGate<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function withDeadline<T>(
  promise: Promise<T>,
  label: string,
  ms = 8_000,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, rej) => {
        timer = setTimeout(
          () => rej(new Error(`Timed out after ${ms}ms waiting for ${label}`)),
          ms,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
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
async function runAtBarrier<T>(
  tasks: ReadonlyArray<() => Promise<T>>,
): Promise<PromiseSettledResult<T>[]> {
  const barrier = createStartBarrier(tasks.length);
  return Promise.allSettled(
    tasks.map(async (task) => {
      await barrier.arrive();
      return task();
    }),
  );
}

type SqlObservation = {
  sql: string;
  parameters: readonly unknown[];
  phase: "before" | "after";
};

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
            query: TemplateStringsArray | { text: string; values: unknown[] },
            ...values: unknown[]
          ) => {
            const sql = "text" in query ? query.text : query.join("?");
            const parameters = "text" in query ? query.values : values;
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
              "ReadCommitted" | "RepeatableRead" | "Serializable";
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

function isAdvisoryLockSql(query: SqlObservation, lockKey: string): boolean {
  return (
    query.sql.includes("pg_advisory_xact_lock") &&
    (query.parameters.includes(lockKey) || query.sql.includes(`'${lockKey}'`))
  );
}

/**
 * Inspect the entire error cause chain for real concurrency hazards:
 * - `LockDagViolationError` (Lock-DAG partial-order / family / upgrade violation)
 * - PostgreSQL `40P01` (deadlock_detected)
 * - Prisma `P2028` (transaction wait/execution timeout)
 * - Unhandled `INTERNAL_SERVER_ERROR`
 */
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

interface BaseFixture {
  term: { id: string; schoolYear: string; quarter: "Q1" };
  subjects: [{ id: string; name: string }, { id: string; name: string }];
  slots: [
    { id: string; dayOfWeek: number; startMin: number; endMin: number },
    { id: string; dayOfWeek: number; startMin: number; endMin: number },
    { id: string; dayOfWeek: number; startMin: number; endMin: number },
  ];
  rooms: [{ id: string; name: string }, { id: string; name: string }];
  admin1: Session;
  admin2: Session;
  head: Session;
  coordinator: Session;
  crew: Session;
  tutor1: { session: Session; tutorId: string };
  tutor2: { session: Session; tutorId: string };
  tutee1: { session: Session; tuteeId: string };
  tutee2: { session: Session; tuteeId: string };
  tuteePolicyRevision: string;
  tutorPolicyRevision: string;
}

async function seedBaseFixture(): Promise<BaseFixture> {
  const now = new Date();
  const [term, , , [subj1, subj2], [slot1, slot2, slot3], [room1, room2]] =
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
        db.timeSlot.create({
          data: {
            label: "Wed 15:00-15:45",
            dayOfWeek: 3,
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

  const [tutorPol, tuteePol, tutorRow1, tutorRow2, tuteeRow1, tuteeRow2] =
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
      db.tutor.create({
        data: {
          englishName: "Bob Tutor",
          status: "ACTIVE",
          email: "tutor2@example.test",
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
      { tutorId: tutorRow2.id, subjectId: subj1.id, willing: true },
      { tutorId: tutorRow2.id, subjectId: subj2.id, willing: true },
    ],
  });

  const admin1 = makeSession({
    id: "pg16-admin-1",
    role: "ADMIN",
    name: "Admin One",
    email: "admin1@example.test",
  });
  const admin2 = makeSession({
    id: "pg16-admin-2",
    role: "ADMIN",
    name: "Admin Two",
    email: "admin2@example.test",
  });
  const head = makeSession({
    id: "pg16-head-1",
    role: "HEAD",
    name: "Head One",
    email: "head1@example.test",
  });
  const coordinator = makeSession({
    id: "pg16-coord-1",
    role: "COORDINATOR",
    name: "Coordinator One",
    email: "coord1@example.test",
  });
  const crew = makeSession({
    id: "pg16-crew-1",
    role: "CREW",
    name: "Crew One",
    email: "crew1@example.test",
  });
  const tutor1Session = makeSession({
    id: "pg16-tutor-user-1",
    role: "TUTOR",
    name: "Alice Tutor",
    email: "tutor1@example.test",
    tutorId: tutorRow1.id,
  });
  const tutor2Session = makeSession({
    id: "pg16-tutor-user-2",
    role: "TUTOR",
    name: "Bob Tutor",
    email: "tutor2@example.test",
    tutorId: tutorRow2.id,
  });
  const tutee1Session = makeSession({
    id: "pg16-tutee-user-1",
    role: "STUDENT",
    name: "Charlie Tutee",
    email: "tutee1@example.test",
  });
  const tutee2Session = makeSession({
    id: "pg16-tutee-user-2",
    role: "STUDENT",
    name: "Dana Tutee",
    email: "tutee2@example.test",
  });

  await db.user.createMany({
    data: [
      {
        id: admin1.user.id,
        name: admin1.user.name,
        email: admin1.user.email!,
        role: "ADMIN",
        emailVerifiedAt: now,
      },
      {
        id: admin2.user.id,
        name: admin2.user.name,
        email: admin2.user.email!,
        role: "ADMIN",
        emailVerifiedAt: now,
      },
      {
        id: head.user.id,
        name: head.user.name,
        email: head.user.email!,
        role: "HEAD",
        emailVerifiedAt: now,
      },
      {
        id: coordinator.user.id,
        name: coordinator.user.name,
        email: coordinator.user.email!,
        role: "COORDINATOR",
        emailVerifiedAt: now,
      },
      {
        id: crew.user.id,
        name: crew.user.name,
        email: crew.user.email!,
        role: "CREW",
        crewStatus: "ACTIVE",
        emailVerifiedAt: now,
      },
      {
        id: tutor1Session.user.id,
        name: tutor1Session.user.name,
        email: tutor1Session.user.email!,
        role: "TUTOR",
        tutorId: tutorRow1.id,
        emailVerifiedAt: now,
      },
      {
        id: tutor2Session.user.id,
        name: tutor2Session.user.name,
        email: tutor2Session.user.email!,
        role: "TUTOR",
        tutorId: tutorRow2.id,
        emailVerifiedAt: now,
      },
      {
        id: tutee1Session.user.id,
        name: tutee1Session.user.name,
        email: tutee1Session.user.email!,
        role: "STUDENT",
        studentId: tuteeRow1.id,
        tuteeMember: true,
        emailVerifiedAt: now,
      },
      {
        id: tutee2Session.user.id,
        name: tutee2Session.user.name,
        email: tutee2Session.user.email!,
        role: "STUDENT",
        studentId: tuteeRow2.id,
        tuteeMember: true,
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
      {
        tutorId: tutorRow2.id,
        subjectId: subj1.id,
        approvedById: admin1.user.id,
        status: "APPROVED",
      },
      {
        tutorId: tutorRow2.id,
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
      {
        tutorId: tutorRow2.id,
        sourceSubjectId: subj1.id,
        subjectId: subj1.id,
      },
      {
        tutorId: tutorRow2.id,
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
        userId: tutor2Session.user.id,
        slug: "tutor-policy",
        revision: tutorPol.revision,
        snapshot: { documents: tutorPol.documents },
        signature: "Bob Tutor",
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
    slots: [slot1, slot2, slot3],
    rooms: [room1, room2],
    admin1,
    admin2,
    head,
    coordinator,
    crew,
    tutor1: { session: tutor1Session, tutorId: tutorRow1.id },
    tutor2: { session: tutor2Session, tutorId: tutorRow2.id },
    tutee1: { session: tutee1Session, tuteeId: tuteeRow1.id },
    tutee2: { session: tutee2Session, tuteeId: tuteeRow2.id },
    tuteePolicyRevision: tuteePol.revision,
    tutorPolicyRevision: tutorPol.revision,
  };
}

/** Find a future Monday/weekday ISO date key at least `minDaysAhead` days from today. */
function futureWeekdayIso(minDaysAhead: number, targetDow = 1): string {
  const base = new Date();
  const utc = new Date(
    Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate()),
  );
  utc.setUTCDate(utc.getUTCDate() + minDaysAhead);
  while (((utc.getUTCDay() + 6) % 7) + 1 !== targetDow) {
    utc.setUTCDate(utc.getUTCDate() + 1);
  }
  return utc.toISOString().slice(0, 10);
}

/** Seed a live published SessionPlan + SessionPlanCohort for session-planning tests. */
async function seedScheduledCohort(params: {
  termId: string;
  tutorId: string;
  tuteeId: string;
  pairingId: string;
  subject: string;
  dateKey: string;
  startMin: number;
  endMin: number;
  roomId: string | null;
}) {
  const hhStart = String(Math.floor(params.startMin / 60)).padStart(2, "0");
  const mmStart = String(params.startMin % 60).padStart(2, "0");
  const hhEnd = String(Math.floor(params.endMin / 60)).padStart(2, "0");
  const mmEnd = String(params.endMin % 60).padStart(2, "0");
  // Asia/Shanghai is UTC+08:00
  const startsAt = new Date(`${params.dateKey}T${hhStart}:${mmStart}:00+08:00`);
  const endsAt = new Date(`${params.dateKey}T${hhEnd}:${mmEnd}:00+08:00`);
  const plan = await db.sessionPlan.create({
    data: {
      generationKey: `gen-${params.pairingId}-${params.dateKey}-${randomUUID()}`,
      tutorId: params.tutorId,
      termId: params.termId,
      originalDate: params.dateKey,
      timeZone: "Asia/Shanghai",
      kind: "REGULAR",
      sourceFingerprint: `fp-${params.pairingId}`,
      sourceScheduleFingerprint: `sfp-${params.pairingId}`,
      assignments: {
        create: [
          {
            pairingId: params.pairingId,
            subject: params.subject,
            tuteeIds: [params.tuteeId],
            primary: true,
          },
        ],
      },
      cohorts: {
        create: [
          {
            date: params.dateKey,
            startMin: params.startMin,
            endMin: params.endMin,
            startsAt,
            endsAt,
            roomId: params.roomId,
            online: params.roomId === null,
            status: "SCHEDULED",
            version: 1,
          },
        ],
      },
    },
    include: { cohorts: true },
  });
  const cohort = plan.cohorts[0]!;
  await db.sessionPlanParticipant.create({
    data: {
      planId: plan.id,
      tuteeId: params.tuteeId,
      cohortId: cohort.id,
      status: "SCHEDULED",
      version: 1,
    },
  });
  return { plan, cohort };
}

/** Queue a coordinator proposal and extract the created ApprovalRequest ID. */
async function queueCoordinatorProposal(
  fn: () => Promise<unknown>,
): Promise<string> {
  try {
    await fn();
    throw new Error("Expected coordinator call to queue ApprovalRequest");
  } catch (err) {
    if (err instanceof TRPCError && err.cause instanceof ApprovalQueued) {
      return err.cause.approvalId;
    }
    throw err;
  }
}

// ============================================================================
// Test Suite Setup
// ============================================================================

beforeEach(async () => {
  await resetTestDatabase(db);
  resetSignupBurstsForTest();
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
// Suite: PG16 Lock-DAG & Real Concurrency Barriers across all 6 Domains
// ============================================================================

describe("PG16 Lock-DAG & Real Concurrency Barriers", () => {
  it("verifies SHBS_LOCK_DAG_ASSERT enforcement on live PostgreSQL 16 interactive transactions", async () => {
    expect(isLockDagEnforcementEnabled()).toBe(true);

    // 1. Canonical order inversion (program:period after identity:username-namespace)
    await expect(
      inTransaction(db, async (tx) => {
        await lockEntity(tx, "identity:username-namespace");
        await lockEntity(tx, "program:period");
      }),
    ).rejects.toThrow(LockDagViolationError);

    // 2. Unsorted entity-family lock (account-profile:z before account-profile:a)
    await expect(
      inTransaction(db, async (tx) => {
        await lockEntity(tx, "account-profile:user-z");
        await lockEntity(tx, "account-profile:user-a");
      }),
    ).rejects.toThrow(LockDagViolationError);

    // 3. Shared -> exclusive lock upgrade hazard on attendance:catalogue-propagation
    await expect(
      inTransaction(db, async (tx) => {
        await lockAttendanceSchedule(tx, false);
        await lockAttendanceSchedule(tx, true);
      }),
    ).rejects.toThrow(LockDagViolationError);

    // 4. Concurrent valid canonical sequences across 4 PG16 connections never deadlock
    const results = await runAtBarrier(
      Array.from(
        { length: 4 },
        (_, idx) => async () =>
          inTransaction(db, async (tx) => {
            await lockAttendanceSchedule(tx, idx === 0);
            await lockEntity(tx, "program:period");
            await lockEntity(tx, "identity:username-namespace");
            await lockEntity(tx, "account-profile:user-a");
            await lockEntity(tx, "account-profile:user-b");
            await lockEntity(tx, "course-catalogue");
            await lockEntity(tx, "planned-room-schedule");
            await lockEntity(tx, "session-planning");
            return idx;
          }),
      ),
    );
    assertNoConcurrencyHazards(results, "canonical PG16 lock-DAG barrier");
    expect(results.every((r) => r.status === "fulfilled")).toBe(true);
  }, 15_000);

  // --------------------------------------------------------------------------
  // Domain 1: Attendance
  // --------------------------------------------------------------------------
  describe("Domain 1: attendance", () => {
    it("serializes concurrent submitAttendance retries and overlapping blocks without double credit or 40P01", async () => {
      const fx = await seedBaseFixture();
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
      const sessionDate = new Date("2026-10-12T00:00:00.000Z");
      const baseInput = {
        pairingId: pairing.id,
        date: sessionDate,
        tutorStatus: "PRESENT" as const,
        tutees: [{ tuteeId: fx.tutee1.tuteeId, status: "PRESENT" as const }],
        startMin: 900,
        endMin: 945,
        actualRoomId: fx.rooms[0].id,
        online: false,
        comments: "Covered derivatives",
        ratingPreparedness: 5,
        ratingParticipation: 5,
        ratingUnderstanding: 5,
        ratingBehavior: 5,
        ratingProgress: 5,
      };

      const tutorCaller = callerFor(fx.tutor1.session);
      // 3 identical retries + 1 conflicting payload at exact same slot + 1 overlapping shifted time
      const results = await runAtBarrier([
        () => tutorCaller.tutor.submitAttendance(baseInput),
        () => tutorCaller.tutor.submitAttendance(baseInput),
        () => tutorCaller.tutor.submitAttendance(baseInput),
        () =>
          tutorCaller.tutor.submitAttendance({
            ...baseInput,
            comments: "conflicting retry payload",
          }),
        () =>
          tutorCaller.tutor.submitAttendance({
            ...baseInput,
            startMin: 915,
            endMin: 960,
          }),
      ]);

      assertNoConcurrencyHazards(
        results,
        "attendance submitAttendance barrier",
      );

      const sessions = await db.session.findMany({
        where: { tutorId: fx.tutor1.tutorId },
        include: { flags: true },
        orderBy: { createdAt: "asc" },
      });
      // Total credited service hours across all records for this overlapping block
      // MUST NEVER exceed a single session's credit: roundToHalfHour(45) * (1 + 1 present) = 2.0h.
      const totalCredited = sessions.reduce((acc, s) => acc + s.shCount, 0);
      expect(sessions.length).toBeGreaterThanOrEqual(1);
      expect(totalCredited).toBe(2);

      // If the overlapping shifted block was saved, it MUST be held with shCount = 0 and a PENDING flag.
      const creditedSessions = sessions.filter((s) => s.shCount > 0);
      expect(creditedSessions).toHaveLength(1);
      for (const held of sessions.filter((s) => s.shCount === 0)) {
        expect(held.flags.some((f) => f.state === "PENDING")).toBe(true);
      }

      // Identical retries that succeeded all reference the exact same session id
      const identicalSucceeded = results.slice(0, 3).filter(
        (
          r,
        ): r is PromiseFulfilledResult<{
          id: string;
          month: string;
          shCount: number;
        }> => r.status === "fulfilled",
      );
      if (identicalSucceeded.length > 0) {
        const ids = new Set(identicalSucceeded.map((r) => r.value.id));
        expect(ids.size).toBe(1);
      }
    }, 15_000);

    it("enforces attendance:catalogue-propagation barrier vs concurrent corrections & CAS expectedUpdatedAt", async () => {
      const fx = await seedBaseFixture();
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
      const submitted = await callerFor(
        fx.tutor1.session,
      ).tutor.submitAttendance({
        pairingId: pairing.id,
        date: new Date("2026-10-12T00:00:00.000Z"),
        tutorStatus: "PRESENT",
        tutees: [{ tuteeId: fx.tutee1.tuteeId, status: "PRESENT" }],
        startMin: 900,
        endMin: 945,
        actualRoomId: fx.rooms[0].id,
        online: false,
        comments: "Initial attendance",
        ratingPreparedness: 5,
        ratingParticipation: 5,
        ratingUnderstanding: 5,
        ratingBehavior: 5,
        ratingProgress: 5,
      });
      const initialRow = await db.session.findUniqueOrThrow({
        where: { id: submitted.id },
      });

      // Deterministic lock-overlap test: correction A holds attendance:catalogue-propagation SHARED
      // while admin.updateTimeSlot requests attendance:catalogue-propagation EXCLUSIVE on another PG connection,
      // plus correction B races with the exact same stale expectedUpdatedAt!
      const sharedHeld = createGate<void>();
      const exclusiveRequested = createGate<void>();

      const corrADb = observedDatabase(async (q) => {
        if (
          q.phase === "after" &&
          isAdvisoryLockSql(q, "attendance:catalogue-propagation")
        ) {
          sharedHeld.resolve();
          await withDeadline(
            exclusiveRequested.promise,
            "updateTimeSlot requesting exclusive attendance:catalogue-propagation",
          );
        }
      });
      const slotDb = observedDatabase((q) => {
        if (
          q.phase === "before" &&
          isAdvisoryLockSql(q, "attendance:catalogue-propagation")
        ) {
          exclusiveRequested.resolve();
        }
      });

      const makeCorrectionInput = (comments: string) => ({
        id: initialRow.id,
        expectedUpdatedAt: initialRow.updatedAt,
        reason: `Correction ${comments}`,
        date: initialRow.date,
        startMin: 900,
        endMin: 945,
        tutorStatus: "PRESENT" as const,
        tutorAbsentReason: null,
        comments,
        online: false,
        actualRoomId: fx.rooms[0].id,
        ratingPreparedness: 4,
        ratingParticipation: 4,
        ratingUnderstanding: 4,
        ratingBehavior: 4,
        ratingProgress: 4,
        tutees: [
          {
            tuteeId: fx.tutee1.tuteeId,
            status: "PRESENT" as const,
            absenceReason: null,
          },
        ],
      });

      const corrAPromise = callerFor(
        fx.admin1,
        corrADb,
      ).corrections.correctAttendance(makeCorrectionInput("admin-1"));
      void corrAPromise.catch(() => undefined);

      let slotPromise: Promise<unknown> | undefined;
      let corrBPromise: Promise<unknown> | undefined;
      try {
        await withDeadline(
          sharedHeld.promise,
          "correction A acquiring shared attendance:catalogue-propagation",
        );
        // Launch exclusive catalogue propagation + competing correction B simultaneously
        slotPromise = callerFor(fx.admin2, slotDb).admin.updateTimeSlot({
          id: fx.slots[0].id,
          label: "Mon 15:00-16:00",
          dayOfWeek: 1,
          startMin: 900,
          endMin: 960,
          active: true,
        });
        corrBPromise = callerFor(fx.head).corrections.correctAttendance(
          makeCorrectionInput("head-stale"),
        );
        const settled = await Promise.allSettled([
          corrAPromise,
          slotPromise,
          corrBPromise,
        ]);
        assertNoConcurrencyHazards(
          settled,
          "attendance correction vs updateTimeSlot barrier",
        );

        // Strictly ONE of the two competing corrections {corrA, corrB} sharing
        // initialRow.updatedAt succeeds and the other MUST fail with CONFLICT;
        // catalogue propagation (updateTimeSlot) ALWAYS succeeds cleanly after the barrier!
        const corrResults = [settled[0], settled[2]] as const;
        const corrFulfilled = corrResults.filter(
          (r) => r.status === "fulfilled",
        );
        const corrRejected = corrResults.filter(
          (r): r is PromiseRejectedResult => r.status === "rejected",
        );
        expect(corrFulfilled).toHaveLength(1);
        expect(corrRejected).toHaveLength(1);
        expect(getTrpcErrorCode(corrRejected[0]!.reason)).toBe("CONFLICT");
        expect(settled[1].status).toBe("fulfilled");

        // Propagated slot time (900..960) and the winning correction's comments are persisted
        const finalSession = await db.session.findUniqueOrThrow({
          where: { id: initialRow.id },
        });
        expect(finalSession.startMin).toBe(900);
        expect(finalSession.endMin).toBe(960);
        expect(finalSession.comments).toBe(
          settled[0].status === "fulfilled" ? "admin-1" : "head-stale",
        );
      } finally {
        exclusiveRequested.resolve();
        await Promise.allSettled([
          corrAPromise,
          ...(slotPromise ? [slotPromise] : []),
          ...(corrBPromise ? [corrBPromise] : []),
        ]);
      }
    }, 15_000);
  });

  // --------------------------------------------------------------------------
  // Domain 2: Service Hours
  // --------------------------------------------------------------------------
  describe("Domain 2: service-hours", () => {
    it("enforces patrol credit budget ceiling & submissionKey idempotency under 6-way barrier", async () => {
      const fx = await seedBaseFixture();
      const crewCaller = callerFor(fx.crew);
      const now = new Date();
      const sharedKey = randomUUID();

      const results = await runAtBarrier([
        // Two identical retries sharing `sharedKey`
        () =>
          crewCaller.crew.submitPatrol({
            submissionKey: sharedKey,
            observations: [
              { roomId: fx.rooms[0].id, headcount: "TWO", observedAt: now },
            ],
          }),
        () =>
          crewCaller.crew.submitPatrol({
            submissionKey: sharedKey,
            observations: [
              { roomId: fx.rooms[0].id, headcount: "TWO", observedAt: now },
            ],
          }),
        // Conflicting payload reusing `sharedKey`
        () =>
          crewCaller.crew.submitPatrol({
            submissionKey: sharedKey,
            observations: [
              { roomId: fx.rooms[0].id, headcount: "ZERO", observedAt: now },
            ],
          }),
        // Three distinct patrols in the same 20-minute cooldown window
        () =>
          crewCaller.crew.submitPatrol({
            submissionKey: randomUUID(),
            observations: [
              { roomId: fx.rooms[1].id, headcount: "ONE", observedAt: now },
            ],
          }),
        () =>
          crewCaller.crew.submitPatrol({
            submissionKey: randomUUID(),
            observations: [
              { roomId: fx.rooms[0].id, headcount: "THREE", observedAt: now },
            ],
          }),
        () =>
          crewCaller.crew.submitPatrol({
            submissionKey: randomUUID(),
            observations: [
              { roomId: fx.rooms[1].id, headcount: "TWO", observedAt: now },
            ],
          }),
      ]);

      assertNoConcurrencyHazards(results, "patrol credit budget 6-way barrier");

      const patrols = await db.patrol.findMany({
        where: { crewUserId: fx.crew.user.id },
      });
      const credited = patrols.filter((p) => p.creditAwardedAt !== null);
      const totalHours = patrols.reduce((sum, p) => sum + p.hours, 0);

      // Strictly ONE patrol earns the 0.5h cooldown credit; total hours never exceed PATROL_HOURS.
      expect(credited).toHaveLength(1);
      expect(totalHours).toBe(PATROL_HOURS);
      // 4 distinct submissionKeys exist (1 sharedKey + 3 distinct keys)
      expect(patrols).toHaveLength(4);

      const creditWindows = await db.patrolCreditWindow.findMany({
        where: { crewUserId: fx.crew.user.id },
      });
      expect(creditWindows).toHaveLength(1);
      expect(creditWindows[0]!.patrolId).toBe(credited[0]!.id);

      // Verify sharedKey conflict/idempotency: either the two identical retries won
      // (returning the same patrol id while the conflicting payload got CONFLICT),
      // or the conflicting payload won (and both identical retries got CONFLICT).
      const idRetry1 = results[0]!;
      const idRetry2 = results[1]!;
      const conflictRetry = results[2]!;
      if (idRetry1.status === "fulfilled" && idRetry2.status === "fulfilled") {
        expect(idRetry1.value.id).toBe(idRetry2.value.id);
        expect(conflictRetry.status).toBe("rejected");
        if (conflictRetry.status === "rejected") {
          expect(getTrpcErrorCode(conflictRetry.reason)).toBe("CONFLICT");
        }
      } else {
        expect(conflictRetry.status).toBe("fulfilled");
        for (const loser of [idRetry1, idRetry2]) {
          expect(loser.status).toBe("rejected");
          if (loser.status === "rejected") {
            expect(getTrpcErrorCode(loser.reason)).toBe("CONFLICT");
          }
        }
      }
    }, 15_000);

    it("conserves service-hour adjustments, meeting deductions, and period summaries under concurrency", async () => {
      const fx = await seedBaseFixture();
      const targetMonth = "2026-10";

      const seedAdj = await db.serviceHourAdjustment.create({
        data: {
          tutorId: fx.tutor1.tutorId,
          month: targetMonth,
          schoolYear: fx.term.schoolYear,
          quarter: fx.term.quarter,
          type: "EXTRA",
          amount: 1.5,
          reason: "Seed adjustment for double-delete race",
        },
      });
      const meeting = await db.tutorMeeting.create({
        data: {
          title: "Monthly Sync",
          date: new Date("2026-10-15T08:00:00.000Z"),
          termId: fx.term.id,
        },
      });

      const a1 = callerFor(fx.admin1);
      const a2 = callerFor(fx.admin2);
      const head = callerFor(fx.head);

      // Step 1: 2-way opposite-order recordMeetingAttendance barrier (within
      // retryUsernameSnapshot's 3-attempt Serializable budget) — both must succeed
      // without 40P01 deadlock or Lock-DAG unsorted-family violation.
      const meetingPairResults = await runAtBarrier<unknown>([
        () =>
          head.admin.recordMeetingAttendance({
            meetingId: meeting.id,
            entries: [
              { tutorId: fx.tutor2.tutorId, status: "UNEXCUSED_ABSENT" },
              { tutorId: fx.tutor1.tutorId, status: "PRESENT" },
            ],
          }),
        () =>
          a1.admin.recordMeetingAttendance({
            meetingId: meeting.id,
            entries: [
              { tutorId: fx.tutor1.tutorId, status: "PRESENT" },
              { tutorId: fx.tutor2.tutorId, status: "UNEXCUSED_ABSENT" },
            ],
          }),
      ]);
      assertNoConcurrencyHazards(
        meetingPairResults,
        "opposite-order recordMeetingAttendance 2-way barrier",
      );
      expect(meetingPairResults[0]!.status).toBe("fulfilled");
      expect(meetingPairResults[1]!.status).toBe("fulfilled");

      // Step 2: 7-way cross-operation storm (2 creates + 2 competing deletes +
      // 2 opposite-order meeting attendance updates + 1 concurrent periodSummary read).
      // Because all 6 admin mutations share Serializable UsernameNamespaceGuard
      // (bounded to 3 retryUsernameSnapshot attempts by design), writers beyond the
      // 3-attempt budget must fail cleanly with CONFLICT rather than deadlock or
      // corrupt totals, and committed adjustments must match serviceHoursSummary exactly.
      const results = await runAtBarrier<unknown>([
        // Concurrent EXTRA & PUNISHMENT creations
        () =>
          a1.admin.createAdjustment({
            tutorId: fx.tutor1.tutorId,
            month: targetMonth,
            type: "EXTRA",
            amount: 2.0,
            reason: "Workshop lead",
          }),
        () =>
          a2.admin.createAdjustment({
            tutorId: fx.tutor1.tutorId,
            month: targetMonth,
            type: "PUNISHMENT",
            amount: 0.5,
            reason: "Late log",
          }),
        // Competing double-delete on seedAdj
        () =>
          a1.admin.deleteAdjustment({ id: seedAdj.id, reason: "Cleanup 1" }),
        () =>
          a2.admin.deleteAdjustment({ id: seedAdj.id, reason: "Cleanup 2" }),
        // Concurrent meeting attendance updates across both tutors in opposite entry order
        () =>
          head.admin.recordMeetingAttendance({
            meetingId: meeting.id,
            entries: [
              { tutorId: fx.tutor2.tutorId, status: "UNEXCUSED_ABSENT" },
              { tutorId: fx.tutor1.tutorId, status: "PRESENT" },
            ],
          }),
        () =>
          a1.admin.recordMeetingAttendance({
            meetingId: meeting.id,
            entries: [
              { tutorId: fx.tutor1.tutorId, status: "PRESENT" },
              { tutorId: fx.tutor2.tutorId, status: "UNEXCUSED_ABSENT" },
            ],
          }),
        // Concurrent periodSummary read
        () => a2.admin.periodSummary({ month: targetMonth }),
      ]);

      assertNoConcurrencyHazards(
        results,
        "service-hours adjustments + meeting attendance barrier",
      );

      // The concurrent read must always succeed cleanly.
      expect(results[6]!.status).toBe("fulfilled");

      // At most ONE of the two competing deleteAdjustment calls succeeds; any rejected
      // delete must be NOT_FOUND (already deleted) or CONFLICT (Serializable fence).
      const delResults = [results[2]!, results[3]!];
      const delFulfilled = delResults.filter((r) => r.status === "fulfilled");
      const delRejected = delResults.filter(
        (r): r is PromiseRejectedResult => r.status === "rejected",
      );
      expect(delFulfilled.length).toBeLessThanOrEqual(1);
      for (const r of delRejected) {
        expect(["NOT_FOUND", "CONFLICT"]).toContain(getTrpcErrorCode(r.reason));
      }

      // Any non-delete mutation that rejected under 6-way Serializable namespace
      // contention must reject strictly with CONFLICT, and at least one writer overall
      // must commit in each wave.
      const nonDeleteWrites = [
        results[0]!,
        results[1]!,
        results[4]!,
        results[5]!,
      ];
      for (const r of nonDeleteWrites) {
        if (r.status === "rejected") {
          expect(getTrpcErrorCode(r.reason)).toBe("CONFLICT");
        }
      }
      const totalFulfilledWrites = [...nonDeleteWrites, ...delResults].filter(
        (r) => r.status === "fulfilled",
      ).length;
      expect(totalFulfilledWrites).toBeGreaterThanOrEqual(1);

      // Exact conservation check against raw SQL/Prisma rows
      const summary = await serviceHoursSummary(db, { month: targetMonth });
      const rawAdjs = await db.serviceHourAdjustment.findMany({
        where: { month: targetMonth },
      });
      if (delFulfilled.length === 1) {
        expect(rawAdjs.some((a) => a.id === seedAdj.id)).toBe(false);
      } else {
        expect(rawAdjs.some((a) => a.id === seedAdj.id)).toBe(true);
      }
      const expectedExtras = rawAdjs
        .filter((a) => a.type === "EXTRA")
        .reduce((s, a) => s + a.amount, 0);
      const expectedPunishments = rawAdjs
        .filter((a) => a.type === "PUNISHMENT")
        .reduce((s, a) => s + a.amount, 0);

      const committedExtra = results[0]!.status === "fulfilled" ? 2.0 : 0;
      const seedStillPresent = delFulfilled.length === 0 ? seedAdj.amount : 0;
      expect(expectedExtras).toBeCloseTo(committedExtra + seedStillPresent, 6);
      expect(summary.totals.extras).toBeCloseTo(expectedExtras, 6);
      expect(summary.totals.punishments).toBeCloseTo(expectedPunishments, 6);
      expect(summary.totals.total).toBeCloseTo(
        summary.totals.earned + expectedExtras - expectedPunishments,
        6,
      );
    }, 15_000);
  });

  // --------------------------------------------------------------------------
  // Domain 3: Session Planning
  // --------------------------------------------------------------------------
  describe("Domain 3: session-planning", () => {
    it("prevents overlapping participant holds and weekly room conflicts under concurrent propose & createPairing", async () => {
      const fx = await seedBaseFixture();
      const targetDateMon = futureWeekdayIso(10, 1); // future Monday
      const targetDateWed = futureWeekdayIso(12, 3); // future Wednesday
      const rescheduleDateTue = futureWeekdayIso(11, 2); // future Tuesday

      // Both tutor1 and tutor2 teach tutee1 in separate pairings/cohorts on different days.
      const [pairing1, pairing2] = await Promise.all([
        db.pairing.create({
          data: {
            tutorId: fx.tutor1.tutorId,
            termId: fx.term.id,
            timeSlotId: fx.slots[0].id,
            roomId: fx.rooms[0].id,
            subject: fx.subjects[0].name,
            scheduleConfirmed: true,
            dayOfWeek: 1,
            startMin: 900,
            endMin: 945,
            tutees: { create: [{ tuteeId: fx.tutee1.tuteeId }] },
          },
        }),
        db.pairing.create({
          data: {
            tutorId: fx.tutor2.tutorId,
            termId: fx.term.id,
            timeSlotId: fx.slots[2].id,
            roomId: fx.rooms[1].id,
            subject: fx.subjects[1].name,
            scheduleConfirmed: true,
            dayOfWeek: 3,
            startMin: 900,
            endMin: 945,
            tutees: { create: [{ tuteeId: fx.tutee1.tuteeId }] },
          },
        }),
      ]);

      const [seeded1, seeded2] = await Promise.all([
        seedScheduledCohort({
          termId: fx.term.id,
          tutorId: fx.tutor1.tutorId,
          tuteeId: fx.tutee1.tuteeId,
          pairingId: pairing1.id,
          subject: fx.subjects[0].name,
          dateKey: targetDateMon,
          startMin: 900,
          endMin: 945,
          roomId: fx.rooms[0].id,
        }),
        seedScheduledCohort({
          termId: fx.term.id,
          tutorId: fx.tutor2.tutorId,
          tuteeId: fx.tutee1.tuteeId,
          pairingId: pairing2.id,
          subject: fx.subjects[1].name,
          dateKey: targetDateWed,
          startMin: 900,
          endMin: 945,
          roomId: fx.rooms[1].id,
        }),
      ]);

      // Race 3 concurrent writers all contending for tutee1 at Tuesday 15:00 in room1:
      // - tutor1 proposes moving tutee1 to Tue 15:00 in room1
      // - tutor2 proposes moving the SAME tutee1 to Tue 15:00 in room1
      // - admin creates a new weekly Tuesday 15:00 pairing in room1 for tutor2+tutee1
      //   (assertSessionPlanningWeeklyAvailable & validateTarget share the session-planning
      //   fence so strictly ONE commitment for tutee1 at Tue 15:00 may win!)
      const results = await runAtBarrier([
        () =>
          callerFor(fx.tutor1.session).sessionPlanning.propose({
            cohortId: seeded1.cohort.id,
            expectedVersion: seeded1.cohort.version,
            clientKey: randomUUID(),
            scope: "ALL",
            kind: "RESCHEDULE",
            date: rescheduleDateTue,
            startMin: 900,
            roomId: fx.rooms[0].id,
            online: false,
          }),
        () =>
          callerFor(fx.tutor2.session).sessionPlanning.propose({
            cohortId: seeded2.cohort.id,
            expectedVersion: seeded2.cohort.version,
            clientKey: randomUUID(),
            scope: "ALL",
            kind: "RESCHEDULE",
            date: rescheduleDateTue,
            startMin: 900,
            roomId: fx.rooms[0].id,
            online: false,
          }),
        () =>
          callerFor(fx.admin1).admin.createPairing({
            clientKey: randomUUID(),
            tutorId: fx.tutor2.tutorId,
            timeSlotId: fx.slots[1].id, // Tue 15:00-15:45
            subject: fx.subjects[1].name,
            subjectId: fx.subjects[1].id,
            roomMode: "FIXED",
            roomId: fx.rooms[0].id,
            tuteeIds: [fx.tutee1.tuteeId],
          }),
      ]);

      assertNoConcurrencyHazards(
        results,
        "session-planning participant hold & weekly room conflict barrier",
      );

      // Strictly ONE of the 3 conflicting Tue 15:00 commitments for tutee1 may succeed!
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter(
        (r): r is PromiseRejectedResult => r.status === "rejected",
      );
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(2);
      for (const rej of rejected) {
        expect(["BAD_REQUEST", "CONFLICT"]).toContain(
          getTrpcErrorCode(rej.reason),
        );
      }

      const activeOffers = await db.sessionPlanningOffer.findMany({
        where: {
          date: rescheduleDateTue,
          startMin: 900,
          request: { status: { in: ["PENDING", "SPLIT_REQUESTED"] } },
        },
      });
      const weeklyTueRoom1 = await db.pairing.findMany({
        where: {
          termId: fx.term.id,
          dayOfWeek: 2,
          startMin: 900,
          roomId: fx.rooms[0].id,
          scheduleConfirmed: true,
        },
      });
      expect(activeOffers.length + weeklyTueRoom1.length).toBe(1);
    }, 15_000);

    it("serializes concurrent tutee excuse, cancellation, and reschedule CAS races on one cohort", async () => {
      const fx = await seedBaseFixture();
      const targetDate = futureWeekdayIso(12, 1);
      const altDate = futureWeekdayIso(13, 2);

      const pairing = await db.pairing.create({
        data: {
          tutorId: fx.tutor1.tutorId,
          termId: fx.term.id,
          timeSlotId: fx.slots[0].id,
          roomId: fx.rooms[0].id,
          subject: fx.subjects[0].name,
          scheduleConfirmed: true,
          dayOfWeek: 1,
          startMin: 900,
          endMin: 945,
          tutees: { create: [{ tuteeId: fx.tutee1.tuteeId }] },
        },
      });
      const { cohort } = await seedScheduledCohort({
        termId: fx.term.id,
        tutorId: fx.tutor1.tutorId,
        tuteeId: fx.tutee1.tuteeId,
        pairingId: pairing.id,
        subject: fx.subjects[0].name,
        dateKey: targetDate,
        startMin: 900,
        endMin: 945,
        roomId: fx.rooms[0].id,
      });

      const tuteeCaller = callerFor(fx.tutee1.session);
      const tutorCaller = callerFor(fx.tutor1.session);

      const results = await runAtBarrier([
        // Two competing tutee excuse submissions with identical CAS tokens
        () =>
          tuteeCaller.sessionPlanning.excuseTuteeSession({
            cohortId: cohort.id,
            reason: "Medical appointment A",
            expectedCohortVersion: cohort.version,
            expectedExcuseVersion: null,
          }),
        () =>
          tuteeCaller.sessionPlanning.excuseTuteeSession({
            cohortId: cohort.id,
            reason: "Medical appointment B",
            expectedCohortVersion: cohort.version,
            expectedExcuseVersion: null,
          }),
        // Competing tutor cancellation proposal
        () =>
          tutorCaller.sessionPlanning.proposeCancellation({
            cohortId: cohort.id,
            expectedVersion: cohort.version,
            clientKey: randomUUID(),
            scope: "ALL",
          }),
        // Competing tutor reschedule proposal
        () =>
          tutorCaller.sessionPlanning.propose({
            cohortId: cohort.id,
            expectedVersion: cohort.version,
            clientKey: randomUUID(),
            scope: "ALL",
            kind: "RESCHEDULE",
            date: altDate,
            startMin: 900,
            roomId: fx.rooms[1].id,
            online: false,
          }),
      ]);

      assertNoConcurrencyHazards(
        results,
        "session-planning excuse vs cancel vs reschedule CAS barrier",
      );

      // At most one active excuse exists for (cohort, tutee1)
      const excuses = await db.sessionTuteeExcuse.findMany({
        where: { cohortId: cohort.id, tuteeId: fx.tutee1.tuteeId },
      });
      expect(excuses.length).toBeLessThanOrEqual(1);

      // At most one open non-EXTRA planning request exists for this plan
      const openRequests = await db.sessionPlanningRequest.findMany({
        where: {
          planId: cohort.planId,
          status: { in: ["PENDING", "SPLIT_REQUESTED"] },
        },
      });
      expect(openRequests.length).toBeLessThanOrEqual(1);

      // At least one operation won cleanly, and losers failed with domain conflict/bad_request
      expect(results.some((r) => r.status === "fulfilled")).toBe(true);
      for (const r of results) {
        if (r.status === "rejected") {
          expect(["CONFLICT", "BAD_REQUEST"]).toContain(
            getTrpcErrorCode(r.reason),
          );
        }
      }
    }, 15_000);
  });

  // --------------------------------------------------------------------------
  // Domain 4: Pairings
  // --------------------------------------------------------------------------
  describe("Domain 4: pairings", () => {
    it("enforces room uniqueness and clientKey idempotency under concurrent admin.createPairing", async () => {
      const fx = await seedBaseFixture();
      // Keep only ONE physical room so AUTO/FIXED allocations contend directly on room1.
      await db.room.delete({ where: { id: fx.rooms[1].id } });

      const sharedClientKey = randomUUID();
      const a1 = callerFor(fx.admin1);
      const a2 = callerFor(fx.admin2);

      const results = await runAtBarrier([
        // Two identical retries sharing `sharedClientKey` for tutor1+tutee1 in room1
        () =>
          a1.admin.createPairing({
            clientKey: sharedClientKey,
            tutorId: fx.tutor1.tutorId,
            timeSlotId: fx.slots[0].id,
            subject: fx.subjects[0].name,
            subjectId: fx.subjects[0].id,
            roomMode: "FIXED",
            roomId: fx.rooms[0].id,
            tuteeIds: [fx.tutee1.tuteeId],
          }),
        () =>
          a1.admin.createPairing({
            clientKey: sharedClientKey,
            tutorId: fx.tutor1.tutorId,
            timeSlotId: fx.slots[0].id,
            subject: fx.subjects[0].name,
            subjectId: fx.subjects[0].id,
            roomMode: "FIXED",
            roomId: fx.rooms[0].id,
            tuteeIds: [fx.tutee1.tuteeId],
          }),
        // Competing FIXED request for the same room1 & slot1 by tutor2+tutee2
        () =>
          a2.admin.createPairing({
            clientKey: randomUUID(),
            tutorId: fx.tutor2.tutorId,
            timeSlotId: fx.slots[0].id,
            subject: fx.subjects[1].name,
            subjectId: fx.subjects[1].id,
            roomMode: "FIXED",
            roomId: fx.rooms[0].id,
            tuteeIds: [fx.tutee2.tuteeId],
          }),
        // Competing AUTO request for the same slot1 by tutor2+tutee2
        () =>
          callerFor(fx.head).admin.createPairing({
            clientKey: randomUUID(),
            tutorId: fx.tutor2.tutorId,
            timeSlotId: fx.slots[0].id,
            subject: fx.subjects[1].name,
            subjectId: fx.subjects[1].id,
            roomMode: "AUTO",
            tuteeIds: [fx.tutee2.tuteeId],
          }),
      ]);

      assertNoConcurrencyHazards(
        results,
        "pairings createPairing room barrier",
      );

      const pairings = await db.pairing.findMany({
        where: { termId: fx.term.id },
      });
      // No two pairings may hold room1 at the same weekly slot!
      const holdingRoom1 = pairings.filter(
        (p) =>
          p.scheduleConfirmed &&
          p.roomId === fx.rooms[0].id &&
          p.dayOfWeek === fx.slots[0].dayOfWeek &&
          p.startMin === fx.slots[0].startMin,
      );
      expect(holdingRoom1).toHaveLength(1);

      // No tutor may be double-booked at the same weekly slot!
      const tutor1AtSlot = pairings.filter(
        (p) =>
          p.tutorId === fx.tutor1.tutorId &&
          p.dayOfWeek === fx.slots[0].dayOfWeek &&
          p.startMin === fx.slots[0].startMin,
      );
      expect(tutor1AtSlot.length).toBeLessThanOrEqual(1);
      const tutor2AtSlot = pairings.filter(
        (p) =>
          p.tutorId === fx.tutor2.tutorId &&
          p.dayOfWeek === fx.slots[0].dayOfWeek &&
          p.startMin === fx.slots[0].startMin,
      );
      expect(tutor2AtSlot.length).toBeLessThanOrEqual(1);

      // If both sharedClientKey calls succeeded, they returned the exact same pairing ID
      const replayIds: string[] = [];
      for (const r of results.slice(0, 2)) {
        if (r.status === "fulfilled" && typeof r.value.id === "string") {
          replayIds.push(r.value.id);
        }
      }
      if (replayIds.length === 2) {
        expect(replayIds[0]).toBe(replayIds[1]);
      }
    }, 15_000);

    it("preserves PairingGroup snapshot CAS, roomVersion CAS, and primary re-election under concurrent delete/save/room races", async () => {
      const fx = await seedBaseFixture();
      // Create 3 eligible pairings for tutor1 sharing the exact same student (tutee1)
      // in one 3-member PairingGroup so removing the primary re-elects a surviving member!
      const subj3 = await db.subject.create({
        data: { name: "Chemistry", baseName: "Chemistry", active: true },
      });
      // Seed the 3 pairings unscheduled first, attach them to the PairingGroup,
      // then assign room1 together so PG's room-exclusion trigger recognizes one group unit.
      const [p1, p2, p3] = await Promise.all([
        db.pairing.create({
          data: {
            tutorId: fx.tutor1.tutorId,
            termId: fx.term.id,
            timeSlotId: fx.slots[0].id,
            roomId: null,
            roomMode: "AUTO",
            subject: fx.subjects[0].name,
            scheduleConfirmed: false,
            dayOfWeek: fx.slots[0].dayOfWeek,
            startMin: fx.slots[0].startMin,
            endMin: fx.slots[0].endMin,
            tutees: { create: [{ tuteeId: fx.tutee1.tuteeId }] },
          },
        }),
        db.pairing.create({
          data: {
            tutorId: fx.tutor1.tutorId,
            termId: fx.term.id,
            timeSlotId: fx.slots[0].id,
            roomId: null,
            roomMode: "AUTO",
            subject: fx.subjects[1].name,
            scheduleConfirmed: false,
            dayOfWeek: fx.slots[0].dayOfWeek,
            startMin: fx.slots[0].startMin,
            endMin: fx.slots[0].endMin,
            tutees: { create: [{ tuteeId: fx.tutee1.tuteeId }] },
          },
        }),
        db.pairing.create({
          data: {
            tutorId: fx.tutor1.tutorId,
            termId: fx.term.id,
            timeSlotId: fx.slots[0].id,
            roomId: null,
            roomMode: "AUTO",
            subject: subj3.name,
            scheduleConfirmed: false,
            dayOfWeek: fx.slots[0].dayOfWeek,
            startMin: fx.slots[0].startMin,
            endMin: fx.slots[0].endMin,
            tutees: { create: [{ tuteeId: fx.tutee1.tuteeId }] },
          },
        }),
      ]);
      const group = await db.pairingGroup.create({
        data: {
          tutorId: fx.tutor1.tutorId,
          termId: fx.term.id,
          primaryPairingId: p1.id,
        },
      });
      await db.pairing.updateMany({
        where: { id: { in: [p1.id, p2.id, p3.id] } },
        data: {
          groupId: group.id,
          roomId: fx.rooms[0].id,
          scheduleConfirmed: true,
        },
      });

      const tutorCaller = callerFor(fx.tutor1.session);
      const snapshotState = await tutorCaller.pairingGroups.mine();

      const results = await runAtBarrier<unknown>([
        // Tutor attempts to reschedule the 3-member group using captured snapshot
        () =>
          tutorCaller.pairingGroups.save({
            snapshot: snapshotState.snapshot,
            groups: [
              {
                id: group.id,
                pairingIds: [p1.id, p2.id, p3.id],
                slotId: fx.slots[1].id,
              },
            ],
          }),
        // Duplicate tutor save with identical snapshot (must conflict with first writer)
        () =>
          tutorCaller.pairingGroups.save({
            snapshot: snapshotState.snapshot,
            groups: [
              {
                id: group.id,
                pairingIds: [p1.id, p2.id, p3.id],
                slotId: fx.slots[2].id,
              },
            ],
          }),
        // Admin changes room with captured roomVersion
        () =>
          callerFor(fx.admin1).admin.setPairingRoom({
            id: p1.id,
            expectedRoomVersion: p1.roomVersion,
            roomMode: "FIXED",
            roomId: fx.rooms[1].id,
          }),
        // Admin deletes primary pairing p1 (must trigger primary re-election onto p2 or p3)
        () =>
          callerFor(fx.admin2).admin.deletePairing({
            id: p1.id,
            reason: "Primary removed during concurrency race",
          }),
      ]);

      assertNoConcurrencyHazards(
        results,
        "pairingGroups.save vs setPairingRoom vs deletePairing barrier",
      );

      // Verify PairingGroup invariants hold unconditionally after all 4 operations settle:
      const survivingGroups = await db.pairingGroup.findMany({
        where: { termId: fx.term.id },
        include: { pairings: { select: { id: true, roomId: true } } },
      });
      // At most ONE of the two competing pairingGroups.save calls with identical snapshot wins!
      const saveFulfilled = results
        .slice(0, 2)
        .filter((r) => r.status === "fulfilled");
      expect(saveFulfilled.length).toBeLessThanOrEqual(1);
      expect(results.some((r) => r.status === "fulfilled")).toBe(true);

      for (const g of survivingGroups) {
        // Every surviving group has >= 2 members and its primaryPairingId is a live member
        expect(g.pairings.length).toBeGreaterThanOrEqual(2);
        const memberIds = g.pairings.map((m) => m.id);
        expect(memberIds).toContain(g.primaryPairingId);
        // All members in a group share the exact same roomId
        expect(new Set(g.pairings.map((m) => m.roomId)).size).toBe(1);
      }

      if (results[3]!.status === "fulfilled") {
        // Primary p1 was deleted and primaryPairingId was re-elected to p2 or p3!
        expect(
          await db.pairing.findUnique({ where: { id: p1.id } }),
        ).toBeNull();
        expect(survivingGroups).toHaveLength(1);
        expect([p2.id, p3.id]).toContain(survivingGroups[0]!.primaryPairingId);
      } else {
        // If pairingGroups.save ran first, pre-cutover SessionPlan materialization
        // protects p1 from deletion with CONFLICT/BAD_REQUEST; verify explicit primary
        // re-election directly on an unmaterialized 3-member group in a second barrier.
        expect(["CONFLICT", "BAD_REQUEST"]).toContain(
          getTrpcErrorCode(results[3]!.reason),
        );
        const slot4 = await db.timeSlot.create({
          data: {
            label: "Thu 15:00-15:45",
            dayOfWeek: 4,
            startMin: 900,
            endMin: 945,
            active: true,
          },
        });
        const [q1, q2, q3] = await Promise.all([
          db.pairing.create({
            data: {
              tutorId: fx.tutor2.tutorId,
              termId: fx.term.id,
              timeSlotId: slot4.id,
              roomId: null,
              roomMode: "AUTO",
              subject: fx.subjects[0].name,
              scheduleConfirmed: false,
              dayOfWeek: slot4.dayOfWeek,
              startMin: slot4.startMin,
              endMin: slot4.endMin,
              tutees: { create: [{ tuteeId: fx.tutee2.tuteeId }] },
            },
          }),
          db.pairing.create({
            data: {
              tutorId: fx.tutor2.tutorId,
              termId: fx.term.id,
              timeSlotId: slot4.id,
              roomId: null,
              roomMode: "AUTO",
              subject: fx.subjects[1].name,
              scheduleConfirmed: false,
              dayOfWeek: slot4.dayOfWeek,
              startMin: slot4.startMin,
              endMin: slot4.endMin,
              tutees: { create: [{ tuteeId: fx.tutee2.tuteeId }] },
            },
          }),
          db.pairing.create({
            data: {
              tutorId: fx.tutor2.tutorId,
              termId: fx.term.id,
              timeSlotId: slot4.id,
              roomId: null,
              roomMode: "AUTO",
              subject: subj3.name,
              scheduleConfirmed: false,
              dayOfWeek: slot4.dayOfWeek,
              startMin: slot4.startMin,
              endMin: slot4.endMin,
              tutees: { create: [{ tuteeId: fx.tutee2.tuteeId }] },
            },
          }),
        ]);
        const group2 = await db.pairingGroup.create({
          data: {
            tutorId: fx.tutor2.tutorId,
            termId: fx.term.id,
            primaryPairingId: q1.id,
          },
        });
        await db.pairing.updateMany({
          where: { id: { in: [q1.id, q2.id, q3.id] } },
          data: {
            groupId: group2.id,
            roomId: fx.rooms[1].id,
            scheduleConfirmed: true,
          },
        });
        const reelectRes = await runAtBarrier([
          () =>
            callerFor(fx.admin2).admin.deletePairing({
              id: q1.id,
              reason: "Delete primary for re-election",
            }),
          () =>
            callerFor(fx.admin1).admin.setPairingRoom({
              id: q1.id,
              expectedRoomVersion: q1.roomVersion,
              roomMode: "FIXED",
              roomId: fx.rooms[0].id,
            }),
        ]);
        assertNoConcurrencyHazards(
          reelectRes,
          "primary deletePairing vs setPairingRoom barrier",
        );
        expect(reelectRes[0]!.status).toBe("fulfilled");
        const afterGroup2 = await db.pairingGroup.findUniqueOrThrow({
          where: { id: group2.id },
          include: { pairings: { select: { id: true } } },
        });
        expect([q2.id, q3.id]).toContain(afterGroup2.primaryPairingId);
        expect(afterGroup2.pairings.map((m) => m.id).sort()).toEqual(
          [q2.id, q3.id].sort(),
        );
      }
    }, 15_000);
  });

  // --------------------------------------------------------------------------
  // Domain 5: Approvals
  // --------------------------------------------------------------------------
  describe("Domain 5: approvals", () => {
    it("guarantees single execution under 4-way approval.decide (approve/approve/reject) + approval.cancel barrier", async () => {
      const fx = await seedBaseFixture();
      const targetMonth = "2026-10";
      const requestId = await queueCoordinatorProposal(() =>
        callerFor(fx.coordinator).admin.createAdjustment({
          tutorId: fx.tutor1.tutorId,
          month: targetMonth,
          type: "EXTRA",
          amount: 3.0,
          reason: "Single-execution approval barrier",
        }),
      );

      const results = await runAtBarrier<unknown>([
        () =>
          callerFor(fx.admin1).approval.decide({
            id: requestId,
            approve: true,
            note: "Admin 1 approves",
          }),
        () =>
          callerFor(fx.admin2).approval.decide({
            id: requestId,
            approve: true,
            note: "Admin 2 approves",
          }),
        () =>
          callerFor(fx.head).approval.decide({
            id: requestId,
            approve: false,
            note: "Head rejects",
          }),
        () =>
          callerFor(fx.coordinator).approval.cancel({
            id: requestId,
          }),
      ]);

      assertNoConcurrencyHazards(
        results,
        "approval.decide 4-way approve/reject/cancel barrier",
      );

      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter(
        (r): r is PromiseRejectedResult => r.status === "rejected",
      );
      // STRICTLY ONE winner among all 4 concurrent callers!
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(3);
      for (const rej of rejected) {
        expect(getTrpcErrorCode(rej.reason)).toBe("CONFLICT");
      }

      const finalReq = await db.approvalRequest.findUniqueOrThrow({
        where: { id: requestId },
      });
      const adjustments = await db.serviceHourAdjustment.findMany({
        where: { tutorId: fx.tutor1.tutorId, month: targetMonth },
      });

      if (finalReq.state === "APPROVED") {
        // Side effect executed EXACTLY ONCE!
        expect(adjustments).toHaveLength(1);
        expect(adjustments[0]!.amount).toBe(3.0);
      } else {
        expect(["REJECTED", "CANCELLED"]).toContain(finalReq.state);
        // Side effect executed ZERO TIMES!
        expect(adjustments).toHaveLength(0);
      }

      // Audit log contains exactly 1 DECISION or CANCELLATION entry for this request
      const terminalAudits = await db.auditLog.findMany({
        where: {
          approvalId: requestId,
          kind: { in: ["DECISION", "CANCELLATION"] },
        },
      });
      expect(terminalAudits).toHaveLength(1);
    }, 15_000);

    it("protects approval replay fingerprint/CAS against concurrent direct target mutation without Lock-DAG inversion", async () => {
      const fx = await seedBaseFixture();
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
      const submitted = await callerFor(
        fx.tutor1.session,
      ).tutor.submitAttendance({
        pairingId: pairing.id,
        date: new Date("2026-10-12T00:00:00.000Z"),
        tutorStatus: "PRESENT",
        tutees: [{ tuteeId: fx.tutee1.tuteeId, status: "PRESENT" }],
        startMin: 900,
        endMin: 945,
        actualRoomId: fx.rooms[0].id,
        online: false,
        comments: "Initial attendance",
        ratingPreparedness: 5,
        ratingParticipation: 5,
        ratingUnderstanding: 5,
        ratingBehavior: 5,
        ratingProgress: 5,
      });
      const initialRow = await db.session.findUniqueOrThrow({
        where: { id: submitted.id },
      });

      const correctionPayload = (comments: string) => ({
        id: initialRow.id,
        expectedUpdatedAt: initialRow.updatedAt,
        reason: `Attendance edit: ${comments}`,
        date: initialRow.date,
        startMin: 900,
        endMin: 945,
        tutorStatus: "PRESENT" as const,
        tutorAbsentReason: null,
        comments,
        online: false,
        actualRoomId: fx.rooms[0].id,
        ratingPreparedness: 4,
        ratingParticipation: 4,
        ratingUnderstanding: 4,
        ratingBehavior: 4,
        ratingProgress: 4,
        tutees: [
          {
            tuteeId: fx.tutee1.tuteeId,
            status: "PRESENT" as const,
            absenceReason: null,
          },
        ],
      });

      // Coordinator queues a corrections.correctAttendance proposal
      const requestId = await queueCoordinatorProposal(() =>
        callerFor(fx.coordinator).corrections.correctAttendance(
          correctionPayload("via-approval"),
        ),
      );

      // Race Admin 1 approving the queued attendance correction against Admin 2 directly
      // mutating the exact same Session row simultaneously via barrier!
      const results = await runAtBarrier<unknown>([
        () =>
          callerFor(fx.admin1).approval.decide({
            id: requestId,
            approve: true,
            note: "Approve attendance correction",
          }),
        () =>
          callerFor(fx.admin2).corrections.correctAttendance(
            correctionPayload("direct-admin-mutation"),
          ),
      ]);

      assertNoConcurrencyHazards(
        results,
        "approval.decide(correctAttendance) vs direct correctAttendance barrier",
      );

      // STRICTLY ONE wins; the loser MUST reject with CONFLICT (fingerprint or expectedUpdatedAt CAS)!
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter(
        (r): r is PromiseRejectedResult => r.status === "rejected",
      );
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(getTrpcErrorCode(rejected[0]!.reason)).toBe("CONFLICT");

      const finalRow = await db.session.findUniqueOrThrow({
        where: { id: initialRow.id },
      });
      const finalReq = await db.approvalRequest.findUniqueOrThrow({
        where: { id: requestId },
      });
      if (finalReq.state === "APPROVED") {
        expect(finalRow.comments).toBe("via-approval");
      } else {
        expect(finalReq.state).toBe("PENDING");
        expect(finalRow.comments).toBe("direct-admin-mutation");
      }
    }, 15_000);
  });

  // --------------------------------------------------------------------------
  // Domain 6: Signup Admission
  // --------------------------------------------------------------------------
  describe("Domain 6: signup-admission", () => {
    it("enforces withSignupLease capacity ceiling and reserveSignupQuotas atomic cap under real PG16 contention", async () => {
      // Part A: Deterministic 2-wave lease capacity barrier (slots = 3, zero setTimeout guesses).
      // Wave 1 fills all 3 slots in PostgreSQL and holds on `releaseFirstWave`.
      // Wave 2 fires 4 concurrent contenders via `runAtBarrier` while all 3 slots are occupied;
      // ALL 4 MUST reject with TOO_MANY_REQUESTS while peakHolders stays strictly === 3.
      const maxSlots = 3;
      const lane = `pg16-lease-${randomUUID().slice(0, 8)}`;
      let activeHolders = 0;
      let peakHolders = 0;
      const firstWaveFull = createGate<void>();
      const releaseFirstWave = createGate<void>();

      const wave1Promise = runAtBarrier(
        Array.from(
          { length: maxSlots },
          () => async () =>
            withSignupLease(
              db,
              lane,
              async () => {
                activeHolders += 1;
                if (activeHolders > peakHolders) peakHolders = activeHolders;
                if (activeHolders === maxSlots) {
                  firstWaveFull.resolve();
                }
                await withDeadline(
                  releaseFirstWave.promise,
                  "releaseFirstWave gate",
                );
                activeHolders -= 1;
                return "acquired";
              },
              maxSlots,
            ),
        ),
      );
      void wave1Promise.catch(() => undefined);

      let wave2Results: PromiseSettledResult<string>[] = [];
      let wave1Results: PromiseSettledResult<string>[] = [];
      try {
        await withDeadline(
          firstWaveFull.promise,
          "all 3 signup lease slots acquired in PostgreSQL",
        );
        expect(
          await db.signupLease.count({
            where: { slot: { startsWith: `${lane}:` } },
          }),
        ).toBe(maxSlots);

        wave2Results = await runAtBarrier(
          Array.from(
            { length: 4 },
            () => async () =>
              withSignupLease(
                db,
                lane,
                async () => {
                  activeHolders += 1;
                  if (activeHolders > peakHolders) peakHolders = activeHolders;
                  activeHolders -= 1;
                  return "unexpected";
                },
                maxSlots,
              ),
          ),
        );
      } finally {
        releaseFirstWave.resolve();
        wave1Results = await wave1Promise;
      }

      assertNoConcurrencyHazards(
        [...wave1Results, ...wave2Results],
        "withSignupLease 2-wave deterministic barrier",
      );
      expect(peakHolders).toBe(maxSlots);
      expect(wave1Results.every((r) => r.status === "fulfilled")).toBe(true);
      expect(wave2Results.every((r) => r.status === "rejected")).toBe(true);
      for (const r of wave2Results) {
        if (r.status === "rejected") {
          expect(getTrpcErrorCode(r.reason)).toBe("TOO_MANY_REQUESTS");
        }
      }
      // Zero leaked SignupLease rows after all workers finish
      const remainingLeases = await db.signupLease.count({
        where: { slot: { startsWith: `${lane}:` } },
      });
      expect(remainingLeases).toBe(0);

      // Part B: Exact atomic quota ceiling (max = 3, 6 concurrent callers — safe under pool max 8)
      const quotaKey = `pg16-quota:${randomUUID()}`;
      const quotaResults = await runAtBarrier(
        Array.from(
          { length: 6 },
          () => () =>
            reserveSignupQuotas(db, [
              { key: quotaKey, max: 3, windowMs: 60_000 },
            ]),
        ),
      );

      assertNoConcurrencyHazards(
        quotaResults,
        "reserveSignupQuotas 6-way barrier",
      );
      const qFulfilled = quotaResults.filter((r) => r.status === "fulfilled");
      const qRejected = quotaResults.filter(
        (r): r is PromiseRejectedResult => r.status === "rejected",
      );
      expect(qFulfilled).toHaveLength(3);
      expect(qRejected).toHaveLength(3);
      for (const r of qRejected) {
        expect(getTrpcErrorCode(r.reason)).toBe("TOO_MANY_REQUESTS");
      }
      const quotaRow = await db.signupQuota.findUniqueOrThrow({
        where: { key: quotaKey },
      });
      expect(quotaRow.count).toBe(3);
    }, 15_000);

    it("enforces editOwnedStudentSignup CAS/idempotency and stageStudentSignupIntent duplicate-email safety", async () => {
      const fx = await seedBaseFixture();
      const now = new Date();

      const surveyPayload = {
        englishName: "Charlie Tutee",
        email: fx.tutee1.session.user.email!,
        gradeLevel: "10",
        phone: "13800138000",
        preferredContact: "WeChat",
        firstChoiceId: fx.subjects[0].id,
        secondChoiceId: undefined,
        slotIds: [fx.slots[0].id, fx.slots[1].id],
        signatureName: "Charlie Tutee",
        agreed: true as const,
        policyRevision: fx.tuteePolicyRevision,
      };
      const survey = await db.studentSurvey.create({
        data: {
          email: fx.tutee1.session.user.email!,
          intakeTermId: fx.term.id,
          payload: surveyPayload,
          currentVersion: 0,
          policyRevision: fx.tuteePolicyRevision,
          policySnapshot: { title: "Tutee Policy" },
          tokenHash: createHash("sha256")
            .update(`survey-${randomUUID()}`)
            .digest("hex"),
          expiresAt: new Date(now.getTime() + 86_400_000),
          confirmedAt: now,
          state: "OPEN",
          tuteeId: fx.tutee1.tuteeId,
        },
      });

      const sharedKey = randomUUID();
      const answersA = {
        englishName: "Charlie Tutee",
        gradeLevel: "10",
        phone: "13800138001",
        preferredContact: "WeChat",
        firstChoiceId: fx.subjects[0].id,
        secondChoiceId: undefined,
        slotIds: [fx.slots[0].id, fx.slots[1].id],
      };
      const answersB = {
        ...answersA,
        phone: "13800138002",
      };

      // Part A: 4-way concurrent editOwnedStudentSignup race at expectedVersion = 0
      const editResults = await runAtBarrier([
        // Identical clientKey retries
        () =>
          editOwnedStudentSignup(db, fx.tutee1.session.user.id, {
            id: survey.id,
            expectedVersion: 0,
            clientKey: sharedKey,
            answers: answersA,
          }),
        () =>
          editOwnedStudentSignup(db, fx.tutee1.session.user.id, {
            id: survey.id,
            expectedVersion: 0,
            clientKey: sharedKey,
            answers: answersA,
          }),
        // Conflicting payload reusing sharedKey
        () =>
          editOwnedStudentSignup(db, fx.tutee1.session.user.id, {
            id: survey.id,
            expectedVersion: 0,
            clientKey: sharedKey,
            answers: answersB,
          }),
        // Competing edit with distinct clientKey at stale version 0
        () =>
          editOwnedStudentSignup(db, fx.tutee1.session.user.id, {
            id: survey.id,
            expectedVersion: 0,
            clientKey: randomUUID(),
            answers: answersB,
          }),
      ]);

      assertNoConcurrencyHazards(
        editResults,
        "editOwnedStudentSignup 4-way CAS barrier",
      );

      const updatedSurvey = await db.studentSurvey.findUniqueOrThrow({
        where: { id: survey.id },
      });
      const revisions = await db.studentSignupRevision.findMany({
        where: { surveyId: survey.id },
      });
      // Version advances by EXACTLY 1, with EXACTLY 1 persisted revision!
      expect(updatedSurvey.currentVersion).toBe(1);
      expect(revisions).toHaveLength(1);

      // Part B: 4-way concurrent stageStudentSignupIntent for the exact same brand-new email
      const freshEmail = `concurrent-applicant-${randomUUID().slice(0, 8)}@example.test`;
      const intentKey = randomUUID();
      const baseIntent = {
        englishName: "Fresh Applicant",
        email: freshEmail,
        gradeLevel: "10",
        phone: "13900139000",
        preferredContact: "Email",
        firstChoiceId: fx.subjects[0].id,
        secondChoiceId: undefined,
        slotIds: [fx.slots[0].id, fx.slots[1].id],
        signatureName: "Fresh Applicant",
        agreed: true as const,
        policyRevision: fx.tuteePolicyRevision,
        expectedTermId: fx.term.id,
      };

      const intentResults = await runAtBarrier([
        () => stageStudentSignupIntent(db, baseIntent, intentKey),
        () => stageStudentSignupIntent(db, baseIntent, intentKey),
        () => stageStudentSignupIntent(db, baseIntent, randomUUID()),
        () =>
          stageStudentSignupIntent(
            db,
            { ...baseIntent, phone: "13900139999" },
            randomUUID(),
          ),
      ]);

      assertNoConcurrencyHazards(
        intentResults,
        "stageStudentSignupIntent duplicate-email 4-way barrier",
      );

      // Duplicate open StudentSurvey rows for the same (email, intakeTermId) MUST NEVER be created!
      const openSurveys = await db.studentSurvey.findMany({
        where: {
          email: freshEmail,
          intakeTermId: fx.term.id,
          state: "OPEN",
        },
      });
      expect(openSurveys).toHaveLength(1);
      // Identical intentKey retries return the exact same intentId
      const intentA = intentResults[0]!;
      const intentB = intentResults[1]!;
      if (intentA.status === "fulfilled" && intentB.status === "fulfilled") {
        expect(intentA.value.intentId).toBe(intentB.value.intentId);
      }
    }, 15_000);
  });

  // --------------------------------------------------------------------------
  // Bounded fast-check Randomized Multi-Operation Concurrency Schedules
  // --------------------------------------------------------------------------
  describe("Bounded fast-check cross-domain concurrency schedule fuzzer", () => {
    type CrossDomainOp =
      | { kind: "SUBMIT_ATTENDANCE"; slotOffset: number; retrySame: boolean }
      | {
          kind: "CREATE_ADJUSTMENT";
          tutorIdx: 0 | 1;
          amount: number;
          adjType: "EXTRA" | "PUNISHMENT";
        }
      | { kind: "SUBMIT_PATROL"; roomIdx: 0 | 1 }
      | { kind: "CREATE_PAIRING"; tutorIdx: 0 | 1; roomMode: "AUTO" | "FIXED" }
      | { kind: "EXCUSE_COHORT"; reasonSuffix: number }
      | { kind: "PROPOSE_RESCHEDULE"; roomIdx: 0 | 1 }
      | { kind: "DECIDE_APPROVAL"; approve: boolean; actorIdx: 0 | 1 }
      | { kind: "RESERVE_QUOTA" }
      | { kind: "EDIT_SIGNUP"; phoneDigit: number };

    const opArb: fc.Arbitrary<CrossDomainOp> = fc.oneof(
      fc.record({
        kind: fc.constant("SUBMIT_ATTENDANCE" as const),
        slotOffset: fc.constantFrom(0, 15),
        retrySame: fc.boolean(),
      }),
      fc.record({
        kind: fc.constant("CREATE_ADJUSTMENT" as const),
        tutorIdx: fc.constantFrom(0 as const, 1 as const),
        amount: fc.constantFrom(0.5, 1.0, 1.5),
        adjType: fc.constantFrom("EXTRA" as const, "PUNISHMENT" as const),
      }),
      fc.record({
        kind: fc.constant("SUBMIT_PATROL" as const),
        roomIdx: fc.constantFrom(0 as const, 1 as const),
      }),
      fc.record({
        kind: fc.constant("CREATE_PAIRING" as const),
        tutorIdx: fc.constantFrom(0 as const, 1 as const),
        roomMode: fc.constantFrom("AUTO" as const, "FIXED" as const),
      }),
      fc.record({
        kind: fc.constant("EXCUSE_COHORT" as const),
        reasonSuffix: fc.integer({ min: 1, max: 5 }),
      }),
      fc.record({
        kind: fc.constant("PROPOSE_RESCHEDULE" as const),
        roomIdx: fc.constantFrom(0 as const, 1 as const),
      }),
      fc.record({
        kind: fc.constant("DECIDE_APPROVAL" as const),
        approve: fc.boolean(),
        actorIdx: fc.constantFrom(0 as const, 1 as const),
      }),
      fc.record({
        kind: fc.constant("RESERVE_QUOTA" as const),
      }),
      fc.record({
        kind: fc.constant("EDIT_SIGNUP" as const),
        phoneDigit: fc.integer({ min: 1, max: 9 }),
      }),
    );

    it("maintains zero deadlocks, zero LockDagViolationErrors, and cross-domain invariants across randomized PG16 schedules", async () => {
      let runIdx = 0;
      await fc.assert(
        fc.asyncProperty(
          fc.array(opArb, { minLength: 4, maxLength: 6 }),
          async (ops) => {
            if (runIdx > 0) {
              await resetTestDatabase(db);
              resetSignupBurstsForTest();
            }
            runIdx += 1;
            const fx = await seedBaseFixture();
            const now = new Date();
            const targetMonth = "2026-10";
            const cohortDate = futureWeekdayIso(14, 1);
            const rescheduleDate = futureWeekdayIso(15, 2);

            // Seed shared targets across all 6 domains
            const basePairing = await db.pairing.create({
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
            const { cohort } = await seedScheduledCohort({
              termId: fx.term.id,
              tutorId: fx.tutor1.tutorId,
              tuteeId: fx.tutee1.tuteeId,
              pairingId: basePairing.id,
              subject: fx.subjects[0].name,
              dateKey: cohortDate,
              startMin: 900,
              endMin: 945,
              roomId: fx.rooms[0].id,
            });
            const approvalId = await queueCoordinatorProposal(() =>
              callerFor(fx.coordinator).admin.createAdjustment({
                tutorId: fx.tutor2.tutorId,
                month: targetMonth,
                type: "EXTRA",
                amount: 1.0,
                reason: "Fuzz approval request",
              }),
            );
            const survey = await db.studentSurvey.create({
              data: {
                email: fx.tutee1.session.user.email!,
                intakeTermId: fx.term.id,
                payload: {
                  englishName: "Charlie Tutee",
                  email: fx.tutee1.session.user.email!,
                  gradeLevel: "10",
                  phone: "13800138000",
                  preferredContact: "WeChat",
                  firstChoiceId: fx.subjects[0].id,
                  slotIds: [fx.slots[0].id, fx.slots[1].id],
                  signatureName: "Charlie Tutee",
                  agreed: true,
                  policyRevision: fx.tuteePolicyRevision,
                },
                currentVersion: 0,
                policyRevision: fx.tuteePolicyRevision,
                policySnapshot: { title: "Tutee Policy" },
                tokenHash: createHash("sha256")
                  .update(`fuzz-survey-${randomUUID()}`)
                  .digest("hex"),
                expiresAt: new Date(now.getTime() + 86_400_000),
                confirmedAt: now,
                state: "OPEN",
                tuteeId: fx.tutee1.tuteeId,
              },
            });
            const quotaKey = `fuzz-quota:${randomUUID()}`;
            const quotaMax = 2;

            const tasks = ops.map((op) => async () => {
              switch (op.kind) {
                case "SUBMIT_ATTENDANCE":
                  return callerFor(fx.tutor1.session).tutor.submitAttendance({
                    pairingId: basePairing.id,
                    date: new Date("2026-10-12T00:00:00.000Z"),
                    tutorStatus: "PRESENT",
                    tutees: [{ tuteeId: fx.tutee1.tuteeId, status: "PRESENT" }],
                    startMin: op.retrySame ? 900 : 900 + op.slotOffset,
                    endMin: op.retrySame ? 945 : 945 + op.slotOffset,
                    actualRoomId: fx.rooms[0].id,
                    online: false,
                    comments: "Fuzz attendance",
                    ratingPreparedness: 5,
                    ratingParticipation: 5,
                    ratingUnderstanding: 5,
                    ratingBehavior: 5,
                    ratingProgress: 5,
                  });
                case "CREATE_ADJUSTMENT":
                  return callerFor(fx.admin1).admin.createAdjustment({
                    tutorId:
                      op.tutorIdx === 0 ? fx.tutor1.tutorId : fx.tutor2.tutorId,
                    month: targetMonth,
                    type: op.adjType,
                    amount: op.amount,
                    reason: "Fuzz adjustment",
                  });
                case "SUBMIT_PATROL":
                  return callerFor(fx.crew).crew.submitPatrol({
                    submissionKey: randomUUID(),
                    observations: [
                      {
                        roomId: fx.rooms[op.roomIdx].id,
                        headcount: "TWO",
                        observedAt: now,
                      },
                    ],
                  });
                case "CREATE_PAIRING":
                  return callerFor(fx.admin2).admin.createPairing({
                    clientKey: randomUUID(),
                    tutorId:
                      op.tutorIdx === 0 ? fx.tutor1.tutorId : fx.tutor2.tutorId,
                    timeSlotId: fx.slots[1].id,
                    subject: fx.subjects[1].name,
                    subjectId: fx.subjects[1].id,
                    roomMode: op.roomMode,
                    ...(op.roomMode === "FIXED"
                      ? { roomId: fx.rooms[1].id }
                      : {}),
                    tuteeIds: [fx.tutee2.tuteeId],
                  });
                case "EXCUSE_COHORT":
                  return callerFor(
                    fx.tutee1.session,
                  ).sessionPlanning.excuseTuteeSession({
                    cohortId: cohort.id,
                    reason: `Fuzz excuse #${op.reasonSuffix}`,
                    expectedCohortVersion: cohort.version,
                    expectedExcuseVersion: null,
                  });
                case "PROPOSE_RESCHEDULE":
                  return callerFor(fx.tutor1.session).sessionPlanning.propose({
                    cohortId: cohort.id,
                    expectedVersion: cohort.version,
                    clientKey: randomUUID(),
                    scope: "ALL",
                    kind: "RESCHEDULE",
                    date: rescheduleDate,
                    startMin: 900,
                    roomId: fx.rooms[op.roomIdx].id,
                    online: false,
                  });
                case "DECIDE_APPROVAL":
                  return callerFor(
                    op.actorIdx === 0 ? fx.admin1 : fx.head,
                  ).approval.decide({
                    id: approvalId,
                    approve: op.approve,
                    note: `Fuzz decision ${op.approve ? "approve" : "reject"}`,
                  });
                case "RESERVE_QUOTA":
                  return reserveSignupQuotas(db, [
                    { key: quotaKey, max: quotaMax, windowMs: 60_000 },
                  ]);
                case "EDIT_SIGNUP":
                  return editOwnedStudentSignup(db, fx.tutee1.session.user.id, {
                    id: survey.id,
                    expectedVersion: 0,
                    clientKey: randomUUID(),
                    answers: {
                      englishName: "Charlie Tutee",
                      gradeLevel: "10",
                      phone: `1380013800${op.phoneDigit}`,
                      preferredContact: "WeChat",
                      firstChoiceId: fx.subjects[0].id,
                      secondChoiceId: undefined,
                      slotIds: [fx.slots[0].id, fx.slots[1].id],
                    },
                  });
              }
            });

            const results = await runAtBarrier(tasks);

            // 1. ZERO deadlocks (40P01), ZERO LockDagViolationErrors, ZERO P2028/500s
            assertNoConcurrencyHazards(
              results,
              `fast-check schedule [${ops.map((o) => o.kind).join(", ")}]`,
            );

            // 2. Patrol credit budget invariant
            const patrols = await db.patrol.findMany({
              where: { crewUserId: fx.crew.user.id },
            });
            expect(
              patrols.reduce((acc, p) => acc + p.hours, 0),
            ).toBeLessThanOrEqual(PATROL_HOURS);

            // 3. No double-booked physical rooms across confirmed pairings in the same slot
            const confirmedPairings = await db.pairing.findMany({
              where: {
                termId: fx.term.id,
                scheduleConfirmed: true,
                roomId: { not: null },
              },
            });
            const roomSlotKeys = new Set<string>();
            for (const p of confirmedPairings) {
              const key = `${p.roomId}:${p.dayOfWeek}:${p.startMin}:${p.endMin}`;
              expect(roomSlotKeys.has(key)).toBe(false);
              roomSlotKeys.add(key);
            }

            // 4. Service-hours conservation
            const summary = await serviceHoursSummary(db, {
              month: targetMonth,
            });
            const rawAdjs = await db.serviceHourAdjustment.findMany({
              where: { month: targetMonth },
            });
            const expectedExtras = rawAdjs
              .filter((a) => a.type === "EXTRA")
              .reduce((s, a) => s + a.amount, 0);
            const expectedPunishments = rawAdjs
              .filter((a) => a.type === "PUNISHMENT")
              .reduce((s, a) => s + a.amount, 0);
            expect(summary.totals.extras).toBeCloseTo(expectedExtras, 6);
            expect(summary.totals.punishments).toBeCloseTo(
              expectedPunishments,
              6,
            );

            // 5. Approval single-decision audit invariant
            const decisionAudits = await db.auditLog.findMany({
              where: {
                approvalId,
                kind: { in: ["DECISION", "CANCELLATION"] },
              },
            });
            expect(decisionAudits.length).toBeLessThanOrEqual(1);

            // 6. Signup quota cap & survey CAS version invariant
            const qRow = await db.signupQuota.findUnique({
              where: { key: quotaKey },
            });
            if (qRow) {
              expect(qRow.count).toBeLessThanOrEqual(quotaMax);
            }
            const finalSurvey = await db.studentSurvey.findUniqueOrThrow({
              where: { id: survey.id },
            });
            expect(finalSurvey.currentVersion).toBeLessThanOrEqual(1);

            // 7. Attendance credit conservation & session-planning cohort invariants
            const fuzzSessions = await db.session.findMany({
              where: { pairingId: basePairing.id },
            });
            expect(
              fuzzSessions.reduce((acc, s) => acc + s.shCount, 0),
            ).toBeLessThanOrEqual(2);
            expect(
              fuzzSessions.filter((s) => s.shCount > 0).length,
            ).toBeLessThanOrEqual(1);
            const fuzzExcuses = await db.sessionTuteeExcuse.findMany({
              where: { cohortId: cohort.id, tuteeId: fx.tutee1.tuteeId },
            });
            expect(fuzzExcuses.length).toBeLessThanOrEqual(1);
            const fuzzOpenReqs = await db.sessionPlanningRequest.findMany({
              where: {
                planId: cohort.planId,
                status: { in: ["PENDING", "SPLIT_REQUESTED"] },
              },
            });
            expect(fuzzOpenReqs.length).toBeLessThanOrEqual(1);
          },
        ),
        { seed: 20261226, numRuns: 3 },
      );
    }, 30_000);
  });
});
