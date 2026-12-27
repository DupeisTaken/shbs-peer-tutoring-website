import { TRPCError } from "@trpc/server";
import type { Session } from "next-auth";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type * as EmailSenderModule from "~/server/email/sender";

const mocks = vi.hoisted(() => ({
  emailSend: vi.fn<(message: EmailSenderModule.EmailMessage) => Promise<void>>(),
  isEmailDeliveryAvailable: vi.fn<() => boolean>(),
}));

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/email/sender", async (importOriginal) => {
  const actual = await importOriginal<typeof EmailSenderModule>();
  return {
    ...actual,
    emailSender: {
      send: async (message: EmailSenderModule.EmailMessage) => {
        const { deferUntilCommit } = await import("~/server/db-scope");
        if (deferUntilCommit(() => mocks.emailSend(message))) {
          return;
        }
        await mocks.emailSend(message);
      },
    },
    isEmailDeliveryAvailable: mocks.isEmailDeliveryAvailable,
  };
});

import { createCaller } from "~/server/api/root";
import {
  createCallerFactory,
  createTRPCRouter,
  formatTRPCErrorShape,
  protectedProcedure,
} from "~/server/api/trpc";
import { executeUndoAudit } from "~/server/audit/log";
import { db } from "~/server/db";
import { databaseScope } from "~/server/db-scope";
import { EmailDeliveryError } from "~/server/email/sender";
import { LockDagViolationError } from "~/server/lock-dag";
import {
  isDeadlockError,
  isLockNotAvailableError,
} from "~/server/pg-errors";
import { currentPolicy } from "~/server/policy-acceptance";
import { resetRateLimitsForTest } from "~/server/rate-limit";
import {
  inTransaction,
  isDatabaseContentionError,
  isSerializationOrSnapshotConflict,
  lockEntity,
  SERIALIZATION_CONFLICT_MESSAGE,
  type DomainDb,
  type TransactionDb,
  type TransactionOptions,
} from "~/server/transactions";
import {
  assertTranslationReviewTarget,
  TRANSLATION_BASELINE,
  translationBaseline,
} from "~/server/translation-destination";
import { excuseMeeting } from "~/server/tutors/meetings";
import { activateAccount } from "~/server/tutors/profile";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { resetTestDatabase } from "~/test/db-reset";
import { hashPasswordForTest } from "~/test/password-fixture";

const TEST_PASSWORD = "Post1545ErrorBoundary!";
const TEST_PASSWORD_HASH = hashPasswordForTest(TEST_PASSWORD);
const MISSING_CUID = "cm00000000000000000009999";

function callerFor(
  userId: string,
  role: Session["role"],
  tutorId: string | null = null,
  sessionVersion = 0,
) {
  return createCaller({
    db,
    headers: new Headers(),
    session: {
      user: { id: userId, name: `User ${userId}` },
      role,
      tutorId,
      sessionVersion,
      historyAccessRevision: 0,
      expires: "2099-01-01",
    },
  });
}

async function withHeldAdvisoryLock<T>(
  lockKey: string,
  work: () => Promise<T>,
): Promise<T> {
  let announce!: () => void;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    announce = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const holder = db
    .$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
        announce();
        await gate;
      },
      { timeout: 15_000 },
    )
    .then(
      () => undefined,
      (error: unknown) => {
        announce();
        throw error;
      },
    );

  await ready;
  try {
    return await work();
  } finally {
    release();
    await holder;
  }
}

beforeEach(async () => {
  assertIsolatedTestDatabase(process.env.DATABASE_URL);
  await resetTestDatabase(db);
  resetRateLimitsForTest();
  vi.clearAllMocks();
  mocks.emailSend.mockResolvedValue(undefined);
  mocks.isEmailDeliveryAvailable.mockReturnValue(true);
});

afterAll(async () => {
  await resetTestDatabase(db);
  await db.$disconnect();
});

describe("Post-1545 error boundaries, credential tx, translations, and service reliability (PG16)", () => {
  it("R5-01: account.requestSecurityStepUpCode rejects synchronously with emailDeliveryFailed and cleans up undelivered codes on SMTP failure", async () => {
    await db.programFeature.upsert({
      where: { key: "EMAIL_2FA" },
      create: { key: "EMAIL_2FA", enabled: true },
      update: { enabled: true },
    });
    const user = await db.user.create({
      data: {
        id: "r501-user",
        name: "StepUp User",
        email: "stepup@example.test",
        role: "TUTOR",
        passwordHash: TEST_PASSWORD_HASH,
        emailVerifiedAt: new Date(),
        twoFactorEnabled: true,
      },
    });

    let sawOuterDbScope = true;
    mocks.emailSend.mockImplementationOnce(async () => {
      sawOuterDbScope = Boolean(databaseScope.getStore());
      throw new EmailDeliveryError("SMTP connection refused");
    });

    const caller = callerFor(user.id, "TUTOR", null, user.sessionVersion);
    let caught: unknown;
    try {
      await caller.account.requestSecurityStepUpCode({
        operation: "disable_2fa",
        currentPassword: TEST_PASSWORD,
      });
    } catch (error) {
      caught = error;
    }

    expect(sawOuterDbScope).toBe(false);
    expect(caught).toBeInstanceOf(TRPCError);
    const trpcErr = caught as TRPCError;
    expect(trpcErr.cause).toBeInstanceOf(EmailDeliveryError);

    const shaped = formatTRPCErrorShape(
      {
        message: trpcErr.message,
        data: { code: trpcErr.code },
      },
      { code: trpcErr.code, cause: trpcErr.cause },
    );
    expect(shaped.data.emailDeliveryFailed).toBe(true);

    // Undelivered EmailVerificationCode row must be cleaned up synchronously.
    expect(
      await db.emailVerificationCode.count({ where: { userId: user.id } }),
    ).toBe(0);

    // Subsequent healthy delivery succeeds and persists one unconsumed code.
    const sent = await caller.account.requestSecurityStepUpCode({
      operation: "disable_2fa",
      currentPassword: TEST_PASSWORD,
    });
    expect(sent.sent).toBe(true);
    expect(
      await db.emailVerificationCode.count({
        where: { userId: user.id, consumedAt: null },
      }),
    ).toBe(1);
  });

  it("R5-02: keyless home.setNewsTranslation & home.setSectionTranslation reject missing parents with NOT_FOUND and fail poison drafts with CONFLICT", async () => {
    await db.user.createMany({
      data: [
        {
          id: "r502-admin",
          name: "Translator Admin",
          email: "r502-admin@example.test",
          role: "ADMIN",
          canTranslate: true,
          emailVerifiedAt: new Date(),
        },
        {
          id: "r502-head",
          name: "Reviewer Head",
          email: "r502-head@example.test",
          role: "HEAD",
          canTranslate: false,
          emailVerifiedAt: new Date(),
        },
        {
          id: "r502-translator",
          name: "Translator Student",
          email: "r502-translator@example.test",
          role: "STUDENT",
          canTranslate: true,
          emailVerifiedAt: new Date(),
        },
      ],
    });

    const admin = callerFor("r502-admin", "ADMIN");
    const head = callerFor("r502-head", "HEAD");
    const translator = callerFor("r502-translator", "STUDENT");

    // 1. Keyless missing-parent writes reject cleanly with NOT_FOUND for both Admin and Translator.
    await expect(
      admin.home.setNewsTranslation({
        postId: MISSING_CUID,
        locale: "zh",
        title: "Missing News",
        body: "Body",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await expect(
      translator.home.setNewsTranslation({
        postId: MISSING_CUID,
        locale: "zh",
        title: "Missing News",
        body: "Body",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await expect(
      admin.home.setSectionTranslation({
        sectionId: MISSING_CUID,
        locale: "zh",
        title: "Missing Section",
        body: "Body",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await expect(
      translator.home.setSectionTranslation({
        sectionId: MISSING_CUID,
        locale: "zh",
        title: "Missing Section",
        body: "Body",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // No poison TranslationDraft rows were created.
    expect(await db.translationDraft.count()).toBe(0);

    // 2. Legacy/poison missing-parent drafts (even with a matching parent:null baseline)
    // fail with CONFLICT (never HTTP 500 P2003) during review & target preflight, and remain rejectable.
    const newsPayload = {
      postId: MISSING_CUID,
      locale: "zh",
      title: "Poison News",
      body: "Body",
    };
    const sectionPayload = {
      sectionId: MISSING_CUID,
      locale: "zh",
      title: "Poison Section",
      body: "Body",
    };
    const [newsBaseline, sectionBaseline] = await inTransaction(
      db,
      async (tx) =>
        [
          await translationBaseline(tx, "home.setNewsTranslation", newsPayload),
          await translationBaseline(
            tx,
            "home.setSectionTranslation",
            sectionPayload,
          ),
        ] as const,
    );

    const poisonNewsDraft = await db.translationDraft.create({
      data: {
        authorId: "r502-translator",
        operation: "home.setNewsTranslation",
        payload: {
          ...newsPayload,
          [TRANSLATION_BASELINE]: newsBaseline,
        },
      },
    });
    const poisonSectionDraft = await db.translationDraft.create({
      data: {
        authorId: "r502-translator",
        operation: "home.setSectionTranslation",
        payload: {
          ...sectionPayload,
          [TRANSLATION_BASELINE]: sectionBaseline,
        },
      },
    });

    await expect(
      head.translationReview.decide({
        id: poisonNewsDraft.id,
        approve: true,
        expectedUpdatedAt: poisonNewsDraft.updatedAt,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      assertTranslationReviewTarget(db, "translationReview.decide", {
        id: poisonNewsDraft.id,
        approve: true,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    await expect(
      head.translationReview.decide({
        id: poisonSectionDraft.id,
        approve: true,
        expectedUpdatedAt: poisonSectionDraft.updatedAt,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      assertTranslationReviewTarget(db, "translationReview.decide", {
        id: poisonSectionDraft.id,
        approve: true,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Both poison drafts stay rejectable so the review queue cannot stall.
    await expect(
      head.translationReview.decide({
        id: poisonNewsDraft.id,
        approve: false,
        expectedUpdatedAt: poisonNewsDraft.updatedAt,
      }),
    ).resolves.toEqual({ ok: true });
    await expect(
      head.translationReview.decide({
        id: poisonSectionDraft.id,
        approve: false,
        expectedUpdatedAt: poisonSectionDraft.updatedAt,
      }),
    ).resolves.toEqual({ ok: true });
  });

  it("R5-03: inTransaction defaults maxWait to 10_000 and timeout to 20_000 while preserving explicit caller overrides on PG16", async () => {
    const recordedOptions: Array<TransactionOptions | undefined> = [];
    const spyClient = {
      $transaction: async <T,>(
        work: (tx: TransactionDb) => Promise<T>,
        options?: TransactionOptions,
      ): Promise<T> => {
        recordedOptions.push(options);
        return db.$transaction((tx) => work(tx), options);
      },
    } as unknown as DomainDb;

    const defaultVal = await inTransaction(spyClient, async (tx) => {
      const rows = await tx.$queryRaw<{ v: number }[]>`SELECT 1 AS v`;
      return rows[0]?.v;
    });
    expect(defaultVal).toBe(1);

    const overrideVal = await inTransaction(
      spyClient,
      async (tx) => {
        const rows = await tx.$queryRaw<{ v: number }[]>`SELECT 2 AS v`;
        return rows[0]?.v;
      },
      { maxWait: 1_000, timeout: 3_000 },
    );
    expect(overrideVal).toBe(2);

    const isoVal = await inTransaction(
      spyClient,
      async (tx) => {
        const rows = await tx.$queryRaw<{ v: number }[]>`SELECT 3 AS v`;
        return rows[0]?.v;
      },
      { isolationLevel: "Serializable" },
    );
    expect(isoVal).toBe(3);

    expect(recordedOptions).toEqual([
      { maxWait: 10_000, timeout: 20_000 },
      { maxWait: 1_000, timeout: 3_000 },
      { isolationLevel: "Serializable", maxWait: 10_000, timeout: 20_000 },
    ]);
  });

  it("REL-8: real PG16 55P03 lock timeout and 40P01 deadlock normalize to HTTP 409 CONFLICT and propagate out of executeUndoAudit", async () => {
    const head = await db.user.create({
      data: {
        id: "rel8-head",
        name: "REL8 Head",
        email: "rel8-head@example.test",
        role: "HEAD",
        emailVerifiedAt: new Date(),
      },
    });
    const tutee = await db.tutee.create({
      data: { id: "rel8-tutee", englishName: "REL8 Tutee", status: "ACTIVE" },
    });
    const card = await db.disciplinaryCard.create({
      data: {
        id: "rel8-card",
        tuteeId: tutee.id,
        color: "YELLOW",
        reviewStatus: "VALID",
      },
    });
    const auditEntry = await db.auditLog.create({
      data: {
        userId: head.id,
        userName: head.name,
        action: "Reviewed card",
        entity: "DisciplinaryCard",
        entityId: card.id,
        undoData: {
          kind: "card.review",
          payload: {
            id: card.id,
            reviewStatus: "PENDING",
            reviewNote: null,
            reviewedAt: null,
            reviewedById: null,
            expectedUpdatedAt: card.updatedAt.toISOString(),
          },
        },
      },
    });

    // 1. Trigger a REAL PG16 55P03 lock timeout against a held advisory lock.
    let lockTimeoutErr: unknown;
    let retryAttempts = 0;
    await withHeldAdvisoryLock("rel8-lock-timeout-key", async () => {
      try {
        await inTransaction(
          db,
          async (tx) => {
            retryAttempts += 1;
            await tx.$executeRaw`SET LOCAL lock_timeout = '50ms'`;
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('rel8-lock-timeout-key', 0))`;
          },
          { retrySerialization: 2 },
        );
      } catch (error) {
        lockTimeoutErr = error;
      }
    });

    expect(isLockNotAvailableError(lockTimeoutErr)).toBe(true);
    expect(isDatabaseContentionError(lockTimeoutErr)).toBe(true);
    expect(isSerializationOrSnapshotConflict(lockTimeoutErr)).toBe(false);
    // inTransaction must NOT retry 55P03 lock timeouts.
    expect(retryAttempts).toBe(1);

    const formattedLockTimeout = formatTRPCErrorShape(
      {
        code: -32603,
        message: "raw 55P03",
        data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
      },
      { code: "INTERNAL_SERVER_ERROR", cause: lockTimeoutErr },
    );
    expect(formattedLockTimeout.code).toBe(-32009);
    expect(formattedLockTimeout.message).toBe(SERIALIZATION_CONFLICT_MESSAGE);
    expect(formattedLockTimeout.data.code).toBe("CONFLICT");
    expect(formattedLockTimeout.data.httpStatus).toBe(409);

    // 2. Exercise both protectedProcedure.query (protectedAuditAttemptMiddleware)
    // and protectedProcedure.mutation (runAuditedMutation) with a REAL PG16 55P03 lock timeout.
    const testRouter = createTRPCRouter({
      contendedQuery: protectedProcedure.query(async ({ ctx }) => {
        await inTransaction(ctx.db, async (tx) => {
          await tx.$executeRaw`SET LOCAL lock_timeout = '50ms'`;
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('rel8-trpc-lock', 0))`;
        });
        return { ok: true };
      }),
      contendedMutation: protectedProcedure.mutation(async ({ ctx }) => {
        await ctx.db.$executeRaw`SET LOCAL lock_timeout = '50ms'`;
        await ctx.db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('rel8-trpc-lock', 0))`;
        return { ok: true };
      }),
    });
    const testCaller = createCallerFactory(testRouter)({
      db,
      headers: new Headers(),
      session: {
        user: { id: head.id, name: head.name },
        role: "HEAD",
        tutorId: null,
        sessionVersion: 0,
        historyAccessRevision: 0,
        expires: "2099-01-01",
      },
    });

    await withHeldAdvisoryLock("rel8-trpc-lock", async () => {
      await expect(testCaller.contendedQuery()).rejects.toMatchObject({
        code: "CONFLICT",
      });
      await expect(testCaller.contendedMutation()).rejects.toMatchObject({
        code: "CONFLICT",
      });
    });

    const attemptAudit = await db.auditLog.findFirstOrThrow({
      where: { operation: "contendedMutation", kind: "ATTEMPT" },
      orderBy: { createdAt: "desc" },
    });
    expect(attemptAudit.details).toMatchObject({
      outcome: "FAILED",
      errorCode: "CONFLICT",
      applied: false,
    });

    // 3. Trigger a REAL PG16 40P01 deadlock across two concurrent transactions.
    let aReady!: () => void;
    let bReady!: () => void;
    const aLocked = new Promise<void>((resolve) => {
      aReady = resolve;
    });
    const bLocked = new Promise<void>((resolve) => {
      bReady = resolve;
    });
    const [resA, resB] = await Promise.allSettled([
      db.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(99887701)`;
          aReady();
          await bLocked;
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(99887702)`;
        },
        { timeout: 15_000 },
      ),
      db.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(99887702)`;
          bReady();
          await aLocked;
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(99887701)`;
        },
        { timeout: 15_000 },
      ),
    ]);
    const rejectedDeadlock = [resA, resB].find(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    if (!rejectedDeadlock) {
      throw new Error("Expected one concurrent transaction to abort with 40P01 deadlock");
    }
    const deadlockErr: unknown = rejectedDeadlock.reason;
    expect(isDeadlockError(deadlockErr)).toBe(true);
    expect(isDatabaseContentionError(deadlockErr)).toBe(true);
    expect(isSerializationOrSnapshotConflict(deadlockErr)).toBe(false);

    const formattedDeadlock = formatTRPCErrorShape(
      {
        code: -32603,
        message: "raw 40P01",
        data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 },
      },
      { code: "INTERNAL_SERVER_ERROR", cause: deadlockErr },
    );
    expect(formattedDeadlock.code).toBe(-32009);
    expect(formattedDeadlock.data.code).toBe("CONFLICT");
    expect(formattedDeadlock.data.httpStatus).toBe(409);

    // 4. executeUndoAudit propagates 55P03 and LockDagViolationError (NOT BAD_REQUEST),
    // while mapping genuine record-drift P2002 to BAD_REQUEST.
    const actor = { id: head.id, name: head.name, role: "HEAD" };

    let undoTimeoutErr: unknown;
    await withHeldAdvisoryLock("program:period", async () => {
      try {
        await db.$transaction(async (tx) => {
          await tx.$executeRaw`SET LOCAL lock_timeout = '50ms'`;
          return executeUndoAudit(tx, auditEntry.id, actor);
        });
      } catch (error) {
        undoTimeoutErr = error;
      }
    });
    expect(undoTimeoutErr).not.toBeInstanceOf(TRPCError);
    expect(isLockNotAvailableError(undoTimeoutErr)).toBe(true);

    let undoLockDagErr: unknown;
    try {
      await db.$transaction(async (tx) => {
        await lockEntity(tx, "session-planning");
        return executeUndoAudit(tx, auditEntry.id, actor);
      });
    } catch (error) {
      undoLockDagErr = error;
    }
    expect(undoLockDagErr).toBeInstanceOf(LockDagViolationError);

    // Genuine record drift (P2002 unique violation restoring an existing subject) still maps to BAD_REQUEST.
    const existingSubject = await db.subject.create({
      data: { id: "rel8-existing-subject", name: "Calculus" },
    });
    const driftAudit = await db.auditLog.create({
      data: {
        userId: head.id,
        userName: head.name,
        action: "Deleted subject",
        entity: "Subject",
        entityId: existingSubject.id,
        undoData: {
          kind: "subject.restore",
          payload: {
            id: existingSubject.id,
            name: existingSubject.name,
            baseName: existingSubject.name,
            groupId: null,
            levelId: null,
            active: true,
          },
        },
      },
    });
    await expect(
      executeUndoAudit(db, driftAudit.id, actor),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Undo failed — the item may have changed since.",
    });
  }, 20_000);

  it("R5-04: nonexistent IDs across all 11 newly split service call sites return NOT_FOUND (zero P2025 HTTP 500)", async () => {
    await db.programFeature.createMany({
      data: [
        { key: "INTERVIEWS", enabled: true },
        { key: "SERVICE_HOURS", enabled: true },
        { key: "DISCIPLINE", enabled: true },
      ],
    });
    const headUser = await db.user.create({
      data: {
        id: "r504-head",
        name: "R504 Head",
        email: "r504-head@example.test",
        role: "HEAD",
        canTranslate: true,
        emailVerifiedAt: new Date(),
      },
    });
    const tutor = await db.tutor.create({
      data: { id: "r504-tutor", englishName: "R504 Tutor", status: "ACTIVE" },
    });
    const subject = await db.subject.create({
      data: { id: "r504-subject", name: "Physics" },
    });
    const section = await db.landingSection.create({
      data: {
        id: "r504-section",
        sortOrder: 7,
        translations: {
          create: { locale: "en", title: "Existing Section", body: "Body" },
        },
      },
    });
    const page = await db.customPage.create({
      data: {
        id: "r504-page",
        slug: "r504-page",
        title: { en: "Existing Page" },
        navOrder: 5,
      },
    });
    const room = await db.room.create({
      data: { id: "cm00000000000000000001111", name: "Room 101", patrolOrder: 4 },
    });

    const head = callerFor(headUser.id, "HEAD");

    await expect(
      head.interviewManagement.completionEvidence({
        applicationId: MISSING_CUID,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await expect(
      head.interviewManagement.qualify({
        tutorId: MISSING_CUID,
        subjectId: subject.id,
        qualified: true,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await expect(
      head.interviewManagement.qualify({
        tutorId: tutor.id,
        subjectId: MISSING_CUID,
        qualified: true,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await expect(
      head.interviewManagement.complete({
        applicationId: MISSING_CUID,
        reason: "Missing application test",
        durationMin: 30,
        completedAt: new Date(Date.now() - 60_000),
        attendedTutorIds: [tutor.id],
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await expect(
      head.student.decideAppeal({
        id: MISSING_CUID,
        overturn: false,
        reason: "Missing appeal",
        expectedUpdatedAt: new Date(),
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await expect(
      head.student.decideAppeal({
        id: MISSING_CUID,
        overturn: true,
        reason: "Missing overturn appeal",
        expectedUpdatedAt: new Date(),
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await expect(
      head.studentWorkflow.resend({ id: MISSING_CUID }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await expect(
      head.studentWorkflow.resolveReview({
        id: MISSING_CUID,
        approve: false,
        ticket: "unused-ticket",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await expect(
      head.translationReview.decide({
        id: MISSING_CUID,
        approve: false,
        expectedUpdatedAt: new Date(),
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await expect(
      head.home.deleteNews({ id: MISSING_CUID }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await expect(
      head.home.setImageAlt({ id: MISSING_CUID, alt: "New alt" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await expect(
      head.home.reorderSections({ ids: [section.id, MISSING_CUID] }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(
      (
        await db.landingSection.findUniqueOrThrow({
          where: { id: section.id },
        })
      ).sortOrder,
    ).toBe(7);

    await expect(
      head.home.deleteSection({ id: MISSING_CUID }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await expect(
      head.home.reorderPages({ ids: [page.id, MISSING_CUID] }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(
      (await db.customPage.findUniqueOrThrow({ where: { id: page.id } }))
        .navOrder,
    ).toBe(5);

    await expect(
      head.home.deletePage({ id: MISSING_CUID }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await expect(
      head.admin.setPatrolOrder({ roomIds: [room.id, MISSING_CUID] }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(
      (await db.room.findUniqueOrThrow({ where: { id: room.id } })).patrolOrder,
    ).toBe(4);
  });

  it("R5-05: direct calls to excuseMeeting and activateAccount outside databaseScope commit notifications atomically on the injected transaction", async () => {
    expect(databaseScope.getStore()).toBeUndefined();

    await db.programFeature.upsert({
      where: { key: "MEETINGS" },
      create: { key: "MEETINGS", enabled: true },
      update: { enabled: true },
    });
    await db.policyDocument.create({
      data: {
        slug: "tutor-policy",
        locale: "en",
        version: "v1",
        title: "Tutor Policy",
        body: "Tutor policy body",
      },
    });
    const admin = await db.user.create({
      data: {
        id: "r505-admin",
        name: "R505 Admin",
        email: "r505-admin@example.test",
        role: "ADMIN",
        emailVerifiedAt: new Date(),
      },
    });
    const activeTutor = await db.tutor.create({
      data: {
        id: "r505-active-tutor",
        englishName: "Active Excuse Tutor",
        status: "ACTIVE",
      },
    });
    const activeUser = await db.user.create({
      data: {
        id: "r505-active-user",
        name: "Active Excuse Tutor",
        email: "r505-active@example.test",
        role: "TUTOR",
        tutorId: activeTutor.id,
        emailVerifiedAt: new Date(),
      },
    });
    const policy = await currentPolicy(db, "tutor-policy");
    await db.policyAcceptance.create({
      data: {
        userId: activeUser.id,
        slug: "tutor-policy",
        revision: policy.revision,
        snapshot: { documents: policy.documents },
        signature: "Active Excuse Tutor",
      },
    });
    const term = await db.term.create({
      data: {
        id: "r505-term",
        schoolYear: "2026-27",
        quarter: "Q1",
        name: "2026-27 Q1",
        active: true,
      },
    });
    const meeting = await db.tutorMeeting.create({
      data: {
        id: "cm00000000000000000002222",
        title: "Weekly Tutor Sync",
        date: new Date(Date.now() + 3 * 60 * 60 * 1000),
        termId: term.id,
      },
    });
    const pendingTutor = await db.tutor.create({
      data: {
        id: "r505-pending-tutor",
        englishName: "Pending Activation Tutor",
        status: "PENDING",
      },
    });
    const pendingUser = await db.user.create({
      data: {
        id: "r505-pending-user",
        name: "Pending Activation Tutor",
        email: "r505-pending@example.test",
        role: "TUTOR",
        tutorId: pendingTutor.id,
        emailVerifiedAt: new Date(),
      },
    });

    // 1. excuseMeeting inside an injected rolled-back tx must NOT leak notifications to global db.
    await expect(
      db.$transaction(async (tx) => {
        await excuseMeeting(tx, activeUser.id, activeTutor.id, {
          meetingId: meeting.id,
          reason: "Doctor appointment",
        });
        expect(
          await tx.notification.count({ where: { userId: admin.id } }),
        ).toBe(1);
        expect(
          await db.notification.count({ where: { userId: admin.id } }),
        ).toBe(0);
        throw new Error("Force rollback excuseMeeting");
      }),
    ).rejects.toThrow("Force rollback excuseMeeting");

    expect(
      await db.meetingAttendance.count({
        where: { meetingId: meeting.id, tutorId: activeTutor.id },
      }),
    ).toBe(0);
    expect(
      await db.notification.count({ where: { userId: admin.id } }),
    ).toBe(0);

    // Direct call commits attendance + notification atomically.
    await expect(
      excuseMeeting(db, activeUser.id, activeTutor.id, {
        meetingId: meeting.id,
        reason: "Doctor appointment",
      }),
    ).resolves.toEqual({ ok: true });
    expect(
      await db.meetingAttendance.count({
        where: { meetingId: meeting.id, tutorId: activeTutor.id },
      }),
    ).toBe(1);
    expect(
      await db.notification.count({ where: { userId: admin.id } }),
    ).toBe(1);

    // 2. activateAccount inside an injected rolled-back tx must NOT leak notifications to global db.
    await expect(
      db.$transaction(async (tx) => {
        await activateAccount(tx, pendingUser.id, pendingTutor.id, {
          available: false,
        });
        expect(
          await tx.notification.count({ where: { userId: admin.id } }),
        ).toBe(2);
        expect(
          await db.notification.count({ where: { userId: admin.id } }),
        ).toBe(1);
        throw new Error("Force rollback activateAccount");
      }),
    ).rejects.toThrow("Force rollback activateAccount");

    expect(
      (
        await db.tutor.findUniqueOrThrow({
          where: { id: pendingTutor.id },
        })
      ).status,
    ).toBe("PENDING");
    expect(
      await db.notification.count({ where: { userId: admin.id } }),
    ).toBe(1);

    // Direct call commits status change + notification atomically.
    await expect(
      activateAccount(db, pendingUser.id, pendingTutor.id, {
        available: false,
      }),
    ).resolves.toEqual({ ok: true, status: "OPTED_OUT" });
    expect(
      (
        await db.tutor.findUniqueOrThrow({
          where: { id: pendingTutor.id },
        })
      ).status,
    ).toBe("OPTED_OUT");
    expect(
      await db.notification.count({ where: { userId: admin.id } }),
    ).toBe(2);
  });
});
