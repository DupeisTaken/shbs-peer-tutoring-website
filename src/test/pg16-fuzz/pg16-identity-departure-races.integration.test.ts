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
import type * as EmailSenderModule from "~/server/email/sender";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

const mockEmailSend = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("~/server/email/sender", async (importOriginal) => {
  const actual = await importOriginal<typeof EmailSenderModule>();
  return {
    ...actual,
    emailSender: { send: mockEmailSend },
    isEmailConfigured: () => true,
    isEmailDeliveryAvailable: () => true,
  };
});

import { addPlanningDays } from "~/lib/session-planning";
import { createCaller } from "~/server/api/root";
import { db } from "~/server/db";
import { databaseScope } from "~/server/db-scope";
import {
  isLockDagEnforcementEnabled,
  LockDagViolationError,
} from "~/server/lock-dag";
import { walkErrorChain } from "~/server/pg-errors";
import { currentPolicy } from "~/server/policy-acceptance";
import { resetRateLimitsForTest } from "~/server/rate-limit";
import { ensureSessionPlanningWindow } from "~/server/session-planning";
import { inTransaction, type TransactionDb } from "~/server/transactions";
import { resetTestDatabase } from "~/test/db-reset";
import { hashPasswordForTest } from "~/test/password-fixture";

// ============================================================================
// Synchronization Barriers, SQL Lock Observation, and Concurrency Oracles
// ============================================================================

const TEST_PASSWORD = "IdentityRacePassword2026!";
const TEST_PASSWORD_HASH = hashPasswordForTest(TEST_PASSWORD);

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
  ms = 10_000,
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

function isAdvisoryLockSql(query: SqlObservation, lockKey: string): boolean {
  return (
    query.sql.includes("pg_advisory_xact_lock") &&
    (query.parameters.includes(lockKey) || query.sql.includes(`'${lockKey}'`))
  );
}

/**
 * Deterministic lock-wait barrier on real PG16:
 * 1. Holder runs until immediately after acquiring `lockKey`, then pauses inside its tx.
 * 2. Waiter starts while holder is still uncommitted (so waiter clears pre-lock middleware).
 * 3. Polls `pg_locks` until waiter is genuinely blocked on PostgreSQL's advisory lock.
 * 4. Releases holder to mutate + commit; PostgreSQL immediately unblocks waiter.
 */
async function runWithHeldAdvisoryLock<THolder, TWaiter>(params: {
  lockKey: string;
  runHolder: (obsDb: typeof db) => Promise<THolder>;
  runWaiter: () => Promise<TWaiter>;
}): Promise<{
  holder: PromiseSettledResult<THolder>;
  waiter: PromiseSettledResult<TWaiter>;
  observedWaiterBlocked: boolean;
}> {
  const acquired = createGate<void>();
  const release = createGate<void>();
  let fired = false;
  const obsDb = observedDatabase(async (query) => {
    if (
      !fired &&
      query.phase === "after" &&
      isAdvisoryLockSql(query, params.lockKey)
    ) {
      fired = true;
      acquired.resolve();
      await withDeadline(release.promise, `release ${params.lockKey}`, 10_000);
    }
  });

  const holderPromise = params.runHolder(obsDb).then(
    (value) => ({ status: "fulfilled" as const, value }),
    (reason: unknown) => {
      acquired.resolve();
      return { status: "rejected" as const, reason };
    },
  );

  let waiterPromise: Promise<PromiseSettledResult<TWaiter>> | undefined;
  let observedWaiterBlocked = false;
  try {
    await withDeadline(acquired.promise, `acquire ${params.lockKey}`, 8_000);
    let waiterDone = false;
    waiterPromise = params.runWaiter().then(
      (value) => {
        waiterDone = true;
        return { status: "fulfilled" as const, value };
      },
      (reason: unknown) => {
        waiterDone = true;
        return { status: "rejected" as const, reason };
      },
    );
    const deadline = Date.now() + 4_000;
    while (!waiterDone && Date.now() < deadline) {
      const rows = await db.$queryRaw<{ waiting: boolean }[]>`
        SELECT EXISTS(
          SELECT 1 FROM pg_locks
          WHERE locktype = 'advisory' AND NOT granted
        ) AS waiting
      `;
      if (rows[0]?.waiting) {
        observedWaiterBlocked = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  } finally {
    release.resolve();
  }

  const [holder, waiter] = await Promise.all([
    holderPromise,
    waiterPromise ??
      Promise.resolve({
        status: "rejected" as const,
        reason: new Error("Waiter was never started"),
      }),
  ]);
  return { holder, waiter, observedWaiterBlocked };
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
      if (code === "P2025") {
        hazard = `Unmapped Prisma P2025 leak: ${msg}`;
        return true;
      }
      if (code === "P2003") {
        hazard = `Unmapped Prisma P2003 FK leak: ${msg}`;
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
// Fixture & Session Helpers (valid CUIDs for deleteAccountInput / cuid schemas)
// ============================================================================

function makeCuid(tag: string): string {
  const normalized = tag.toLowerCase().replace(/[^a-z0-9]/g, "");
  return `c${normalized.padStart(24, "0").slice(-24)}`;
}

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
  ];
  rooms: [{ id: string; name: string }, { id: string; name: string }];
  head: Session;
  admin1: Session;
  admin2: Session;
  tutor1: { session: Session; tutorId: string };
  tutor2: { session: Session; tutorId: string };
  tutee1: { session: Session; tuteeId: string };
  viewer: Session;
  tutorPolicyRevision: string;
  tuteePolicyRevision: string;
}

async function seedBaseFixture(): Promise<BaseFixture> {
  const now = new Date();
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

  const [tutorPol, tuteePol, tutorRow1, tutorRow2, tuteeRow1] =
    await Promise.all([
      currentPolicy(db as unknown as TransactionDb, "tutor-policy"),
      currentPolicy(db as unknown as TransactionDb, "tutee-policy"),
      db.tutor.create({
        data: {
          englishName: "Alice Tutor",
          firstName: "Alice",
          lastName: "Tutor",
          status: "ACTIVE",
          email: "tutor1@example.test",
          username: "alicetutor",
        },
        select: { id: true },
      }),
      db.tutor.create({
        data: {
          englishName: "Bob Tutor",
          firstName: "Bob",
          lastName: "Tutor",
          status: "ACTIVE",
          email: "tutor2@example.test",
          username: "bobtutor",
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
    ]);

  const head = makeSession({
    id: makeCuid("head01"),
    role: "HEAD",
    name: "Head One",
    email: "head1@example.test",
  });
  const admin1 = makeSession({
    id: makeCuid("admin01"),
    role: "ADMIN",
    name: "Admin One",
    email: "admin1@example.test",
  });
  const admin2 = makeSession({
    id: makeCuid("admin02"),
    role: "ADMIN",
    name: "Admin Two",
    email: "admin2@example.test",
  });
  const tutor1Session = makeSession({
    id: makeCuid("tutoruser01"),
    role: "TUTOR",
    name: "Alice Tutor",
    email: "tutor1@example.test",
    tutorId: tutorRow1.id,
  });
  const tutor2Session = makeSession({
    id: makeCuid("tutoruser02"),
    role: "TUTOR",
    name: "Bob Tutor",
    email: "tutor2@example.test",
    tutorId: tutorRow2.id,
  });
  const tutee1Session = makeSession({
    id: makeCuid("tuteeuser01"),
    role: "STUDENT",
    name: "Charlie Tutee",
    email: "tutee1@example.test",
  });
  const viewer = makeSession({
    id: makeCuid("viewer01"),
    role: "VIEWER",
    name: "Victor Viewer",
    email: "viewer1@example.test",
  });

  await db.user.createMany({
    data: [
      {
        id: head.user.id,
        name: head.user.name,
        username: "headone",
        email: head.user.email!,
        role: "HEAD",
        passwordHash: TEST_PASSWORD_HASH,
        emailVerifiedAt: now,
      },
      {
        id: admin1.user.id,
        name: admin1.user.name,
        username: "adminone",
        email: admin1.user.email!,
        role: "ADMIN",
        passwordHash: TEST_PASSWORD_HASH,
        emailVerifiedAt: now,
      },
      {
        id: admin2.user.id,
        name: admin2.user.name,
        username: "admintwo",
        email: admin2.user.email!,
        role: "ADMIN",
        passwordHash: TEST_PASSWORD_HASH,
        emailVerifiedAt: now,
      },
      {
        id: tutor1Session.user.id,
        name: tutor1Session.user.name,
        firstName: "Alice",
        lastName: "Tutor",
        username: "alicetutor",
        email: tutor1Session.user.email!,
        role: "TUTOR",
        tutorId: tutorRow1.id,
        passwordHash: TEST_PASSWORD_HASH,
        emailVerifiedAt: now,
      },
      {
        id: tutor2Session.user.id,
        name: tutor2Session.user.name,
        firstName: "Bob",
        lastName: "Tutor",
        username: "bobtutor",
        email: tutor2Session.user.email!,
        role: "TUTOR",
        tutorId: tutorRow2.id,
        passwordHash: TEST_PASSWORD_HASH,
        emailVerifiedAt: now,
      },
      {
        id: tutee1Session.user.id,
        name: tutee1Session.user.name,
        username: "charlietutee",
        email: tutee1Session.user.email!,
        role: "STUDENT",
        studentId: tuteeRow1.id,
        tuteeMember: true,
        passwordHash: TEST_PASSWORD_HASH,
        emailVerifiedAt: now,
      },
      {
        id: viewer.user.id,
        name: viewer.user.name,
        username: "victorviewer",
        email: viewer.user.email!,
        role: "VIEWER",
        passwordHash: TEST_PASSWORD_HASH,
        emailVerifiedAt: now,
      },
    ],
  });

  await db.accountEmail.createMany({
    data: [
      { email: head.user.email!, userId: head.user.id, verifiedAt: now },
      { email: admin1.user.email!, userId: admin1.user.id, verifiedAt: now },
      { email: admin2.user.email!, userId: admin2.user.id, verifiedAt: now },
      {
        email: tutor1Session.user.email!,
        userId: tutor1Session.user.id,
        verifiedAt: now,
      },
      {
        email: tutor2Session.user.email!,
        userId: tutor2Session.user.id,
        verifiedAt: now,
      },
      {
        email: tutee1Session.user.email!,
        userId: tutee1Session.user.id,
        verifiedAt: now,
      },
      { email: viewer.user.email!, userId: viewer.user.id, verifiedAt: now },
    ],
    skipDuplicates: true,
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
    tutor1: { session: tutor1Session, tutorId: tutorRow1.id },
    tutor2: { session: tutor2Session, tutorId: tutorRow2.id },
    tutee1: { session: tutee1Session, tuteeId: tuteeRow1.id },
    viewer,
    tutorPolicyRevision: tutorPol.revision,
    tuteePolicyRevision: tuteePol.revision,
  };
}

/** Seed a shared Person owning tutor1 and tutor2 ready for participationTransfer. */
async function linkSharedPersonForTutorTransfer(fx: BaseFixture) {
  const person = await db.person.create({ data: {} });
  await Promise.all([
    db.tutor.updateMany({
      where: { id: { in: [fx.tutor1.tutorId, fx.tutor2.tutorId] } },
      data: { personId: person.id },
    }),
    db.user.updateMany({
      where: {
        id: { in: [fx.tutor1.session.user.id, fx.tutor2.session.user.id] },
      },
      data: { personId: person.id },
    }),
  ]);
  const selection = {
    personId: person.id,
    retainedUserId: fx.tutor2.session.user.id,
    activeTutorId: fx.tutor2.tutorId,
    activeTuteeId: null,
    tutorIds: [fx.tutor1.tutorId, fx.tutor2.tutorId],
    tuteeIds: [],
    acknowledgeHistoryAccessCorrection: true,
  };
  const preview = await callerFor(
    fx.admin1,
  ).personCombine.participationPreview(selection);
  expect(preview.canTransfer).toBe(true);
  return {
    personId: person.id,
    transferInput: {
      ...selection,
      fingerprint: preview.fingerprint,
      operationId: randomUUID(),
      reason: "Staff reviewed duplicate tutor records and approved transfer",
      acknowledged: true as const,
      confirmPassword: TEST_PASSWORD,
    },
  };
}

// ============================================================================
// Test Suite Setup
// ============================================================================

beforeEach(async () => {
  await resetTestDatabase(db);
  resetRateLimitsForTest();
  mockEmailSend.mockClear().mockResolvedValue(undefined);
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
// Suite: PG16 Identity, Role, Revocation, Account Merge & SchoolDeparture Races
// ============================================================================

describe("PG16 Identity, Role, Revocation, Account Merge & SchoolDeparture Races", () => {
  it("1. tutor.updateProfile vs admin.setUserCanTutor(false) and personCombine.participationTransfer blocks post-revocation and post-transfer writes to Tutor.alternativeNames", async () => {
    expect(isLockDagEnforcementEnabled()).toBe(true);

    // 1a. Deterministic lock-wait: setUserCanTutor(false) commits before tutor.updateProfile
    {
      const fx = await seedBaseFixture();
      const { holder, waiter, observedWaiterBlocked } =
        await runWithHeldAdvisoryLock({
          lockKey: "identity:username-namespace",
          runHolder: (obsDb) =>
            callerFor(fx.admin1, obsDb).admin.setUserCanTutor({
              userId: fx.tutor1.session.user.id,
              canTutor: false,
            }),
          runWaiter: () =>
            callerFor(fx.tutor1.session).tutor.updateProfile({
              alternativeNames: "Revoked Alias",
            }),
        });

      assertNoConcurrencyHazards(
        [holder, waiter],
        "updateProfile vs setUserCanTutor(false) deterministic barrier",
      );
      expect(observedWaiterBlocked).toBe(true);
      expect(holder.status).toBe("fulfilled");
      expect(waiter.status).toBe("rejected");
      if (waiter.status === "rejected") {
        expect(getTrpcErrorCode(waiter.reason)).toBe("FORBIDDEN");
      }
      const tutorAfter = await db.tutor.findUniqueOrThrow({
        where: { id: fx.tutor1.tutorId },
        select: { alternativeNames: true, status: true },
      });
      expect(tutorAfter.status).toBe("ARCHIVED");
      expect(tutorAfter.alternativeNames).toBeNull();
    }

    // 1b. Deterministic lock-wait: participationTransfer moves tutor1 -> user2 before user1's updateProfile
    {
      await resetTestDatabase(db);
      resetRateLimitsForTest();
      const fx = await seedBaseFixture();
      const { transferInput } = await linkSharedPersonForTutorTransfer(fx);

      const { holder, waiter, observedWaiterBlocked } =
        await runWithHeldAdvisoryLock({
          lockKey: "identity:username-namespace",
          runHolder: (obsDb) =>
            callerFor(fx.admin1, obsDb).personCombine.participationTransfer(
              transferInput,
            ),
          runWaiter: () =>
            callerFor(fx.tutor1.session).tutor.updateProfile({
              alternativeNames: "Stolen Post-Transfer Alias",
            }),
        });

      assertNoConcurrencyHazards(
        [holder, waiter],
        "updateProfile vs participationTransfer deterministic barrier",
      );
      expect(observedWaiterBlocked).toBe(true);
      expect(holder.status).toBe("fulfilled");
      expect(waiter.status).toBe("rejected");
      if (waiter.status === "rejected") {
        expect(getTrpcErrorCode(waiter.reason)).toBe("FORBIDDEN");
      }
      const [user1After, tutor1After] = await Promise.all([
        db.user.findUniqueOrThrow({
          where: { id: fx.tutor1.session.user.id },
          select: { tutorId: true, alternativeNames: true },
        }),
        db.tutor.findUniqueOrThrow({
          where: { id: fx.tutor1.tutorId },
          select: { alternativeNames: true },
        }),
      ]);
      expect(user1After.tutorId).toBeNull();
      expect(user1After.alternativeNames).toBeNull();
      expect(tutor1After.alternativeNames).toBeNull();
    }

    // 1c. Symmetric start-barrier: updateProfile vs setUserCanTutor(false)
    {
      await resetTestDatabase(db);
      resetRateLimitsForTest();
      const fx = await seedBaseFixture();
      const results = await runAtBarrier([
        () =>
          callerFor(fx.tutor1.session).tutor.updateProfile({
            alternativeNames: "Barrier Alias",
          }),
        () =>
          callerFor(fx.admin1).admin.setUserCanTutor({
            userId: fx.tutor1.session.user.id,
            canTutor: false,
          }),
      ]);
      assertNoConcurrencyHazards(
        results,
        "updateProfile vs setUserCanTutor(false) start barrier",
      );
      expect(results[1]?.status).toBe("fulfilled");
      if (results[0]?.status === "rejected") {
        expect(getTrpcErrorCode(results[0].reason)).toBe("FORBIDDEN");
        expect(
          (
            await db.tutor.findUniqueOrThrow({
              where: { id: fx.tutor1.tutorId },
              select: { alternativeNames: true },
            })
          ).alternativeNames,
        ).toBeNull();
      }
    }
  }, 20_000);

  it("2. tutor.requestOptOut vs personCombine.participationTransfer prevents old owner from creating TutorStatusRequest on transferred tutor", async () => {
    // 2a. Deterministic lock-wait: participationTransfer wins program:period first
    {
      const fx = await seedBaseFixture();
      const { transferInput } = await linkSharedPersonForTutorTransfer(fx);

      const { holder, waiter, observedWaiterBlocked } =
        await runWithHeldAdvisoryLock({
          lockKey: "program:period",
          runHolder: (obsDb) =>
            callerFor(fx.admin1, obsDb).personCombine.participationTransfer(
              transferInput,
            ),
          runWaiter: () =>
            callerFor(fx.tutor1.session).tutor.requestOptOut({
              reason: "Stale owner opt-out after transfer",
            }),
        });

      assertNoConcurrencyHazards(
        [holder, waiter],
        "requestOptOut vs participationTransfer deterministic barrier",
      );
      expect(observedWaiterBlocked).toBe(true);
      expect(holder.status).toBe("fulfilled");
      expect(waiter.status).toBe("rejected");
      if (waiter.status === "rejected") {
        expect(getTrpcErrorCode(waiter.reason)).toBe("FORBIDDEN");
      }
      expect(
        await db.tutorStatusRequest.count({
          where: { tutorId: { in: [fx.tutor1.tutorId, fx.tutor2.tutorId] } },
        }),
      ).toBe(0);
    }

    // 2b. Symmetric start-barrier: strictly linearizable, never both succeed
    {
      await resetTestDatabase(db);
      resetRateLimitsForTest();
      const fx = await seedBaseFixture();
      const { transferInput } = await linkSharedPersonForTutorTransfer(fx);

      const results = await runAtBarrier([
        () =>
          callerFor(fx.tutor1.session).tutor.requestOptOut({
            reason: "Concurrent opt-out race",
          }),
        () =>
          callerFor(fx.admin1).personCombine.participationTransfer(
            transferInput,
          ),
      ]);

      assertNoConcurrencyHazards(
        results,
        "requestOptOut vs participationTransfer start barrier",
      );
      const fulfilledCount = results.filter(
        (r) => r.status === "fulfilled",
      ).length;
      expect(fulfilledCount).toBe(1);

      const [user1After, reqCount] = await Promise.all([
        db.user.findUniqueOrThrow({
          where: { id: fx.tutor1.session.user.id },
          select: { tutorId: true },
        }),
        db.tutorStatusRequest.count({
          where: { tutorId: { in: [fx.tutor1.tutorId, fx.tutor2.tutorId] } },
        }),
      ]);
      if (results[1]?.status === "fulfilled") {
        // Transfer won: old owner lost tutorId and zero status requests exist
        expect(user1After.tutorId).toBeNull();
        expect(reqCount).toBe(0);
        expect(results[0]?.status).toBe("rejected");
        if (results[0]?.status === "rejected") {
          expect(getTrpcErrorCode(results[0].reason)).toBe("FORBIDDEN");
        }
      } else {
        // Opt-out won first: transfer rejected with CONFLICT on pending request/fingerprint
        expect(user1After.tutorId).toBe(fx.tutor1.tutorId);
        expect(reqCount).toBe(1);
        expect(results[1]?.status).toBe("rejected");
        if (results[1]?.status === "rejected") {
          expect(getTrpcErrorCode(results[1].reason)).toBe("CONFLICT");
        }
      }
    }
  }, 20_000);

  it("3. sessionPlanning.rotateCalendar vs personCombine.combine(retireDuplicateLogins: true), departure.setState(GRADUATED), and admin.deleteUser leaves zero surviving tokens and zero P2003 leaks", async () => {
    // 3a. rotateCalendar vs personCombine.combine(retireDuplicateLogins: true)
    {
      const fx = await seedBaseFixture();
      const now = new Date();
      const retainedId = makeCuid("calret01");
      const dupId = makeCuid("caldup01");
      const pastTerm = await db.term.create({
        data: {
          schoolYear: "25-26",
          quarter: "Q4",
          name: "25-26 Q4",
          active: false,
        },
        select: { id: true },
      });
      const dupTutee = await db.tutee.create({
        data: {
          englishName: "Calendar Duplicate Student",
          status: "PENDING",
          intakeTermId: pastTerm.id,
        },
        select: { id: true },
      });
      await db.user.createMany({
        data: [
          {
            id: retainedId,
            name: "Calendar Retained",
            username: "calretained",
            email: "calretained@example.test",
            role: "STUDENT",
            tuteeMember: true,
            passwordHash: TEST_PASSWORD_HASH,
            emailVerifiedAt: now,
          },
          {
            id: dupId,
            name: "Calendar Duplicate",
            username: "calduplicate",
            email: "calduplicate@example.test",
            role: "STUDENT",
            tuteeMember: true,
            passwordHash: TEST_PASSWORD_HASH,
            emailVerifiedAt: now,
          },
        ],
      });
      await db.studentProfileOwnership.create({
        data: { tuteeId: dupTutee.id, userId: dupId },
      });
      const dupSession = makeSession({
        id: dupId,
        role: "STUDENT",
        name: "Calendar Duplicate",
        email: "calduplicate@example.test",
      });
      const selection = {
        sources: [
          { kind: "USER" as const, id: retainedId },
          { kind: "USER" as const, id: dupId },
        ],
        retainedUserId: retainedId,
        retireDuplicateLogins: true,
      };
      const preview = await callerFor(fx.head).personCombine.preview(
        selection,
      );
      expect(preview.canRetireLogins).toBe(true);

      const results = await runAtBarrier([
        () => callerFor(dupSession).sessionPlanning.rotateCalendar(),
        () =>
          callerFor(fx.head).personCombine.combine({
            ...selection,
            fingerprint: preview.fingerprint,
            reason: "Retire duplicate calendar student login",
            acknowledged: true,
            operationId: randomUUID(),
            confirmPassword: TEST_PASSWORD,
          }),
      ]);
      assertNoConcurrencyHazards(
        results,
        "rotateCalendar vs personCombine.combine barrier",
      );
      expect(results[1]?.status).toBe("fulfilled");
      const dupAfter = await db.user.findUniqueOrThrow({
        where: { id: dupId },
        select: { mergedIntoId: true },
      });
      expect(dupAfter.mergedIntoId).toBe(retainedId);
      // Zero unrevoked calendar tokens survive retirement regardless of order!
      expect(
        await db.sessionCalendarToken.count({
          where: { userId: dupId, revokedAt: null },
        }),
      ).toBe(0);
    }

    // 3b. rotateCalendar vs departure.setState(GRADUATED) (deterministic + start barrier)
    {
      await resetTestDatabase(db);
      resetRateLimitsForTest();
      const fx = await seedBaseFixture();

      const { holder, waiter, observedWaiterBlocked } =
        await runWithHeldAdvisoryLock({
          lockKey: "program:period",
          runHolder: (obsDb) =>
            callerFor(fx.admin1, obsDb).departure.setState({
              userId: fx.tutor1.session.user.id,
              action: "GRADUATED",
              expectedRevision: 0,
              explanation: "Graduated before calendar rotation",
            }),
          runWaiter: () =>
            callerFor(fx.tutor1.session).sessionPlanning.rotateCalendar(),
        });
      assertNoConcurrencyHazards(
        [holder, waiter],
        "rotateCalendar vs departure(GRADUATED) deterministic barrier",
      );
      expect(observedWaiterBlocked).toBe(true);
      expect(holder.status).toBe("fulfilled");
      expect(waiter.status).toBe("rejected");
      if (waiter.status === "rejected") {
        expect(getTrpcErrorCode(waiter.reason)).toBe("FORBIDDEN");
      }
      expect(
        await db.sessionCalendarToken.count({
          where: { userId: fx.tutor1.session.user.id, revokedAt: null },
        }),
      ).toBe(0);

      // Symmetric start-barrier on tutor2: whichever wins first, zero unrevoked tokens survive!
      const barrierRes = await runAtBarrier([
        () => callerFor(fx.tutor2.session).sessionPlanning.rotateCalendar(),
        () =>
          callerFor(fx.admin1).departure.setState({
            userId: fx.tutor2.session.user.id,
            action: "GRADUATED",
            expectedRevision: 0,
            explanation: "Graduated concurrently with calendar rotation",
          }),
      ]);
      assertNoConcurrencyHazards(
        barrierRes,
        "rotateCalendar vs departure(GRADUATED) start barrier",
      );
      expect(barrierRes[1]?.status).toBe("fulfilled");
      expect(
        await db.sessionCalendarToken.count({
          where: { userId: fx.tutor2.session.user.id, revokedAt: null },
        }),
      ).toBe(0);
    }

    // 3c. rotateCalendar vs admin.deleteUser (deterministic + start barrier -> zero P2003!)
    {
      await resetTestDatabase(db);
      resetRateLimitsForTest();
      const fx = await seedBaseFixture();
      const now = new Date();
      const delTutor = await db.tutor.create({
        data: {
          englishName: "Deletable Cal Tutor",
          status: "ACTIVE",
          email: "delcaltutor@example.test",
        },
        select: { id: true },
      });
      const delUserId = makeCuid("delcaluser01");
      await db.user.create({
        data: {
          id: delUserId,
          name: "Deletable Cal Tutor",
          username: "delcaltutor",
          email: "delcaltutor@example.test",
          role: "TUTOR",
          tutorId: delTutor.id,
          passwordHash: TEST_PASSWORD_HASH,
          emailVerifiedAt: now,
        },
      });
      const delSession = makeSession({
        id: delUserId,
        role: "TUTOR",
        name: "Deletable Cal Tutor",
        email: "delcaltutor@example.test",
        tutorId: delTutor.id,
      });
      const preview = await callerFor(fx.admin1).admin.previewDeleteUser({
        userId: delUserId,
      });
      expect(preview.blockers).toEqual([]);

      const { holder, waiter, observedWaiterBlocked } =
        await runWithHeldAdvisoryLock({
          lockKey: "program:period",
          runHolder: (obsDb) =>
            callerFor(fx.admin1, obsDb).admin.deleteUser({
              userId: delUserId,
              fingerprint: preview.fingerprint,
              confirmPassword: TEST_PASSWORD,
              reason: "Remove test account concurrently with calendar rotate",
            }),
          runWaiter: () =>
            callerFor(delSession).sessionPlanning.rotateCalendar(),
        });

      assertNoConcurrencyHazards(
        [holder, waiter],
        "rotateCalendar vs admin.deleteUser deterministic barrier",
      );
      expect(observedWaiterBlocked).toBe(true);
      expect(holder.status).toBe("fulfilled");
      expect(waiter.status).toBe("rejected");
      if (waiter.status === "rejected") {
        expect(getTrpcErrorCode(waiter.reason)).toBe("FORBIDDEN");
      }
      expect(await db.user.findUnique({ where: { id: delUserId } })).toBeNull();
      expect(
        await db.sessionCalendarToken.count({ where: { userId: delUserId } }),
      ).toBe(0);
    }
  }, 20_000);

  it("4. sessionPlanning.retryNotice vs admin.setUserRole(STUDENT) and concurrent suspension blocks demoted/suspended actor from requeuing notice or writing audit", async () => {
    const fx = await seedBaseFixture();
    await db.pairing.create({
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
    await ensureSessionPlanningWindow(db, new Date(), { force: true });
    const cohort = await db.sessionPlanCohort.findFirstOrThrow({
      where: {
        status: "SCHEDULED",
        startsAt: { gt: new Date(Date.now() + 2 * 86_400_000) },
      },
      orderBy: { startsAt: "asc" },
    });
    const altDate = addPlanningDays(cohort.date, 1);
    await callerFor(fx.tutor1.session).sessionPlanning.propose({
      cohortId: cohort.id,
      expectedVersion: cohort.version,
      clientKey: randomUUID(),
      scope: "ALL",
      kind: "RESCHEDULE",
      date: altDate,
      startMin: 900,
      roomId: fx.rooms[1].id,
      online: false,
    });
    const notice = await db.sessionNotice.findFirstOrThrow({
      where: { recipientUserId: fx.tutee1.session.user.id },
      orderBy: { createdAt: "desc" },
    });
    await db.sessionNotice.update({
      where: { id: notice.id },
      data: {
        status: "FAILED",
        attempts: 5,
        leaseUntil: null,
        lastError: "Synthetic SMTP failure",
      },
    });

    // 4a. Deterministic lock-wait: admin1 demotes admin2 -> STUDENT while admin2 calls retryNotice
    const { holder, waiter, observedWaiterBlocked } =
      await runWithHeldAdvisoryLock({
        lockKey: "identity:username-namespace",
        runHolder: (obsDb) =>
          callerFor(fx.admin1, obsDb).admin.setUserRole({
            userId: fx.admin2.user.id,
            role: "STUDENT",
            confirmPassword: TEST_PASSWORD,
          }),
        runWaiter: () =>
          callerFor(fx.admin2).sessionPlanning.retryNotice({
            noticeId: notice.id,
          }),
      });
    assertNoConcurrencyHazards(
      [holder, waiter],
      "retryNotice vs setUserRole(STUDENT) deterministic barrier",
    );
    expect(observedWaiterBlocked).toBe(true);
    expect(holder.status).toBe("fulfilled");
    expect(waiter.status).toBe("rejected");
    if (waiter.status === "rejected") {
      expect(getTrpcErrorCode(waiter.reason)).toBe("FORBIDDEN");
    }
    expect(
      (
        await db.sessionNotice.findUniqueOrThrow({
          where: { id: notice.id },
          select: { status: true },
        })
      ).status,
    ).toBe("FAILED");
    expect(
      await db.auditLog.count({
        where: { operation: "sessionPlanning.retryNotice", entityId: notice.id },
      }),
    ).toBe(0);

    // 4b. Deterministic lock-wait: tutee1 is suspended behind username-namespace while self-retrying
    const suspendRace = await runWithHeldAdvisoryLock({
      lockKey: "identity:username-namespace",
      runHolder: (obsDb) =>
        inTransaction(obsDb, async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"identity:username-namespace"}, 0))`;
          await tx.user.update({
            where: { id: fx.tutee1.session.user.id },
            data: { suspendedAt: new Date(), suspendedReason: "Race test" },
          });
        }),
      runWaiter: () =>
        callerFor(fx.tutee1.session).sessionPlanning.retryNotice({
          noticeId: notice.id,
        }),
    });
    assertNoConcurrencyHazards(
      [suspendRace.holder, suspendRace.waiter],
      "retryNotice vs concurrent suspension deterministic barrier",
    );
    expect(suspendRace.observedWaiterBlocked).toBe(true);
    expect(suspendRace.holder.status).toBe("fulfilled");
    expect(suspendRace.waiter.status).toBe("rejected");
    if (suspendRace.waiter.status === "rejected") {
      expect(getTrpcErrorCode(suspendRace.waiter.reason)).toBe("FORBIDDEN");
    }
    expect(
      (
        await db.sessionNotice.findUniqueOrThrow({
          where: { id: notice.id },
          select: { status: true },
        })
      ).status,
    ).toBe("FAILED");
    expect(
      await db.auditLog.count({
        where: { operation: "sessionPlanning.retryNotice", entityId: notice.id },
      }),
    ).toBe(0);
  }, 20_000);

  it("5. Overlapping personCombine.combine pairs: chain (A->B) vs (B->C), reversed chain (C->B) vs (B->A), and cycle (A->B) vs (B->A) allow strictly 1 winner with acyclic mergedIntoId and zero 40P01", async () => {
    const seedThreeCleanStudents = async () => {
      await resetTestDatabase(db);
      resetRateLimitsForTest();
      const fx = await seedBaseFixture();
      const now = new Date();
      // Strictly ordered CUIDs: idA < idB < idC
      const idA = makeCuid("00001combine");
      const idB = makeCuid("00002combine");
      const idC = makeCuid("00003combine");
      expect(idA < idB && idB < idC).toBe(true);
      await db.user.createMany({
        data: [
          {
            id: idA,
            name: "Merge Student A",
            username: "mergestudenta",
            email: "mergea@example.test",
            role: "STUDENT",
            passwordHash: TEST_PASSWORD_HASH,
            emailVerifiedAt: now,
          },
          {
            id: idB,
            name: "Merge Student B",
            username: "mergestudentb",
            email: "mergeb@example.test",
            role: "STUDENT",
            passwordHash: TEST_PASSWORD_HASH,
            emailVerifiedAt: now,
          },
          {
            id: idC,
            name: "Merge Student C",
            username: "mergestudentc",
            email: "mergec@example.test",
            role: "STUDENT",
            passwordHash: TEST_PASSWORD_HASH,
            emailVerifiedAt: now,
          },
        ],
      });
      return { fx, idA, idB, idC };
    };

    const prepareCombine = async (
      admin: Session,
      duplicateId: string,
      retainedId: string,
    ) => {
      const selection = {
        sources: [
          { kind: "USER" as const, id: duplicateId },
          { kind: "USER" as const, id: retainedId },
        ],
        retainedUserId: retainedId,
        retireDuplicateLogins: true,
      };
      const preview = await callerFor(admin).personCombine.preview(selection);
      expect(preview.canRetireLogins).toBe(true);
      return {
        ...selection,
        fingerprint: preview.fingerprint,
        reason: `Retire ${duplicateId} into ${retainedId} after identity review`,
        acknowledged: true as const,
        operationId: randomUUID(),
        confirmPassword: TEST_PASSWORD,
      };
    };

    const assertAcyclicMergedInto = (
      rows: ReadonlyArray<{ id: string; mergedIntoId: string | null }>,
    ) => {
      const byId = new Map(rows.map((r) => [r.id, r.mergedIntoId]));
      for (const row of rows) {
        const seen = new Set<string>([row.id]);
        let cursor = row.mergedIntoId;
        while (cursor) {
          expect(seen.has(cursor)).toBe(false);
          seen.add(cursor);
          cursor = byId.get(cursor) ?? null;
        }
      }
    };

    // 5a. Forward chain: (A -> B) vs (B -> C)
    {
      const { fx, idA, idB, idC } = await seedThreeCleanStudents();
      const combineAB = await prepareCombine(fx.admin1, idA, idB);
      const combineBC = await prepareCombine(fx.admin2, idB, idC);

      const results = await runAtBarrier([
        () => callerFor(fx.admin1).personCombine.combine(combineAB),
        () => callerFor(fx.admin2).personCombine.combine(combineBC),
      ]);
      assertNoConcurrencyHazards(results, "personCombine chain (A->B) vs (B->C)");
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const loser = results.find((r) => r.status === "rejected");
      expect(loser?.status).toBe("rejected");
      if (loser?.status === "rejected") {
        expect(["CONFLICT", "BAD_REQUEST"]).toContain(
          getTrpcErrorCode(loser.reason),
        );
      }
      const rows = await db.user.findMany({
        where: { id: { in: [idA, idB, idC] } },
        select: { id: true, mergedIntoId: true },
      });
      assertAcyclicMergedInto(rows);
      expect(rows.filter((r) => r.mergedIntoId !== null)).toHaveLength(1);
    }

    // 5b. Reversed CUID sort-order chain: (C -> B) vs (B -> A)
    {
      const { fx, idA, idB, idC } = await seedThreeCleanStudents();
      const combineCB = await prepareCombine(fx.admin1, idC, idB);
      const combineBA = await prepareCombine(fx.admin2, idB, idA);

      const results = await runAtBarrier([
        () => callerFor(fx.admin1).personCombine.combine(combineCB),
        () => callerFor(fx.admin2).personCombine.combine(combineBA),
      ]);
      assertNoConcurrencyHazards(
        results,
        "personCombine reversed chain (C->B) vs (B->A)",
      );
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const loser = results.find((r) => r.status === "rejected");
      expect(loser?.status).toBe("rejected");
      if (loser?.status === "rejected") {
        expect(["CONFLICT", "BAD_REQUEST"]).toContain(
          getTrpcErrorCode(loser.reason),
        );
      }
      const rows = await db.user.findMany({
        where: { id: { in: [idA, idB, idC] } },
        select: { id: true, mergedIntoId: true },
      });
      assertAcyclicMergedInto(rows);
      expect(rows.filter((r) => r.mergedIntoId !== null)).toHaveLength(1);
    }

    // 5c. Direct cycle: (A -> B) vs (B -> A)
    {
      const { fx, idA, idB } = await seedThreeCleanStudents();
      const combineAB = await prepareCombine(fx.admin1, idA, idB);
      const combineBA = await prepareCombine(fx.admin2, idB, idA);

      const results = await runAtBarrier([
        () => callerFor(fx.admin1).personCombine.combine(combineAB),
        () => callerFor(fx.admin2).personCombine.combine(combineBA),
      ]);
      assertNoConcurrencyHazards(results, "personCombine cycle (A->B) vs (B->A)");
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const loser = results.find((r) => r.status === "rejected");
      expect(loser?.status).toBe("rejected");
      if (loser?.status === "rejected") {
        expect(["CONFLICT", "BAD_REQUEST"]).toContain(
          getTrpcErrorCode(loser.reason),
        );
      }
      const rows = await db.user.findMany({
        where: { id: { in: [idA, idB] } },
        select: { id: true, mergedIntoId: true },
      });
      assertAcyclicMergedInto(rows);
      expect(rows.filter((r) => r.mergedIntoId !== null)).toHaveLength(1);
    }
  }, 20_000);

  it("6. Active session & attendance writes (submitAttendance, sessionPlanning.propose, pairingGroups.save) vs departure(GRADUATED), setUserCanTutor(false), and personCombine.combine(retireDuplicateLogins: true)", async () => {
    // 6a. submitAttendance vs departure.setState(GRADUATED) & admin.setUserCanTutor(false)
    for (const mode of ["GRADUATED", "REVOKE_TUTOR"] as const) {
      await resetTestDatabase(db);
      resetRateLimitsForTest();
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
      const pastAttendanceDate = (() => {
        const d = new Date();
        const utc = new Date(
          Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - 7),
        );
        while (((utc.getUTCDay() + 6) % 7) + 1 !== fx.slots[0].dayOfWeek) {
          utc.setUTCDate(utc.getUTCDate() - 1);
        }
        return utc;
      })();
      const attendanceInput = {
        pairingId: pairing.id,
        date: pastAttendanceDate,
        tutorStatus: "PRESENT" as const,
        tutees: [{ tuteeId: fx.tutee1.tuteeId, status: "PRESENT" as const }],
        startMin: 900,
        endMin: 945,
        actualRoomId: fx.rooms[0].id,
        online: false,
        comments: "Reviewed chapter 1",
        ratingPreparedness: 5,
        ratingParticipation: 5,
        ratingUnderstanding: 5,
        ratingBehavior: 5,
        ratingProgress: 5,
      };
      const { holder, waiter, observedWaiterBlocked } =
        await runWithHeldAdvisoryLock({
          lockKey: "program:period",
          runHolder: async (obsDb): Promise<unknown> =>
            mode === "GRADUATED"
              ? callerFor(fx.admin1, obsDb).departure.setState({
                  userId: fx.tutor1.session.user.id,
                  action: "GRADUATED",
                  expectedRevision: 0,
                  explanation: "Graduated before attendance submission",
                })
              : callerFor(fx.admin1, obsDb).admin.setUserCanTutor({
                  userId: fx.tutor1.session.user.id,
                  canTutor: false,
                }),
          runWaiter: () =>
            callerFor(fx.tutor1.session).tutor.submitAttendance(
              attendanceInput,
            ),
        });
      assertNoConcurrencyHazards(
        [holder, waiter],
        `submitAttendance vs ${mode} deterministic barrier`,
      );
      expect(observedWaiterBlocked).toBe(true);
      expect(holder.status).toBe("fulfilled");
      expect(waiter.status).toBe("rejected");
      if (waiter.status === "rejected") {
        expect(getTrpcErrorCode(waiter.reason)).toBe("FORBIDDEN");
      }
      expect(
        await db.session.count({ where: { tutorId: fx.tutor1.tutorId } }),
      ).toBe(0);
      expect(
        await db.pairingTutee.count({ where: { pairingId: pairing.id } }),
      ).toBe(0);
    }

    // 6b. sessionPlanning.propose vs departure(GRADUATED) and setUserCanTutor(false)
    for (const mode of ["GRADUATED", "REVOKE_TUTOR"] as const) {
      await resetTestDatabase(db);
      resetRateLimitsForTest();
      const fx = await seedBaseFixture();
      await db.pairing.create({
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
      await ensureSessionPlanningWindow(db, new Date(), { force: true });
      const cohort = await db.sessionPlanCohort.findFirstOrThrow({
        where: {
          status: "SCHEDULED",
          startsAt: { gt: new Date(Date.now() + 2 * 86_400_000) },
        },
        orderBy: { startsAt: "asc" },
      });
      const altDate = addPlanningDays(cohort.date, 1);

      const results = await runAtBarrier([
        () =>
          callerFor(fx.tutor1.session).sessionPlanning.propose({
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
        () =>
          mode === "GRADUATED"
            ? callerFor(fx.admin1).departure.setState({
                userId: fx.tutor1.session.user.id,
                action: "GRADUATED",
                expectedRevision: 0,
                explanation: "Graduated during reschedule proposal",
              })
            : callerFor(fx.admin1).admin.setUserCanTutor({
                userId: fx.tutor1.session.user.id,
                canTutor: false,
              }),
      ]);
      assertNoConcurrencyHazards(
        results,
        `sessionPlanning.propose vs ${mode} barrier`,
      );
      expect(results[1]?.status).toBe("fulfilled");
      // No live SCHEDULED future cohort or open PENDING request survives orphaned!
      expect(
        await db.sessionPlanCohort.count({
          where: {
            planId: cohort.planId,
            status: "SCHEDULED",
            startsAt: { gt: new Date() },
          },
        }),
      ).toBe(0);
      expect(
        await db.sessionPlanningRequest.count({
          where: {
            planId: cohort.planId,
            status: { in: ["PENDING", "SPLIT_REQUESTED"] },
          },
        }),
      ).toBe(0);
    }

    // 6c. pairingGroups.save vs departure(GRADUATED), setUserCanTutor(false), and personCombine.combine(retireDuplicateLogins: true)
    {
      await resetTestDatabase(db);
      resetRateLimitsForTest();
      const fx = await seedBaseFixture();
      const [p1, p2] = await Promise.all([
        db.pairing.create({
          data: {
            tutorId: fx.tutor1.tutorId,
            termId: fx.term.id,
            subject: fx.subjects[0].name,
            scheduleConfirmed: false,
            dayOfWeek: 1,
            startMin: 900,
            endMin: 945,
            tutees: { create: [{ tuteeId: fx.tutee1.tuteeId }] },
          },
          select: { id: true },
        }),
        db.pairing.create({
          data: {
            tutorId: fx.tutor1.tutorId,
            termId: fx.term.id,
            subject: fx.subjects[1].name,
            scheduleConfirmed: false,
            dayOfWeek: 1,
            startMin: 900,
            endMin: 945,
            tutees: { create: [{ tuteeId: fx.tutee1.tuteeId }] },
          },
          select: { id: true },
        }),
      ]);
      const mine = await callerFor(fx.tutor1.session).pairingGroups.mine();

      // Seed an unrelated duplicate login pair to race personCombine.combine's
      // SHARE ROW EXCLUSIVE table lock concurrently against active tutor writes!
      const now = new Date();
      const keepId = makeCuid("grpkeep01");
      const retId = makeCuid("grpret01");
      await db.user.createMany({
        data: [
          {
            id: keepId,
            name: "Group Combine Keep",
            username: "grpkeep01",
            email: "grpkeep01@example.test",
            role: "STUDENT",
            passwordHash: TEST_PASSWORD_HASH,
            emailVerifiedAt: now,
          },
          {
            id: retId,
            name: "Group Combine Retire",
            username: "grpret01",
            email: "grpret01@example.test",
            role: "STUDENT",
            passwordHash: TEST_PASSWORD_HASH,
            emailVerifiedAt: now,
          },
        ],
      });
      const combineSel = {
        sources: [
          { kind: "USER" as const, id: keepId },
          { kind: "USER" as const, id: retId },
        ],
        retainedUserId: keepId,
        retireDuplicateLogins: true,
      };
      const combinePreview = await callerFor(fx.admin2).personCombine.preview(
        combineSel,
      );
      expect(combinePreview.canRetireLogins).toBe(true);

      const results = await runAtBarrier([
        () =>
          callerFor(fx.tutor1.session).pairingGroups.save({
            snapshot: mine.snapshot,
            groups: [{ pairingIds: [p1.id, p2.id], slotId: fx.slots[0].id }],
          }),
        () =>
          callerFor(fx.admin1).admin.setUserCanTutor({
            userId: fx.tutor1.session.user.id,
            canTutor: false,
          }),
        () =>
          callerFor(fx.admin2).personCombine.combine({
            ...combineSel,
            fingerprint: combinePreview.fingerprint,
            reason: "Concurrent login retirement under active tutor writes",
            acknowledged: true,
            operationId: randomUUID(),
            confirmPassword: TEST_PASSWORD,
          }),
      ]);

      assertNoConcurrencyHazards(
        results,
        "pairingGroups.save vs setUserCanTutor(false) vs personCombine.combine barrier",
      );
      expect(results[1]?.status).toBe("fulfilled");
      expect(results[2]?.status).toBe("fulfilled");
      // Disbanded pairings must leave zero PairingTutee rows and zero orphaned PairingGroups!
      expect(
        await db.pairingTutee.count({
          where: { pairingId: { in: [p1.id, p2.id] } },
        }),
      ).toBe(0);
      expect(
        await db.pairingGroup.count({ where: { tutorId: fx.tutor1.tutorId } }),
      ).toBe(0);
      expect(
        (
          await db.user.findUniqueOrThrow({
            where: { id: retId },
            select: { mergedIntoId: true },
          })
        ).mergedIntoId,
      ).toBe(keepId);
    }
  }, 20_000);

  it("7. messaging.send vs suspend/setUserRole(VIEWER)/departure/combine, PLUS governance exclusivity (transferHead vs transferHead, setUserRole(TUTOR) vs revoke/departure, deleteUser vs setUserRole)", async () => {
    // 7a. messaging.send vs suspendUser, setUserRole(VIEWER), departure(GRADUATED), personCombine.combine
    {
      const fx = await seedBaseFixture();
      const now = new Date();
      const plainStudentId = makeCuid("msgstudent01");
      const msgRetainedId = makeCuid("msgret01");
      const msgDupId = makeCuid("msgdup01");
      await db.user.createMany({
        data: [
          {
            id: plainStudentId,
            name: "Plain Student",
            username: "plainstudent",
            email: "plainstudent@example.test",
            role: "STUDENT",
            passwordHash: TEST_PASSWORD_HASH,
            emailVerifiedAt: now,
          },
          {
            id: msgRetainedId,
            name: "Msg Retained",
            username: "msgretained",
            email: "msgretained@example.test",
            role: "STUDENT",
            passwordHash: TEST_PASSWORD_HASH,
            emailVerifiedAt: now,
          },
          {
            id: msgDupId,
            name: "Msg Duplicate",
            username: "msgduplicate",
            email: "msgduplicate@example.test",
            role: "STUDENT",
            passwordHash: TEST_PASSWORD_HASH,
            emailVerifiedAt: now,
          },
        ],
      });
      const msgDupSession = makeSession({
        id: msgDupId,
        role: "STUDENT",
        name: "Msg Duplicate",
        email: "msgduplicate@example.test",
      });

      // (i) VIEWER sending to admin1 vs admin1 suspending VIEWER
      const suspendMsg = await runWithHeldAdvisoryLock({
        lockKey: "identity:username-namespace",
        runHolder: (obsDb) =>
          callerFor(fx.admin1, obsDb).admin.suspendUser({
            userId: fx.viewer.user.id,
            reason: "Suspended concurrently with DM",
          }),
        runWaiter: () =>
          callerFor(fx.viewer).messaging.send({
            recipientIds: [fx.admin1.user.id],
            disclosureVersion: 1,
            body: "Message during suspension",
            clientKey: randomUUID(),
          }),
      });
      assertNoConcurrencyHazards(
        [suspendMsg.holder, suspendMsg.waiter],
        "messaging.send vs suspendUser",
      );
      expect(suspendMsg.observedWaiterBlocked).toBe(true);
      expect(suspendMsg.holder.status).toBe("fulfilled");
      expect(suspendMsg.waiter.status).toBe("rejected");
      if (suspendMsg.waiter.status === "rejected") {
        expect(getTrpcErrorCode(suspendMsg.waiter.reason)).toBe("FORBIDDEN");
      }

      // (ii) admin1 sending to plainStudent vs admin2 changing plainStudent -> VIEWER
      const viewerMsg = await runWithHeldAdvisoryLock({
        lockKey: "identity:username-namespace",
        runHolder: (obsDb) =>
          callerFor(fx.admin2, obsDb).admin.setUserRole({
            userId: plainStudentId,
            role: "VIEWER",
            confirmPassword: TEST_PASSWORD,
          }),
        runWaiter: () =>
          callerFor(fx.admin1).messaging.send({
            recipientIds: [plainStudentId],
            disclosureVersion: 1,
            body: "Message to newly-demoted viewer",
            clientKey: randomUUID(),
          }),
      });
      assertNoConcurrencyHazards(
        [viewerMsg.holder, viewerMsg.waiter],
        "messaging.send vs setUserRole(VIEWER)",
      );
      expect(viewerMsg.observedWaiterBlocked).toBe(true);
      expect(viewerMsg.holder.status).toBe("fulfilled");
      expect(viewerMsg.waiter.status).toBe("rejected");
      if (viewerMsg.waiter.status === "rejected") {
        expect(getTrpcErrorCode(viewerMsg.waiter.reason)).toBe("FORBIDDEN");
      }

      // (iii) tutor1 sending to admin1 vs departure(GRADUATED)
      const departMsg = await runWithHeldAdvisoryLock({
        lockKey: "identity:username-namespace",
        runHolder: (obsDb) =>
          callerFor(fx.admin1, obsDb).departure.setState({
            userId: fx.tutor1.session.user.id,
            action: "GRADUATED",
            expectedRevision: 0,
            explanation: "Graduated concurrently with DM",
          }),
        runWaiter: () =>
          callerFor(fx.tutor1.session).messaging.send({
            recipientIds: [fx.admin1.user.id],
            disclosureVersion: 1,
            body: "Message during graduation",
            clientKey: randomUUID(),
          }),
      });
      assertNoConcurrencyHazards(
        [departMsg.holder, departMsg.waiter],
        "messaging.send vs departure(GRADUATED)",
      );
      expect(departMsg.observedWaiterBlocked).toBe(true);
      expect(departMsg.holder.status).toBe("fulfilled");
      expect(departMsg.waiter.status).toBe("rejected");
      if (departMsg.waiter.status === "rejected") {
        expect(getTrpcErrorCode(departMsg.waiter.reason)).toBe("FORBIDDEN");
      }

      // (iv) dupStudent sending to admin1 vs personCombine.combine(retireDuplicateLogins: true)
      const combineSel = {
        sources: [
          { kind: "USER" as const, id: msgRetainedId },
          { kind: "USER" as const, id: msgDupId },
        ],
        retainedUserId: msgRetainedId,
        retireDuplicateLogins: true,
      };
      const combinePreview = await callerFor(fx.admin1).personCombine.preview(
        combineSel,
      );
      expect(combinePreview.canRetireLogins).toBe(true);
      const combineMsg = await runWithHeldAdvisoryLock({
        lockKey: "identity:username-namespace",
        runHolder: (obsDb) =>
          callerFor(fx.admin1, obsDb).personCombine.combine({
            ...combineSel,
            fingerprint: combinePreview.fingerprint,
            reason: "Retire duplicate login concurrently with DM",
            acknowledged: true,
            operationId: randomUUID(),
            confirmPassword: TEST_PASSWORD,
          }),
        runWaiter: () =>
          callerFor(msgDupSession).messaging.send({
            recipientIds: [fx.admin1.user.id],
            disclosureVersion: 1,
            body: "Message during retirement",
            clientKey: randomUUID(),
          }),
      });
      assertNoConcurrencyHazards(
        [combineMsg.holder, combineMsg.waiter],
        "messaging.send vs personCombine.combine",
      );
      expect(combineMsg.observedWaiterBlocked).toBe(true);
      expect(combineMsg.holder.status).toBe("fulfilled");
      expect(combineMsg.waiter.status).toBe("rejected");
      if (combineMsg.waiter.status === "rejected") {
        expect(getTrpcErrorCode(combineMsg.waiter.reason)).toBe("FORBIDDEN");
      }
      expect(await db.directMessage.count()).toBe(0);
    }

    // 7b. Governance exclusivity races:
    //     (i) transferHead vs transferHead (COUNT(role='HEAD') === 1)
    //     (ii) setUserRole(TUTOR) vs setUserCanTutor(false) & departure(GRADUATED) (Bug 7)
    //     (iii) admin.deleteUser vs admin.setUserRole (Bug 8: zero P2025 500 leaks)
    {
      await resetTestDatabase(db);
      resetRateLimitsForTest();
      const fx = await seedBaseFixture();

      // (i) Head concurrently transfers leadership to admin1 and admin2
      const transferResults = await runAtBarrier([
        () =>
          callerFor(fx.head).admin.transferHead({
            userId: fx.admin1.user.id,
            confirmPassword: TEST_PASSWORD,
          }),
        () =>
          callerFor(fx.head).admin.transferHead({
            userId: fx.admin2.user.id,
            confirmPassword: TEST_PASSWORD,
          }),
      ]);
      assertNoConcurrencyHazards(
        transferResults,
        "transferHead vs transferHead barrier",
      );
      expect(
        transferResults.filter((r) => r.status === "fulfilled"),
      ).toHaveLength(1);
      expect(
        transferResults.filter((r) => r.status === "rejected"),
      ).toHaveLength(1);
      expect(await db.user.count({ where: { role: "HEAD" } })).toBe(1);

      // (ii-A) setUserRole(TUTOR) vs setUserCanTutor(false) on a dual ADMIN+Tutor (Bug 7)
      await db.user.update({
        where: { id: fx.tutor1.session.user.id },
        data: { role: "ADMIN" },
      });
      const roleVsRevoke = await runWithHeldAdvisoryLock({
        lockKey: "identity:username-namespace",
        runHolder: (obsDb) =>
          callerFor(fx.admin1, obsDb).admin.setUserCanTutor({
            userId: fx.tutor1.session.user.id,
            canTutor: false,
          }),
        runWaiter: () =>
          callerFor(fx.admin2).admin.setUserRole({
            userId: fx.tutor1.session.user.id,
            role: "TUTOR",
            confirmPassword: TEST_PASSWORD,
          }),
      });
      assertNoConcurrencyHazards(
        [roleVsRevoke.holder, roleVsRevoke.waiter],
        "setUserRole(TUTOR) vs setUserCanTutor(false)",
      );
      expect(roleVsRevoke.observedWaiterBlocked).toBe(true);
      expect(roleVsRevoke.holder.status).toBe("fulfilled");
      expect(roleVsRevoke.waiter.status).toBe("rejected");
      if (roleVsRevoke.waiter.status === "rejected") {
        expect(getTrpcErrorCode(roleVsRevoke.waiter.reason)).toBe(
          "BAD_REQUEST",
        );
      }
      expect(
        await db.user.findUniqueOrThrow({
          where: { id: fx.tutor1.session.user.id },
          select: { role: true, tutorAccessRevoked: true },
        }),
      ).toEqual({ role: "ADMIN", tutorAccessRevoked: true });

      // (ii-B) setUserRole(TUTOR) vs departure(GRADUATED) on a dual ADMIN+Tutor (Bug 7)
      await db.user.update({
        where: { id: fx.tutor2.session.user.id },
        data: { role: "ADMIN" },
      });
      const roleVsDepart = await runWithHeldAdvisoryLock({
        lockKey: "identity:username-namespace",
        runHolder: (obsDb) =>
          callerFor(fx.admin1, obsDb).departure.setState({
            userId: fx.tutor2.session.user.id,
            action: "GRADUATED",
            expectedRevision: 0,
            explanation: "Graduated before TUTOR role promotion",
          }),
        runWaiter: () =>
          callerFor(fx.admin2).admin.setUserRole({
            userId: fx.tutor2.session.user.id,
            role: "TUTOR",
            confirmPassword: TEST_PASSWORD,
          }),
      });
      assertNoConcurrencyHazards(
        [roleVsDepart.holder, roleVsDepart.waiter],
        "setUserRole(TUTOR) vs departure(GRADUATED)",
      );
      expect(roleVsDepart.observedWaiterBlocked).toBe(true);
      expect(roleVsDepart.holder.status).toBe("fulfilled");
      expect(roleVsDepart.waiter.status).toBe("rejected");
      if (roleVsDepart.waiter.status === "rejected") {
        expect(getTrpcErrorCode(roleVsDepart.waiter.reason)).toBe(
          "BAD_REQUEST",
        );
      }
      expect(
        (
          await db.user.findUniqueOrThrow({
            where: { id: fx.tutor2.session.user.id },
            select: { role: true },
          })
        ).role,
      ).toBe("ADMIN");

      // (iii) admin.deleteUser vs admin.setUserRole (Bug 8: clean NOT_FOUND, zero P2025 500 leak!)
      const delTargetId = makeCuid("delrole01");
      await db.user.create({
        data: {
          id: delTargetId,
          name: "Deletable Role Target",
          username: "delroletarget",
          email: "delroletarget@example.test",
          role: "STUDENT",
          passwordHash: TEST_PASSWORD_HASH,
          emailVerifiedAt: new Date(),
        },
      });
      const delPreview = await callerFor(fx.admin1).admin.previewDeleteUser({
        userId: delTargetId,
      });
      expect(delPreview.blockers).toEqual([]);

      const deleteVsRole = await runWithHeldAdvisoryLock({
        lockKey: "identity:username-namespace",
        runHolder: (obsDb) =>
          callerFor(fx.admin1, obsDb).admin.deleteUser({
            userId: delTargetId,
            fingerprint: delPreview.fingerprint,
            confirmPassword: TEST_PASSWORD,
            reason: "Delete account concurrently with role change",
          }),
        runWaiter: () =>
          callerFor(fx.admin2).admin.setUserRole({
            userId: delTargetId,
            role: "COORDINATOR",
            confirmPassword: TEST_PASSWORD,
          }),
      });
      assertNoConcurrencyHazards(
        [deleteVsRole.holder, deleteVsRole.waiter],
        "admin.deleteUser vs admin.setUserRole",
      );
      expect(deleteVsRole.observedWaiterBlocked).toBe(true);
      expect(deleteVsRole.holder.status).toBe("fulfilled");
      expect(deleteVsRole.waiter.status).toBe("rejected");
      if (deleteVsRole.waiter.status === "rejected") {
        expect(getTrpcErrorCode(deleteVsRole.waiter.reason)).toBe("NOT_FOUND");
      }
      expect(
        await db.user.findUnique({ where: { id: delTargetId } }),
      ).toBeNull();
    }
  }, 20_000);
});
