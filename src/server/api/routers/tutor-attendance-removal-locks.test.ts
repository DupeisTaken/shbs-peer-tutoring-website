import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { Session } from "next-auth";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { db } from "~/server/db";
import { createCaller } from "~/server/api/root";
import { currentPolicy } from "~/server/policy-acceptance";
import {
  getFeatures,
  setFeaturesCacheEnabledForTest,
} from "~/server/program/features";
import { lockEntity } from "~/server/transactions";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { lockAccountProfiles } from "~/server/account-profile-lock";
import { lockCatalogue } from "~/server/qualifications";
import {
  lockSessionPlanning,
  sessionAttendanceContext,
} from "~/server/session-planning";
import { correctAttendance } from "~/server/corrections/attendance";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { resetTestDatabase } from "~/test/db-reset";

assertIsolatedTestDatabase(process.env.DATABASE_URL);

const NOW = new Date("2026-10-12T06:00:00Z");
const SESSION_DATE = new Date("2026-10-12T00:00:00Z");

type LockEvent = string;

function makeTrackingDb(events: LockEvent[]) {
  const wrapTx = <T extends object>(tx: T): T =>
    new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop === "$executeRaw") {
          const orig = Reflect.get(target, prop, target) as (
            strings: TemplateStringsArray,
            ...values: unknown[]
          ) => Promise<unknown>;
          return async (
            strings: TemplateStringsArray,
            ...values: unknown[]
          ) => {
            const sql = strings.join("?");
            if (
              sql.includes("pg_advisory_xact_lock_shared") &&
              typeof values[0] === "string"
            ) {
              events.push(`advisory-shared:${values[0]}`);
            } else if (
              sql.includes("pg_advisory_xact_lock") &&
              typeof values[0] === "string"
            ) {
              events.push(`advisory:${values[0]}`);
            }
            return orig.call(target, strings, ...values);
          };
        }
        if (prop === "$queryRaw") {
          const orig = Reflect.get(target, prop, target) as (
            strings: TemplateStringsArray,
            ...values: unknown[]
          ) => Promise<unknown>;
          return async (
            strings: TemplateStringsArray,
            ...values: unknown[]
          ) => {
            const sql = strings.join("?").replace(/\s+/g, " ");
            const id =
              typeof values[0] === "string"
                ? values[0]
                : Array.isArray(values[0])
                  ? values[0].join(",")
                  : "";
            const mode = sql.includes("FOR UPDATE")
              ? "UPDATE"
              : sql.includes("FOR SHARE")
                ? "SHARE"
                : null;
            if (mode) {
              if (sql.includes('"User"')) {
                events.push(`row:User:${mode}:${id}`);
              } else if (sql.includes('"StudentSurvey"')) {
                events.push(`row:StudentSurvey:${mode}:${id}`);
              } else if (sql.includes('"Tutee"')) {
                events.push(`row:Tutee:${mode}:${id}`);
              } else if (sql.includes('"Tutor"')) {
                events.push(`row:Tutor:${mode}:${id}`);
              } else if (sql.includes('"PairingTutee"')) {
                events.push(`row:PairingTutee:${mode}:${id}`);
              } else if (sql.includes('"Pairing"')) {
                events.push(`row:Pairing:${mode}:${id}`);
              }
            }
            return orig.call(target, strings, ...values);
          };
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === "function"
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    });

  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "$transaction") {
        const orig = target.$transaction.bind(target);
        return (
          arg: ((tx: unknown) => Promise<unknown>) | unknown[],
          options?: unknown,
        ) => {
          if (typeof arg === "function") {
            return (
              orig as (
                fn: (tx: unknown) => Promise<unknown>,
                opts?: unknown,
              ) => Promise<unknown>
            )((tx) => arg(wrapTx(tx as object)), options);
          }
          return (orig as (ops: unknown[], opts?: unknown) => Promise<unknown>)(
            arg,
            options,
          );
        };
      }
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === "function"
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

function makeTutorCaller(
  client: typeof db,
  userId: string,
  tutorId: string,
  role: Session["role"] = "TUTOR",
) {
  return createCaller({
    db: client,
    headers: new Headers(),
    session: {
      user: { id: userId, name: `Synthetic ${userId}`, email: `${userId}@example.test` },
      role,
      tutorId,
      expires: "2099-01-01T00:00:00.000Z",
    },
  });
}

async function publishAndAcceptTutorPolicy(userId: string) {
  await db.policyDocument.upsert({
    where: { slug_locale: { slug: "tutor-policy", locale: "en" } },
    create: {
      slug: "tutor-policy",
      locale: "en",
      title: "Tutor Policy v1",
      body: "Tutor policy body v1",
      version: "1",
    },
    update: {
      title: "Tutor Policy v1",
      body: "Tutor policy body v1",
      version: "1",
    },
  });
  const policy = await currentPolicy(db, "tutor-policy");
  await db.policyAcceptance.upsert({
    where: {
      userId_slug_revision: {
        userId,
        slug: "tutor-policy",
        revision: policy.revision,
      },
    },
    create: {
      userId,
      slug: "tutor-policy",
      revision: policy.revision,
      snapshot: policy.documents,
      signature: `Signed ${userId}`,
    },
    update: {},
  });
}

async function seedBase(options?: { disciplineEnabled?: boolean }) {
  await db.programSettings.create({
    data: { id: "program", timeZone: "Asia/Shanghai" },
  });
  await db.programFeature.createMany({
    data: [
      { key: "DISCIPLINE", enabled: options?.disciplineEnabled ?? true },
      { key: "SERVICE_HOURS", enabled: true },
    ],
  });
  const term = await db.term.create({
    data: {
      id: "term-1305",
      name: "2026-27 Q1",
      schoolYear: "26-27",
      quarter: "Q1",
      active: true,
    },
  });
  const room = await db.room.create({
    data: { id: "room-1305", name: "Room 305" },
  });
  const slot = await db.timeSlot.create({
    data: {
      id: "slot-1305",
      label: "Mon P5",
      dayOfWeek: 1,
      startMin: 540,
      endMin: 585,
      active: true,
    },
  });

  await db.tutor.createMany({
    data: [
      { id: "tutor-1", englishName: "Tutor One", status: "ACTIVE" },
      { id: "tutor-2", englishName: "Tutor Two", status: "ACTIVE" },
    ],
  });
  await db.tutee.createMany({
    data: [
      {
        id: "tutee-0",
        englishName: "Co-Tutee Zero",
        status: "ACTIVE",
        intakeTermId: term.id,
      },
      {
        id: "tutee-a",
        englishName: "Learner Alpha",
        status: "ACTIVE",
        intakeTermId: term.id,
      },
      {
        id: "tutee-z",
        englishName: "Learner Zulu",
        status: "ACTIVE",
        intakeTermId: term.id,
      },
    ],
  });

  await db.user.createMany({
    data: [
      {
        id: "user-head",
        email: "head-1305@example.test",
        name: "Head User",
        role: "HEAD",
        emailVerifiedAt: NOW,
      },
      {
        id: "user-tutor-1",
        email: "tutor1-1305@example.test",
        name: "Tutor One",
        role: "TUTOR",
        tutorId: "tutor-1",
        emailVerifiedAt: NOW,
      },
      {
        id: "user-tutor-2",
        email: "tutor2-1305@example.test",
        name: "Tutor Two",
        role: "TUTOR",
        tutorId: "tutor-2",
        emailVerifiedAt: NOW,
      },
      {
        id: "user-tutee-0",
        email: "tutee0-1305@example.test",
        name: "Co-Tutee Zero",
        role: "STUDENT",
        studentId: "tutee-0",
        emailVerifiedAt: NOW,
      },
      {
        id: "user-tutee-a",
        email: "tuteea-1305@example.test",
        name: "Learner Alpha",
        role: "STUDENT",
        studentId: "tutee-a",
        emailVerifiedAt: NOW,
      },
      {
        id: "user-tutee-z",
        email: "tuteez-1305@example.test",
        name: "Learner Zulu",
        role: "STUDENT",
        studentId: "tutee-z",
        emailVerifiedAt: NOW,
      },
    ],
  });

  await db.tutorProfileOwnership.createMany({
    data: [
      { tutorId: "tutor-1", userId: "user-tutor-1" },
      { tutorId: "tutor-2", userId: "user-tutor-2" },
    ],
  });
  await db.studentProfileOwnership.createMany({
    data: [
      { tuteeId: "tutee-0", userId: "user-tutee-0" },
      { tuteeId: "tutee-a", userId: "user-tutee-a" },
      { tuteeId: "tutee-z", userId: "user-tutee-z" },
    ],
  });

  await publishAndAcceptTutorPolicy("user-tutor-1");

  // StudentSurveys for tutee-0, tutee-a, tutee-z so lockStudentRequestReview is exercised
  await db.studentSurvey.createMany({
    data: [
      {
        id: "survey-0",
        email: "tutee0-1305@example.test",
        intakeTermId: term.id,
        payload: {},
        policyRevision: "rev-1",
        policySnapshot: [],
        tokenHash: "tok-survey-0",
        expiresAt: new Date("2026-12-31T00:00:00Z"),
        tuteeId: "tutee-0",
        state: "OPEN",
      },
      {
        id: "survey-a",
        email: "tuteea-1305@example.test",
        intakeTermId: term.id,
        payload: {},
        policyRevision: "rev-1",
        policySnapshot: [],
        tokenHash: "tok-survey-a",
        expiresAt: new Date("2026-12-31T00:00:00Z"),
        tuteeId: "tutee-a",
        state: "OPEN",
      },
      {
        id: "survey-z",
        email: "tuteez-1305@example.test",
        intakeTermId: term.id,
        payload: {},
        policyRevision: "rev-1",
        policySnapshot: [],
        tokenHash: "tok-survey-z",
        expiresAt: new Date("2026-12-31T00:00:00Z"),
        tuteeId: "tutee-z",
        state: "OPEN",
      },
    ],
  });

  // Pairing 1: tutor-1 with tutee-a and tutee-z (the submitted attendance block)
  await db.pairing.create({
    data: {
      id: "pairing-1",
      tutorId: "tutor-1",
      termId: term.id,
      subject: "Mathematics",
      dayOfWeek: 1,
      startMin: 540,
      endMin: 585,
      timeSlotId: slot.id,
      roomId: room.id,
      scheduleConfirmed: true,
      tutees: {
        create: [{ tuteeId: "tutee-a" }, { tuteeId: "tutee-z" }],
      },
    },
  });

  // Pairing 2: tutor-2 with tutee-z and co-tutee tutee-0 (forces extra owner + earlier-sorted co-tutee)
  await db.pairing.create({
    data: {
      id: "pairing-2",
      tutorId: "tutor-2",
      termId: term.id,
      subject: "Physics",
      dayOfWeek: 2,
      startMin: 600,
      endMin: 645,
      scheduleConfirmed: true,
      tutees: {
        create: [{ tuteeId: "tutee-0" }, { tuteeId: "tutee-z" }],
      },
    },
  });

  return { term, room, slot };
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  setFeaturesCacheEnabledForTest(false);
  await resetTestDatabase(db);
});

afterEach(() => {
  setFeaturesCacheEnabledForTest(false);
  vi.useRealTimers();
});

afterAll(async () => {
  setFeaturesCacheEnabledForTest(false);
  await db.$disconnect();
});

describe("#1305 tutor.submitAttendance canonical lock DAG & DISCIPLINE feature fencing", () => {
  it("pre-locks sorted account-profile:*, User FOR UPDATE (zero self-upgrade), course-catalogue, and multi-tutee scope before syncPunishmentRemoval fires", async () => {
    await seedBase({ disciplineEnabled: true });
    // Give both tutee-a and tutee-z 1 prior VALID RED card so this unexcused absence pushes BOTH to 2 REDs (removal).
    await db.disciplinaryCard.createMany({
      data: [
        {
          tuteeId: "tutee-a",
          color: "RED",
          source: "TUTOR",
          reviewStatus: "VALID",
          reason: "Prior absence",
        },
        {
          tuteeId: "tutee-z",
          color: "RED",
          source: "TUTOR",
          reviewStatus: "VALID",
          reason: "Prior absence",
        },
      ],
    });

    const events: LockEvent[] = [];
    const trackedDb = makeTrackingDb(events);
    const caller = makeTutorCaller(trackedDb, "user-tutor-1", "tutor-1");

    // Pass tutees in unsorted order [tutee-z, tutee-a]
    await caller.tutor.submitAttendance({
      pairingId: "pairing-1",
      date: SESSION_DATE,
      tutorStatus: "PRESENT",
      tutees: [
        { tuteeId: "tutee-z", status: "UNEXCUSED_ABSENT" },
        { tuteeId: "tutee-a", status: "UNEXCUSED_ABSENT" },
      ],
      online: false,
      comments: "Both students missed without notice",
    });

    // Both tutees should be removed with APPROVED punishment removal requests and automatic recovery checkpoints.
    const tuteesAfter = await db.tutee.findMany({
      where: { id: { in: ["tutee-0", "tutee-a", "tutee-z"] } },
      orderBy: { id: "asc" },
      select: { id: true, status: true },
    });
    expect(tuteesAfter).toEqual([
      { id: "tutee-0", status: "ACTIVE" },
      { id: "tutee-a", status: "INACTIVE" },
      { id: "tutee-z", status: "INACTIVE" },
    ]);
    const removals = await db.tuteeRemovalRequest.findMany({
      where: { kind: "PUNISHMENT", state: "APPROVED" },
      orderBy: { tuteeId: "asc" },
      select: { tuteeId: true },
    });
    expect(removals).toEqual([
      { tuteeId: "tutee-a" },
      { tuteeId: "tutee-z" },
    ]);

    // Helper: index of first acquisition for a given lock event
    const firstIdx = (event: string) => events.indexOf(event);

    const scheduleIdx = firstIdx(
      "advisory-shared:attendance:catalogue-propagation",
    );
    const periodIdx = firstIdx("advisory:program:period");
    const usernameIdx = firstIdx("advisory:identity:username-namespace");
    const policyIdx = firstIdx("advisory:policy:tutor-policy");
    const catalogueIdx = firstIdx("advisory:course-catalogue");
    const roomSchedIdx = firstIdx("advisory:planned-room-schedule");
    const planningIdx = firstIdx("advisory:session-planning");
    const dayIdx = firstIdx("advisory:attendance-day:tutor-1:2026-10-12");

    expect(scheduleIdx).toBeGreaterThanOrEqual(0);
    expect(periodIdx).toBeGreaterThan(scheduleIdx);
    expect(usernameIdx).toBeGreaterThan(periodIdx);

    // Every target owner's account-profile:* acquired in strictly ascending order before any User row lock
    const expectedOwners = [
      "user-tutee-0",
      "user-tutee-a",
      "user-tutee-z",
      "user-tutor-1",
      "user-tutor-2",
    ];
    const profileIndices = expectedOwners.map((id) =>
      firstIdx(`advisory:account-profile:${id}`),
    );
    const userRowIndices = expectedOwners.map((id) =>
      firstIdx(`row:User:UPDATE:${id}`),
    );

    // Submitting tutor MUST NOT be locked FOR SHARE then upgraded to FOR UPDATE
    expect(events).not.toContain("row:User:SHARE:user-tutor-1");

    for (let i = 0; i < expectedOwners.length; i++) {
      expect(profileIndices[i]).toBeGreaterThan(usernameIdx);
      if (i > 0) {
        expect(profileIndices[i]).toBeGreaterThan(profileIndices[i - 1]!);
      }
    }
    const lastProfileIdx = profileIndices[profileIndices.length - 1]!;
    for (let i = 0; i < expectedOwners.length; i++) {
      expect(userRowIndices[i]).toBeGreaterThan(lastProfileIdx);
      if (i > 0) {
        expect(userRowIndices[i]).toBeGreaterThan(userRowIndices[i - 1]!);
      }
    }
    const lastUserRowIdx = userRowIndices[userRowIndices.length - 1]!;

    // Canonical tier order: User rows -> policy:tutor-policy -> course-catalogue ->
    // planned-room-schedule -> session-planning -> attendance-day:*
    expect(policyIdx).toBeGreaterThan(lastUserRowIdx);
    expect(catalogueIdx).toBeGreaterThan(policyIdx);
    expect(roomSchedIdx).toBeGreaterThan(catalogueIdx);
    expect(planningIdx).toBeGreaterThan(roomSchedIdx);
    expect(dayIdx).toBeGreaterThan(planningIdx);

    // Multi-tutee scope (including co-tutee tutee-0 from pairing-2) pre-locked in strict
    // two-phase canonical order: sorted student-survey:* first, then sorted tutee:* second,
    // all strictly BEFORE any Tutee FOR UPDATE row lock
    const survey0Idx = firstIdx("advisory:student-survey:tutee0-1305@example.test");
    const tutee0Idx = firstIdx("advisory:tutee:tutee-0");
    const surveyAIdx = firstIdx("advisory:student-survey:tuteea-1305@example.test");
    const tuteeAIdx = firstIdx("advisory:tutee:tutee-a");
    const surveyZIdx = firstIdx("advisory:student-survey:tuteez-1305@example.test");
    const tuteeZIdx = firstIdx("advisory:tutee:tutee-z");
    const rowTuteeAIdx = firstIdx("row:Tutee:UPDATE:tutee-a");
    const rowTuteeZIdx = firstIdx("row:Tutee:UPDATE:tutee-z");

    expect(survey0Idx).toBeGreaterThan(dayIdx);
    expect(surveyAIdx).toBeGreaterThan(survey0Idx);
    expect(surveyZIdx).toBeGreaterThan(surveyAIdx);
    expect(tutee0Idx).toBeGreaterThan(surveyZIdx);
    expect(tuteeAIdx).toBeGreaterThan(tutee0Idx);
    expect(tuteeZIdx).toBeGreaterThan(tuteeAIdx);
    expect(rowTuteeAIdx).toBeGreaterThan(tuteeZIdx);
    expect(rowTuteeZIdx).toBeGreaterThan(rowTuteeAIdx);

    // No higher-tier or scope lock is EVER first-acquired after Tutee FOR UPDATE
    const seenBeforeFirstTuteeRow = new Set(events.slice(0, rowTuteeAIdx));
    for (const laterEvent of events.slice(rowTuteeAIdx)) {
      if (
        laterEvent.startsWith("advisory:account-profile:") ||
        laterEvent.startsWith("row:User:") ||
        laterEvent === "advisory:course-catalogue" ||
        laterEvent === "advisory:planned-room-schedule" ||
        laterEvent === "advisory:session-planning" ||
        laterEvent.startsWith("advisory:student-survey:") ||
        laterEvent.startsWith("row:StudentSurvey:") ||
        laterEvent.startsWith("advisory:tutee:")
      ) {
        expect(seenBeforeFirstTuteeRow.has(laterEvent)).toBe(true);
      }
    }
  });

  it("reads DISCIPLINE inside the transaction after program:period, bypassing a stale 30s root-client cache when refresh disables DISCIPLINE", async () => {
    await seedBase({ disciplineEnabled: true });
    await db.disciplinaryCard.create({
      data: {
        tuteeId: "tutee-a",
        color: "RED",
        source: "TUTOR",
        reviewStatus: "VALID",
        reason: "Prior absence",
      },
    });

    // Turn on the production 30s root-client features cache and warm it with DISCIPLINE: true.
    setFeaturesCacheEnabledForTest(true);
    expect((await getFeatures(db)).DISCIPLINE).toBe(true);

    // Hold program:period in a concurrent transaction that disables DISCIPLINE (without
    // invalidating the root cache, simulating a refresh from another process / stale cache).
    let periodLocked!: () => void;
    const periodLockedReady = new Promise<void>((resolve) => {
      periodLocked = resolve;
    });
    let releaseRefresh!: () => void;
    const releaseRefreshReady = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });

    const refreshTx = db.$transaction(async (tx) => {
      await lockEntity(tx, "program:period");
      periodLocked();
      await releaseRefreshReady;
      await tx.programFeature.update({
        where: { key: "DISCIPLINE" },
        data: { enabled: false },
      });
    });

    await periodLockedReady;
    // Root client cache STILL reports stale DISCIPLINE: true!
    expect((await getFeatures(db)).DISCIPLINE).toBe(true);

    const events: LockEvent[] = [];
    const trackedDb = makeTrackingDb(events);
    const caller = makeTutorCaller(trackedDb, "user-tutor-1", "tutor-1");

    const submissionPromise = caller.tutor.submitAttendance({
      pairingId: "pairing-1",
      date: SESSION_DATE,
      tutorStatus: "PRESENT",
      tutees: [
        { tuteeId: "tutee-a", status: "UNEXCUSED_ABSENT" },
        { tuteeId: "tutee-z", status: "PRESENT" },
      ],
      cards: [
        {
          tuteeId: "tutee-z",
          color: "YELLOW",
          reason: "Late arrival",
        },
      ],
      online: false,
      comments: "Reviewed linear algebra",
      ratingPreparedness: 4,
      ratingParticipation: 4,
      ratingUnderstanding: 4,
      ratingBehavior: 4,
      ratingProgress: 4,
    });

    // Release the concurrent refresh so it commits DISCIPLINE = false before submitAttendance acquires program:period.
    releaseRefresh();
    await refreshTx;
    const submitted = await submissionPromise;

    expect(submitted.id).toBeTruthy();
    // Because DISCIPLINE was read inside tx after program:period (bypassing the 30s cache),
    // no new cards were issued and tutee-a remains ACTIVE.
    const cards = await db.disciplinaryCard.findMany({
      where: { sessionId: submitted.id },
    });
    expect(cards).toEqual([]);
    const tuteeA = await db.tutee.findUniqueOrThrow({
      where: { id: "tutee-a" },
      select: { status: true },
    });
    expect(tuteeA.status).toBe("ACTIVE");
    // No discipline pre-locks acquired when DISCIPLINE is off inside tx
    expect(
      events.some((event) => event.startsWith("advisory:account-profile:")),
    ).toBe(false);
    expect(events).not.toContain("advisory:course-catalogue");
  });

  it("reads DISCIPLINE inside the transaction after program:period when a concurrent refresh enables DISCIPLINE while root cache is stale false", async () => {
    await seedBase({ disciplineEnabled: false });
    await db.disciplinaryCard.create({
      data: {
        tuteeId: "tutee-a",
        color: "RED",
        source: "TUTOR",
        reviewStatus: "VALID",
        reason: "Prior absence",
      },
    });

    setFeaturesCacheEnabledForTest(true);
    expect((await getFeatures(db)).DISCIPLINE).toBe(false);

    let periodLocked!: () => void;
    const periodLockedReady = new Promise<void>((resolve) => {
      periodLocked = resolve;
    });
    let releaseRefresh!: () => void;
    const releaseRefreshReady = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });

    const refreshTx = db.$transaction(async (tx) => {
      await lockEntity(tx, "program:period");
      periodLocked();
      await releaseRefreshReady;
      await tx.programFeature.update({
        where: { key: "DISCIPLINE" },
        data: { enabled: true },
      });
    });

    await periodLockedReady;
    expect((await getFeatures(db)).DISCIPLINE).toBe(false);

    const events: LockEvent[] = [];
    const trackedDb = makeTrackingDb(events);
    const caller = makeTutorCaller(trackedDb, "user-tutor-1", "tutor-1");

    const submissionPromise = caller.tutor.submitAttendance({
      pairingId: "pairing-1",
      date: SESSION_DATE,
      tutorStatus: "PRESENT",
      tutees: [
        { tuteeId: "tutee-a", status: "UNEXCUSED_ABSENT" },
        { tuteeId: "tutee-z", status: "PRESENT" },
      ],
      online: false,
      comments: "Reviewed calculus",
      ratingPreparedness: 4,
      ratingParticipation: 4,
      ratingUnderstanding: 4,
      ratingBehavior: 4,
      ratingProgress: 4,
    });

    releaseRefresh();
    await refreshTx;
    await submissionPromise;

    const tuteeA = await db.tutee.findUniqueOrThrow({
      where: { id: "tutee-a" },
      select: { status: true },
    });
    expect(tuteeA.status).toBe("INACTIVE");
    // Verify canonical pre-locks fired cleanly without User FOR SHARE -> FOR UPDATE self-upgrade
    expect(events).not.toContain("row:User:SHARE:user-tutor-1");
    expect(events.indexOf("advisory:course-catalogue")).toBeLessThan(
      events.indexOf("advisory:planned-room-schedule"),
    );
  });

  it("keeps lightweight User FOR SHARE without profile or catalogue locks when no tutee is unexcused absent", async () => {
    await seedBase({ disciplineEnabled: true });

    const events: LockEvent[] = [];
    const trackedDb = makeTrackingDb(events);
    const caller = makeTutorCaller(trackedDb, "user-tutor-1", "tutor-1");

    await caller.tutor.submitAttendance({
      pairingId: "pairing-1",
      date: SESSION_DATE,
      tutorStatus: "PRESENT",
      tutees: [
        { tuteeId: "tutee-a", status: "PRESENT" },
        { tuteeId: "tutee-z", status: "PRESENT" },
      ],
      online: false,
      comments: "Normal held session",
      ratingPreparedness: 5,
      ratingParticipation: 5,
      ratingUnderstanding: 5,
      ratingBehavior: 5,
      ratingProgress: 5,
    });

    expect(events).toContain("row:User:SHARE:user-tutor-1");
    expect(
      events.some((event) => event.startsWith("advisory:account-profile:")),
    ).toBe(false);
    expect(events).not.toContain("advisory:course-catalogue");
    expect(events.indexOf("advisory:planned-room-schedule")).toBeLessThan(
      events.indexOf("advisory:session-planning"),
    );
    expect(events.indexOf("advisory:session-planning")).toBeLessThan(
      events.indexOf("advisory:attendance-day:tutor-1:2026-10-12"),
    );
  });

  it("handles consolidated execution tutees in ascending execution order and completes without deadlock under concurrent profile/catalogue and attendance-correction writers", async () => {
    const { term } = await seedBase({ disciplineEnabled: true });

    // Create two consolidated execution targets whose IDs reverse the raw tutee order:
    // tutee-z -> exec-a, tutee-a -> exec-z
    await db.tutee.createMany({
      data: [
        {
          id: "exec-a",
          englishName: "Consolidated Alpha",
          status: "ACTIVE",
          intakeTermId: term.id,
        },
        {
          id: "exec-z",
          englishName: "Consolidated Zulu",
          status: "ACTIVE",
          intakeTermId: term.id,
        },
      ],
    });
    // Give exec-a and exec-z surveys so pre-locking uses lockStudentRequestReview (not
    // lockLegacySignupReview), ensuring Tutee FOR UPDATE order proves syncPunishmentRemoval
    // itself runs in sorted execution-ID order (exec-a before exec-z).
    await db.studentSurvey.createMany({
      data: [
        {
          id: "survey-exec-a",
          email: "execa-1305@example.test",
          intakeTermId: term.id,
          payload: {},
          policyRevision: "rev-1",
          policySnapshot: [],
          tokenHash: "tok-survey-exec-a",
          expiresAt: new Date("2026-12-31T00:00:00Z"),
          tuteeId: "exec-a",
          state: "OPEN",
        },
        {
          id: "survey-exec-z",
          email: "execz-1305@example.test",
          intakeTermId: term.id,
          payload: {},
          policyRevision: "rev-1",
          policySnapshot: [],
          tokenHash: "tok-survey-exec-z",
          expiresAt: new Date("2026-12-31T00:00:00Z"),
          tuteeId: "exec-z",
          state: "OPEN",
        },
      ],
    });
    await db.participantConsolidation.createMany({
      data: [
        {
          kind: "TUTEE",
          sourceId: "tutee-z",
          targetId: "exec-a",
          active: true,
          receiptId: "rcpt-1",
          effectiveAt: NOW,
        },
        {
          kind: "TUTEE",
          sourceId: "tutee-a",
          targetId: "exec-z",
          active: true,
          receiptId: "rcpt-2",
          effectiveAt: NOW,
        },
      ],
    });
    await db.disciplinaryCard.createMany({
      data: [
        {
          tuteeId: "tutee-z",
          color: "RED",
          source: "TUTOR",
          reviewStatus: "VALID",
          reason: "Prior absence",
        },
        {
          tuteeId: "tutee-a",
          color: "RED",
          source: "TUTOR",
          reviewStatus: "VALID",
          reason: "Prior absence",
        },
      ],
    });

    // Seed a separate pairing and earlier session on the same day for tutor-1 so we can
    // run correctAttendance concurrently on the same attendance-day:tutor-1:2026-10-12 lock
    // without triggering overlapping_attendance on pairing-1's non-held absence record.
    await db.pairing.create({
      data: {
        id: "pairing-3",
        tutorId: "tutor-1",
        termId: term.id,
        subject: "Chemistry",
        dayOfWeek: 1,
        startMin: 480,
        endMin: 525,
        scheduleConfirmed: true,
        tutees: {
          create: [{ tuteeId: "tutee-0" }],
        },
      },
    });
    const priorSession = await db.session.create({
      data: {
        pairingId: "pairing-3",
        tutorId: "tutor-1",
        date: SESSION_DATE,
        tutorStatus: "PRESENT",
        startMin: 480,
        endMin: 525,
        month: "2026-10",
        schoolYear: "26-27",
        quarter: "Q1",
        durationMin: 45,
        shFactor: 1,
        shCount: 1,
        online: true,
        ratingPreparedness: 4,
        ratingParticipation: 4,
        ratingUnderstanding: 4,
        ratingBehavior: 4,
        ratingProgress: 4,
        tutees: {
          create: [{ tuteeId: "tutee-0", status: "PRESENT" }],
        },
      },
    });

    const events: LockEvent[] = [];
    const trackedDb = makeTrackingDb(events);
    const caller = makeTutorCaller(trackedDb, "user-tutor-1", "tutor-1");

    // Run submitAttendance (triggering removal on both consolidated tutees) concurrently with
    // (1) a canonical profile + catalogue + planning writer on user-tutor-1, and
    // (2) correctAttendance on the same tutor/day.
    const [submitted] = await Promise.all([
      caller.tutor.submitAttendance({
        pairingId: "pairing-1",
        date: SESSION_DATE,
        tutorStatus: "PRESENT",
        tutees: [
          { tuteeId: "tutee-a", status: "UNEXCUSED_ABSENT" },
          { tuteeId: "tutee-z", status: "UNEXCUSED_ABSENT" },
        ],
        online: false,
        comments: "Unexcused absence under consolidation",
      }),
      db.$transaction(async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await lockAccountProfiles(tx, ["user-tutor-1"]);
        await lockCatalogue(tx);
        await lockSessionPlanning(tx);
        await tx.user.update({
          where: { id: "user-tutor-1" },
          data: { name: "Tutor One Updated" },
        });
      }),
      correctAttendance(
        db,
        {
          id: priorSession.id,
          expectedUpdatedAt: priorSession.updatedAt,
          reason: "Fix earlier comment",
          date: SESSION_DATE,
          startMin: 480,
          endMin: 525,
          tutorStatus: "PRESENT",
          tutorAbsentReason: null,
          comments: "Updated earlier session note",
          online: true,
          actualRoomId: null,
          ratingPreparedness: 4,
          ratingParticipation: 4,
          ratingUnderstanding: 4,
          ratingBehavior: 4,
          ratingProgress: 4,
          tutees: [
            { tuteeId: "tutee-0", status: "PRESENT", absenceReason: null },
          ],
        },
        { id: "user-head", name: "Head User" },
      ),
    ]);

    expect(submitted.id).toBeTruthy();

    // Execution tutees were both removed, and their Tutee FOR UPDATE locks were acquired
    // in strictly ascending execution order (exec-a before exec-z), despite reversed raw order.
    const execAfter = await db.tutee.findMany({
      where: { id: { in: ["exec-a", "exec-z"] } },
      orderBy: { id: "asc" },
      select: { id: true, status: true },
    });
    expect(execAfter).toEqual([
      { id: "exec-a", status: "INACTIVE" },
      { id: "exec-z", status: "INACTIVE" },
    ]);

    const execARowIdx = events.indexOf("row:Tutee:UPDATE:exec-a");
    const execZRowIdx = events.indexOf("row:Tutee:UPDATE:exec-z");
    expect(execARowIdx).toBeGreaterThanOrEqual(0);
    expect(execZRowIdx).toBeGreaterThan(execARowIdx);
  });
});

describe("#1428 sessionAttendanceContext readOnly source check under prelocked submitAttendance", () => {
  it("acquires zero Tutor/Tutee/Pairing/PairingTutee row locks after tutee:* when submitting dated cohort attendance with lower-ID present tutee and higher-ID legacy absent tutee", async () => {
    const { term, room } = await seedBase({ disciplineEnabled: true });

    // Remove tutee-z's StudentSurvey so tutee-z is a legacy signup locked via
    // lockLegacySignupReview (Tutee FOR UPDATE) before sessionAttendanceContext runs,
    // while lower-ID tutee-a is PRESENT and has a StudentSurvey (not Tutee-locked).
    await db.studentSurvey.delete({ where: { id: "survey-z" } });
    // Give tutee-z a prior VALID RED card so syncPunishmentRemoval also runs.
    await db.disciplinaryCard.create({
      data: {
        tuteeId: "tutee-z",
        color: "RED",
        source: "TUTOR",
        reviewStatus: "VALID",
        reason: "Prior unexcused absence",
      },
    });

    const plan = await db.sessionPlan.create({
      data: {
        id: "plan-1428",
        generationKey: "regular:pairing-1:2026-10-12",
        tutorId: "tutor-1",
        termId: term.id,
        originalDate: "2026-10-12",
        timeZone: "Asia/Shanghai",
        kind: "REGULAR",
        sourceFingerprint: "fp-1428",
        assignments: {
          create: {
            pairingId: "pairing-1",
            subject: "Mathematics",
            tuteeIds: ["tutee-a", "tutee-z"],
            primary: true,
          },
        },
      },
    });
    await db.sessionPlanCohort.create({
      data: {
        id: "cohort-1428",
        planId: plan.id,
        date: "2026-10-12",
        startMin: 540,
        endMin: 585,
        startsAt: new Date("2026-10-12T01:00:00Z"),
        endsAt: new Date("2026-10-12T01:45:00Z"),
        roomId: room.id,
        online: false,
        status: "SCHEDULED",
      },
    });
    await db.sessionPlanParticipant.createMany({
      data: [
        {
          planId: plan.id,
          tuteeId: "tutee-a",
          cohortId: "cohort-1428",
          status: "SCHEDULED",
        },
        {
          planId: plan.id,
          tuteeId: "tutee-z",
          cohortId: "cohort-1428",
          status: "SCHEDULED",
        },
      ],
    });

    const events: LockEvent[] = [];
    const trackedDb = makeTrackingDb(events);
    const caller = makeTutorCaller(trackedDb, "user-tutor-1", "tutor-1");

    const submitted = await caller.tutor.submitAttendance({
      cohortId: "cohort-1428",
      expectedCohortVersion: 1,
      pairingId: "pairing-1",
      date: SESSION_DATE,
      startMin: 540,
      endMin: 585,
      tutorStatus: "PRESENT",
      tutees: [
        { tuteeId: "tutee-a", status: "PRESENT" },
        { tuteeId: "tutee-z", status: "UNEXCUSED_ABSENT" },
      ],
      online: false,
      comments: "Alpha attended, Zulu missed without excuse",
      ratingPreparedness: 4,
      ratingParticipation: 4,
      ratingUnderstanding: 4,
      ratingBehavior: 4,
      ratingProgress: 4,
    });

    expect(submitted.id).toBeTruthy();
    expect(
      await db.sessionPlanCohort.findUniqueOrThrow({
        where: { id: "cohort-1428" },
        select: { status: true },
      }),
    ).toEqual({ status: "RECORDED" });
    expect(
      await db.tutee.findUniqueOrThrow({
        where: { id: "tutee-z" },
        select: { status: true },
      }),
    ).toEqual({ status: "INACTIVE" });

    // tutee:* advisory locks and legacy Tutee FOR UPDATE on tutee-z must be acquired.
    const firstTuteeLockIdx = events.findIndex((event) =>
      event.startsWith("advisory:tutee:"),
    );
    const legacyTuteeZLockIdx = events.indexOf("row:Tutee:UPDATE:tutee-z");
    expect(firstTuteeLockIdx).toBeGreaterThanOrEqual(0);
    expect(legacyTuteeZLockIdx).toBeGreaterThan(firstTuteeLockIdx);

    // After tutee:* locks, sourceIsCurrent must NOT acquire any Tutor/Pairing/PairingTutee
    // row locks or any Tutee FOR SHARE lock (which would lock lower-ID tutee-a after
    // holding Tutee FOR UPDATE on higher-ID tutee-z, inverting ascending Tutee order).
    const afterTuteeAdvisory = events.slice(firstTuteeLockIdx);
    const forbiddenSourceRowLocks = afterTuteeAdvisory.filter(
      (event) =>
        event.startsWith("row:User:") ||
        event.startsWith("row:Tutor:") ||
        event.startsWith("row:Pairing:") ||
        event.startsWith("row:PairingTutee:") ||
        event.startsWith("row:Tutee:SHARE:"),
    );
    expect(forbiddenSourceRowLocks).toEqual([]);

    // All Tutee row locks are FOR UPDATE (never FOR SHARE) and are first-acquired in
    // strictly ascending tuteeId order after all tutee:* advisory locks — never acquiring
    // a lower-ID Tutee row lock for the first time after holding higher-ID tutee-z.
    const tuteeRowLocks = afterTuteeAdvisory.filter((event) =>
      event.startsWith("row:Tutee:"),
    );
    expect(tuteeRowLocks.length).toBeGreaterThan(0);
    const firstAcquiredTuteeIds: string[] = [];
    for (const lock of tuteeRowLocks) {
      expect(lock.startsWith("row:Tutee:UPDATE:")).toBe(true);
      const id = lock.slice("row:Tutee:UPDATE:".length);
      if (!firstAcquiredTuteeIds.includes(id)) {
        firstAcquiredTuteeIds.push(id);
      }
    }
    expect(firstAcquiredTuteeIds).toEqual([...firstAcquiredTuteeIds].sort());
    expect(firstAcquiredTuteeIds).toContain("tutee-z");
    const lastTuteeAdvisoryIdx = Math.max(
      events.indexOf("advisory:tutee:tutee-0"),
      events.indexOf("advisory:tutee:tutee-a"),
      events.indexOf("advisory:tutee:tutee-z"),
    );
    expect(events.indexOf("row:Tutee:UPDATE:tutee-0")).toBeGreaterThan(
      lastTuteeAdvisoryIdx,
    );
    expect(events.indexOf("row:Tutee:UPDATE:tutee-a")).toBeGreaterThan(
      events.indexOf("row:Tutee:UPDATE:tutee-0"),
    );
    expect(events.indexOf("row:Tutee:UPDATE:tutee-z")).toBeGreaterThan(
      events.indexOf("row:Tutee:UPDATE:tutee-a"),
    );

    // Verify read-only sessionAttendanceContext(..., lock = false) on an unrecorded
    // cohort also acquires zero advisory or row locks.
    await db.sessionPlanCohort.create({
      data: {
        id: "cohort-1428-ro",
        planId: plan.id,
        date: "2026-10-12",
        startMin: 600,
        endMin: 645,
        startsAt: new Date("2026-10-12T02:00:00Z"),
        endsAt: new Date("2026-10-12T02:45:00Z"),
        roomId: room.id,
        online: false,
        status: "SCHEDULED",
      },
    });
    await db.sessionPlanParticipant.updateMany({
      where: { planId: plan.id, tuteeId: "tutee-a" },
      data: { cohortId: "cohort-1428-ro", status: "SCHEDULED" },
    });

    const readOnlyEvents: LockEvent[] = [];
    const readOnlyTrackedDb = makeTrackingDb(readOnlyEvents);
    await readOnlyTrackedDb.$transaction((tx) =>
      sessionAttendanceContext(
        tx,
        { id: "user-tutor-1", tutorId: "tutor-1" },
        "cohort-1428-ro",
        1,
        NOW,
        false,
      ),
    );
    expect(readOnlyEvents).toEqual([]);
  });

  it("acquires zero source row locks inside transferredPlanIsCurrent when submitting attendance for a transferred execution plan", async () => {
    const { term, room } = await seedBase({ disciplineEnabled: true });

    // Remove tutee-z's StudentSurvey so legacy Tutee FOR UPDATE fires before sessionAttendanceContext.
    await db.studentSurvey.delete({ where: { id: "survey-z" } });

    const plan = await db.sessionPlan.create({
      data: {
        id: "plan-1428-exec",
        generationKey: "regular:pairing-1:2026-10-12:exec",
        tutorId: "tutor-2",
        termId: term.id,
        originalDate: "2026-10-12",
        timeZone: "Asia/Shanghai",
        kind: "REGULAR",
        sourceFingerprint: "fp-1428-exec",
        assignments: {
          create: {
            pairingId: "pairing-2",
            subject: "Mathematics",
            tuteeIds: ["tutee-a", "tutee-z"],
            primary: true,
          },
        },
      },
    });
    await db.sessionPlanCohort.create({
      data: {
        id: "cohort-1428-exec",
        planId: plan.id,
        date: "2026-10-12",
        startMin: 540,
        endMin: 585,
        startsAt: new Date("2026-10-12T01:00:00Z"),
        endsAt: new Date("2026-10-12T01:45:00Z"),
        roomId: room.id,
        online: false,
        status: "SCHEDULED",
      },
    });
    await db.sessionPlanParticipant.createMany({
      data: [
        {
          planId: plan.id,
          tuteeId: "tutee-a",
          cohortId: "cohort-1428-exec",
          status: "SCHEDULED",
        },
        {
          planId: plan.id,
          tuteeId: "tutee-z",
          cohortId: "cohort-1428-exec",
          status: "SCHEDULED",
        },
      ],
    });
    // Pin execution to tutor-1 / pairing-1 so sourceIsCurrent takes the transferredPlanIsCurrent branch.
    await db.sessionPlanExecution.create({
      data: {
        planId: plan.id,
        tutorId: "tutor-1",
        receiptId: "rcpt-1428-exec",
        assignments: [
          { sourcePairingId: "pairing-2", targetPairingId: "pairing-1" },
        ],
      },
    });

    const events: LockEvent[] = [];
    const trackedDb = makeTrackingDb(events);
    const caller = makeTutorCaller(trackedDb, "user-tutor-1", "tutor-1");

    const submitted = await caller.tutor.submitAttendance({
      cohortId: "cohort-1428-exec",
      expectedCohortVersion: 1,
      pairingId: "pairing-1",
      date: SESSION_DATE,
      startMin: 540,
      endMin: 585,
      tutorStatus: "PRESENT",
      tutees: [
        { tuteeId: "tutee-a", status: "PRESENT" },
        { tuteeId: "tutee-z", status: "UNEXCUSED_ABSENT" },
      ],
      online: false,
      comments: "Transferred plan attendance",
      ratingPreparedness: 4,
      ratingParticipation: 4,
      ratingUnderstanding: 4,
      ratingBehavior: 4,
      ratingProgress: 4,
    });

    expect(submitted.id).toBeTruthy();

    const firstTuteeLockIdx = events.findIndex((event) =>
      event.startsWith("advisory:tutee:"),
    );
    expect(firstTuteeLockIdx).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("row:Tutee:UPDATE:tutee-z")).toBeGreaterThan(
      firstTuteeLockIdx,
    );

    const forbidden = events
      .slice(firstTuteeLockIdx)
      .filter(
        (event) =>
          event.startsWith("row:User:") ||
          event.startsWith("row:Tutor:") ||
          event.startsWith("row:Pairing:") ||
          event.startsWith("row:PairingTutee:") ||
          event.startsWith("row:Tutee:SHARE:"),
      );
    expect(forbidden).toEqual([]);
  });
});
