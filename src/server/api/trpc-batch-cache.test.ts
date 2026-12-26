import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  userFindUnique: vi.fn(),
  tutorFindUnique: vi.fn(),
  retiredHistoryFindMany: vi.fn(),
  policyAcceptanceFindFirst: vi.fn(),
  runAuditedMutation: vi.fn(
    async (
      db: unknown,
      _actor: unknown,
      _path: string,
      run: (auditedDb: unknown) => Promise<unknown>,
    ) => run(db),
  ),
}));

vi.mock("~/server/auth", () => ({ auth: mocks.auth }));
vi.mock("~/server/db", () => ({
  db: {
    user: { findUnique: mocks.userFindUnique },
    tutor: { findUnique: mocks.tutorFindUnique },
    retiredHistoryOwnership: { findMany: mocks.retiredHistoryFindMany },
    policyAcceptance: { findFirst: mocks.policyAcceptanceFindFirst },
  },
}));
vi.mock("~/server/audit/evidence", () => ({
  runAuditedMutation: mocks.runAuditedMutation,
  recordAuditAttempt: vi.fn(),
  auditAttemptRecorded: vi.fn(() => false),
}));

import { recordVerifiedRequestUser } from "~/server/auth/request-user";
import { databaseScope } from "~/server/db-scope";
import {
  activeTutorProcedure,
  createCallerFactory,
  createTRPCContext,
  createTRPCRouter,
  protectedProcedure,
  publicProcedure,
  translationReviewerProcedure,
} from "./trpc";

const testRouter = createTRPCRouter({
  q1: protectedProcedure.query(({ ctx }) => ({ role: ctx.session.role })),
  q2: activeTutorProcedure.query(({ ctx }) => ({ tutorId: ctx.session.tutorId })),
  q3: activeTutorProcedure.query(({ ctx }) => ({ tutorId: ctx.session.tutorId })),
  m1: protectedProcedure.mutation(({ ctx }) => ({ role: ctx.session.role })),
  reviewList: translationReviewerProcedure.query(() => ({ ok: true })),
  pubMut: publicProcedure.mutation(() => ({ ok: true })),
  student: createTRPCRouter({
    me: protectedProcedure.query(({ ctx }) => ({ userId: ctx.session.user.id })),
  }),
});

const createCaller = createCallerFactory(testRouter);

const activeAccount = {
  id: "user-1",
  email: "tutor1@example.test",
  role: "TUTOR" as const,
  mergedIntoId: null,
  recoveryVoidedAt: null,
  emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
  mustChangePassword: false,
  sessionVersion: 2,
  historyAccessRevision: 0,
  tutorId: "tutor-1",
  tutorAccessRevoked: false,
  schoolDeparture: null,
  canTranslate: false,
  crewStatus: null,
  tuteeMember: true,
  studentId: "student-1",
  suspendedAt: null,
  name: "Tutor One",
  username: "tutor1",
  tutor: { id: "tutor-1", username: "tutor1", status: "ACTIVE" as const },
};

describe("tRPC per-request account & tutor batch deduplication", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auth.mockResolvedValue({
      user: { id: "user-1", name: "Tutor One" },
      role: "TUTOR",
      tutorId: "tutor-1",
      historyAccessRevision: 0,
    });
    mocks.userFindUnique.mockImplementation(
      async (args: { where?: { id?: string }; select?: Record<string, boolean> }) => {
        if (args.select && "role" in args.select) return activeAccount;
        return {
          historyAccessRevision: 0,
          mergedIntoId: null,
          recoveryVoidedAt: null,
        };
      },
    );
    mocks.tutorFindUnique.mockResolvedValue({ status: "ACTIVE" });
    mocks.retiredHistoryFindMany.mockResolvedValue([]);
    mocks.policyAcceptanceFindFirst.mockResolvedValue({ id: "pa-1" });
  });

  it("deduplicates pre-read User and Tutor lookups across sibling queries sharing one request ctx", async () => {
    const ctx = await createTRPCContext({ headers: new Headers() });
    const caller = createCaller(ctx);

    const [r1, r2, r3] = await Promise.all([
      caller.q1(),
      caller.q2(),
      caller.q3(),
    ]);

    expect(r1).toEqual({ role: "TUTOR" });
    expect(r2).toEqual({ tutorId: "tutor-1" });
    expect(r3).toEqual({ tutorId: "tutor-1" });

    // Pre-read account lookup ran ONCE across 3 sibling queries; post-read generation check ran per query.
    const preReadAccountCalls = mocks.userFindUnique.mock.calls.filter(
      ([arg]) => Boolean((arg as { select?: Record<string, boolean> }).select?.role),
    );
    expect(preReadAccountCalls).toHaveLength(1);
    expect(mocks.tutorFindUnique).toHaveBeenCalledTimes(1);
  });

  it("never reuses cached account state across mutations or separate requests", async () => {
    const ctx1 = await createTRPCContext({ headers: new Headers() });
    const caller1 = createCaller(ctx1);

    await caller1.q1();
    await caller1.m1();
    await caller1.q1();

    const preReadAccountCalls = mocks.userFindUnique.mock.calls.filter(
      ([arg]) => Boolean((arg as { select?: Record<string, boolean> }).select?.role),
    );
    // 1st q1 populates, m1 reads live & clears cache, 2nd q1 reads live again.
    expect(preReadAccountCalls).toHaveLength(3);

    const ctx2 = await createTRPCContext({ headers: new Headers() });
    const caller2 = createCaller(ctx2);
    await caller2.q1();
    const afterSecondRequest = mocks.userFindUnique.mock.calls.filter(
      ([arg]) => Boolean((arg as { select?: Record<string, boolean> }).select?.role),
    );
    expect(afterSecondRequest).toHaveLength(4);
  });

  it("rejects stale sessionVersion in protectedProcedure with UNAUTHORIZED", async () => {
    mocks.auth.mockResolvedValue({
      user: { id: "user-1", name: "Tutor One" },
      role: "TUTOR",
      tutorId: "tutor-1",
      sessionVersion: 1,
      historyAccessRevision: 0,
    });
    const ctx = await createTRPCContext({ headers: new Headers() });
    await expect(createCaller(ctx).q1()).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });

    mocks.auth.mockResolvedValue({
      user: { id: "user-1", name: "Tutor One" },
      role: "TUTOR",
      tutorId: "tutor-1",
      sessionVersion: 2,
      historyAccessRevision: 0,
    });
    const ctxCurrent = await createTRPCContext({ headers: new Headers() });
    await expect(createCaller(ctxCurrent).q1()).resolves.toEqual({
      role: "TUTOR",
    });
  });

  it("excludes VIEWER from translationReviewerProcedure even if canTranslate is true", async () => {
    mocks.auth.mockResolvedValue({
      user: { id: "viewer-1", name: "Viewer" },
      role: "VIEWER",
      tutorId: null,
      sessionVersion: 2,
      historyAccessRevision: 0,
    });
    mocks.userFindUnique.mockImplementation(
      async (args: { select?: Record<string, boolean> }) => {
        if (args.select && "role" in args.select) {
          return { ...activeAccount, role: "VIEWER", canTranslate: true };
        }
        return {
          historyAccessRevision: 0,
          mergedIntoId: null,
          recoveryVoidedAt: null,
        };
      },
    );
    const ctx = await createTRPCContext({ headers: new Headers() });
    await expect(createCaller(ctx).reviewList()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("pre-seeds accounts and tutors from Auth.js verified AsyncLocalStorage capture without extra pre-read queries, isolates concurrent requests, and clears on mutation", async () => {
    const accountB = {
      ...activeAccount,
      id: "user-2",
      email: "tutor2@example.test",
      name: "Tutor Two",
      username: "tutor2",
      tutorId: "tutor-2",
      tutor: { id: "tutor-2", username: "tutor2", status: "ACTIVE" as const },
    };

    // Simulate overlapping concurrent requests recording distinct verified rows.
    let releaseA!: () => void;
    const waitA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let callCount = 0;
    mocks.auth.mockImplementation(async () => {
      const idx = ++callCount;
      if (idx === 1) {
        await waitA;
        recordVerifiedRequestUser(activeAccount);
        return {
          user: { id: "user-1", name: "Tutor One" },
          role: "TUTOR",
          tutorId: "tutor-1",
          historyAccessRevision: 0,
        };
      }
      recordVerifiedRequestUser(accountB);
      return {
        user: { id: "user-2", name: "Tutor Two" },
        role: "TUTOR",
        tutorId: "tutor-2",
        historyAccessRevision: 0,
      };
    });

    const ctxAPromise = createTRPCContext({ headers: new Headers() });
    const ctxBPromise = createTRPCContext({ headers: new Headers() });
    releaseA();
    const [ctxA, ctxB] = await Promise.all([ctxAPromise, ctxBPromise]);

    const callerA = createCaller(ctxA);
    const callerB = createCaller(ctxB);

    // Pre-seeded queries hit ZERO extra pre-read user.findUnique / tutor.findUnique calls!
    const [a1, a2, b1, b2] = await Promise.all([
      callerA.q1(),
      callerA.q2(),
      callerB.q1(),
      callerB.q2(),
    ]);
    expect(a1).toEqual({ role: "TUTOR" });
    expect(a2).toEqual({ tutorId: "tutor-1" });
    expect(b1).toEqual({ role: "TUTOR" });
    expect(b2).toEqual({ tutorId: "tutor-2" });

    const preReadCallsAfterPreseed = mocks.userFindUnique.mock.calls.filter(
      ([arg]) => Boolean((arg as { select?: Record<string, boolean> }).select?.role),
    );
    expect(preReadCallsAfterPreseed).toHaveLength(0);
    expect(mocks.tutorFindUnique).toHaveBeenCalledTimes(0);

    // Dual-role tuteeOperations check is memoized across sibling queries in one batch...
    await Promise.all([callerA.student.me(), callerA.student.me()]);
    expect(mocks.policyAcceptanceFindFirst).toHaveBeenCalledTimes(1);

    // ...and mutations bypass & clear accounts, tutors, and tuteePolicy!
    await callerA.m1();
    await callerA.student.me();
    expect(mocks.policyAcceptanceFindFirst).toHaveBeenCalledTimes(2);
    const preReadCallsAfterMutation = mocks.userFindUnique.mock.calls.filter(
      ([arg]) => Boolean((arg as { select?: Record<string, boolean> }).select?.role),
    );
    // m1 (live) + post-mutation student.me (cache cleared, live reload) = 2.
    expect(preReadCallsAfterMutation).toHaveLength(2);
  });

  it("bypasses pre-seeded cache inside databaseScope or when ctx.db differs from the cached client", async () => {
    mocks.auth.mockImplementation(async () => {
      recordVerifiedRequestUser(activeAccount);
      return {
        user: { id: "user-1", name: "Tutor One" },
        role: "TUTOR",
        tutorId: "tutor-1",
        historyAccessRevision: 0,
      };
    });

    const ctx = await createTRPCContext({ headers: new Headers() });

    // Inside databaseScope, pre-seeded cache must be bypassed (live read).
    const scopedCaller = createCaller(ctx);
    await databaseScope.run(ctx.db, () => scopedCaller.q1());
    const preReadInScope = mocks.userFindUnique.mock.calls.filter(
      ([arg]) => Boolean((arg as { select?: Record<string, boolean> }).select?.role),
    );
    expect(preReadInScope).toHaveLength(1);

    // Swapping ctx.db to a different client identity must also bypass the cache.
    const otherFindUnique = vi.fn(
      async (args: { select?: Record<string, boolean> }) =>
        args.select && "role" in args.select
          ? activeAccount
          : { historyAccessRevision: 0, mergedIntoId: null, recoveryVoidedAt: null },
    );
    const otherCtx = {
      ...ctx,
      db: {
        user: { findUnique: otherFindUnique },
        tutor: { findUnique: vi.fn().mockResolvedValue({ status: "ACTIVE" }) },
      } as unknown as typeof ctx.db,
    };
    await createCaller(otherCtx).q1();
    const otherPreRead = otherFindUnique.mock.calls.filter(([arg]) =>
      Boolean(arg.select?.role),
    );
    expect(otherPreRead).toHaveLength(1);
  });

  it("clears accounts, tutors, and tuteePolicy cache on publicProcedure mutations", async () => {
    mocks.auth.mockImplementation(async () => {
      recordVerifiedRequestUser(activeAccount);
      return {
        user: { id: "user-1", name: "Tutor One" },
        role: "TUTOR",
        tutorId: "tutor-1",
        historyAccessRevision: 0,
      };
    });

    const ctx = await createTRPCContext({ headers: new Headers() });
    const caller = createCaller(ctx);

    // Pre-seeded accounts + tutors serve q1 & q2 with zero pre-read user/tutor lookups,
    // and student.me populates tuteePolicy cache once.
    await caller.q1();
    await caller.q2();
    await caller.student.me();
    expect(
      mocks.userFindUnique.mock.calls.filter(([arg]) =>
        Boolean((arg as { select?: Record<string, boolean> }).select?.role),
      ),
    ).toHaveLength(0);
    expect(mocks.tutorFindUnique).toHaveBeenCalledTimes(0);
    expect(mocks.policyAcceptanceFindFirst).toHaveBeenCalledTimes(1);

    // Calling a publicProcedure mutation (e.g. invitation redemption) NEVER enters
    // protectedProcedure, yet must still clear all three request-cache maps.
    await caller.pubMut();

    await caller.q1();
    await caller.q2();
    await caller.student.me();
    expect(
      mocks.userFindUnique.mock.calls.filter(([arg]) =>
        Boolean((arg as { select?: Record<string, boolean> }).select?.role),
      ),
    ).toHaveLength(1);
    expect(mocks.tutorFindUnique).toHaveBeenCalledTimes(1);
    expect(mocks.policyAcceptanceFindFirst).toHaveBeenCalledTimes(2);
  });
});
