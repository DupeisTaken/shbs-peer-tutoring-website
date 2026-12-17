import { afterAll, beforeEach, expect, it } from "vitest";
import type { Prisma } from "../../../generated/prisma";
import { db } from "~/server/db";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { readPublicSignupTransition } from "./public-signup-transition";
import { readNextRecruitment, saveNextRecruitment } from "./next-recruitment";
import {
  cancelProgramRefresh,
  processScheduledRefresh,
  readPublicRefreshSchedule,
  readRefreshSchedule,
  scheduleProgramRefresh,
} from "./scheduled-refresh";
import { databaseScope } from "~/server/db-scope";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import { publicSignupView } from "~/lib/public-signup-transition";
import type { RecruitmentAudience } from "~/lib/recruitment";
import { resetTestDatabase } from "~/test/db-reset";

assertIsolatedTestDatabase(process.env.DATABASE_URL);
const head = { id: "public-transition-head", name: "Synthetic Head" };
beforeEach(async () => {
  await resetTestDatabase(db);
  await db.user.create({
    data: {
      ...head,
      role: "HEAD",
      username: "public-transition-head",
      email: "public-transition@example.test",
    },
  });
  await db.term.create({
    data: {
      id: "source",
      schoolYear: "26-27",
      quarter: "Q1",
      name: "26-27 Q1",
      active: true,
      signupEnabled: false,
    },
  });
});
afterAll(() => db.$disconnect());

async function prepare(
  opensAt: Date | null,
  audience: RecruitmentAudience = "tutee",
) {
  const value = await readNextRecruitment(db);
  await saveNextRecruitment(
    db,
    {
      audience,
      opensAt,
      expectedTarget: value.target,
      expectedTimeZone: value.timeZone,
      expectedVersion: value.preparations[audience]?.version ?? 0,
    },
    head,
  );
}

it.each(["Q1", "Q3"] as const)(
  "projects the prepared same-semester target for %s without creating destination enrollment",
  async (quarter) => {
    await db.term.update({ where: { id: "source" }, data: { quarter } });
    await prepare(new Date("2090-11-01T02:00:00Z"));
    const result = await readPublicSignupTransition(db);
    expect(result.current).toMatchObject({ termId: "source", kind: "quarter" });
    expect(result.next).toMatchObject({
      label: quarter === "Q1" ? "2026–27 Q2" : "2026–27 Q4",
      opensAt: "2090-11-01T02:00:00.000Z",
      preparationValid: true,
      refresh: null,
    });
    expect(await db.term.count()).toBe(1);
    expect(await db.studentSurvey.count()).toBe(0);
  },
);

it("projects each audience's own current window and next opening independently", async () => {
  await db.term.update({
    where: { id: "source" },
    data: {
      tutorSignupEnabled: false,
      tutorSignupOpensAt: new Date("2026-09-02T02:00:00Z"),
      signupOpensAt: new Date("2026-09-03T02:00:00Z"),
    },
  });
  await prepare(new Date("2090-11-01T02:00:00Z"), "tutor");
  await prepare(new Date("2090-11-02T03:00:00Z"), "tutee");

  const tutor = await readPublicSignupTransition(db, "tutor");
  const tutee = await readPublicSignupTransition(db);
  expect(tutor.current).toMatchObject({
    termId: "source",
    window: { enabled: false, opensAt: new Date("2026-09-02T02:00:00Z") },
  });
  expect(tutee.current).toMatchObject({
    termId: "source",
    window: { enabled: false, opensAt: new Date("2026-09-03T02:00:00Z") },
  });
  expect(tutor.next).toMatchObject({
    label: "2026–27 Q2",
    opensAt: "2090-11-01T02:00:00.000Z",
    preparationValid: true,
  });
  expect(tutee.next).toMatchObject({
    label: "2026–27 Q2",
    opensAt: "2090-11-02T03:00:00.000Z",
    preparationValid: true,
  });
  expect(await db.term.count()).toBe(1);
  expect(await db.studentSurvey.count()).toBe(0);
  expect(await db.tutorApplication.count()).toBe(0);
});

it.each(["Q2", "Q4"] as const)(
  "does not announce an unrequested handoff from %s",
  async (quarter) => {
    await db.term.update({ where: { id: "source" }, data: { quarter } });
    expect((await readPublicSignupTransition(db)).next).toBeNull();
  },
);

it("does not present staged or applied semester transitions as a next-quarter opening", async () => {
  await db.programFeature.create({
    data: { key: "QUARTER_SYSTEM", enabled: true, pendingEnabled: false },
  });
  expect((await readPublicSignupTransition(db)).next).toBeNull();
  await db.programFeature.update({
    where: { key: "QUARTER_SYSTEM" },
    data: { enabled: false, pendingEnabled: null },
  });
  const result = await readPublicSignupTransition(db);
  expect(result.next).toBeNull();
  expect(result.current).toMatchObject({
    kind: "semester",
    label: "2026–27 S1",
  });
});

it.each(["tutor", "tutee"] as const)(
  "distinguishes absent %s preparation from an explicit clear and retains its destination controls",
  async (audience) => {
    await db.term.create({
      data: {
        schoolYear: "26-27",
        quarter: "Q2",
        name: "26-27 Q2",
        active: false,
        signupEnabled: false,
        signupOpensAt: new Date("2090-11-01T02:00:00Z"),
        signupClosesAt: new Date("2090-11-02T02:00:00Z"),
        signupPreviewUrl: "https://example.test/public-sheet",
        tutorSignupEnabled: false,
        tutorSignupOpensAt: new Date("2090-11-03T03:00:00Z"),
        tutorSignupClosesAt: new Date("2090-11-04T03:00:00Z"),
        tutorSignupPreviewUrl: "https://example.test/tutor-sheet",
      },
    });
    const tutor = audience === "tutor";
    const opening = tutor
      ? "2090-11-03T03:00:00.000Z"
      : "2090-11-01T02:00:00.000Z";
    const closing = tutor
      ? "2090-11-04T03:00:00.000Z"
      : "2090-11-02T02:00:00.000Z";
    const previewUrl = tutor
      ? "https://example.test/tutor-sheet"
      : "https://example.test/public-sheet";
    expect((await readPublicSignupTransition(db, audience)).next).toMatchObject(
      {
        opensAt: opening,
        enabled: false,
        closesAt: closing,
        previewUrl,
      },
    );
    await prepare(null, audience);
    expect((await readPublicSignupTransition(db, audience)).next).toMatchObject(
      {
        opensAt: null,
        enabled: false,
        closesAt: closing,
        previewUrl,
      },
    );
    expect(
      (await readPublicSignupTransition(db, tutor ? "tutee" : "tutor")).next
        ?.opensAt,
    ).toBe(tutor ? "2090-11-01T02:00:00.000Z" : "2090-11-03T03:00:00.000Z");
  },
);

it("publishes only allowlisted schedule fields and withdraws its promise on review drift", async () => {
  await prepare(new Date("2090-11-01T02:00:00Z"));
  const snapshot = await readNextRecruitment(db);
  await scheduleProgramRefresh(
    db,
    {
      confirm: "REFRESH",
      expectedTermId: "source",
      expectedPreparation: snapshot.refreshEvidence,
      expectedScheduleVersion: 0,
      executeAt: new Date("2090-11-01T01:00:00Z"),
    },
    head,
  );
  const scheduled = await readPublicSignupTransition(db);
  expect(scheduled.next?.refresh).toEqual({
    executeAt: "2090-11-01T01:00:00.000Z",
    state: "SCHEDULED",
    valid: true,
  });
  const json = JSON.stringify(scheduled);
  for (const privateField of [
    "expectedPreparation",
    "authorizedById",
    "authorizedByName",
    "blockedReason",
    "stagedFeatures",
    head.name,
    head.id,
  ])
    expect(json).not.toContain(privateField);
  await prepare(new Date("2090-11-01T03:00:00Z"));
  const blocked = await readPublicSignupTransition(db);
  expect(blocked.next?.refresh).toMatchObject({
    state: "BLOCKED",
    valid: false,
  });
  expect(
    publicSignupView(blocked, Date.parse(blocked.serverNow)),
  ).toMatchObject({
    state: "needsReview",
    opensAt: "2090-11-01T03:00:00.000Z",
  });
});

it("marks a preparation stale after a mode revision changes away and back", async () => {
  await prepare(new Date("2090-11-01T02:00:00Z"));
  await db.programFeature.create({
    data: {
      key: "QUARTER_SYSTEM",
      enabled: true,
      pendingEnabled: null,
      revision: 2,
    },
  });
  const result = await readPublicSignupTransition(db);
  expect(result.next?.preparationValid).toBe(false);
  expect(publicSignupView(result, Date.parse(result.serverNow))).toMatchObject({
    state: "needsReview",
    opensAt: null,
  });
});

it.each(["tutor", "tutee"] as const)(
  "does not present a %s opening prepared for semester Q3 as quarter Q2 configuration",
  async (audience) => {
    await db.term.update({
      where: { id: "source" },
      data: { tutorSignupEnabled: false },
    });
    await db.programFeature.create({
      data: {
        key: "QUARTER_SYSTEM",
        enabled: true,
        pendingEnabled: false,
        revision: 1,
      },
    });
    await prepare(new Date("2090-11-01T02:00:00Z"), audience);
    const prepared = (await readNextRecruitment(db)).preparations[audience];
    expect(prepared?.target).toMatchObject({
      destinationQuarter: "Q3",
      semesterMode: true,
    });

    await db.programFeature.update({
      where: { key: "QUARTER_SYSTEM" },
      data: { pendingEnabled: null, revision: { increment: 1 } },
    });
    const result = await readPublicSignupTransition(db, audience);
    expect(result.next).toMatchObject({
      label: "2026–27 Q2",
      preparationValid: false,
    });
    expect(
      publicSignupView(result, Date.parse(result.serverNow)),
    ).toMatchObject({
      label: "2026–27 Q2",
      state: "needsReview",
      opensAt: null,
    });
  },
);

it("does not let a historical cancelled semester-mode schedule poison valid next-quarter transitions (#1008)", async () => {
  await db.term.update({
    where: { id: "source" },
    data: { tutorSignupEnabled: false },
  });
  await db.programFeature.create({
    data: {
      key: "QUARTER_SYSTEM",
      enabled: true,
      pendingEnabled: false,
      revision: 1,
    },
  });
  const semesterSnapshot = await readNextRecruitment(db);
  const scheduled = await scheduleProgramRefresh(
    db,
    {
      confirm: "REFRESH",
      expectedTermId: "source",
      expectedPreparation: semesterSnapshot.refreshEvidence,
      expectedScheduleVersion: 0,
      executeAt: new Date("2090-11-01T01:00:00Z"),
    },
    head,
  );
  await cancelProgramRefresh(
    db,
    { id: scheduled.id, expectedVersion: scheduled.version },
    head,
  );

  // Revert back to quarter mode (Q1 -> Q2) and prepare valid Q2 openings.
  await db.programFeature.update({
    where: { key: "QUARTER_SYSTEM" },
    data: { pendingEnabled: null, revision: { increment: 1 } },
  });
  const tuteeOpening = new Date("2090-11-02T02:00:00Z");
  const tutorOpening = new Date("2090-11-01T02:00:00Z");
  await prepare(tuteeOpening, "tutee");
  await prepare(tutorOpening, "tutor");

  for (const [audience, opening] of [
    ["tutee", tuteeOpening],
    ["tutor", tutorOpening],
  ] as const) {
    const result = await readPublicSignupTransition(db, audience);
    expect(result.next).toMatchObject({
      label: "2026–27 Q2",
      opensAt: opening.toISOString(),
      preparationValid: true,
      refresh: null,
    });
    expect(
      publicSignupView(result, Date.parse(result.serverNow)),
    ).toMatchObject({
      label: "2026–27 Q2",
      state: "planned",
      opensAt: opening.toISOString(),
    });
  }
});

it("still labels a same-target cancelled schedule as cancelled and fails closed on a prior-target blocked schedule (#1008)", async () => {
  await prepare(new Date("2090-11-02T02:00:00Z"), "tutee");
  const q2Snapshot = await readNextRecruitment(db);
  const q2Schedule = await scheduleProgramRefresh(
    db,
    {
      confirm: "REFRESH",
      expectedTermId: "source",
      expectedPreparation: q2Snapshot.refreshEvidence,
      expectedScheduleVersion: 0,
      executeAt: new Date("2090-11-01T01:00:00Z"),
    },
    head,
  );
  await cancelProgramRefresh(
    db,
    { id: q2Schedule.id, expectedVersion: q2Schedule.version },
    head,
  );

  const sameTargetCancelled = await readPublicSignupTransition(db, "tutee");
  expect(sameTargetCancelled.next).toMatchObject({
    preparationValid: true,
    refresh: { state: "CANCELLED", valid: false },
  });
  expect(
    publicSignupView(
      sameTargetCancelled,
      Date.parse(sameTargetCancelled.serverNow),
    ),
  ).toMatchObject({
    state: "cancelled",
    opensAt: "2090-11-02T02:00:00.000Z",
  });

  // Switch to an unresolved BLOCKED schedule targeting Q3 semester mode.
  await db.scheduledProgramRefresh.update({
    where: { id: q2Schedule.id },
    data: {
      destinationQuarter: "Q3",
      semesterMode: true,
      state: "BLOCKED",
      blockedReason: "SCHEDULED_REFRESH_REVIEW_CHANGED",
    },
  });
  const priorTargetBlocked = await readPublicSignupTransition(db, "tutee");
  expect(priorTargetBlocked.next).toMatchObject({
    preparationValid: false,
    refresh: { state: "BLOCKED", valid: false },
  });
  expect(
    publicSignupView(
      priorTargetBlocked,
      Date.parse(priorTargetBlocked.serverNow),
    ),
  ).toMatchObject({
    state: "needsReview",
    opensAt: null,
  });
});

function gate() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release };
}

function observeReadOnlySnapshot(baseDb: DomainDb) {
  const observed: Array<{
    isolationLevel?: Prisma.TransactionIsolationLevel;
    pgIsolation: string;
    pgReadOnly: string;
  }> = [];
  const wrapped = new Proxy(baseDb, {
    get(target, key) {
      if (key === "$transaction") {
        return (
          fn: (tx: TransactionDb) => Promise<unknown>,
          options?: {
            isolationLevel?: Prisma.TransactionIsolationLevel;
            timeout?: number;
            maxWait?: number;
          },
        ) =>
          (target as typeof db).$transaction(async (tx) => {
            const result = await fn(tx);
            const [settings] = await tx.$queryRaw<
              { iso: string; ro: string }[]
            >`SELECT current_setting('transaction_isolation') AS iso, current_setting('transaction_read_only') AS ro`;
            observed.push({
              isolationLevel: options?.isolationLevel,
              pgIsolation: settings!.iso,
              pgReadOnly: settings!.ro,
            });
            return result;
          }, options);
      }
      const value: unknown = Reflect.get(target, key);
      const bound: unknown =
        typeof value === "function"
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      return bound;
    },
  });
  return { wrapped, observed };
}

it.each(["Q1", "Q3"] as const)(
  "runs readPublicSignupTransition, readPublicRefreshSchedule, readRefreshSchedule, and readNextRecruitment lock-free in RepeatableRead READ ONLY snapshots for %s (#1321)",
  async (quarter) => {
    await db.term.update({ where: { id: "source" }, data: { quarter } });
    await prepare(new Date("2090-11-01T02:00:00Z"), "tutee");
    await prepare(new Date("2090-11-02T03:00:00Z"), "tutor");
    const snapshot = await readNextRecruitment(db);
    const scheduled = await scheduleProgramRefresh(
      db,
      {
        confirm: "REFRESH",
        expectedTermId: "source",
        expectedPreparation: snapshot.refreshEvidence,
        expectedScheduleVersion: 0,
        executeAt: new Date("2090-11-01T01:00:00Z"),
      },
      head,
    );

    const expectedNextLabel = quarter === "Q1" ? "2026–27 Q2" : "2026–27 Q4";
    const expectedDestQuarter = quarter === "Q1" ? "Q2" : "Q4";

    const locksHeld = gate();
    const releaseLocks = gate();
    const holder = db
      .$transaction(
        async (tx) => {
          // Hold every exclusive lock that program writers acquire so any read
          // helper still taking advisory or row locks blocks or hits lock_timeout.
          await lockEntity(tx, "program:period");
          await lockEntity(tx, "program-timezone");
          await tx.$queryRaw`SELECT "id" FROM "Term" WHERE "active" = true ORDER BY "id" FOR UPDATE`;
          await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${head.id} FOR UPDATE`;
          locksHeld.release();
          await releaseLocks.ready;
        },
        { timeout: 10_000 },
      )
      .then(
        () => ({ status: "fulfilled" as const }),
        (reason: unknown) => {
          locksHeld.release();
          return { status: "rejected" as const, reason };
        },
      );

    let holderResult: { status: "fulfilled" } | { status: "rejected"; reason: unknown };
    try {
      await locksHeld.ready;

      // 1. Standalone calls must each open a RepeatableRead READ ONLY snapshot
      //    and complete immediately while all 4 exclusive locks are held.
      const { wrapped, observed } = observeReadOnlySnapshot(db);
      const tutee = await readPublicSignupTransition(wrapped, "tutee");
      const tutor = await readPublicSignupTransition(wrapped, "tutor");
      const pubSchedule = await readPublicRefreshSchedule(wrapped, "source");
      const adminSchedule = await readRefreshSchedule(wrapped);
      const adminScheduleById = await readRefreshSchedule(wrapped, scheduled.id);
      const nextSnapshot = await readNextRecruitment(wrapped);
      const reviewCheck = await processScheduledRefresh(wrapped, scheduled.id, {
        reviewOnly: true,
      });

      expect(tutee.next).toMatchObject({
        label: expectedNextLabel,
        opensAt: "2090-11-01T02:00:00.000Z",
        preparationValid: true,
        refresh: {
          executeAt: "2090-11-01T01:00:00.000Z",
          state: "SCHEDULED",
          valid: true,
        },
      });
      expect(tutor.next).toMatchObject({
        label: expectedNextLabel,
        opensAt: "2090-11-02T03:00:00.000Z",
        preparationValid: true,
        refresh: {
          executeAt: "2090-11-01T01:00:00.000Z",
          state: "SCHEDULED",
          valid: true,
        },
      });
      expect(pubSchedule).toMatchObject({
        sourceTermId: "source",
        destinationQuarter: expectedDestQuarter,
        state: "SCHEDULED",
        valid: true,
      });
      expect(adminSchedule).toMatchObject({
        activeSourceTermId: "source",
        schedule: { id: scheduled.id, state: "SCHEDULED", blockedReason: null },
      });
      expect(adminScheduleById).toMatchObject({
        activeSourceTermId: "source",
        schedule: { id: scheduled.id, state: "SCHEDULED", blockedReason: null },
      });
      expect(nextSnapshot.target.destinationQuarter).toBe(expectedDestQuarter);
      expect(reviewCheck).toBeNull();

      expect(observed).toHaveLength(7);
      for (const entry of observed) {
        expect(entry).toEqual({
          isolationLevel: "RepeatableRead",
          pgIsolation: "repeatable read",
          pgReadOnly: "on",
        });
      }

      // 2. Composed calls inside a caller-owned RepeatableRead READ ONLY
      //    transaction with a tight lock_timeout must also complete without blocking.
      await inTransaction(
        db,
        async (tx) => {
          await tx.$executeRaw`SET TRANSACTION READ ONLY`;
          await tx.$executeRawUnsafe("SET LOCAL lock_timeout = '150ms'");
          const composedTransition = await readPublicSignupTransition(tx, "tutee");
          const composedPublic = await readPublicRefreshSchedule(tx, "source");
          const composedAdmin = await readRefreshSchedule(tx);
          const composedNext = await readNextRecruitment(tx);
          expect(composedTransition.next?.refresh).toMatchObject({
            state: "SCHEDULED",
            valid: true,
          });
          expect(composedPublic).toMatchObject({ state: "SCHEDULED", valid: true });
          expect(composedAdmin.schedule).toMatchObject({
            id: scheduled.id,
            state: "SCHEDULED",
            blockedReason: null,
          });
          expect(composedNext.target.destinationQuarter).toBe(expectedDestQuarter);
        },
        { isolationLevel: "RepeatableRead" },
      );
    } finally {
      releaseLocks.release();
      holderResult = await holder;
    }
    expect(holderResult).toMatchObject({ status: "fulfilled" });
  },
);

it("projects stale review drift, revoked Head authority, and missing schedules identically without locks or mutations (#1321)", async () => {
  // Missing schedule
  expect(await readPublicRefreshSchedule(db, "source")).toBeNull();
  expect(await readRefreshSchedule(db)).toMatchObject({
    schedule: null,
    activeSourceTermId: "source",
  });
  expect((await readPublicSignupTransition(db)).next?.refresh).toBeNull();

  await prepare(new Date("2090-11-01T02:00:00Z"), "tutee");
  const snapshot = await readNextRecruitment(db);
  const scheduled = await scheduleProgramRefresh(
    db,
    {
      confirm: "REFRESH",
      expectedTermId: "source",
      expectedPreparation: snapshot.refreshEvidence,
      expectedScheduleVersion: 0,
      executeAt: new Date("2090-11-01T01:00:00Z"),
    },
    head,
  );

  // Revoke Head authority away and back (increments refreshAuthorityRevision)
  await db.user.update({ where: { id: head.id }, data: { role: "ADMIN" } });
  await db.user.update({ where: { id: head.id }, data: { role: "HEAD" } });

  // Hold exclusive User + Term + advisory locks while verifying projection semantics
  const locksHeld = gate();
  const releaseLocks = gate();
  const holder = db
    .$transaction(
      async (tx) => {
        await lockEntity(tx, "program:period");
        await lockEntity(tx, "program-timezone");
        await tx.$queryRaw`SELECT "id" FROM "Term" WHERE "active" = true ORDER BY "id" FOR UPDATE`;
        await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${head.id} FOR UPDATE`;
        locksHeld.release();
        await releaseLocks.ready;
      },
      { timeout: 10_000 },
    )
    .then(
      () => ({ status: "fulfilled" as const }),
      (reason: unknown) => {
        locksHeld.release();
        return { status: "rejected" as const, reason };
      },
    );

  let holderResult: { status: "fulfilled" } | { status: "rejected"; reason: unknown };
  try {
    await locksHeld.ready;
    expect(await readRefreshSchedule(db)).toMatchObject({
      schedule: {
        id: scheduled.id,
        state: "BLOCKED",
        blockedReason: "SCHEDULED_REFRESH_HEAD_CHANGED",
      },
    });
    expect(await readPublicRefreshSchedule(db, "source")).toMatchObject({
      state: "BLOCKED",
      valid: false,
    });
    expect((await readPublicSignupTransition(db)).next?.refresh).toMatchObject({
      state: "BLOCKED",
      valid: false,
    });
  } finally {
    releaseLocks.release();
    holderResult = await holder;
  }
  expect(holderResult).toMatchObject({ status: "fulfilled" });

  // Stored schedule must remain untouched by read-only projections
  expect(
    (
      await db.scheduledProgramRefresh.findUniqueOrThrow({
        where: { id: scheduled.id },
      })
    ).state,
  ).toBe("SCHEDULED");

  // Re-schedule with the current Head authority, then cause review drift
  const freshSnapshot = await readNextRecruitment(db);
  const renewed = await scheduleProgramRefresh(
    db,
    {
      confirm: "REFRESH",
      expectedTermId: "source",
      expectedPreparation: freshSnapshot.refreshEvidence,
      expectedScheduleVersion: scheduled.version,
      executeAt: new Date("2090-11-01T01:00:00Z"),
    },
    head,
  );
  await prepare(new Date("2090-11-01T03:00:00Z"), "tutee");

  expect(await readRefreshSchedule(db)).toMatchObject({
    schedule: {
      id: renewed.id,
      state: "BLOCKED",
      blockedReason: "SCHEDULED_REFRESH_REVIEW_CHANGED",
    },
  });
  expect(await readPublicRefreshSchedule(db, "source")).toMatchObject({
    state: "BLOCKED",
    valid: false,
  });
  expect((await readPublicSignupTransition(db)).next?.refresh).toMatchObject({
    state: "BLOCKED",
    valid: false,
  });
  expect(
    (
      await db.scheduledProgramRefresh.findUniqueOrThrow({
        where: { id: renewed.id },
      })
    ).state,
  ).toBe("SCHEDULED");
});

it("skips SET TRANSACTION READ ONLY when composed inside a caller-owned read-write transaction or databaseScope (#1321)", async () => {
  await inTransaction(
    db,
    async (tx) => {
      await readPublicSignupTransition(tx);
      await readPublicRefreshSchedule(tx, "source");
      await readRefreshSchedule(tx);
      await readNextRecruitment(tx);
      // Caller-owned read-write transaction must remain writable after read helpers.
      await tx.programSettings.upsert({
        where: { id: "program" },
        create: { id: "program", timeZone: "Asia/Shanghai" },
        update: { timeZone: "Asia/Shanghai" },
      });
    },
    { isolationLevel: "RepeatableRead" },
  );

  await inTransaction(
    db,
    async (tx) => {
      await databaseScope.run(tx, async () => {
        await readPublicSignupTransition(db);
        await readPublicRefreshSchedule(db, "source");
        await readRefreshSchedule(db);
        await readNextRecruitment(db);
      });
      await tx.programSettings.update({
        where: { id: "program" },
        data: { timeZone: "Asia/Shanghai" },
      });
    },
    { isolationLevel: "RepeatableRead" },
  );
});
