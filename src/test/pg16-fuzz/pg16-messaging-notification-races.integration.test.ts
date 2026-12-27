import { createHash, randomUUID } from "node:crypto";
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
  type MockInstance,
} from "vitest";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { notificationCategories } from "~/lib/notification-categories";
import { createCaller } from "~/server/api/root";
import { db } from "~/server/db";
import { databaseScope } from "~/server/db-scope";
import { admitIdentityNotice } from "~/server/email/identity-notice-admission";
import { deliverNotifications } from "~/server/email/notification-delivery";
import { submitRequestAppeal } from "~/server/email/request-appeal";
import { requestAppealToken } from "~/server/email/request-appeal-token";
import { emailSender, type EmailSender } from "~/server/email/sender";
import {
  isLockDagEnforcementEnabled,
  LockDagViolationError,
} from "~/server/lock-dag";
import { markDirectMessageRead } from "~/server/messaging/send";
import { walkErrorChain } from "~/server/pg-errors";
import { currentPolicy } from "~/server/policy-acceptance";
import { getNameFieldPolicy } from "~/server/program/name-fields";
import { getProfilePolicy } from "~/server/program/profile-policy";
import {
  cancelRecoveryDeliveryEffects,
  inspectRecoveryDeliveryEffects,
  withRecoveryDeliverySource,
} from "~/server/recovery/delivery-effects";
import { setSignupInvalidity } from "~/server/request-invalidity";
import { remindUpcomingSchoolCalendar } from "~/server/school-calendar-notifications";
import { ensureSessionPlanningWindow } from "~/server/session-planning";
import {
  inTransaction,
  type TransactionDb,
} from "~/server/transactions";
import { resetTestDatabase } from "~/test/db-reset";
import { hashPasswordForTest } from "~/test/password-fixture";

// ============================================================================
// Synchronization Barriers, SQL Overlap Observation, and Error Oracles
// ============================================================================

const TEST_PASSWORD = "Pg16MessagingRacesPassword123!";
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

function makeSession(params: {
  id: string;
  role: Session["role"];
  name: string;
  email: string;
  tutorId?: string | null;
  historyAccessRevision?: number;
}): Session {
  return {
    user: { id: params.id, name: params.name, email: params.email },
    role: params.role,
    tutorId: params.tutorId ?? null,
    historyAccessRevision: params.historyAccessRevision ?? 0,
    expires: "2099-01-01T00:00:00.000Z",
  };
}

function callerFor(session: Session, database: typeof db = db) {
  return createCaller({ db: database, session, headers: new Headers() });
}

function buildNotificationLockPayload(
  overrides: Partial<
    Record<
      (typeof notificationCategories)[number],
      { badgeLocked?: boolean; emailLocked?: boolean }
    >
  > = {},
) {
  return notificationCategories.map((category) => ({
    category,
    badgeLocked:
      category === "reminders"
        ? false
        : (overrides[category]?.badgeLocked ?? false),
    emailLocked: overrides[category]?.emailLocked ?? false,
  }));
}

// ============================================================================
// Test Suite Setup
// ============================================================================

let sendSpy: MockInstance<EmailSender["send"]>;

beforeEach(async () => {
  await resetTestDatabase(db);
  (
    globalThis as { rateLimitStore?: Map<string, unknown> }
  ).rateLimitStore?.clear();
  vi.stubEnv("AUTH_URL", "https://school.example.test");
  vi.stubEnv("AUTH_SECRET", "pg16-messaging-notification-races-secret");
  sendSpy = vi.spyOn(emailSender, "send").mockResolvedValue(undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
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
// Suite: Messaging, Moderation, Read-Receipts, Notifications & Email Outbox Races
// ============================================================================

describe("PG16 Messaging, Notification & Email Outbox Concurrency Barriers", () => {
  it("1. deliverNotifications / admitIdentityNotice vs program.setNotificationLocks unlock race withholds mail for opted-out user", async () => {
    expect(isLockDagEnforcementEnabled()).toBe(true);
    const now = new Date();
    await db.programSettings.upsert({
      where: { id: "program" },
      create: {
        id: "program",
        emailNotificationsEnabled: true,
        notificationLocks: {
          messages: { badgeLocked: false, emailLocked: true },
        },
      },
      update: {
        emailNotificationsEnabled: true,
        notificationLocks: {
          messages: { badgeLocked: false, emailLocked: true },
        },
      },
    });
    const headSession = makeSession({
      id: "lock-race-head",
      role: "HEAD",
      name: "Head Admin",
      email: "lock-race-head@example.test",
    });
    await db.user.createMany({
      data: [
        {
          id: headSession.user.id,
          name: headSession.user.name,
          email: headSession.user.email!,
          role: "HEAD",
          emailVerifiedAt: now,
          passwordHash: TEST_PASSWORD_HASH,
        },
        {
          id: "lock-race-student",
          name: "Opted Out Student",
          email: "lock-race-student@example.test",
          role: "STUDENT",
          emailVerifiedAt: now,
          emailMessages: false,
          emailInfo: false,
          emailSecondaryRecipients: false,
        },
      ],
    });
    await db.notificationPreference.create({
      data: {
        userId: "lock-race-student",
        category: "messages",
        badgeEnabled: true,
        emailEnabled: false,
      },
    });

    // Queue a message_received delivery while messages.emailLocked === true.
    await db.notification.create({
      data: {
        userId: "lock-race-student",
        event: "message_received",
        title: "New private message",
        link: "/messages",
      },
    });
    const queued = await db.emailDelivery.findFirstOrThrow({
      where: { userId: "lock-race-student", category: "messages" },
    });

    // Simulate the exact TOCTOU window: worker leased the row and passed preflight
    // while messages.emailLocked was true, then program.setNotificationLocks commits
    // the unlock before admitIdentityNotice enters its transaction.
    const leaseUntil = new Date(Date.now() + 300_000);
    await db.emailDelivery.update({
      where: { id: queued.id },
      data: { leaseUntil },
    });

    const unlockInput = {
      expectedCategories: buildNotificationLockPayload({
        messages: { emailLocked: true },
      }),
      categories: buildNotificationLockPayload({
        messages: { emailLocked: false },
      }),
    };
    const unlockCommitted = createGate<void>();
    const observedUnlockDb = observedDatabase((q) => {
      if (
        q.phase === "after" &&
        isAdvisoryLockSql(q, "email-notifications-setting")
      ) {
        unlockCommitted.resolve();
      }
    });

    const unlockPromise = callerFor(
      headSession,
      observedUnlockDb,
    ).program.setNotificationLocks(unlockInput);
    await withDeadline(unlockCommitted.promise, "setNotificationLocks acquired lock");
    await unlockPromise;

    const admitted = await admitIdentityNotice(
      db,
      queued.id,
      leaseUntil,
      null,
      { requireProgramSettings: true },
    );
    expect(admitted).toBeNull();
    expect(sendSpy).not.toHaveBeenCalled();
    expect(
      await db.emailDelivery.findUniqueOrThrow({ where: { id: queued.id } }),
    ).toMatchObject({ status: "CANCELLED", attempts: 0, leaseUntil: null });

    // Also race full deliverNotifications() vs re-lock -> unlock at a synchronized barrier.
    await callerFor(headSession).program.setNotificationLocks({
      expectedCategories: unlockInput.categories,
      categories: unlockInput.expectedCategories,
    });
    await db.notification.create({
      data: {
        userId: "lock-race-student",
        event: "message_received",
        title: "Second private message",
        link: "/messages",
      },
    });
    const secondRow = await db.emailDelivery.findFirstOrThrow({
      where: {
        userId: "lock-race-student",
        category: "messages",
        status: "PENDING",
      },
    });
    const barrierResults = await runAtBarrier([
      () => callerFor(headSession).program.setNotificationLocks(unlockInput),
      () => deliverNotifications(10),
    ]);
    assertNoConcurrencyHazards(
      barrierResults,
      "deliverNotifications vs setNotificationLocks barrier",
    );
    expect(barrierResults.every((r) => r.status === "fulfilled")).toBe(true);

    // After unlock is committed, another notification must never deliver to the opted-out user.
    const countBeforePostUnlock = sendSpy.mock.calls.length;
    await db.emailDelivery.create({
      data: {
        userId: "lock-race-student",
        recipient: "lock-race-student@example.test",
        category: "messages",
        preferenceTopic: "messages",
        event: "message_received",
        destination: "/messages",
        status: "PENDING",
      },
    });
    await deliverNotifications(10);
    expect(sendSpy.mock.calls.length).toBe(countBeforePostUnlock);
    const secondAfter = await db.emailDelivery.findUniqueOrThrow({
      where: { id: secondRow.id },
    });
    expect(["SENT", "SKIPPED", "CANCELLED"]).toContain(secondAfter.status);
  }, 20_000);

  it("2. deliverNotifications / admitIdentityNotice vs admin.setUserRole(STUDENT) reviewer demotion race blocks review and /admin mail", async () => {
    expect(isLockDagEnforcementEnabled()).toBe(true);
    const now = new Date();
    await db.programSettings.upsert({
      where: { id: "program" },
      create: { id: "program", emailNotificationsEnabled: true },
      update: { emailNotificationsEnabled: true, notificationLocks: {} },
    });
    const headSession = makeSession({
      id: "demote-race-head",
      role: "HEAD",
      name: "Head User",
      email: "demote-race-head@example.test",
    });
    await db.user.createMany({
      data: [
        {
          id: headSession.user.id,
          name: headSession.user.name,
          email: headSession.user.email!,
          role: "HEAD",
          emailVerifiedAt: now,
          passwordHash: TEST_PASSWORD_HASH,
        },
        {
          id: "demote-race-reviewer",
          name: "Former Reviewer",
          email: "demote-race-reviewer@example.test",
          role: "ADMIN",
          emailVerifiedAt: now,
          emailReviewRequests: true,
          emailInfo: true,
          emailSecondaryRecipients: false,
        },
      ],
    });

    const leaseUntil = new Date(Date.now() + 300_000);
    const reviewRow = await db.emailDelivery.create({
      data: {
        userId: "demote-race-reviewer",
        recipient: "demote-race-reviewer@example.test",
        category: "review",
        preferenceTopic: "reviews",
        event: "crew_application_pending",
        destination: "/admin/crew-review#application-1",
        context: {
          emailDetail: {
            en: "Alex applied to join the crew.",
            zh: "Alex 申请加入巡查队。",
          },
        },
        status: "PENDING",
        leaseUntil,
      },
    });
    const adminDetailRow = await db.emailDelivery.create({
      data: {
        userId: "demote-race-reviewer",
        recipient: "demote-race-reviewer@example.test",
        category: "info",
        preferenceTopic: "applications",
        event: "qualification_requested",
        destination: "/admin/qualifications#request-1",
        context: {
          emailDetail: {
            en: "A tutor requested subject qualification review.",
            zh: "有辅导伙伴提交了科目资质审核请求。",
          },
        },
        status: "PENDING",
        leaseUntil,
      },
    });

    // Demote reviewer to STUDENT before transport admission commits.
    await callerFor(headSession).admin.setUserRole({
      userId: "demote-race-reviewer",
      role: "STUDENT",
      confirmPassword: TEST_PASSWORD,
    });

    // Both leased rows MUST be withheld inside admitIdentityNotice's transaction.
    expect(
      await admitIdentityNotice(db, reviewRow.id, leaseUntil, null, {
        requireProgramSettings: true,
      }),
    ).toBeNull();
    expect(
      await admitIdentityNotice(db, adminDetailRow.id, leaseUntil, null, {
        requireProgramSettings: true,
      }),
    ).toBeNull();
    expect(sendSpy).not.toHaveBeenCalled();

    const [reviewAfter, detailAfter] = await Promise.all([
      db.emailDelivery.findUniqueOrThrow({ where: { id: reviewRow.id } }),
      db.emailDelivery.findUniqueOrThrow({ where: { id: adminDetailRow.id } }),
    ]);
    expect(reviewAfter).toMatchObject({
      status: "CANCELLED",
      attempts: 0,
      leaseUntil: null,
    });
    expect(detailAfter).toMatchObject({
      status: "CANCELLED",
      attempts: 0,
      leaseUntil: null,
    });

    // Also run a concurrent barrier: promote back to ADMIN, queue fresh review + /admin rows,
    // then race admin.setUserRole(STUDENT) against deliverNotifications(10).
    await callerFor(headSession).admin.setUserRole({
      userId: "demote-race-reviewer",
      role: "ADMIN",
      confirmPassword: TEST_PASSWORD,
    });
    await db.emailDelivery.deleteMany({
      where: { userId: "demote-race-reviewer" },
    });
    const racingReview = await db.emailDelivery.create({
      data: {
        userId: "demote-race-reviewer",
        recipient: "demote-race-reviewer@example.test",
        category: "review",
        preferenceTopic: "reviews",
        event: "crew_application_pending",
        destination: "/admin/crew-review#application-2",
        context: {
          emailDetail: {
            en: "Jordan applied to join the crew.",
            zh: "Jordan 申请加入巡查队。",
          },
        },
        status: "PENDING",
      },
    });

    const results = await runAtBarrier([
      () =>
        callerFor(headSession).admin.setUserRole({
          userId: "demote-race-reviewer",
          role: "STUDENT",
          confirmPassword: TEST_PASSWORD,
        }),
      () => deliverNotifications(10),
    ]);
    assertNoConcurrencyHazards(
      results,
      "deliverNotifications vs setUserRole(STUDENT) barrier",
    );
    expect(results.every((r) => r.status === "fulfilled")).toBe(true);

    // Post-demotion: any newly queued review or detailed /admin mail MUST be SKIPPED
    // (a separate essential security role-change alert from setUserRole may still deliver).
    const postDemotionRow = await db.emailDelivery.create({
      data: {
        userId: "demote-race-reviewer",
        recipient: "demote-race-reviewer@example.test",
        category: "review",
        preferenceTopic: "reviews",
        event: "crew_application_pending",
        destination: "/admin/crew-review#application-3",
        context: {
          emailDetail: {
            en: "Taylor applied to join the crew.",
            zh: "Taylor 申请加入巡查队。",
          },
        },
        status: "PENDING",
      },
    });
    const sendsBeforePostDemotion = sendSpy.mock.calls.length;
    await deliverNotifications(10);
    const postDemotionReviewSends = sendSpy.mock.calls
      .slice(sendsBeforePostDemotion)
      .filter((call) => {
        const msg = call[0] as { messageId?: string; subject?: string } | undefined;
        return (
          Boolean(msg?.messageId?.includes(postDemotionRow.id)) ||
          /crew|review/i.test(msg?.subject ?? "")
        );
      });
    expect(postDemotionReviewSends).toHaveLength(0);
    expect(
      (
        await db.emailDelivery.findUniqueOrThrow({
          where: { id: postDemotionRow.id },
        })
      ).status,
    ).toBe("SKIPPED");
    expect(
      (
        await db.emailDelivery.findUniqueOrThrow({
          where: { id: racingReview.id },
        })
      ).status,
    ).toMatch(/^(SENT|SKIPPED|CANCELLED)$/);
  }, 20_000);

  it("3. deliverNotifications vs program.setEmailNotifications({ enabled: true }) + messaging.send never destroys post-enablement mail", async () => {
    expect(isLockDagEnforcementEnabled()).toBe(true);
    const now = new Date();
    await db.programSettings.upsert({
      where: { id: "program" },
      create: { id: "program", emailNotificationsEnabled: false },
      update: { emailNotificationsEnabled: false, notificationLocks: {} },
    });
    const headSession = makeSession({
      id: "enable-race-head",
      role: "HEAD",
      name: "Head Enabler",
      email: "enable-race-head@example.test",
    });
    await db.user.createMany({
      data: [
        {
          id: headSession.user.id,
          name: headSession.user.name,
          email: headSession.user.email!,
          role: "HEAD",
          emailVerifiedAt: now,
        },
        {
          id: "enable-race-alice",
          name: "Alice Recipient",
          email: "enable-race-alice@example.test",
          role: "STUDENT",
          emailVerifiedAt: now,
          emailMessages: true,
          emailInfo: true,
          emailSecondaryRecipients: false,
        },
      ],
    });
    // Pre-existing actionable PENDING row so deliverNotifications enters its
    // email-notifications-setting check-and-skip transaction instead of returning early.
    await db.emailDelivery.create({
      data: {
        id: "pre-enable-stale-info",
        userId: "enable-race-alice",
        recipient: "enable-race-alice@example.test",
        category: "info",
        event: "program_update",
        status: "PENDING",
      },
    });

    // Deterministic PG16 advisory-lock barrier:
    // Hold email-notifications-setting inside setEmailNotifications(true) BEFORE it commits,
    // launch deliverNotifications() concurrently and wait until PG16 reports a backend blocked
    // on our lock (proving deliverNotifications actually serializes on email-notifications-setting),
    // then release setEmailNotifications(true) and immediately send a post-enablement DM.
    const lockHeld = createGate<void>();
    const releaseEnable = createGate<void>();

    const observedEnableDb = observedDatabase(async (q) => {
      if (
        q.phase === "after" &&
        isAdvisoryLockSql(q, "email-notifications-setting")
      ) {
        lockHeld.resolve();
        await withDeadline(
          releaseEnable.promise,
          "release setEmailNotifications after observing deliverNotifications waiting",
        );
      }
    });

    const enablePromise = callerFor(
      headSession,
      observedEnableDb,
    ).program.setEmailNotifications({
      enabled: true,
      expectedEnabled: false,
    });

    await withDeadline(
      lockHeld.promise,
      "setEmailNotifications acquiring setting lock",
    );

    const deliverPromise = deliverNotifications(10);

    // Wait briefly until deliverNotifications enters its transaction and blocks on
    // email-notifications-setting (observable in pg_locks as an ungranted advisory lock).
    const waitDeadline = Date.now() + 3_000;
    let sawBlockedWorker = false;
    while (Date.now() < waitDeadline && !sawBlockedWorker) {
      const waiting = await db.$queryRaw<Array<{ count: number }>>`
        SELECT count(*)::int AS count
        FROM pg_locks
        WHERE locktype = 'advisory' AND granted = false`;
      if ((waiting[0]?.count ?? 0) > 0) {
        sawBlockedWorker = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    expect(sawBlockedWorker).toBe(true);

    releaseEnable.resolve();
    const enableOutcome = await Promise.allSettled([enablePromise]);
    assertNoConcurrencyHazards(enableOutcome, "setEmailNotifications enable");
    expect(enableOutcome[0]?.status).toBe("fulfilled");

    // Immediately queue a post-enablement DM via messaging.send while deliverNotifications
    // wakes up and runs its batch!
    await callerFor(headSession).messaging.send({
      recipientIds: ["enable-race-alice"],
      body: "Post-enablement private message",
      clientKey: randomUUID(),
      disclosureVersion: 1,
    });

    const deliverOutcome = await Promise.allSettled([deliverPromise]);
    assertNoConcurrencyHazards(
      deliverOutcome,
      "deliverNotifications during enable",
    );
    expect(deliverOutcome[0]?.status).toBe("fulfilled");

    const postEnableRow = await db.emailDelivery.findFirstOrThrow({
      where: {
        userId: "enable-race-alice",
        category: "messages",
        event: "message_received",
      },
    });
    // The post-enablement row MUST NEVER have been destroyed to SKIPPED!
    expect(postEnableRow.status).not.toBe("SKIPPED");
    expect(["PENDING", "SENT"]).toContain(postEnableRow.status);

    // Drain any remaining PENDING row and verify delivery succeeds.
    await deliverNotifications(10);
    const finalRow = await db.emailDelivery.findUniqueOrThrow({
      where: { id: postEnableRow.id },
    });
    expect(finalRow.status).toBe("SENT");
    expect(
      sendSpy.mock.calls.some(
        ([msg]) =>
          msg.to === "enable-race-alice@example.test" &&
          msg.messageId ===
            `<account-notice-${postEnableRow.id}@shbs-notifications>`,
      ),
    ).toBe(true);

    // Round 2: Synchronized barrier racing deliverNotifications() directly against
    // OFF -> ON enablement followed immediately by a second messaging.send.
    await callerFor(headSession).program.setEmailNotifications({
      enabled: false,
      expectedEnabled: true,
    });
    await db.emailDelivery.create({
      data: {
        id: "pre-enable-stale-info-round2",
        userId: "enable-race-alice",
        recipient: "enable-race-alice@example.test",
        category: "info",
        event: "program_update",
        status: "PENDING",
      },
    });
    const round2Key = randomUUID();
    const round2Barrier = await runAtBarrier([
      () => deliverNotifications(10),
      async () => {
        await callerFor(headSession).program.setEmailNotifications({
          enabled: true,
          expectedEnabled: false,
        });
        await callerFor(headSession).messaging.send({
          recipientIds: ["enable-race-alice"],
          body: "Round 2 post-enablement message",
          clientKey: round2Key,
          disclosureVersion: 1,
        });
      },
    ]);
    assertNoConcurrencyHazards(
      round2Barrier,
      "round 2 deliverNotifications vs enable + messaging.send barrier",
    );
    expect(round2Barrier.every((r) => r.status === "fulfilled")).toBe(true);

    const round2Rows = await db.emailDelivery.findMany({
      where: {
        userId: "enable-race-alice",
        category: "messages",
        event: "message_received",
        id: { not: postEnableRow.id },
      },
    });
    expect(round2Rows).toHaveLength(1);
    expect(round2Rows[0]!.status).not.toBe("SKIPPED");
    await deliverNotifications(10);
    expect(
      (
        await db.emailDelivery.findUniqueOrThrow({
          where: { id: round2Rows[0]!.id },
        })
      ).status,
    ).toBe("SENT");
  }, 20_000);

  it("4. submitRequestAppeal (kind: 'signup') vs program.setProfilePolicy & program.setNameFields produces zero PG16 40P01 AB-BA deadlocks", async () => {
    expect(isLockDagEnforcementEnabled()).toBe(true);
    const now = new Date();
    await db.programSettings.upsert({
      where: { id: "program" },
      create: { id: "program", emailNotificationsEnabled: true },
      update: { emailNotificationsEnabled: true },
    });
    await db.term.create({
      data: {
        id: "appeal-race-term",
        schoolYear: "26-27",
        quarter: "Q1",
        name: "Appeal Race Term",
        active: true,
      },
    });
    const headSession = makeSession({
      id: "appeal-race-head",
      role: "HEAD",
      name: "Appeal Head",
      email: "appeal-race-head@example.test",
    });
    const adminSession = makeSession({
      id: "appeal-race-admin",
      role: "ADMIN",
      name: "Appeal Admin",
      email: "appeal-race-admin@example.test",
    });
    await db.user.createMany({
      data: [
        {
          id: headSession.user.id,
          name: headSession.user.name,
          email: headSession.user.email!,
          role: "HEAD",
          emailVerifiedAt: now,
        },
        {
          id: adminSession.user.id,
          name: adminSession.user.name,
          email: adminSession.user.email!,
          role: "ADMIN",
          emailVerifiedAt: now,
        },
      ],
    });

    const createFlaggedLegacySignup = async (suffix: string) => {
      const tutee = await db.tutee.create({
        data: {
          englishName: `Legacy Applicant ${suffix}`,
          email: `legacy-applicant-${suffix}@example.test`,
          signupSource: "SELF_SERVICE",
          status: "PENDING",
          signupSubmittedAt: now,
        },
      });
      await setSignupInvalidity(
        db,
        {
          id: tutee.id,
          invalid: true,
          reason: "Missing contact details",
          expectedInvalidityVersion: 0,
        },
        { id: adminSession.user.id, name: adminSession.user.name },
      );
      const notice = await db.emailDelivery.findFirstOrThrow({
        where: {
          requestKind: "signup",
          requestId: tutee.id,
          requestInvalid: true,
        },
      });
      return {
        tutee,
        notice,
        token: requestAppealToken(notice.id, notice.createdAt),
      };
    };

    // Round 1: Deterministic overlap holding identity:username-namespace inside
    // submitRequestAppeal while setProfilePolicy and setNameFields contend on the same lock.
    const signup1 = await createFlaggedLegacySignup("round1");
    const observedLocks: string[] = [];
    const appealNamespaceHeld = createGate<void>();
    const policyRequestedNamespace = createGate<void>();

    const observedAppealDb = observedDatabase(async (q) => {
      if (q.phase === "before" && q.sql.includes("pg_advisory_xact_lock")) {
        const key = q.parameters.find((p): p is string => typeof p === "string");
        if (key) observedLocks.push(key);
      }
      if (
        q.phase === "after" &&
        isAdvisoryLockSql(q, "identity:username-namespace")
      ) {
        appealNamespaceHeld.resolve();
        await withDeadline(
          policyRequestedNamespace.promise,
          "setProfilePolicy requesting identity:username-namespace",
        );
      }
    });
    const observedPolicyDb = observedDatabase((q) => {
      if (
        q.phase === "before" &&
        isAdvisoryLockSql(q, "identity:username-namespace")
      ) {
        policyRequestedNamespace.resolve();
      }
    });

    const currentProfilePolicy = await getProfilePolicy(db);
    const currentNamePolicy = await getNameFieldPolicy(db);

    const round1 = await runAtBarrier([
      () =>
        submitRequestAppeal(
          signup1.token,
          "Providing full updated contact details for my legacy signup request.",
          observedAppealDb,
        ),
      async () => {
        await withDeadline(
          appealNamespaceHeld.promise,
          "appeal holding username-namespace",
        );
        return callerFor(headSession, observedPolicyDb).program.setProfilePolicy(
          {
            ...currentProfilePolicy,
            showAlternateNames: !currentProfilePolicy.showAlternateNames,
            expectedPolicy: currentProfilePolicy,
          },
        );
      },
      () =>
        callerFor(adminSession).program.setNameFields({
          accountType: "STUDENT",
          states: {
            firstName: "required",
            lastName: "optional",
            preferredName: "optional",
            alternativeNames: "optional",
          },
          expectedVersion: currentNamePolicy.version,
        }),
    ]);

    assertNoConcurrencyHazards(
      round1,
      "round 1 submitRequestAppeal(signup) vs setProfilePolicy & setNameFields",
    );
    expect(round1[0]).toMatchObject({
      status: "fulfilled",
      value: { status: "submitted", appealStatus: "PENDING" },
    });
    // Verify canonical lock order: identity:username-namespace strictly precedes tutee:<id>.
    const nsIdx = observedLocks.indexOf("identity:username-namespace");
    const tuteeIdx = observedLocks.indexOf(`tutee:${signup1.tutee.id}`);
    expect(nsIdx).toBeGreaterThanOrEqual(0);
    expect(tuteeIdx).toBeGreaterThan(nsIdx);
    expect(
      await db.requestInvalidityAppeal.count({
        where: { noticeId: signup1.notice.id },
      }),
    ).toBe(1);

    // Round 2: Opposite barrier order (setProfilePolicy / setNameFields start simultaneously
    // with a second signup appeal on a fresh flagged tutee).
    const signup2 = await createFlaggedLegacySignup("round2");
    const policy2 = await getProfilePolicy(db);
    const namePolicy2 = await getNameFieldPolicy(db);

    const round2 = await runAtBarrier([
      () =>
        callerFor(headSession).program.setProfilePolicy({
          ...policy2,
          usePreferredNames: !policy2.usePreferredNames,
          expectedPolicy: policy2,
        }),
      () =>
        callerFor(adminSession).program.setNameFields({
          accountType: "STUDENT",
          states: {
            firstName: "required",
            lastName: "required",
            preferredName: "optional",
            alternativeNames: "optional",
          },
          expectedVersion: namePolicy2.version,
        }),
      () =>
        submitRequestAppeal(
          signup2.token,
          "Second round legacy signup appeal racing policy writers.",
          db,
        ),
    ]);
    assertNoConcurrencyHazards(
      round2,
      "round 2 submitRequestAppeal(signup) vs setProfilePolicy & setNameFields",
    );
    expect(round2.every((r) => r.status === "fulfilled")).toBe(true);
    expect(
      await db.requestInvalidityAppeal.count({
        where: { noticeId: signup2.notice.id },
      }),
    ).toBe(1);
  }, 20_000);

  it("5. deliverNotifications vs account.setNotificationPreferences({ emailSecondaryRecipients: false }) & account.manageSecondaryEmail({ action: 'remove' }) skips pending rows and prevents secondary leaks", async () => {
    expect(isLockDagEnforcementEnabled()).toBe(true);
    const now = new Date();
    await db.programSettings.upsert({
      where: { id: "program" },
      create: {
        id: "program",
        emailNotificationsEnabled: true,
        secondaryEmailBindingEnabled: true,
      },
      update: {
        emailNotificationsEnabled: true,
        secondaryEmailBindingEnabled: true,
        notificationLocks: {},
      },
    });
    const primaryEmail = "sec-race-primary@example.test";
    const secondaryOne = "sec-race-alias-1@example.test";
    const secondaryTwo = "sec-race-alias-2@example.test";
    const aliceSession = makeSession({
      id: "sec-race-alice",
      role: "STUDENT",
      name: "Alice Secondary",
      email: primaryEmail,
    });
    await db.user.create({
      data: {
        id: aliceSession.user.id,
        name: aliceSession.user.name,
        email: primaryEmail,
        role: "STUDENT",
        passwordHash: TEST_PASSWORD_HASH,
        emailVerifiedAt: now,
        emailInfo: true,
        emailMessages: true,
        emailSecondaryRecipients: true,
      },
    });
    await db.accountEmail.createMany({
      data: [
        { userId: aliceSession.user.id, email: secondaryOne, verifiedAt: now },
        { userId: aliceSession.user.id, email: secondaryTwo, verifiedAt: now },
      ],
    });

    // Sub-test A: disabling emailSecondaryRecipients + opting out of messages skips both
    // pending secondary deliveries AND legacy preferenceTopic: null message deliveries,
    // while preserving essential security mail.
    const pendingSecondaryProgram = await db.emailDelivery.create({
      data: {
        userId: aliceSession.user.id,
        recipient: secondaryOne,
        category: "info",
        preferenceTopic: "program",
        event: "program_update",
        status: "PENDING",
      },
    });
    const pendingLegacyMessage = await db.emailDelivery.create({
      data: {
        userId: aliceSession.user.id,
        recipient: primaryEmail,
        category: "messages",
        preferenceTopic: null,
        event: "message_received",
        status: "PENDING",
      },
    });
    const pendingSecurity = await db.emailDelivery.create({
      data: {
        userId: aliceSession.user.id,
        recipient: secondaryOne,
        category: "security",
        event: "secondary_added",
        status: "PENDING",
      },
    });

    await callerFor(aliceSession).account.setNotificationPreferences({
      categories: [
        {
          category: "messages",
          emailEnabled: false,
          expectedEmailEnabled: true,
        },
      ],
      emailSecondaryRecipients: false,
      expectedEmailSecondaryRecipients: true,
    });

    expect(
      (
        await db.emailDelivery.findUniqueOrThrow({
          where: { id: pendingSecondaryProgram.id },
        })
      ).status,
    ).toBe("SKIPPED");
    expect(
      (
        await db.emailDelivery.findUniqueOrThrow({
          where: { id: pendingLegacyMessage.id },
        })
      ).status,
    ).toBe("SKIPPED");
    expect(
      (
        await db.emailDelivery.findUniqueOrThrow({
          where: { id: pendingSecurity.id },
        })
      ).status,
    ).toBe("PENDING");

    // Pre-leased secondary delivery racing after emailSecondaryRecipients=false MUST be withheld by admitIdentityNotice.
    const leaseUntil = new Date(Date.now() + 300_000);
    const leasedSecondary = await db.emailDelivery.create({
      data: {
        userId: aliceSession.user.id,
        recipient: secondaryOne,
        category: "info",
        preferenceTopic: "program",
        event: "program_update",
        status: "PENDING",
        leaseUntil,
      },
    });
    expect(
      await admitIdentityNotice(db, leasedSecondary.id, leaseUntil, null, {
        requireProgramSettings: true,
      }),
    ).toBeNull();
    expect(
      (
        await db.emailDelivery.findUniqueOrThrow({
          where: { id: leasedSecondary.id },
        })
      ).status,
    ).toBe("CANCELLED");

    // Sub-test B: re-enable secondary recipients, queue pending deliveries to secondaryTwo,
    // verify manageSecondaryEmail(remove) immediately skips them and concurrent deliverNotifications
    // never leaks mail to a removed alias.
    await db.emailDelivery.deleteMany({
      where: { userId: aliceSession.user.id },
    });
    sendSpy.mockClear();
    await callerFor(aliceSession).account.setNotificationPreferences({
      categories: [],
      emailSecondaryRecipients: true,
      expectedEmailSecondaryRecipients: false,
    });
    const pendingForRemoved = await db.emailDelivery.create({
      data: {
        userId: aliceSession.user.id,
        recipient: secondaryTwo,
        category: "info",
        preferenceTopic: "program",
        event: "program_update",
        status: "PENDING",
      },
    });
    await callerFor(aliceSession).account.manageSecondaryEmail({
      email: secondaryTwo,
      currentPassword: TEST_PASSWORD,
      action: "remove",
    });
    expect(
      (
        await db.emailDelivery.findUniqueOrThrow({
          where: { id: pendingForRemoved.id },
        })
      ).status,
    ).toBe("SKIPPED");

    // Concurrent barrier: manageSecondaryEmail(remove) on secondaryOne vs deliverNotifications(10).
    await db.emailDelivery.deleteMany({
      where: { userId: aliceSession.user.id },
    });
    sendSpy.mockClear();
    await db.emailDelivery.create({
      data: {
        userId: aliceSession.user.id,
        recipient: secondaryOne,
        category: "info",
        preferenceTopic: "program",
        event: "program_update",
        status: "PENDING",
      },
    });
    const removeRace = await runAtBarrier([
      () =>
        callerFor(aliceSession).account.manageSecondaryEmail({
          email: secondaryOne,
          currentPassword: TEST_PASSWORD,
          action: "remove",
        }),
      () => deliverNotifications(10),
    ]);
    assertNoConcurrencyHazards(
      removeRace,
      "deliverNotifications vs manageSecondaryEmail(remove)",
    );
    expect(removeRace.every((r) => r.status === "fulfilled")).toBe(true);

    // After removal commits, any freshly created or leased delivery to secondaryOne sends ZERO non-security mail.
    const sendsBeforePostRemove = sendSpy.mock.calls.filter(
      ([msg]) => msg.category === "PROGRAM" && msg.to === secondaryOne,
    ).length;
    const postRemoveLeased = await db.emailDelivery.create({
      data: {
        userId: aliceSession.user.id,
        recipient: secondaryOne,
        category: "info",
        preferenceTopic: "program",
        event: "program_update",
        status: "PENDING",
        leaseUntil,
      },
    });
    expect(
      await admitIdentityNotice(db, postRemoveLeased.id, leaseUntil, null, {
        requireProgramSettings: true,
      }),
    ).toBeNull();
    await deliverNotifications(10);
    const sendsAfterPostRemove = sendSpy.mock.calls.filter(
      ([msg]) => msg.category === "PROGRAM" && msg.to === secondaryOne,
    ).length;
    expect(sendsAfterPostRemove).toBe(sendsBeforePostRemove);
  }, 20_000);

  it("6. remindUpcomingSchoolCalendar vs admin.suspendUser & account.setNotificationPreferences obeys canonical lock order and emits zero pending mail for opted-out/suspended users", async () => {
    expect(isLockDagEnforcementEnabled()).toBe(true);
    const targetDate = "2026-11-02"; // Civil Monday
    const sweepNow = new Date("2026-11-01T10:00:00Z"); // Prior day 18:00 Asia/Shanghai
    const secondDate = "2026-11-03"; // Civil Tuesday
    const secondSweepNow = new Date("2026-11-02T10:00:00Z");

    await db.programSettings.upsert({
      where: { id: "program" },
      create: {
        id: "program",
        emailNotificationsEnabled: true,
        timeZone: "Asia/Shanghai",
      },
      update: {
        emailNotificationsEnabled: true,
        timeZone: "Asia/Shanghai",
        notificationLocks: {},
      },
    });
    const term = await db.term.create({
      data: {
        schoolYear: "26-27",
        quarter: "Q1",
        name: "Calendar Race Term",
        active: true,
      },
    });
    const tutorProfile = await db.tutor.create({
      data: {
        englishName: "Calendar Tutor",
        status: "ACTIVE",
        email: "cal-tutor@example.test",
      },
    });
    const tuteeProfile = await db.tutee.create({
      data: {
        englishName: "Calendar Tutee",
        status: "ACTIVE",
        email: "cal-tutee@example.test",
      },
    });
    const headSession = makeSession({
      id: "cal-race-head",
      role: "HEAD",
      name: "Calendar Head",
      email: "cal-head@example.test",
    });
    const tutorSession = makeSession({
      id: "cal-race-tutor",
      role: "TUTOR",
      name: "Calendar Tutor",
      email: "cal-tutor@example.test",
      tutorId: tutorProfile.id,
    });
    await db.user.createMany({
      data: [
        {
          id: headSession.user.id,
          name: headSession.user.name,
          email: headSession.user.email!,
          role: "HEAD",
          emailVerifiedAt: sweepNow,
        },
        {
          id: tutorSession.user.id,
          name: tutorSession.user.name,
          email: tutorSession.user.email!,
          role: "TUTOR",
          tutorId: tutorProfile.id,
          emailVerifiedAt: sweepNow,
          emailInfo: true,
        },
        {
          id: "cal-race-student",
          name: "Calendar Tutee",
          email: "cal-tutee@example.test",
          role: "STUDENT",
          studentId: tuteeProfile.id,
          tuteeMember: true,
          emailVerifiedAt: sweepNow,
          emailInfo: true,
        },
        {
          id: "cal-race-viewer",
          name: "Calendar Viewer",
          email: "cal-viewer@example.test",
          role: "VIEWER",
          emailVerifiedAt: sweepNow,
          emailInfo: true,
        },
      ],
    });
    await db.pairing.createMany({
      data: [
        {
          id: "cal-pairing-mon",
          tutorId: tutorProfile.id,
          termId: term.id,
          subject: "Math",
          dayOfWeek: 1,
          startMin: 900,
          endMin: 945,
          scheduleConfirmed: true,
        },
        {
          id: "cal-pairing-tue",
          tutorId: tutorProfile.id,
          termId: term.id,
          subject: "Physics",
          dayOfWeek: 2,
          startMin: 900,
          endMin: 945,
          scheduleConfirmed: true,
        },
      ],
    });
    await db.pairingTutee.createMany({
      data: [
        { pairingId: "cal-pairing-mon", tuteeId: tuteeProfile.id },
        { pairingId: "cal-pairing-tue", tuteeId: tuteeProfile.id },
      ],
    });
    await db.schoolCalendarDay.createMany({
      data: [
        {
          date: targetDate,
          isSchoolDay: true,
          timetableWeekday: 2,
          active: true,
          scheduleRevision: 1,
        },
        {
          date: secondDate,
          isSchoolDay: false,
          timetableWeekday: null,
          active: true,
          scheduleRevision: 1,
        },
      ],
    });

    // Observe the exact lock order acquired by remindUpcomingSchoolCalendar.
    const calendarLocks: string[] = [];
    const observedCalendarDb = observedDatabase((q) => {
      if (q.phase === "before" && q.sql.includes("pg_advisory_xact_lock")) {
        const key = q.parameters.find((p): p is string => typeof p === "string");
        if (key) calendarLocks.push(key);
      }
    });

    const results = await runAtBarrier([
      () => remindUpcomingSchoolCalendar(observedCalendarDb, sweepNow),
      () => remindUpcomingSchoolCalendar(db, sweepNow),
      () =>
        callerFor(headSession).admin.suspendUser({
          userId: "cal-race-viewer",
          reason: "Suspended during calendar sweep",
        }),
      () =>
        callerFor(tutorSession).account.setNotificationPreferences({
          categories: [
            {
              category: "program",
              emailEnabled: false,
              expectedEmailEnabled: true,
            },
          ],
        }),
    ]);

    assertNoConcurrencyHazards(
      results,
      "remindUpcomingSchoolCalendar vs suspendUser & setNotificationPreferences",
    );
    expect(results.every((r) => r.status === "fulfilled")).toBe(true);

    // Verify canonical lock prefix: program:period -> identity:username-namespace -> school-calendar:<date>
    expect(calendarLocks).toEqual([
      "program:period",
      "identity:username-namespace",
      `school-calendar:${targetDate}`,
    ]);

    // Suspended viewer receives ZERO school calendar notices and ZERO calendar emails.
    expect(
      await db.notification.count({
        where: {
          userId: "cal-race-viewer",
          event: "school_calendar_upcoming",
        },
      }),
    ).toBe(0);
    expect(
      await db.emailDelivery.count({
        where: {
          userId: "cal-race-viewer",
          event: "school_calendar_upcoming",
        },
      }),
    ).toBe(0);

    // Opted-out tutor has ZERO PENDING school calendar emails (whether sweep won first or opt-out won first).
    expect(
      await db.emailDelivery.count({
        where: {
          userId: tutorSession.user.id,
          event: "school_calendar_upcoming",
          status: "PENDING",
        },
      }),
    ).toBe(0);

    // Deduplication: active student gets exactly 1 upcoming notice despite 2 concurrent sweeps.
    expect(
      await db.notification.count({
        where: {
          userId: "cal-race-student",
          event: "school_calendar_upcoming",
        },
      }),
    ).toBe(1);

    // Suspend the student and run the second date's sweep: suspended student gets 0 notices and 0 emails,
    // and opted-out tutor gets 0 emails (only in-app notice).
    await db.user.update({
      where: { id: "cal-race-student" },
      data: { suspendedAt: secondSweepNow },
    });
    await remindUpcomingSchoolCalendar(db, secondSweepNow);
    expect(
      await db.notification.count({
        where: {
          userId: "cal-race-student",
          event: "school_calendar_upcoming",
          context: { path: ["schoolDate"], equals: secondDate },
        },
      }),
    ).toBe(0);
    expect(
      await db.emailDelivery.count({
        where: {
          userId: { in: ["cal-race-student", tutorSession.user.id] },
          event: "school_calendar_upcoming",
          context: { path: ["schoolDate"], equals: secondDate },
        },
      }),
    ).toBe(0);
  }, 20_000);

  it("7. notification.markAllRead vs cancelRecoveryDeliveryEffects multi-notification reverse-order barrier has zero 40P01 deadlocks and exact readAt/disposition consistency", async () => {
    expect(isLockDagEnforcementEnabled()).toBe(true);
    const now = new Date();
    await db.programSettings.upsert({
      where: { id: "program" },
      create: { id: "program", emailNotificationsEnabled: true },
      update: { emailNotificationsEnabled: true },
    });
    const targetSession = makeSession({
      id: "markall-race-user",
      role: "ADMIN",
      name: "Recovery Target",
      email: "markall-race-user@example.test",
    });
    await db.user.create({
      data: {
        id: targetSession.user.id,
        name: targetSession.user.name,
        email: targetSession.user.email!,
        role: "ADMIN",
        emailVerifiedAt: now,
        emailInfo: true,
        emailMessages: true,
      },
    });

    // Run 3 rounds with 6 mixed-case IDs inserted in reverse createdAt order so any
    // unordered heap/index UPDATE in markAllRead would collide head-on with sorted
    // cancelRecoveryDeliveryEffects Notification FOR UPDATE locks.
    for (let round = 0; round < 3; round++) {
      const actionId = `markall-action-${round}-${randomUUID()}`;
      const ids = [
        `notif-${round}-z`,
        `notif-${round}-m`,
        `notif-${round}-B`,
        `notif-${round}-a`,
        `notif-${round}-c`,
        `notif-${round}-0`,
      ];

      await db.$transaction(async (tx) => {
        await tx.recoveryAction.create({
          data: {
            id: actionId,
            kind: "INITIAL_ADMISSION",
            applicationId: `app-${actionId}`,
            before: {},
            after: {},
          },
        });
        await tx.recoveryTrackedEntity.create({
          data: {
            actionId,
            entity: "User",
            recordId: targetSession.user.id,
          },
        });
        const [clock] = await tx.$queryRaw<Array<{ transactionId: string }>>`
          SELECT txid_current()::text AS "transactionId"`;
        await tx.recoveryEvent.create({
          data: {
            id: createHash("md5")
              .update(`${actionId}:${clock!.transactionId}`)
              .digest("hex"),
            actionId,
            transactionId: clock!.transactionId,
            kind: "ADMISSION",
          },
        });
        // Real source mutation required for recovery_delivery_start_v2 coverage
        // (user starts with emailMessages=true, so round 0 toggles true -> false).
        await tx.user.update({
          where: { id: targetSession.user.id },
          data: { emailMessages: round % 2 === 1 },
        });
        await withRecoveryDeliverySource(
          tx,
          { entity: "User", recordId: targetSession.user.id, actionId },
          async () => {
            for (const [idx, notifId] of ids.entries()) {
              await tx.notification.create({
                data: {
                  id: notifId,
                  userId: targetSession.user.id,
                  title: `Captured notice ${notifId}`,
                  inAppOnly: true,
                  // Reverse timestamp order vs ascending ID order.
                  createdAt: new Date(now.getTime() - idx * 60_000),
                },
              });
            }
          },
        );
      });

      const preview = await inTransaction(db, (tx) =>
        inspectRecoveryDeliveryEffects(tx, { actionId }),
      );
      expect(preview.coverage).toBe("COMPLETE");
      expect(preview.effects).toHaveLength(ids.length);

      const results = await runAtBarrier([
        () => callerFor(targetSession).notification.markAllRead(),
        () =>
          inTransaction(db, (tx) =>
            cancelRecoveryDeliveryEffects(
              tx,
              { actionId },
              `cancel-key-${round}`,
            ),
          ),
      ]);

      assertNoConcurrencyHazards(
        results,
        `round ${round} markAllRead vs cancelRecoveryDeliveryEffects`,
      );
      expect(results.every((r) => r.status === "fulfilled")).toBe(true);

      const notifications = await db.notification.findMany({
        where: { id: { in: ids } },
        orderBy: { id: "asc" },
      });
      const cancellations = await db.$queryRaw<
        Array<{ notificationId: string; disposition: string }>
      >`
        SELECT e."notificationId", c.disposition
        FROM "RecoveryDeliveryCancellation" c
        JOIN "RecoveryDeliveryEffect" e ON e.id = c."effectId"
        WHERE e."actionId" = ${actionId} AND e."deliveryId" IS NULL`;

      expect(notifications).toHaveLength(ids.length);
      expect(cancellations).toHaveLength(ids.length);

      const byNotif = new Map(
        cancellations.map((row) => [row.notificationId, row.disposition]),
      );
      for (const notif of notifications) {
        expect(notif.recoveryWithdrawnAt).not.toBeNull();
        const disposition = byNotif.get(notif.id);
        expect(["OBSERVED_NOTICE", "IN_APP_VISIBLE"]).toContain(disposition);
        // Strict truthfulness invariant:
        // OBSERVED_NOTICE <=> readAt !== null; IN_APP_VISIBLE <=> readAt === null.
        if (disposition === "OBSERVED_NOTICE") {
          expect(notif.readAt).not.toBeNull();
        } else {
          expect(notif.readAt).toBeNull();
        }
      }
    }
  }, 20_000);

  it("8. bidirectional messaging.send (A->B, B->A, duplicate clientKey, cohort-scoped) vs restrict, setPermission, moderate, markRead & reconcileManagementReviews vs setUserRole(ADMIN) tracks lockEntityShared with zero Lock-DAG violations", async () => {
    expect(isLockDagEnforcementEnabled()).toBe(true);
    const now = new Date();
    await db.programSettings.upsert({
      where: { id: "program" },
      create: {
        id: "program",
        emailNotificationsEnabled: true,
        timeZone: "Asia/Shanghai",
      },
      update: {
        emailNotificationsEnabled: true,
        timeZone: "Asia/Shanghai",
      },
    });
    const term = await db.term.create({
      data: {
        schoolYear: "26-27",
        quarter: "Q1",
        name: "Messaging Storm Term",
        active: true,
      },
    });
    await db.policyDocument.createMany({
      data: [
        {
          slug: "tutor-policy",
          locale: "en",
          title: "Tutor Policy",
          body: "Follow tutoring rules.",
          version: "1",
        },
        {
          slug: "tutee-policy",
          locale: "en",
          title: "Tutee Policy",
          body: "Follow student rules.",
          version: "1",
        },
      ],
    });
    const [tutorPol, tuteePol] = await Promise.all([
      currentPolicy(db as unknown as TransactionDb, "tutor-policy"),
      currentPolicy(db as unknown as TransactionDb, "tutee-policy"),
    ]);
    const tutorProfile = await db.tutor.create({
      data: {
        englishName: "Storm Tutor",
        status: "ACTIVE",
        email: "storm-tutor@example.test",
      },
    });
    const tuteeProfile = await db.tutee.create({
      data: {
        englishName: "Storm Tutee One",
        status: "ACTIVE",
        email: "storm-tutee1@example.test",
      },
    });
    const tuteeTwoProfile = await db.tutee.create({
      data: {
        englishName: "Storm Tutee Two",
        status: "ACTIVE",
        email: "storm-tutee2@example.test",
      },
    });

    const headSession = makeSession({
      id: "storm-head",
      role: "HEAD",
      name: "Storm Head",
      email: "storm-head@example.test",
    });
    const adminSession = makeSession({
      id: "storm-admin",
      role: "ADMIN",
      name: "Storm Admin",
      email: "storm-admin@example.test",
    });
    const coordSession = makeSession({
      id: "storm-coord",
      role: "COORDINATOR",
      name: "Storm Coordinator",
      email: "storm-coord@example.test",
    });
    const tutorSession = makeSession({
      id: "storm-tutor",
      role: "TUTOR",
      name: "Storm Tutor",
      email: "storm-tutor@example.test",
      tutorId: tutorProfile.id,
    });
    const tuteeOneSession = makeSession({
      id: "storm-tutee-1",
      role: "STUDENT",
      name: "Storm Tutee One",
      email: "storm-tutee1@example.test",
    });
    const viewerSession = makeSession({
      id: "storm-viewer",
      role: "VIEWER",
      name: "Storm Viewer",
      email: "storm-viewer@example.test",
    });

    await db.user.createMany({
      data: [
        {
          id: headSession.user.id,
          name: headSession.user.name,
          email: headSession.user.email!,
          role: "HEAD",
          emailVerifiedAt: now,
          passwordHash: TEST_PASSWORD_HASH,
        },
        {
          id: adminSession.user.id,
          name: adminSession.user.name,
          email: adminSession.user.email!,
          role: "ADMIN",
          emailVerifiedAt: now,
          passwordHash: TEST_PASSWORD_HASH,
        },
        {
          id: coordSession.user.id,
          name: coordSession.user.name,
          email: coordSession.user.email!,
          role: "COORDINATOR",
          emailVerifiedAt: now,
        },
        {
          id: tutorSession.user.id,
          name: tutorSession.user.name,
          email: tutorSession.user.email!,
          role: "TUTOR",
          tutorId: tutorProfile.id,
          emailVerifiedAt: now,
        },
        {
          id: tuteeOneSession.user.id,
          name: tuteeOneSession.user.name,
          email: tuteeOneSession.user.email!,
          role: "STUDENT",
          studentId: tuteeProfile.id,
          tuteeMember: true,
          emailVerifiedAt: now,
        },
        {
          id: "storm-tutee-2",
          name: "Storm Tutee Two",
          email: "storm-tutee2@example.test",
          role: "STUDENT",
          studentId: tuteeTwoProfile.id,
          tuteeMember: true,
          emailVerifiedAt: now,
        },
        {
          id: viewerSession.user.id,
          name: viewerSession.user.name,
          email: viewerSession.user.email!,
          role: "VIEWER",
          emailVerifiedAt: now,
        },
      ],
    });

    await db.policyAcceptance.createMany({
      data: [
        {
          userId: tutorSession.user.id,
          slug: "tutor-policy",
          revision: tutorPol.revision,
          snapshot: { documents: tutorPol.documents },
          signature: "Storm Tutor",
        },
        {
          userId: tuteeOneSession.user.id,
          slug: "tutee-policy",
          revision: tuteePol.revision,
          snapshot: { documents: tuteePol.documents },
          signature: "Storm Tutee One",
        },
      ],
    });
    await db.pairing.create({
      data: {
        tutorId: tutorProfile.id,
        termId: term.id,
        subject: "Calculus",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 960,
        scheduleConfirmed: true,
        tutees: { create: [{ tuteeId: tuteeProfile.id }] },
      },
    });
    await ensureSessionPlanningWindow(db);
    const cohort = await db.sessionPlanCohort.findFirstOrThrow({
      where: { status: "SCHEDULED", startsAt: { gt: new Date() } },
      orderBy: { startsAt: "asc" },
    });

    // Grant broad initial messaging permissions so bidirectional sends are permitted.
    await callerFor(headSession).messaging.setPermission({
      target: { type: "ROLE", role: "STUDENT" },
      groups: ["ALL_USERS"],
      reason: "Enable bidirectional storm messaging",
    });
    await callerFor(headSession).messaging.setPermission({
      target: { type: "ROLE", role: "TUTOR" },
      groups: ["ALL_USERS"],
      reason: "Enable tutor storm messaging",
    });

    // Seed an existing supervisable message for concurrent moderate + markRead,
    // plus a pending CrewApplication for reconcileManagementReviews + setUserRole(ADMIN).
    await callerFor(tutorSession).messaging.send({
      recipientIds: [tuteeOneSession.user.id],
      body: "Initial supervisable message",
      clientKey: randomUUID(),
      disclosureVersion: 1,
    });
    const existingMsg = await db.directMessage.findFirstOrThrow({
      where: {
        senderId: tutorSession.user.id,
        recipientId: tuteeOneSession.user.id,
      },
    });
    const crewApp = await db.crewApplication.create({
      data: {
        name: "Pending Crew Applicant",
        email: "crew-applicant@example.test",
        gradeLevel: 10,
        status: "PENDING",
      },
    });

    // Clear pre-storm notifications so we can assert exact-once post-storm notifications.
    await db.notification.deleteMany({
      where: {
        userId: { in: [tuteeOneSession.user.id, tutorSession.user.id] },
      },
    });

    const dupKey = randomUUID();
    const reverseKey = randomUUID();
    const cohortKey = randomUUID();

    const stormResults = await runAtBarrier([
      // 1 & 2: Duplicate clientKey retry from tutor -> tutee1
      () =>
        callerFor(tutorSession).messaging.send({
          recipientIds: [tuteeOneSession.user.id],
          body: "Duplicate retry payload",
          clientKey: dupKey,
          disclosureVersion: 1,
        }),
      () =>
        callerFor(tutorSession).messaging.send({
          recipientIds: [tuteeOneSession.user.id],
          body: "Duplicate retry payload",
          clientKey: dupKey,
          disclosureVersion: 1,
        }),
      // 3: Bidirectional opposing send tutee1 -> tutor
      () =>
        callerFor(tuteeOneSession).messaging.send({
          recipientIds: [tutorSession.user.id],
          body: "Opposing direction reply",
          clientKey: reverseKey,
          disclosureVersion: 1,
        }),
      // 4: Cohort-scoped send tutor -> tutee1
      () =>
        callerFor(tutorSession).messaging.send({
          sessionCohortId: cohort.id,
          recipientIds: [tuteeOneSession.user.id],
          body: "Cohort coordination update",
          clientKey: cohortKey,
          disclosureVersion: 1,
        }),
      // 5: Restrict unrelated student concurrently
      () =>
        callerFor(adminSession).messaging.restrict({
          userId: "storm-tutee-2",
          restricted: true,
          reason: "Concurrent restriction write",
        }),
      // 6: Update STUDENT role permissions concurrently (retaining CURRENT_TUTORS so B->A remains legal)
      () =>
        callerFor(adminSession).messaging.setPermission({
          target: { type: "ROLE", role: "STUDENT" },
          groups: ["CURRENT_TUTORS", "MANAGEMENT"],
          reason: "Narrow student role scope concurrently",
        }),
      // 7: Moderate existing message concurrently
      () =>
        callerFor(adminSession).messaging.moderate({
          id: existingMsg.id,
          hide: true,
          reason: "Concurrent moderation hide",
        }),
      // 8: Mark existing message read concurrently
      () =>
        callerFor(tuteeOneSession).messaging.markRead({
          id: existingMsg.id,
        }),
      // 9: Reconcile management reviews concurrently
      () => callerFor(headSession).notification.reconcileManagementReviews(),
      // 10: Promote coordinator to ADMIN concurrently (triggers reconcileManagementReviewNotifications)
      () =>
        callerFor(headSession).admin.setUserRole({
          userId: coordSession.user.id,
          role: "ADMIN",
          confirmPassword: TEST_PASSWORD,
        }),
    ]);

    assertNoConcurrencyHazards(
      stormResults,
      "bidirectional messaging, moderation, read-receipt & management review storm",
    );
    expect(stormResults.every((r) => r.status === "fulfilled")).toBe(true);

    // Exact-once duplicate clientKey delivery + notification invariant.
    expect(
      await db.messageBatch.count({
        where: { senderId: tutorSession.user.id, clientKey: dupKey },
      }),
    ).toBe(1);
    expect(
      await db.directMessage.count({
        where: {
          senderId: tutorSession.user.id,
          clientKey: `${dupKey}:${tuteeOneSession.user.id}`,
        },
      }),
    ).toBe(1);
    expect(
      await db.directMessage.count({
        where: {
          senderId: tuteeOneSession.user.id,
          clientKey: `${reverseKey}:${tutorSession.user.id}`,
        },
      }),
    ).toBe(1);
    expect(
      await db.directMessage.count({
        where: {
          senderId: tutorSession.user.id,
          clientKey: `${cohortKey}:${tuteeOneSession.user.id}`,
        },
      }),
    ).toBe(1);

    // Exactly 2 notifications for tutee1 (1 for dupKey batch + 1 for cohortKey batch)
    // and 1 for tutor (reverseKey).
    expect(
      await db.notification.count({
        where: {
          userId: tuteeOneSession.user.id,
          event: "message_received",
        },
      }),
    ).toBe(2);
    expect(
      await db.notification.count({
        where: {
          userId: tutorSession.user.id,
          event: "message_received",
        },
      }),
    ).toBe(1);

    // Moderation and read receipt both persisted cleanly without clobbering each other.
    const moderatedMsg = await db.directMessage.findUniqueOrThrow({
      where: { id: existingMsg.id },
    });
    expect(moderatedMsg.hiddenAt).not.toBeNull();
    expect(moderatedMsg.readAt).not.toBeNull();

    // Promoted coordinator received exact-once crew_application_pending review notice.
    const coordReviewNotices = await db.notification.findMany({
      where: {
        userId: coordSession.user.id,
        event: "crew_application_pending",
        link: `/admin/crew-review#application-${crewApp.id}`,
      },
    });
    expect(coordReviewNotices).toHaveLength(1);

    // In-transaction suspension guard on markDirectMessageRead rejects suspended recipients.
    const viewerMsg = await db.directMessage.create({
      data: {
        senderId: headSession.user.id,
        recipientId: viewerSession.user.id,
        body: "Message to viewer before suspension",
        clientKey: randomUUID(),
        supervisable: true,
      },
    });
    await callerFor(headSession).admin.suspendUser({
      userId: viewerSession.user.id,
      reason: "Verify markDirectMessageRead suspension guard",
    });
    const suspendedViewer = await db.user.findUniqueOrThrow({
      where: { id: viewerSession.user.id },
      select: { historyAccessRevision: true },
    });
    await expect(
      markDirectMessageRead(
        db,
        {
          userId: viewerSession.user.id,
          historyAccessRevision: suspendedViewer.historyAccessRevision,
        },
        viewerMsg.id,
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(
      (
        await db.directMessage.findUniqueOrThrow({
          where: { id: viewerMsg.id },
        })
      ).readAt,
    ).toBeNull();
  }, 20_000);
});
