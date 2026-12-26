import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  userFindUnique: vi.fn(),
  tutorFindUnique: vi.fn(),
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
  },
}));
vi.mock("~/server/audit/evidence", () => ({
  runAuditedMutation: mocks.runAuditedMutation,
  recordAuditAttempt: vi.fn(),
  auditAttemptRecorded: vi.fn(() => false),
}));

import {
  activeTutorProcedure,
  createCallerFactory,
  createTRPCContext,
  createTRPCRouter,
  protectedProcedure,
  translationReviewerProcedure,
} from "./trpc";

const testRouter = createTRPCRouter({
  q1: protectedProcedure.query(({ ctx }) => ({ role: ctx.session.role })),
  q2: activeTutorProcedure.query(({ ctx }) => ({ tutorId: ctx.session.tutorId })),
  q3: activeTutorProcedure.query(({ ctx }) => ({ tutorId: ctx.session.tutorId })),
  m1: protectedProcedure.mutation(({ ctx }) => ({ role: ctx.session.role })),
  reviewList: translationReviewerProcedure.query(() => ({ ok: true })),
});

const createCaller = createCallerFactory(testRouter);

const activeAccount = {
  role: "TUTOR",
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
  crewStatus: "NONE",
  tuteeMember: false,
  studentId: null,
  suspendedAt: null,
  name: "Tutor One",
  username: "tutor1",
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
      async (args: { select?: Record<string, boolean> }) => {
        if (args.select && "role" in args.select) return activeAccount;
        return {
          historyAccessRevision: 0,
          mergedIntoId: null,
          recoveryVoidedAt: null,
        };
      },
    );
    mocks.tutorFindUnique.mockResolvedValue({ status: "ACTIVE" });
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
});
