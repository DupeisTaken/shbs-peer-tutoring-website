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

import {
  parseProgramDateTime,
  programDateKey,
  programMinuteOfDay,
} from "~/lib/program-time";
import { addPlanningDays } from "~/lib/session-planning";
import { createCaller } from "~/server/api/root";
import { syncSessionFlag } from "~/server/crew/flags";
import { db } from "~/server/db";
import { emailSender } from "~/server/email/sender";
import { LockDagViolationError } from "~/server/lock-dag";
import { walkErrorChain } from "~/server/pg-errors";
import { currentPolicy } from "~/server/policy-acceptance";
import { setFeaturesCacheEnabledForTest } from "~/server/program/features";
import { sweepSessionPlanning } from "~/server/session-planning";
import { isPendingOfferHoldLive } from "~/server/session-planning/refresh-boundary";
import { decideCardAppeal } from "~/server/students/appeals";
import type { TransactionDb } from "~/server/transactions";
import { resetTestDatabase } from "~/test/db-reset";

// ============================================================================
// Synchronization Barriers & Concurrency Hazard Oracles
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
  ms = 15_000,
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

/** Run `tasks` behind a synchronized start barrier with an explicit deadline. */
async function runAtBarrier<
  const T extends readonly (() => Promise<unknown>)[],
>(
  tasks: T,
  label = "concurrency barrier",
  deadlineMs = 15_000,
): Promise<{
  [K in keyof T]: PromiseSettledResult<Awaited<ReturnType<T[K]>>>;
}> {
  const barrier = createStartBarrier(tasks.length);
  const settled = await withDeadline(
    Promise.allSettled(
      tasks.map(async (task) => {
        await barrier.arrive();
        return task();
      }),
    ),
    label,
    deadlineMs,
  );
  return settled as {
    [K in keyof T]: PromiseSettledResult<Awaited<ReturnType<T[K]>>>;
  };
}

/**
 * Inspect the entire error cause chain for real concurrency hazards:
 * - `LockDagViolationError` (Lock-DAG partial-order / family / upgrade violation)
 * - PostgreSQL `40P01` (deadlock_detected)
 * - PostgreSQL `23505` / Prisma `P2002` (unhandled unique violation)
 * - Prisma `P2028` (transaction wait/execution timeout)
 * - Prisma `P2025` (unhandled record-not-found leak)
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
      if (code === "23505" || metaCode === "23505" || code === "P2002") {
        const errCode = code.length > 0 ? code : metaCode;
        hazard = `Unhandled unique violation (${errCode}): ${msg}`;
        return true;
      }
      if (code === "P2028") {
        hazard = `Prisma P2028 transaction timeout: ${msg}`;
        return true;
      }
      if (code === "P2025") {
        hazard = `Prisma P2025 unhandled not-found leak: ${msg}`;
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

function expectRejectedCode(
  res: PromiseSettledResult<unknown>,
  expected: string | readonly string[],
): void {
  expect(res.status).toBe("rejected");
  if (res.status === "rejected") {
    const code = getTrpcErrorCode(res.reason);
    if (Array.isArray(expected)) {
      expect(expected).toContain(code);
    } else {
      expect(code).toBe(expected);
    }
  }
}

// ============================================================================
// Time, Session & Fixture Helpers
// ============================================================================

const CANDIDATE_TIMEZONES = [
  "Asia/Shanghai",
  "UTC",
  "America/New_York",
  "Pacific/Honolulu",
] as const;

/**
 * Pick an IANA program time zone where local time is <= 21:00 so same-day
 * cohorts can always be placed strictly in the future (`startsAt > now`) on
 * today's school calendar date without flaking near midnight.
 */
function pickDaytimeTimeZone(now: Date): string {
  for (const tz of CANDIDATE_TIMEZONES) {
    if (programMinuteOfDay(now, tz) <= 1260) {
      return tz;
    }
  }
  return "UTC";
}

function todayFutureWindow(
  now: Date,
  timeZone: string,
): { dateKey: string; startMin: number; endMin: number } {
  const dateKey = programDateKey(now, timeZone);
  const nowMin = programMinuteOfDay(now, timeZone);
  // Keep at least 30 min ahead of `now` and leave room for a second non-overlapping
  // 45-min block (`startMin + 45..startMin + 90`) strictly before midnight.
  const startMin = Math.min(1305, Math.max(540, nowMin + 30));
  return { dateKey, startMin, endMin: startMin + 45 };
}

function futureWeekdayIso(
  minDaysAhead: number,
  targetDow: number,
  timeZone: string,
  now = new Date(),
): string {
  let cursor = addPlanningDays(programDateKey(now, timeZone), minDaysAhead);
  while ((((new Date(`${cursor}T00:00:00Z`).getUTCDay() + 6) % 7) + 1) !== targetDow) {
    cursor = addPlanningDays(cursor, 1);
  }
  return cursor;
}

function hhmm(minute: number): string {
  return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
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
  timeZone: string;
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
  crew: Session;
  tutor1: { session: Session; tutorId: string };
  tutor2: { session: Session; tutorId: string };
  tutee1: { session: Session; tuteeId: string };
  tutee2: { session: Session; tuteeId: string };
}

async function seedBaseFixture(): Promise<BaseFixture> {
  const now = new Date();
  const timeZone = pickDaytimeTimeZone(now);
  const [, term, , , [subj1, subj2], [slot1, slot2, slot3], [room1, room2]] =
    await Promise.all([
      db.programSettings.create({
        data: { id: "program", timeZone },
      }),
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

  const admin1 = makeSession({
    id: "pg16-slr-admin-1",
    role: "ADMIN",
    name: "Admin One",
    email: "slr-admin1@example.test",
  });
  const admin2 = makeSession({
    id: "pg16-slr-admin-2",
    role: "ADMIN",
    name: "Admin Two",
    email: "slr-admin2@example.test",
  });
  const head = makeSession({
    id: "pg16-slr-head-1",
    role: "HEAD",
    name: "Head One",
    email: "slr-head1@example.test",
  });
  const crew = makeSession({
    id: "pg16-slr-crew-1",
    role: "CREW",
    name: "Crew One",
    email: "slr-crew1@example.test",
  });
  const tutor1Session = makeSession({
    id: "pg16-slr-tutor-user-1",
    role: "TUTOR",
    name: "Alice Tutor",
    email: "slr-tutor1@example.test",
    tutorId: tutorRow1.id,
  });
  const tutor2Session = makeSession({
    id: "pg16-slr-tutor-user-2",
    role: "TUTOR",
    name: "Bob Tutor",
    email: "slr-tutor2@example.test",
    tutorId: tutorRow2.id,
  });
  const tutee1Session = makeSession({
    id: "pg16-slr-tutee-user-1",
    role: "STUDENT",
    name: "Charlie Tutee",
    email: "slr-tutee1@example.test",
  });
  const tutee2Session = makeSession({
    id: "pg16-slr-tutee-user-2",
    role: "STUDENT",
    name: "Dana Tutee",
    email: "slr-tutee2@example.test",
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

  await Promise.all([
    db.tutorProfileOwnership.createMany({
      data: [
        { tutorId: tutorRow1.id, userId: tutor1Session.user.id },
        { tutorId: tutorRow2.id, userId: tutor2Session.user.id },
      ],
    }),
    db.studentProfileOwnership.createMany({
      data: [
        { tuteeId: tuteeRow1.id, userId: tutee1Session.user.id },
        { tuteeId: tuteeRow2.id, userId: tutee2Session.user.id },
      ],
    }),
    db.tutorSubjectWillingness.createMany({
      data: [
        { tutorId: tutorRow1.id, subjectId: subj1.id, willing: true },
        { tutorId: tutorRow1.id, subjectId: subj2.id, willing: true },
        { tutorId: tutorRow2.id, subjectId: subj1.id, willing: true },
        { tutorId: tutorRow2.id, subjectId: subj2.id, willing: true },
      ],
    }),
    db.tutorQualification.createMany({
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
    }),
    db.policyAcceptance.createMany({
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
    }),
  ]);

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

  return {
    timeZone,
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
    crew,
    tutor1: { session: tutor1Session, tutorId: tutorRow1.id },
    tutor2: { session: tutor2Session, tutorId: tutorRow2.id },
    tutee1: { session: tutee1Session, tuteeId: tuteeRow1.id },
    tutee2: { session: tutee2Session, tuteeId: tuteeRow2.id },
  };
}

/** Seed a live published SessionPlan + SessionPlanCohort for 1 or more tutees. */
async function seedScheduledCohort(params: {
  termId: string;
  tutorId: string;
  tuteeIds: readonly string[];
  pairingId: string;
  subject: string;
  dateKey: string;
  startMin: number;
  endMin: number;
  roomId: string | null;
  timeZone: string;
  kind?: "REGULAR" | "EXTRA";
}) {
  const sortedTuteeIds = [...params.tuteeIds].sort();
  const startsAt = parseProgramDateTime(
    `${params.dateKey}T${hhmm(params.startMin)}`,
    params.timeZone,
  );
  const endsAt = parseProgramDateTime(
    `${params.dateKey}T${hhmm(params.endMin)}`,
    params.timeZone,
  );
  const plan = await db.sessionPlan.create({
    data: {
      generationKey: `${params.kind === "EXTRA" ? "extra" : "reg"}-${params.pairingId}-${params.dateKey}-${randomUUID()}`,
      tutorId: params.tutorId,
      termId: params.termId,
      originalDate: params.dateKey,
      timeZone: params.timeZone,
      kind: params.kind ?? "REGULAR",
      sourceFingerprint: `fp-${params.pairingId}`,
      sourceScheduleFingerprint: `sfp-${params.pairingId}`,
      assignments: {
        create: [
          {
            pairingId: params.pairingId,
            subject: params.subject,
            tuteeIds: sortedTuteeIds,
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
  await db.sessionPlanParticipant.createMany({
    data: sortedTuteeIds.map((tuteeId) => ({
      planId: plan.id,
      tuteeId,
      cohortId: cohort.id,
      status: "SCHEDULED",
      version: 1,
    })),
  });
  return { plan, cohort };
}

// ============================================================================
// Suite Setup
// ============================================================================

beforeEach(async () => {
  setFeaturesCacheEnabledForTest(false);
  await resetTestDatabase(db);
  vi.spyOn(emailSender, "send").mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  setFeaturesCacheEnabledForTest(true);
});

afterAll(async () => {
  setFeaturesCacheEnabledForTest(false);
  try {
    await resetTestDatabase(db);
  } finally {
    await db.$disconnect();
  }
});

// ============================================================================
// Real PG16 Session Lifecycle, Attendance & Flag Concurrency Races
// ============================================================================

describe("PG16 Session Lifecycle, Attendance & Flag Races", () => {
  // --------------------------------------------------------------------------
  // 1. Late excuse vs stale submitAttendance(UNEXCUSED_ABSENT)
  // --------------------------------------------------------------------------
  it("1. late excuse vs stale submitAttendance(UNEXCUSED_ABSENT) holds consequences without silently rejecting excuse, auto-carding, or expelling tutee", async () => {
    const fx = await seedBaseFixture();
    const { dateKey, startMin, endMin } = todayFutureWindow(
      new Date(),
      fx.timeZone,
    );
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
    // Give tutee1 1 prior VALID RED card so any spurious AUTO RED card would
    // immediately trigger automatic punishment removal (2 reds -> INACTIVE).
    await db.disciplinaryCard.create({
      data: {
        tuteeId: fx.tutee1.tuteeId,
        color: "RED",
        source: "TUTOR",
        reviewStatus: "VALID",
        reason: "Prior baseline red card",
      },
    });

    // Phase A: Real concurrent PG16 barrier race on cohort A.
    const { cohort: raceCohort } = await seedScheduledCohort({
      termId: fx.term.id,
      tutorId: fx.tutor1.tutorId,
      tuteeIds: [fx.tutee1.tuteeId],
      pairingId: pairing.id,
      subject: fx.subjects[0].name,
      dateKey,
      startMin,
      endMin,
      roomId: fx.rooms[0].id,
      timeZone: fx.timeZone,
    });

    const raceResults = await runAtBarrier(
      [
        () =>
          callerFor(fx.tutee1.session).sessionPlanning.excuseTuteeSession({
            cohortId: raceCohort.id,
            reason: "Sudden fever on session day",
            expectedCohortVersion: 1,
            expectedExcuseVersion: null,
          }),
        () =>
          callerFor(fx.tutor1.session).tutor.submitAttendance({
            cohortId: raceCohort.id,
            expectedCohortVersion: 1,
            pairingId: pairing.id,
            date: new Date(`${dateKey}T00:00:00.000Z`),
            tutorStatus: "PRESENT",
            tutees: [
              { tuteeId: fx.tutee1.tuteeId, status: "UNEXCUSED_ABSENT" },
            ],
            comments: "Tutee absent without notice",
          }),
      ],
      "late excuse vs submitAttendance barrier",
    );
    assertNoConcurrencyHazards(
      raceResults,
      "late excuse vs submitAttendance barrier",
    );

    const [excuseOutcome, submitOutcome] = raceResults;
    expect(submitOutcome.status).toBe("fulfilled");
    if (excuseOutcome.status === "fulfilled") {
      // Excuse won first -> stale_cohort_version hold MUST keep excuse PENDING_TUTOR,
      // withhold AUTO RED card, and keep tutee1 ACTIVE.
      const excuseRow = await db.sessionTuteeExcuse.findUniqueOrThrow({
        where: {
          cohortId_tuteeId: {
            cohortId: raceCohort.id,
            tuteeId: fx.tutee1.tuteeId,
          },
        },
      });
      expect(excuseRow.status).toBe("PENDING_TUTOR");
      expect(excuseRow.isLate).toBe(true);
      const autoCards = await db.disciplinaryCard.count({
        where: { tuteeId: fx.tutee1.tuteeId, source: "AUTO" },
      });
      expect(autoCards).toBe(0);
      const tuteeAfterRace = await db.tutee.findUniqueOrThrow({
        where: { id: fx.tutee1.tuteeId },
        select: { status: true },
      });
      expect(tuteeAfterRace.status).toBe("ACTIVE");
    } else {
      // submitAttendance won first -> excuse rejected cleanly (CONFLICT if recorded,
      // FORBIDDEN if auto red card already expelled tutee1 to INACTIVE).
      expect(["CONFLICT", "FORBIDDEN"]).toContain(
        getTrpcErrorCode(excuseOutcome.reason),
      );
    }

    // Phase B: Deterministic win-order verification on a fresh pairing & tutee2
    // guaranteeing excuse commits first before stale submitAttendance(expectedCohortVersion: 1).
    const pairing2 = await db.pairing.create({
      data: {
        tutorId: fx.tutor2.tutorId,
        termId: fx.term.id,
        timeSlotId: fx.slots[1].id,
        roomId: fx.rooms[1].id,
        subject: fx.subjects[1].name,
        scheduleConfirmed: true,
        dayOfWeek: fx.slots[1].dayOfWeek,
        startMin: fx.slots[1].startMin,
        endMin: fx.slots[1].endMin,
        tutees: { create: [{ tuteeId: fx.tutee2.tuteeId }] },
      },
    });
    await db.disciplinaryCard.create({
      data: {
        tuteeId: fx.tutee2.tuteeId,
        color: "RED",
        source: "TUTOR",
        reviewStatus: "VALID",
        reason: "Prior baseline red card for tutee2",
      },
    });
    const { cohort: detCohort } = await seedScheduledCohort({
      termId: fx.term.id,
      tutorId: fx.tutor2.tutorId,
      tuteeIds: [fx.tutee2.tuteeId],
      pairingId: pairing2.id,
      subject: fx.subjects[1].name,
      dateKey,
      startMin,
      endMin,
      roomId: fx.rooms[1].id,
      timeZone: fx.timeZone,
    });

    const lateExcuse = await callerFor(
      fx.tutee2.session,
    ).sessionPlanning.excuseTuteeSession({
      cohortId: detCohort.id,
      reason: "Urgent clinic visit",
      expectedCohortVersion: 1,
      expectedExcuseVersion: null,
    });
    expect(lateExcuse.status).toBe("PENDING_TUTOR");
    expect(lateExcuse.isLate).toBe(true);

    // Tutor submits with stale expectedCohortVersion: 1 after late excuse bumped version -> 2.
    const submitted = await callerFor(fx.tutor2.session).tutor.submitAttendance(
      {
        cohortId: detCohort.id,
        expectedCohortVersion: 1,
        pairingId: pairing2.id,
        date: new Date(`${dateKey}T00:00:00.000Z`),
        tutorStatus: "PRESENT",
        tutees: [{ tuteeId: fx.tutee2.tuteeId, status: "UNEXCUSED_ABSENT" }],
        comments: "Marked absent from stale form",
      },
    );
    expect(submitted.shCount).toBe(0);

    // Late excuse MUST NOT be silently rejected, NO AUTO VALID RED card issued, NO expulsion!
    const heldExcuse = await db.sessionTuteeExcuse.findUniqueOrThrow({
      where: { id: lateExcuse.id },
    });
    expect(heldExcuse.status).toBe("PENDING_TUTOR");
    expect(
      await db.disciplinaryCard.count({
        where: { tuteeId: fx.tutee2.tuteeId, source: "AUTO" },
      }),
    ).toBe(0);
    expect(
      (
        await db.tutee.findUniqueOrThrow({
          where: { id: fx.tutee2.tuteeId },
          select: { status: true },
        })
      ).status,
    ).toBe("ACTIVE");
    expect(
      await db.tuteeRemovalRequest.count({
        where: { tuteeId: fx.tutee2.tuteeId },
      }),
    ).toBe(0);

    const holdFlag = await db.sessionFlag.findUniqueOrThrow({
      where: { sessionId: submitted.id },
    });
    expect(holdFlag.state).toBe("PENDING");
    expect(holdFlag.expected).toBe(-1);
    expect(holdFlag.observed).toBe(-3);

    // Once admin explicitly reviews and dismisses the flag, deferred excuse & auto card reconcile.
    await callerFor(fx.admin1).admin.decideSessionFlag({
      flagId: holdFlag.id,
      action: "DISMISS",
      note: "Verified unexcused absence after review",
    });
    expect(
      (
        await db.sessionTuteeExcuse.findUniqueOrThrow({
          where: { id: lateExcuse.id },
        })
      ).status,
    ).toBe("REJECTED");
    expect(
      await db.disciplinaryCard.count({
        where: {
          tuteeId: fx.tutee2.tuteeId,
          source: "AUTO",
          reviewStatus: "VALID",
        },
      }),
    ).toBe(1);
    expect(
      (
        await db.tutee.findUniqueOrThrow({
          where: { id: fx.tutee2.tuteeId },
          select: { status: true },
        })
      ).status,
    ).toBe("INACTIVE");
  }, 20_000);

  // --------------------------------------------------------------------------
  // 2. Split scope:"ONE" reschedule accept vs stale submitAttendance(UNEXCUSED_ABSENT)
  // --------------------------------------------------------------------------
  it("2. split scope:'ONE' reschedule accept vs stale submitAttendance on 2-tutee cohort never auto-cards or expels moved tutee", async () => {
    const fx = await seedBaseFixture();
    const { dateKey, startMin, endMin } = todayFutureWindow(
      new Date(),
      fx.timeZone,
    );
    const rescheduleDate = futureWeekdayIso(10, 2, fx.timeZone);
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
        tutees: {
          create: [
            { tuteeId: fx.tutee1.tuteeId },
            { tuteeId: fx.tutee2.tuteeId },
          ],
        },
      },
    });
    // Prior VALID RED card on tutee2 so any erroneous auto RED card expels them.
    await db.disciplinaryCard.create({
      data: {
        tuteeId: fx.tutee2.tuteeId,
        color: "RED",
        source: "TUTOR",
        reviewStatus: "VALID",
        reason: "Prior baseline red card",
      },
    });

    // Phase A: Live concurrent PG16 barrier between tutee2 accepting split reschedule
    // and tutor1 submitting attendance with stale expectedCohortVersion: 1.
    const { cohort: raceCohort } = await seedScheduledCohort({
      termId: fx.term.id,
      tutorId: fx.tutor1.tutorId,
      tuteeIds: [fx.tutee1.tuteeId, fx.tutee2.tuteeId],
      pairingId: pairing.id,
      subject: fx.subjects[0].name,
      dateKey,
      startMin,
      endMin,
      roomId: fx.rooms[0].id,
      timeZone: fx.timeZone,
    });
    const proposed = await callerFor(fx.tutor1.session).sessionPlanning.propose(
      {
        cohortId: raceCohort.id,
        expectedVersion: 1,
        clientKey: randomUUID(),
        scope: "ONE",
        tuteeId: fx.tutee2.tuteeId,
        kind: "RESCHEDULE",
        date: rescheduleDate,
        startMin: 900,
        roomId: fx.rooms[1].id,
        online: false,
      },
    );
    const req = await db.sessionPlanningRequest.findUniqueOrThrow({
      where: { id: proposed.id },
    });

    const raceResults = await runAtBarrier(
      [
        () =>
          callerFor(fx.tutee2.session).sessionPlanning.respond({
            requestId: req.id,
            offerId: req.currentOfferId!,
            expectedVersion: req.version,
            clientKey: randomUUID(),
            decision: "ACCEPT",
          }),
        () =>
          callerFor(fx.tutor1.session).tutor.submitAttendance({
            cohortId: raceCohort.id,
            expectedCohortVersion: 1,
            pairingId: pairing.id,
            date: new Date(`${dateKey}T00:00:00.000Z`),
            tutorStatus: "PRESENT",
            tutees: [
              { tuteeId: fx.tutee1.tuteeId, status: "PRESENT" },
              { tuteeId: fx.tutee2.tuteeId, status: "UNEXCUSED_ABSENT" },
            ],
            startMin,
            endMin,
            actualRoomId: fx.rooms[0].id,
            online: false,
            comments: "Held with tutee1; tutee2 absent",
            ratingPreparedness: 5,
            ratingParticipation: 5,
            ratingUnderstanding: 5,
            ratingBehavior: 5,
            ratingProgress: 5,
          }),
      ],
      "split scope:ONE accept vs submitAttendance barrier",
    );
    assertNoConcurrencyHazards(
      raceResults,
      "split scope:ONE accept vs submitAttendance barrier",
    );

    const finalReq = await db.sessionPlanningRequest.findUniqueOrThrow({
      where: { id: req.id },
    });
    if (finalReq.status === "ACCEPTED") {
      // Split reschedule won -> tutee2 moved off raceCohort; stale submitAttendance
      // MUST hold consequences (zero AUTO RED card, tutee2 remains ACTIVE).
      expect(
        await db.disciplinaryCard.count({
          where: { tuteeId: fx.tutee2.tuteeId, source: "AUTO" },
        }),
      ).toBe(0);
      expect(
        (
          await db.tutee.findUniqueOrThrow({
            where: { id: fx.tutee2.tuteeId },
            select: { status: true },
          })
        ).status,
      ).toBe("ACTIVE");
    } else {
      // submitAttendance won first -> markSessionCohortRecorded closes open request STALE.
      expect(finalReq.status).toBe("STALE");
    }

    // Phase B: Deterministic win-order check on a fresh pairing2 & non-overlapping
    // slot (tutee2 split accept commits BEFORE stale submitAttendance).
    await db.tutee.update({
      where: { id: fx.tutee2.tuteeId },
      data: { status: "ACTIVE" },
    });
    await db.disciplinaryCard.deleteMany({
      where: { tuteeId: fx.tutee2.tuteeId, source: "AUTO" },
    });
    await db.tuteeRemovalRequest.deleteMany({
      where: { tuteeId: fx.tutee2.tuteeId },
    });

    const pairing2 = await db.pairing.create({
      data: {
        tutorId: fx.tutor2.tutorId,
        termId: fx.term.id,
        timeSlotId: fx.slots[1].id,
        roomId: fx.rooms[1].id,
        subject: fx.subjects[1].name,
        scheduleConfirmed: true,
        dayOfWeek: fx.slots[1].dayOfWeek,
        startMin: fx.slots[1].startMin,
        endMin: fx.slots[1].endMin,
        tutees: {
          create: [
            { tuteeId: fx.tutee1.tuteeId },
            { tuteeId: fx.tutee2.tuteeId },
          ],
        },
      },
    });
    const detStartMin = startMin + 45;
    const detEndMin = detStartMin + 45;
    const rescheduleDate2 = futureWeekdayIso(17, 3, fx.timeZone);
    const { cohort: detCohort } = await seedScheduledCohort({
      termId: fx.term.id,
      tutorId: fx.tutor2.tutorId,
      tuteeIds: [fx.tutee1.tuteeId, fx.tutee2.tuteeId],
      pairingId: pairing2.id,
      subject: fx.subjects[1].name,
      dateKey,
      startMin: detStartMin,
      endMin: detEndMin,
      roomId: fx.rooms[1].id,
      timeZone: fx.timeZone,
    });

    const detProp = await callerFor(fx.tutor2.session).sessionPlanning.propose({
      cohortId: detCohort.id,
      expectedVersion: 1,
      clientKey: randomUUID(),
      scope: "ONE",
      tuteeId: fx.tutee2.tuteeId,
      kind: "RESCHEDULE",
      date: rescheduleDate2,
      startMin: 900,
      roomId: fx.rooms[1].id,
      online: false,
    });
    const detReq = await db.sessionPlanningRequest.findUniqueOrThrow({
      where: { id: detProp.id },
    });
    await callerFor(fx.tutee2.session).sessionPlanning.respond({
      requestId: detReq.id,
      offerId: detReq.currentOfferId!,
      expectedVersion: detReq.version,
      clientKey: randomUUID(),
      decision: "ACCEPT",
    });

    // Tutor submits stale attendance including the already-moved tutee2 as UNEXCUSED_ABSENT.
    const detSubmitted = await callerFor(
      fx.tutor2.session,
    ).tutor.submitAttendance({
      cohortId: detCohort.id,
      expectedCohortVersion: 1,
      pairingId: pairing2.id,
      date: new Date(`${dateKey}T00:00:00.000Z`),
      tutorStatus: "PRESENT",
      tutees: [
        { tuteeId: fx.tutee1.tuteeId, status: "PRESENT" },
        { tuteeId: fx.tutee2.tuteeId, status: "UNEXCUSED_ABSENT" },
      ],
      startMin: detStartMin,
      endMin: detEndMin,
      actualRoomId: fx.rooms[1].id,
      online: false,
      comments: "Stale 2-tutee form after tutee2 split-rescheduled",
      ratingPreparedness: 5,
      ratingParticipation: 5,
      ratingUnderstanding: 5,
      ratingBehavior: 5,
      ratingProgress: 5,
    });
    expect(detSubmitted.shCount).toBe(0);

    // Moved tutee2 MUST NOT be auto-carded or expelled!
    expect(
      await db.disciplinaryCard.count({
        where: { tuteeId: fx.tutee2.tuteeId, source: "AUTO" },
      }),
    ).toBe(0);
    expect(
      (
        await db.tutee.findUniqueOrThrow({
          where: { id: fx.tutee2.tuteeId },
          select: { status: true },
        })
      ).status,
    ).toBe("ACTIVE");
    expect(
      await db.tuteeRemovalRequest.count({
        where: { tuteeId: fx.tutee2.tuteeId },
      }),
    ).toBe(0);
    const detFlag = await db.sessionFlag.findUniqueOrThrow({
      where: { sessionId: detSubmitted.id },
    });
    expect(detFlag.state).toBe("PENDING");
    expect(detFlag.expected).toBe(-1);
    expect(detFlag.observed).toBe(-3);
  }, 20_000);

  // --------------------------------------------------------------------------
  // 3. decideSessionFlag(PENALIZE & DISMISS) vs corrections.correctAttendance
  // --------------------------------------------------------------------------
  it("3. decideSessionFlag(PENALIZE & competing DISMISS) vs stale corrections.correctAttendance never silently wipes PENALIZED flag or ServiceHourAdjustment", async () => {
    const fx = await seedBaseFixture();
    const pastDateKey = addPlanningDays(
      programDateKey(new Date(), fx.timeZone),
      -1,
    );
    const pastDate = new Date(`${pastDateKey}T00:00:00.000Z`);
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

    const seedFlaggedSession = async (
      dateKey: string,
      startMin: number,
      endMin: number,
    ) => {
      const date = new Date(`${dateKey}T00:00:00.000Z`);
      const created = await callerFor(fx.tutor1.session).tutor.submitAttendance(
        {
          pairingId: pairing.id,
          date,
          tutorStatus: "PRESENT",
          tutees: [{ tuteeId: fx.tutee1.tuteeId, status: "PRESENT" }],
          startMin,
          endMin,
          actualRoomId: fx.rooms[0].id,
          online: false,
          comments: "In-person tutoring",
          ratingPreparedness: 5,
          ratingParticipation: 5,
          ratingUnderstanding: 5,
          ratingBehavior: 5,
          ratingProgress: 5,
        },
      );
      await db.patrol.create({
        data: {
          crewUserId: fx.crew.user.id,
          termId: fx.term.id,
          hours: 0,
          observations: {
            create: [
              {
                roomId: fx.rooms[0].id,
                headcount: "ZERO",
                observedAt: parseProgramDateTime(
                  `${dateKey}T${hhmm(startMin + 15)}`,
                  fx.timeZone,
                ),
              },
            ],
          },
        },
      });
      await syncSessionFlag(db, created.id);
      const session = await db.session.findUniqueOrThrow({
        where: { id: created.id },
      });
      const flag = await db.sessionFlag.findUniqueOrThrow({
        where: { sessionId: created.id },
      });
      return { session, flag, date };
    };

    // Phase A: Live 3-way PG16 barrier: PENALIZE vs DISMISS vs correctAttendance (same expectedUpdatedAt).
    const first = await seedFlaggedSession(pastDateKey, 900, 945);
    const raceResults = await runAtBarrier(
      [
        () =>
          callerFor(fx.admin1).admin.decideSessionFlag({
            flagId: first.flag.id,
            action: "PENALIZE",
            penaltyHours: 0.5,
            note: "Confirmed empty room during patrol",
          }),
        () =>
          callerFor(fx.admin2).admin.decideSessionFlag({
            flagId: first.flag.id,
            action: "DISMISS",
            note: "False alarm",
          }),
        () =>
          callerFor(fx.head).corrections.correctAttendance({
            id: first.session.id,
            expectedUpdatedAt: first.session.updatedAt,
            reason: "Session actually ran online",
            date: first.date,
            startMin: 900,
            endMin: 945,
            tutorStatus: "PRESENT",
            tutorAbsentReason: null,
            comments: "Moved online",
            online: true,
            actualRoomId: null,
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
      ],
      "decideSessionFlag(PENALIZE & DISMISS) vs correctAttendance barrier",
    );
    assertNoConcurrencyHazards(
      raceResults,
      "decideSessionFlag vs correctAttendance barrier",
    );

    const [penalizeRes, dismissRes, correctRes] = raceResults;
    const winners = raceResults.filter((r) => r.status === "fulfilled");
    // Strictly 1 of the 3 contenders can win because PENALIZE/DISMISS touch Session.updatedAt
    // and correctAttendance clears the crew flag when moving online.
    expect(winners).toHaveLength(1);

    const flagAfter = await db.sessionFlag.findUnique({
      where: { id: first.flag.id },
    });
    const adjAfter = await db.serviceHourAdjustment.findUnique({
      where: { id: `flag:${first.flag.id}` },
    });
    if (penalizeRes.status === "fulfilled") {
      expect(flagAfter?.state).toBe("PENALIZED");
      expect(adjAfter?.amount).toBe(0.5);
      expectRejectedCode(dismissRes, "BAD_REQUEST");
      expectRejectedCode(correctRes, "CONFLICT");
    } else if (dismissRes.status === "fulfilled") {
      expect(flagAfter?.state).toBe("DISMISSED");
      expect(adjAfter).toBeNull();
      expectRejectedCode(penalizeRes, "BAD_REQUEST");
      expectRejectedCode(correctRes, "CONFLICT");
    } else {
      expect(correctRes.status).toBe("fulfilled");
      expect(flagAfter).toBeNull();
      expect(adjAfter).toBeNull();
      expectRejectedCode(penalizeRes, "BAD_REQUEST");
      expectRejectedCode(dismissRes, "BAD_REQUEST");
    }

    // Phase B: Deterministic PENALIZE-first check verifying stale correctAttendance
    // rejects with CONFLICT and leaves PENALIZED flag + ServiceHourAdjustment intact.
    const second = await seedFlaggedSession(pastDateKey, 1020, 1065);
    await callerFor(fx.admin1).admin.decideSessionFlag({
      flagId: second.flag.id,
      action: "PENALIZE",
      penaltyHours: 0.5,
      note: "Penalty before stale correction",
    });

    await expect(
      callerFor(fx.head).corrections.correctAttendance({
        id: second.session.id,
        expectedUpdatedAt: second.session.updatedAt,
        reason: "Stale edit attempting to overwrite penalized flag",
        date: second.date,
        startMin: 1020,
        endMin: 1065,
        tutorStatus: "PRESENT",
        tutorAbsentReason: null,
        comments: "Should conflict",
        online: true,
        actualRoomId: null,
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
    ).rejects.toMatchObject({ code: "CONFLICT" });

    expect(
      (
        await db.sessionFlag.findUniqueOrThrow({
          where: { id: second.flag.id },
        })
      ).state,
    ).toBe("PENALIZED");
    expect(
      (
        await db.serviceHourAdjustment.findUniqueOrThrow({
          where: { id: `flag:${second.flag.id}` },
        })
      ).amount,
    ).toBe(0.5);

    // Nonexistent session in correctAttendance returns clean NOT_FOUND (never Prisma P2025).
    await expect(
      callerFor(fx.head).corrections.correctAttendance({
        id: "nonexistent-session-id",
        expectedUpdatedAt: pastDate,
        reason: "Missing session check",
        date: pastDate,
        startMin: 900,
        endMin: 945,
        tutorStatus: "PRESENT",
        tutorAbsentReason: null,
        comments: null,
        online: true,
        actualRoomId: null,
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
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  }, 20_000);

  // --------------------------------------------------------------------------
  // 4. Multi-participant scope:"ALL" negotiation storm
  // --------------------------------------------------------------------------
  it("4. multi-participant scope:'ALL' negotiation storm maintains monotonic version, zero 23505, and zero leaked active room holds", async () => {
    const fx = await seedBaseFixture();
    const cohortDate = futureWeekdayIso(14, 1, fx.timeZone);
    const offer1Date = futureWeekdayIso(15, 2, fx.timeZone);
    const offer2Date = futureWeekdayIso(16, 3, fx.timeZone);
    const offer3Date = futureWeekdayIso(17, 4, fx.timeZone);

    const pairing1 = await db.pairing.create({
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
        tutees: {
          create: [
            { tuteeId: fx.tutee1.tuteeId },
            { tuteeId: fx.tutee2.tuteeId },
          ],
        },
      },
    });
    // Independent third tutee + tutor2 pairing to verify room hold release cleanly.
    const tutee3 = await db.tutee.create({
      data: {
        englishName: "Evan Tutee",
        status: "ACTIVE",
        intakeTermId: fx.term.id,
        firstChoiceId: fx.subjects[1].id,
        email: "slr-tutee3@example.test",
        gradeLevel: "11",
      },
      select: { id: true },
    });
    const pairing2 = await db.pairing.create({
      data: {
        tutorId: fx.tutor2.tutorId,
        termId: fx.term.id,
        timeSlotId: fx.slots[1].id,
        roomId: fx.rooms[0].id,
        subject: fx.subjects[1].name,
        scheduleConfirmed: true,
        dayOfWeek: fx.slots[1].dayOfWeek,
        startMin: fx.slots[1].startMin,
        endMin: fx.slots[1].endMin,
        tutees: { create: [{ tuteeId: tutee3.id }] },
      },
    });

    const { cohort } = await seedScheduledCohort({
      termId: fx.term.id,
      tutorId: fx.tutor1.tutorId,
      tuteeIds: [fx.tutee1.tuteeId, fx.tutee2.tuteeId],
      pairingId: pairing1.id,
      subject: fx.subjects[0].name,
      dateKey: cohortDate,
      startMin: 900,
      endMin: 945,
      roomId: fx.rooms[0].id,
      timeZone: fx.timeZone,
    });

    // Step 1: Tutor proposes scope: "ALL" offer #1 (Tue).
    const prop = await callerFor(fx.tutor1.session).sessionPlanning.propose({
      cohortId: cohort.id,
      expectedVersion: 1,
      clientKey: randomUUID(),
      scope: "ALL",
      kind: "RESCHEDULE",
      date: offer1Date,
      startMin: 900,
      roomId: fx.rooms[1].id,
      online: false,
    });
    const afterProp = await db.sessionPlanningRequest.findUniqueOrThrow({
      where: { id: prop.id },
    });

    // Step 2: tutee1 rejects with alternative offer #2 (Wed, Room 102),
    // making tutee1 split-eligible while tutor1 and tutee2 both have PENDING responses.
    await callerFor(fx.tutee1.session).sessionPlanning.respond({
      requestId: afterProp.id,
      offerId: afterProp.currentOfferId!,
      expectedVersion: afterProp.version,
      clientKey: randomUUID(),
      decision: "REJECT",
      alternative: {
        date: offer2Date,
        startMin: 900,
        roomId: fx.rooms[1].id,
        online: false,
      },
    });
    const beforeStorm = await db.sessionPlanningRequest.findUniqueOrThrow({
      where: { id: prop.id },
    });

    // Step 3: Storm all 4 contenders at the exact same barrier!
    const stormResults = await runAtBarrier(
      [
        () =>
          callerFor(fx.tutor1.session).sessionPlanning.respond({
            requestId: beforeStorm.id,
            offerId: beforeStorm.currentOfferId!,
            expectedVersion: beforeStorm.version,
            clientKey: randomUUID(),
            decision: "ACCEPT",
          }),
        () =>
          callerFor(fx.tutee2.session).sessionPlanning.respond({
            requestId: beforeStorm.id,
            offerId: beforeStorm.currentOfferId!,
            expectedVersion: beforeStorm.version,
            clientKey: randomUUID(),
            decision: "REJECT",
            alternative: {
              date: offer3Date,
              startMin: 900,
              roomId: fx.rooms[1].id,
              online: false,
            },
          }),
        () =>
          callerFor(fx.tutee1.session).sessionPlanning.requestSplit({
            requestId: beforeStorm.id,
            expectedVersion: beforeStorm.version,
            clientKey: randomUUID(),
          }),
        () => sweepSessionPlanning(db, new Date()),
      ],
      "scope:ALL negotiation storm",
    );
    assertNoConcurrencyHazards(stormResults, "scope:ALL negotiation storm");

    const afterStorm = await db.sessionPlanningRequest.findUniqueOrThrow({
      where: { id: beforeStorm.id },
      include: { offers: { orderBy: { sequence: "asc" } } },
    });
    // Monotonic version advancement and contiguous unique offer sequences (zero 23505).
    expect(afterStorm.version).toBeGreaterThan(beforeStorm.version);
    expect(afterStorm.offers.map((o) => o.sequence)).toEqual(
      afterStorm.offers.map((_, i) => i + 1),
    );
    expect(
      afterStorm.offers.some((o) => o.id === afterStorm.currentOfferId),
    ).toBe(true);

    // If still PENDING (ACCEPT or REJECT+counter won), close via requestSplit to
    // verify zero leaked active room holds once leaving PENDING.
    if (afterStorm.status === "PENDING") {
      await callerFor(fx.tutee1.session).sessionPlanning.requestSplit({
        requestId: afterStorm.id,
        expectedVersion: afterStorm.version,
        clientKey: randomUUID(),
      });
    }

    const settledReq = await db.sessionPlanningRequest.findUniqueOrThrow({
      where: { id: beforeStorm.id },
      include: { offers: true },
    });
    expect(settledReq.status).toBe("SPLIT_REQUESTED");

    // Zero active PENDING requests on the plan => zero leaked active room holds.
    const livePendingRequests = await db.sessionPlanningRequest.findMany({
      where: { planId: cohort.planId, status: "PENDING" },
      include: { offers: true },
    });
    const activeOfferHolds = livePendingRequests.filter((r) =>
      isPendingOfferHoldLive({
        requestKind: r.kind,
        offer: r.offers.find((o) => o.id === r.currentOfferId),
        source: {
          startsAt: cohort.startsAt,
          endsAt: cohort.endsAt,
          refreshSuppressed: cohort.refreshSuppressed,
          plan: { termId: fx.term.id },
        },
        termId: fx.term.id,
        schedules: new Map(),
        now: new Date(),
      }),
    );
    expect(activeOfferHolds).toHaveLength(0);

    // Verify Room 102 is genuinely unheld for tutor2 on offer2Date at 15:00.
    const preview = await callerFor(
      fx.tutor2.session,
    ).sessionPlanning.previewLocation({
      mode: "propose",
      pairingId: pairing2.id,
      scope: "ALL",
      kind: "EXTRA",
      date: offer2Date,
      startMin: 900,
      roomId: fx.rooms[1].id,
      online: false,
    });
    expect(preview.roomId).toBe(fx.rooms[1].id);
    expect(preview.roomUnavailable).toBe(false);
  }, 20_000);

  // --------------------------------------------------------------------------
  // 5. 3rd-excused-absence threshold boundary storm
  // --------------------------------------------------------------------------
  it("5. 3rd-excused-absence boundary storm awards strictly 1 auto red card and 1 punishment removal request", async () => {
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
    // 1 prior VALID RED card so reaching the 3rd excused absence (2nd VALID RED)
    // crosses both the auto red-card threshold and the 2-red removal threshold.
    await db.disciplinaryCard.create({
      data: {
        tuteeId: fx.tutee1.tuteeId,
        color: "RED",
        source: "TUTOR",
        reviewStatus: "VALID",
        reason: "Existing red card",
      },
    });

    const d1 = futureWeekdayIso(10, 1, fx.timeZone);
    const d2 = futureWeekdayIso(17, 1, fx.timeZone);
    const d3 = futureWeekdayIso(24, 1, fx.timeZone);
    const d4 = futureWeekdayIso(31, 1, fx.timeZone);
    const [c1, c2, c3, c4] = await Promise.all(
      [d1, d2, d3, d4].map((dateKey) =>
        seedScheduledCohort({
          termId: fx.term.id,
          tutorId: fx.tutor1.tutorId,
          tuteeIds: [fx.tutee1.tuteeId],
          pairingId: pairing.id,
          subject: fx.subjects[0].name,
          dateKey,
          startMin: 900,
          endMin: 945,
          roomId: fx.rooms[0].id,
          timeZone: fx.timeZone,
        }),
      ),
    );

    // First 2 advance excuses bring tutee1 to 2/3 excused absences (still ACTIVE).
    const e1 = await callerFor(
      fx.tutee1.session,
    ).sessionPlanning.excuseTuteeSession({
      cohortId: c1!.cohort.id,
      reason: "Prior excused absence 1",
      expectedCohortVersion: 1,
      expectedExcuseVersion: null,
    });
    const e2 = await callerFor(
      fx.tutee1.session,
    ).sessionPlanning.excuseTuteeSession({
      cohortId: c2!.cohort.id,
      reason: "Prior excused absence 2",
      expectedCohortVersion: 1,
      expectedExcuseVersion: null,
    });
    expect(e1.redCardAwarded).toBe(false);
    expect(e2.redCardAwarded).toBe(false);

    // Now race 2 simultaneous excuses on c3 and c4 at the exact 3rd-excuse boundary!
    const results = await runAtBarrier(
      [
        () =>
          callerFor(fx.tutee1.session).sessionPlanning.excuseTuteeSession({
            cohortId: c3!.cohort.id,
            reason: "Concurrent 3rd excuse candidate A",
            expectedCohortVersion: 1,
            expectedExcuseVersion: null,
          }),
        () =>
          callerFor(fx.tutee1.session).sessionPlanning.excuseTuteeSession({
            cohortId: c4!.cohort.id,
            reason: "Concurrent 3rd excuse candidate B",
            expectedCohortVersion: 1,
            expectedExcuseVersion: null,
          }),
      ],
      "3rd-excused-absence boundary storm",
    );
    assertNoConcurrencyHazards(results, "3rd-excused-absence boundary storm");

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(fulfilled[0]!.value.redCardAwarded).toBe(true);
    expect(fulfilled[0]!.value.removedByDiscipline).toBe(true);
    expectRejectedCode(rejected[0]!, ["FORBIDDEN", "CONFLICT", "NOT_FOUND"]);

    const autoCards = await db.disciplinaryCard.findMany({
      where: {
        tuteeId: fx.tutee1.tuteeId,
        source: "AUTO",
        color: "RED",
        reviewStatus: "VALID",
      },
    });
    expect(autoCards).toHaveLength(1);

    const removals = await db.tuteeRemovalRequest.findMany({
      where: { tuteeId: fx.tutee1.tuteeId, kind: "PUNISHMENT" },
    });
    expect(removals).toHaveLength(1);
    expect(removals[0]!.state).toBe("APPROVED");

    const finalTutee = await db.tutee.findUniqueOrThrow({
      where: { id: fx.tutee1.tuteeId },
      select: { status: true },
    });
    expect(finalTutee.status).toBe("INACTIVE");
  }, 20_000);

  // --------------------------------------------------------------------------
  // 6. Pairing-backed EXTRA double-booking & cancellation accept vs submitAttendance
  // --------------------------------------------------------------------------
  it("6. pairing-backed EXTRA double-booking deduplicates/fences cleanly AND cancellation accept vs submitAttendance is strictly XOR CANCELLED vs RECORDED", async () => {
    const fx = await seedBaseFixture();
    const extraDate = futureWeekdayIso(12, 3, fx.timeZone);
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

    // Part A: Duplicate clientKey retry + competing clientKey on the exact same EXTRA window.
    const sharedClientKey = randomUUID();
    const competingClientKey = randomUUID();
    const extraPayload = {
      pairingId: pairing.id,
      scope: "ALL" as const,
      kind: "EXTRA" as const,
      date: extraDate,
      startMin: 900,
      roomId: fx.rooms[1].id,
      online: false,
    };

    const extraResults = await runAtBarrier(
      [
        () =>
          callerFor(fx.tutor1.session).sessionPlanning.propose({
            ...extraPayload,
            clientKey: sharedClientKey,
          }),
        () =>
          callerFor(fx.tutor1.session).sessionPlanning.propose({
            ...extraPayload,
            clientKey: sharedClientKey,
          }),
        () =>
          callerFor(fx.tutor1.session).sessionPlanning.propose({
            ...extraPayload,
            clientKey: competingClientKey,
          }),
      ],
      "pairing-backed EXTRA double-booking race",
    );
    assertNoConcurrencyHazards(
      extraResults,
      "pairing-backed EXTRA double-booking race",
    );

    const extraSucceeded = extraResults.filter(
      (r): r is PromiseFulfilledResult<{ id: string }> =>
        r.status === "fulfilled",
    );
    const extraRejected = extraResults.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    expect(extraSucceeded.length).toBeGreaterThanOrEqual(1);
    // All fulfilled workers must reference the exact same single EXTRA request ID.
    expect(new Set(extraSucceeded.map((r) => r.value.id)).size).toBe(1);
    for (const rej of extraRejected) {
      expect(getTrpcErrorCode(rej.reason)).toBe("CONFLICT");
    }

    const pendingExtras = await db.sessionPlanningRequest.findMany({
      where: { kind: "EXTRA", status: "PENDING" },
    });
    expect(pendingExtras).toHaveLength(1);

    // Part B: Cancellation acceptance vs tutor.submitAttendance on a scheduled EXTRA cohort.
    const { dateKey, startMin, endMin } = todayFutureWindow(
      new Date(),
      fx.timeZone,
    );
    const { cohort: extraCohort } = await seedScheduledCohort({
      termId: fx.term.id,
      tutorId: fx.tutor1.tutorId,
      tuteeIds: [fx.tutee1.tuteeId],
      pairingId: pairing.id,
      subject: fx.subjects[0].name,
      dateKey,
      startMin,
      endMin,
      roomId: fx.rooms[0].id,
      timeZone: fx.timeZone,
      kind: "EXTRA",
    });

    const cancelProposal = await callerFor(
      fx.tutor1.session,
    ).sessionPlanning.proposeCancellation({
      cohortId: extraCohort.id,
      expectedVersion: 1,
      clientKey: randomUUID(),
      scope: "ALL",
    });
    const cancelReq = await db.sessionPlanningRequest.findUniqueOrThrow({
      where: { id: cancelProposal.id },
    });

    const xorResults = await runAtBarrier(
      [
        () =>
          callerFor(fx.tutee1.session).sessionPlanning.respond({
            requestId: cancelReq.id,
            offerId: cancelReq.currentOfferId!,
            expectedVersion: cancelReq.version,
            clientKey: randomUUID(),
            decision: "ACCEPT",
          }),
        () =>
          callerFor(fx.tutor1.session).tutor.submitAttendance({
            cohortId: extraCohort.id,
            expectedCohortVersion: 1,
            pairingId: pairing.id,
            date: new Date(`${dateKey}T00:00:00.000Z`),
            tutorStatus: "PRESENT",
            tutees: [{ tuteeId: fx.tutee1.tuteeId, status: "PRESENT" }],
            startMin,
            endMin,
            actualRoomId: fx.rooms[0].id,
            online: false,
            comments: "Ran extra session",
            ratingPreparedness: 5,
            ratingParticipation: 5,
            ratingUnderstanding: 5,
            ratingBehavior: 5,
            ratingProgress: 5,
          }),
      ],
      "cancellation accept vs submitAttendance XOR race",
    );
    assertNoConcurrencyHazards(
      xorResults,
      "cancellation accept vs submitAttendance XOR race",
    );

    const finalCohort = await db.sessionPlanCohort.findUniqueOrThrow({
      where: { id: extraCohort.id },
    });
    const recordedSessions = await db.session.findMany({
      where: { planningCohortId: extraCohort.id },
    });

    // Strictly XOR: CANCELLED with 0 sessions OR RECORDED with 1 session — never attendance on cancelled cohort!
    expect(["CANCELLED", "RECORDED"]).toContain(finalCohort.status);
    if (finalCohort.status === "CANCELLED") {
      expect(recordedSessions).toHaveLength(0);
      expectRejectedCode(xorResults[1], "CONFLICT");
    } else {
      expect(recordedSessions).toHaveLength(1);
    }
  }, 20_000);

  // --------------------------------------------------------------------------
  // 7. Excuse cancel vs competing student.decideAppeal & meeting excuse vs admin attendance
  // --------------------------------------------------------------------------
  it("7. tutee excuse cancel vs competing student.decideAppeal AND tutor meeting self-excuse vs admin.recordMeetingAttendance preserve consistency and clean error codes", async () => {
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

    // Part A: Seed 3 future advance excuses -> auto RED card (only 1 red, so tutee1 stays ACTIVE).
    const [c1, c2, c3] = await Promise.all(
      [10, 17, 24].map((days) =>
        seedScheduledCohort({
          termId: fx.term.id,
          tutorId: fx.tutor1.tutorId,
          tuteeIds: [fx.tutee1.tuteeId],
          pairingId: pairing.id,
          subject: fx.subjects[0].name,
          dateKey: futureWeekdayIso(days, 1, fx.timeZone),
          startMin: 900,
          endMin: 945,
          roomId: fx.rooms[0].id,
          timeZone: fx.timeZone,
        }),
      ),
    );
    await callerFor(fx.tutee1.session).sessionPlanning.excuseTuteeSession({
      cohortId: c1!.cohort.id,
      reason: "Excuse 1",
      expectedCohortVersion: 1,
      expectedExcuseVersion: null,
    });
    await callerFor(fx.tutee1.session).sessionPlanning.excuseTuteeSession({
      cohortId: c2!.cohort.id,
      reason: "Excuse 2",
      expectedCohortVersion: 1,
      expectedExcuseVersion: null,
    });
    const thirdExcuse = await callerFor(
      fx.tutee1.session,
    ).sessionPlanning.excuseTuteeSession({
      cohortId: c3!.cohort.id,
      reason: "Excuse 3 triggering auto red card",
      expectedCohortVersion: 1,
      expectedExcuseVersion: null,
    });
    expect(thirdExcuse.redCardAwarded).toBe(true);

    const autoCard = await db.disciplinaryCard.findFirstOrThrow({
      where: {
        tuteeId: fx.tutee1.tuteeId,
        excuseId: thirdExcuse.id,
        reviewStatus: "VALID",
      },
    });
    await callerFor(fx.tutee1.session).student.appeal({
      cardId: autoCard.id,
      body: "Medical note for third excused absence",
    });
    const appeal = await db.studentAppeal.findUniqueOrThrow({
      where: { cardId: autoCard.id },
    });
    const c3Fresh = await db.sessionPlanCohort.findUniqueOrThrow({
      where: { id: c3!.cohort.id },
    });

    // Verify pre-auth oracle fix + clean NOT_FOUND (never Prisma P2025):
    const suspendedAdmin = makeSession({
      id: "pg16-slr-suspended-admin",
      role: "ADMIN",
      name: "Suspended Admin",
      email: "slr-suspended-admin@example.test",
    });
    await db.user.create({
      data: {
        id: suspendedAdmin.user.id,
        name: suspendedAdmin.user.name,
        email: suspendedAdmin.user.email!,
        role: "ADMIN",
        suspendedAt: new Date(),
        emailVerifiedAt: new Date(),
      },
    });
    await expect(
      callerFor(suspendedAdmin).student.decideAppeal({
        id: "nonexistent-appeal-id",
        overturn: false,
        reason: "Probe",
        expectedUpdatedAt: new Date(),
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    // Also exercise decideCardAppeal directly to prove service-level pre-auth
    // eliminates the existence oracle even if suspension races past middleware.
    await expect(
      decideCardAppeal(db, suspendedAdmin.user.id, {
        id: "nonexistent-appeal-id",
        overturn: false,
        reason: "Direct service probe",
        expectedUpdatedAt: new Date(),
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      callerFor(fx.admin1).student.decideAppeal({
        id: "nonexistent-appeal-id",
        overturn: false,
        reason: "Missing appeal check",
        expectedUpdatedAt: new Date(),
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      callerFor(fx.admin1).admin.reviewCard({
        id: "nonexistent-card-id",
        reviewStatus: "VALID",
        expectedUpdatedAt: new Date(),
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      callerFor(fx.admin1).admin.cancelTuteeOptOut({
        requestId: "nonexistent-removal-id",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      callerFor(fx.admin1).admin.reinstateTutee({
        requestId: "nonexistent-removal-id",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // 3-way barrier: tutee excuse cancel vs admin1(uphold) vs admin2(reject).
    const appealRace = await runAtBarrier(
      [
        () =>
          callerFor(
            fx.tutee1.session,
          ).sessionPlanning.cancelTuteeSessionExcuse({
            cohortId: c3Fresh.id,
            expectedCohortVersion: c3Fresh.version,
            expectedExcuseVersion: thirdExcuse.version,
          }),
        () =>
          callerFor(fx.admin1).student.decideAppeal({
            id: appeal.id,
            overturn: true,
            reason: "Upheld medical appeal",
            expectedUpdatedAt: appeal.updatedAt,
          }),
        () =>
          callerFor(fx.admin2).student.decideAppeal({
            id: appeal.id,
            overturn: false,
            reason: "Declined appeal",
            expectedUpdatedAt: appeal.updatedAt,
          }),
      ],
      "tutee excuse cancel vs competing student.decideAppeal barrier",
    );
    assertNoConcurrencyHazards(
      appealRace,
      "tutee excuse cancel vs competing student.decideAppeal barrier",
    );

    // Excuse cancellation succeeds and exactly 1 admin wins the appeal decision.
    expect(appealRace[0].status).toBe("fulfilled");
    const adminAppealWins = [appealRace[1], appealRace[2]].filter(
      (r) => r.status === "fulfilled",
    );
    expect(adminAppealWins).toHaveLength(1);

    const finalExcuse = await db.sessionTuteeExcuse.findUniqueOrThrow({
      where: { id: thirdExcuse.id },
    });
    const finalAppeal = await db.studentAppeal.findUniqueOrThrow({
      where: { id: appeal.id },
    });
    const finalCard = await db.disciplinaryCard.findUniqueOrThrow({
      where: { id: autoCard.id },
    });
    expect(finalExcuse.status).toBe("CANCELLED");
    expect(["UPHELD", "REJECTED"]).toContain(finalAppeal.state);
    if (finalAppeal.state === "UPHELD") {
      expect(finalCard.reviewStatus).toBe("INVALID");
    } else {
      // Staff rejection stamped reviewedById; excuse cancellation MUST NOT revoke it.
      expect(finalCard.reviewStatus).toBe("VALID");
      expect(finalCard.reviewedById).toBe(fx.admin2.user.id);
    }

    // Part B1: tutor.excuseMeeting vs admin.recordMeetingAttendance(PRESENT)
    const meetingDate = new Date(Date.now() + 3 * 60 * 60 * 1000);
    const meeting1 = await db.tutorMeeting.create({
      data: {
        title: "Monthly Tutor Sync 1",
        date: meetingDate,
        termId: fx.term.id,
      },
    });
    const meetingRace1 = await runAtBarrier(
      [
        () =>
          callerFor(fx.tutor1.session).tutor.excuseMeeting({
            meetingId: meeting1.id,
            reason: "Lab exam conflict",
          }),
        () =>
          callerFor(fx.admin1).admin.recordMeetingAttendance({
            meetingId: meeting1.id,
            entries: [{ tutorId: fx.tutor1.tutorId, status: "PRESENT" }],
            reason: "Signed in at meeting",
          }),
      ],
      "excuseMeeting vs recordMeetingAttendance barrier",
    );
    assertNoConcurrencyHazards(
      meetingRace1,
      "excuseMeeting vs recordMeetingAttendance barrier",
    );

    const att1 = await db.meetingAttendance.findUniqueOrThrow({
      where: {
        meetingId_tutorId: {
          meetingId: meeting1.id,
          tutorId: fx.tutor1.tutorId,
        },
      },
    });
    // Staff record always dominates: status PRESENT, excusedAt null, self-excuse reason cleared.
    expect(att1.status).toBe("PRESENT");
    expect(att1.excusedAt).toBeNull();
    expect(att1.reason).toBeNull();
    if (meetingRace1[0].status === "rejected") {
      expect(getTrpcErrorCode(meetingRace1[0].reason)).toBe("CONFLICT");
    }

    // Part B2: tutor.cancelMeetingExcuse vs admin.recordMeetingAttendance(UNEXCUSED_ABSENT)
    const meeting2 = await db.tutorMeeting.create({
      data: {
        title: "Monthly Tutor Sync 2",
        date: new Date(Date.now() + 4 * 60 * 60 * 1000),
        termId: fx.term.id,
      },
    });
    await callerFor(fx.tutor1.session).tutor.excuseMeeting({
      meetingId: meeting2.id,
      reason: "Dentist appointment",
    });

    const meetingRace2 = await runAtBarrier(
      [
        () =>
          callerFor(fx.tutor1.session).tutor.cancelMeetingExcuse({
            meetingId: meeting2.id,
          }),
        () =>
          callerFor(fx.admin1).admin.recordMeetingAttendance({
            meetingId: meeting2.id,
            entries: [
              { tutorId: fx.tutor1.tutorId, status: "UNEXCUSED_ABSENT" },
            ],
            reason: "Verified unexcused absence",
          }),
      ],
      "cancelMeetingExcuse vs recordMeetingAttendance barrier",
    );
    assertNoConcurrencyHazards(
      meetingRace2,
      "cancelMeetingExcuse vs recordMeetingAttendance barrier",
    );

    const att2 = await db.meetingAttendance.findUnique({
      where: {
        meetingId_tutorId: {
          meetingId: meeting2.id,
          tutorId: fx.tutor1.tutorId,
        },
      },
    });
    // cancelMeetingExcuse MUST NEVER delete or overwrite staff-recorded UNEXCUSED_ABSENT.
    expect(att2).not.toBeNull();
    expect(att2!.status).toBe("UNEXCUSED_ABSENT");
    expect(att2!.excusedAt).toBeNull();
    expect(att2!.reason).toBeNull();
    if (meetingRace2[0].status === "rejected") {
      expect(getTrpcErrorCode(meetingRace2[0].reason)).toBe("CONFLICT");
    }
  }, 20_000);
});
