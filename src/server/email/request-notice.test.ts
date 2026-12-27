import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainDb, TransactionDb } from "~/server/transactions";

const callOrder: string[] = [];

vi.mock("~/server/auth/username", () => ({
  lockUsernameNamespace: vi.fn(async () => {
    callOrder.push("lockUsernameNamespace");
  }),
}));

vi.mock("~/server/request-invalidity", () => ({
  lockApplicationReview: vi.fn(async () => {
    callOrder.push("lockApplicationReview");
  }),
  lockLegacySignupReview: vi.fn(async () => {
    callOrder.push("lockLegacySignupReview");
  }),
  lockStudentRequestReview: vi.fn(async () => {
    callOrder.push("lockStudentRequestReview");
  }),
}));

vi.mock("~/server/transactions", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    inTransaction: vi.fn(async (db: DomainDb, fn: (tx: TransactionDb) => Promise<unknown>) =>
      fn(db),
    ),
    lockEntity: vi.fn(async (_tx: TransactionDb, key: string) => {
      callOrder.push(`lockEntity:${key}`);
    }),
  };
});

import {
  assertRequestNoticeManager,
  currentRequestNotice,
  lockRequestNoticeSource,
  requestNoticeLocale,
  retryRequestNotice,
} from "./request-notice";
import { declineRequestAppeal } from "./request-appeal";

function makeTx(overrides?: {
  user?: Record<string, unknown> | null;
  firstUser?: Record<string, unknown> | null;
  alias?: Record<string, unknown> | null;
  survey?: Record<string, unknown> | null;
  application?: Record<string, unknown> | null;
  tutee?: Record<string, unknown> | null;
  tuteeReview?: Record<string, unknown> | null;
  regCode?: Record<string, unknown> | null;
  ownership?: Record<string, unknown> | null;
}) {
  const tx = {
    $queryRaw: vi.fn(async () => {
      callOrder.push("User:FOR_SHARE");
      return [];
    }),
    user: {
      findUnique: vi.fn(async () => {
        callOrder.push("user.findUnique");
        return overrides?.user ?? null;
      }),
      findFirst: vi.fn(async () => {
        callOrder.push("user.findFirst");
        return overrides?.firstUser ?? null;
      }),
    },
    accountEmail: {
      findUnique: vi.fn(async () => overrides?.alias ?? null),
    },
    studentSurvey: {
      findUnique: vi.fn(async () => {
        callOrder.push("studentSurvey.findUnique");
        return overrides?.survey ?? null;
      }),
      count: vi.fn(async () => 0),
    },
    tutorApplication: {
      findUnique: vi.fn(async () => overrides?.application ?? null),
      count: vi.fn(async () => 0),
    },
    registrationCode: {
      findFirst: vi.fn(async () => overrides?.regCode ?? null),
    },
    studentProfileOwnership: {
      findUnique: vi.fn(async () => overrides?.ownership ?? null),
    },
    tutee: {
      findUnique: vi.fn(async () => overrides?.tutee ?? null),
      count: vi.fn(async () => 0),
    },
    tuteeRequestInvalidity: {
      findUnique: vi.fn(async () => overrides?.tuteeReview ?? null),
    },
    emailDelivery: {
      findFirst: vi.fn(async () => null),
    },
    requestInvalidityAppeal: {
      findUnique: vi.fn(async () => null),
    },
  };
  return tx;
}

describe("request-notice and request-appeal guards (#1092)", () => {
  beforeEach(() => {
    callOrder.length = 0;
    vi.clearAllMocks();
  });

  it("locks username namespace and User FOR SHARE before verifying manager authority", async () => {
    const tx = makeTx({
      user: {
        role: "ADMIN",
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
      },
    });
    await expect(
      assertRequestNoticeManager(tx as unknown as TransactionDb, "admin-1"),
    ).resolves.toBeUndefined();
    expect(callOrder).toEqual([
      "lockUsernameNamespace",
      "User:FOR_SHARE",
      "user.findUnique",
    ]);
    expect(tx.user.findUnique).toHaveBeenCalledWith({
      where: { id: "admin-1" },
      select: {
        role: true,
        suspendedAt: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
      },
    });
  });

  it.each([
    ["recoveryVoidedAt", { role: "HEAD", suspendedAt: null, mergedIntoId: null, recoveryVoidedAt: new Date() }],
    ["suspendedAt", { role: "ADMIN", suspendedAt: new Date(), mergedIntoId: null, recoveryVoidedAt: null }],
    ["mergedIntoId", { role: "ADMIN", suspendedAt: null, mergedIntoId: "survivor", recoveryVoidedAt: null }],
    ["COORDINATOR", { role: "COORDINATOR", suspendedAt: null, mergedIntoId: null, recoveryVoidedAt: null }],
    ["missing", null],
  ])("rejects %s manager in assertRequestNoticeManager", async (_label, user) => {
    const tx = makeTx({ user });
    await expect(
      assertRequestNoticeManager(tx as unknown as TransactionDb, "actor-1"),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("authorizes manager before locking source in retryRequestNotice (no survey existence oracle)", async () => {
    const tx = makeTx({
      user: {
        role: "ADMIN",
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: new Date(),
      },
      survey: null,
    });
    await expect(
      retryRequestNotice(
        tx as unknown as DomainDb,
        { kind: "survey", id: "missing-survey" },
        { id: "voided-admin" },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(tx.studentSurvey.findUnique).not.toHaveBeenCalled();
    expect(callOrder).toEqual([
      "lockUsernameNamespace",
      "User:FOR_SHARE",
      "user.findUnique",
    ]);
  });

  it("authorizes manager before locking source in declineRequestAppeal", async () => {
    const tx = makeTx({
      user: {
        role: "HEAD",
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: new Date(),
      },
    });
    await expect(
      declineRequestAppeal(
        tx as unknown as DomainDb,
        {
          kind: "application",
          id: "app-1",
          appealId: "appeal-1",
          expectedReviewVersion: 0,
          reason: "Verified rejection",
        },
        { id: "voided-head" },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(callOrder).toEqual([
      "lockUsernameNamespace",
      "User:FOR_SHARE",
      "user.findUnique",
    ]);
  });

  it("excludes recovery-voided accounts in sourceRecipientLocale and requestNoticeLocale", async () => {
    const appTx = makeTx({
      application: { emailLocale: "en" },
      regCode: { usedByUserId: "voided-user" },
      user: {
        email: "applicant@example.test",
        emailLocale: "zh",
        mergedIntoId: null,
        recoveryVoidedAt: new Date(),
      },
    });
    await expect(
      requestNoticeLocale(appTx as unknown as DomainDb, {
        requestKind: "application",
        requestId: "app-1",
        recipient: "applicant@example.test",
      }),
    ).resolves.toBe("en");

    const signupTx = makeTx({
      ownership: null,
      firstUser: null,
    });
    await expect(
      requestNoticeLocale(signupTx as unknown as DomainDb, {
        requestKind: "signup",
        requestId: "tutee-1",
        recipient: "student@example.test",
      }),
    ).resolves.toBe("en");
    expect(signupTx.user.findFirst).toHaveBeenCalledWith({
      where: {
        studentId: "tutee-1",
        mergedIntoId: null,
        recoveryVoidedAt: null,
      },
      select: { id: true },
    });
  });

  it.each(["RECALLED", "DISQUALIFIED", "ABORTED", "INVALID_REJECTED"] as const)(
    "supersedes survey notices when StudentSurvey.state is terminal %s for both invalid and cleared notices (#1017)",
    async (state) => {
      for (const requestInvalid of [true, false]) {
        const tx = makeTx({
          survey: {
            id: "survey-1",
            state,
            email: "student@example.test",
            invalidityVersion: 2,
            invalidatedAt: requestInvalid ? new Date() : null,
            confirmedAt: new Date(),
            tuteeId: null,
          },
        });
        expect(
          await currentRequestNotice(tx as unknown as DomainDb, {
            requestKind: "survey",
            requestId: "survey-1",
            requestVersion: 2,
            requestInvalid,
            recipient: "student@example.test",
          }),
        ).toMatchObject({ current: false });
      }
    },
  );

  it.each(["ACCEPTED", "REJECTED", "RECALLED"] as const)(
    "supersedes application notices when TutorApplication.status is decided/terminal %s (#1017)",
    async (status) => {
      for (const requestInvalid of [true, false]) {
        const tx = makeTx({
          application: {
            id: "app-1",
            type: "INITIAL",
            status,
            email: "applicant@example.test",
            invalidityVersion: 2,
            invalidatedAt: requestInvalid ? new Date() : null,
          },
        });
        expect(
          await currentRequestNotice(tx as unknown as DomainDb, {
            requestKind: "application",
            requestId: "app-1",
            requestVersion: 2,
            requestInvalid,
            recipient: "applicant@example.test",
          }),
        ).toMatchObject({ current: false });
      }
    },
  );

  it.each(["PENDING", "INTERVIEW"] as const)(
    "keeps application notices current while TutorApplication.status is %s (#1017)",
    async (status) => {
      const tx = makeTx({
        application: {
          id: "app-1",
          type: "INITIAL",
          status,
          email: "applicant@example.test",
          invalidityVersion: 1,
          invalidatedAt: new Date(),
        },
      });
      expect(
        await currentRequestNotice(tx as unknown as DomainDb, {
          requestKind: "application",
          requestId: "app-1",
          requestVersion: 1,
          requestInvalid: true,
          recipient: "applicant@example.test",
        }),
      ).toEqual({ current: true, verified: false });
    },
  );

  it("supersedes legacy signup notices when Tutee is INACTIVE or has a LegacySignupDecline (#1017)", async () => {
    const baseReview = { invalidityVersion: 2, invalidatedAt: null };
    const row = {
      requestKind: "signup",
      requestId: "tutee-1",
      requestVersion: 2,
      requestInvalid: false,
      recipient: "legacy@example.test",
    };

    const inactiveTx = makeTx({
      tutee: {
        id: "tutee-1",
        signupSource: "SELF_SERVICE",
        status: "INACTIVE",
        email: "legacy@example.test",
        legacySignupDecline: null,
      },
      tuteeReview: baseReview,
    });
    expect(
      await currentRequestNotice(inactiveTx as unknown as DomainDb, row),
    ).toEqual({ current: false, verified: false });

    const declinedTx = makeTx({
      tutee: {
        id: "tutee-1",
        signupSource: "SELF_SERVICE",
        status: "PENDING",
        email: "legacy@example.test",
        legacySignupDecline: { tuteeId: "tutee-1" },
      },
      tuteeReview: baseReview,
    });
    expect(
      await currentRequestNotice(declinedTx as unknown as DomainDb, row),
    ).toEqual({ current: false, verified: false });

    const activeTx = makeTx({
      tutee: {
        id: "tutee-1",
        signupSource: "SELF_SERVICE",
        status: "PENDING",
        email: "legacy@example.test",
        legacySignupDecline: null,
      },
      tuteeReview: baseReview,
    });
    expect(
      await currentRequestNotice(activeTx as unknown as DomainDb, row),
    ).toEqual({ current: true, verified: false });
  });

  it("acquires lockUsernameNamespace before lockLegacySignupReview for kind === 'signup'", async () => {
    const tx = makeTx();
    await lockRequestNoticeSource(tx as unknown as TransactionDb, {
      kind: "signup",
      id: "tutee-1",
    });
    expect(callOrder).toEqual([
      "lockUsernameNamespace",
      "lockLegacySignupReview",
    ]);
  });
});
