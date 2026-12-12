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
  const actual = await importOriginal<typeof import("~/server/transactions")>();
  return {
    ...actual,
    inTransaction: vi.fn(async (db: DomainDb, fn: (tx: TransactionDb) => Promise<unknown>) =>
      fn(db as unknown as TransactionDb),
    ),
    lockEntity: vi.fn(async (_tx: TransactionDb, key: string) => {
      callOrder.push(`lockEntity:${key}`);
    }),
  };
});

import {
  assertRequestNoticeManager,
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
      count: vi.fn(async () => 0),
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
});
