import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetRateLimitsForTest } from "~/server/rate-limit";

const mocks = vi.hoisted(() => ({
  findFirst: vi.fn(),
  tutorFindUnique: vi.fn(),
  transaction: vi.fn(),
  tokenCreate: vi.fn(),
  tokenFindUnique: vi.fn(),
  tokenUpdateMany: vi.fn(),
  sendEmail: vi.fn(),
}));

vi.mock("~/server/db", () => ({
  db: {
    user: { findFirst: mocks.findFirst },
    tutor: { findUnique: mocks.tutorFindUnique },
    passwordResetToken: {
      findUnique: mocks.tokenFindUnique,
      updateMany: mocks.tokenUpdateMany,
    },
    $transaction: mocks.transaction,
  },
}));
vi.mock("~/server/account-profile", () => ({
  lockAccountProfile: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("~/server/email/sender", () => ({
  isEmailDeliveryAvailable: () => true,
  emailSender: { send: mocks.sendEmail },
}));
vi.mock("~/server/email/direct-delivery", () => ({
  sendEmailWithReceipt: async (
    message: unknown,
    receipt: { emailed: boolean },
    onAccepted?: (ctx: { deferred: boolean }) => Promise<void>,
  ) => {
    await mocks.sendEmail(message);
    receipt.emailed = true;
    if (onAccepted) await onAccepted({ deferred: false });
  },
}));
vi.mock("~/server/email/urls", () => ({
  emailOrigin: () => "https://school.example.test",
}));

import {
  issueAccountVerification,
  issueOnboardingSetup,
  issuePasswordReset,
  issueTutorSetupLink,
  resetPassword,
} from "./password-reset";

beforeEach(() => {
  vi.resetAllMocks();
  resetRateLimitsForTest();
  const user = {
    id: "user-canonical-1",
    email: "primary@example.test",
    emailLocale: "en",
    mergedIntoId: null,
    recoveryVoidedAt: null,
    emails: [{ email: "secondary@example.test" }],
  };
  mocks.findFirst.mockResolvedValue(user);
  mocks.transaction.mockImplementation(
    async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        $executeRaw: vi.fn().mockResolvedValue(1),
        $queryRaw: vi.fn().mockResolvedValue([{ id: user.id }]),
        accountEmail: {
          findUnique: vi.fn().mockResolvedValue({
            userId: user.id,
            verifiedAt: new Date(),
          }),
        },
        user: { findUniqueOrThrow: vi.fn().mockResolvedValue(user) },
        passwordResetToken: { create: mocks.tokenCreate },
      }),
  );
  mocks.tokenCreate.mockResolvedValue({ id: "tok" });
  mocks.sendEmail.mockResolvedValue(undefined);
});

afterEach(() => {
  resetRateLimitsForTest();
});

it("enforces a canonical per-user.id cap of 3 resets/hour across aliases while preserving anti-enumeration", async () => {
  // Three distinct identifiers all resolving to the same canonical user.id succeed.
  await expect(issuePasswordReset("primary@example.test")).resolves.toBeUndefined();
  await expect(issuePasswordReset("secondary@example.test")).resolves.toBeUndefined();
  await expect(issuePasswordReset("tutor_handle")).resolves.toBeUndefined();
  expect(mocks.tokenCreate).toHaveBeenCalledTimes(3);
  expect(mocks.sendEmail).toHaveBeenCalledTimes(3);

  // Fourth reset for the same canonical user.id silently no-ops (no error, no token, no email).
  await expect(issuePasswordReset("primary@example.test")).resolves.toBeUndefined();
  expect(mocks.tokenCreate).toHaveBeenCalledTimes(3);
  expect(mocks.sendEmail).toHaveBeenCalledTimes(3);

  // Staff setup mode is not blocked by the forgot-password reset cap.
  await expect(
    issuePasswordReset("primary@example.test", { mode: "setup" }),
  ).resolves.toBeUndefined();
  expect(mocks.tokenCreate).toHaveBeenCalledTimes(4);
  expect(mocks.sendEmail).toHaveBeenCalledTimes(4);
});

it("rejects non-64-hex tokens in resetPassword before database lookup", async () => {
  mocks.tokenFindUnique.mockResolvedValue(null);
  for (const malformed of [
    "",
    "bad-token",
    "a".repeat(63),
    "a".repeat(65),
    "z".repeat(64),
  ]) {
    await expect(
      resetPassword(malformed, "ValidPassword123!"),
    ).resolves.toBeNull();
  }
  expect(mocks.tokenFindUnique).not.toHaveBeenCalled();

  await expect(
    resetPassword("a".repeat(64), "ValidPassword123!"),
  ).resolves.toBeNull();
  expect(mocks.tokenFindUnique).toHaveBeenCalledTimes(1);
});

it("issueAccountVerification enforces canonical lock order (username-namespace -> account-profile -> sorted User locks -> account-verification) and rejects demoted/suspended actors", async () => {
  const events: string[] = [];
  const targetUser = {
    id: "user-target-b",
    email: "target@example.test",
    emailLocale: "en",
    emailVerifiedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
  };
  const liveActor = {
    id: "user-actor-a",
    role: "ADMIN",
    suspendedAt: null as Date | null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
  };
  mocks.transaction.mockImplementation(
    async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        $executeRaw: vi.fn(async (_parts: TemplateStringsArray, key?: string) => {
          if (typeof key === "string") events.push(`advisory:${key}`);
          return 1;
        }),
        $queryRaw: vi.fn(async (parts: TemplateStringsArray, id?: string) => {
          const sql = parts.join("?");
          if (sql.includes("FOR UPDATE")) events.push(`user:${id}:FOR UPDATE`);
          else if (sql.includes("FOR SHARE")) events.push(`user:${id}:FOR SHARE`);
          return [{ id }];
        }),
        user: {
          findUnique: vi.fn(async () => liveActor),
          findUniqueOrThrow: vi.fn(async () => targetUser),
        },
        passwordResetToken: {
          count: vi.fn(async () => 0),
          create: mocks.tokenCreate,
        },
      }),
  );

  await expect(
    issueAccountVerification(targetUser.id, liveActor.id),
  ).resolves.toEqual({ emailed: true });
  expect(events).toEqual([
    "advisory:identity:username-namespace",
    "advisory:account-profile:user-target-b",
    "user:user-actor-a:FOR SHARE",
    "user:user-target-b:FOR UPDATE",
    "advisory:account-verification:user-target-b",
  ]);

  // Demoted or suspended actor is rejected before account-verification lock or token creation.
  events.length = 0;
  mocks.tokenCreate.mockClear();
  liveActor.role = "TUTOR";
  await expect(
    issueAccountVerification(targetUser.id, liveActor.id),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(mocks.tokenCreate).not.toHaveBeenCalled();
  expect(events).not.toContain("advisory:account-verification:user-target-b");

  liveActor.role = "ADMIN";
  liveActor.suspendedAt = new Date("2026-10-01T00:00:00Z");
  await expect(
    issueAccountVerification(targetUser.id, liveActor.id),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(mocks.tokenCreate).not.toHaveBeenCalled();
});

it("issueTutorSetupLink existing-login branch enforces canonical lock order and rejects demoted/suspended actors", async () => {
  const events: string[] = [];
  const linkedUser = {
    id: "user-tutor-b",
    email: "tutor@example.test",
    emailLocale: "en",
    mergedIntoId: null,
    recoveryVoidedAt: null,
    emails: [{ email: "tutor@example.test" }],
  };
  const liveActor = {
    id: "user-actor-a",
    role: "COORDINATOR",
    suspendedAt: null as Date | null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
  };
  mocks.tutorFindUnique.mockResolvedValue({
    id: "tutor-1",
    email: "tutor@example.test",
    user: linkedUser,
    retainedOwner: null,
  });
  mocks.findFirst.mockResolvedValue(linkedUser);
  mocks.transaction.mockImplementation(
    async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        $executeRaw: vi.fn(async (_parts: TemplateStringsArray, key?: string) => {
          if (typeof key === "string") events.push(`advisory:${key}`);
          return 1;
        }),
        $queryRaw: vi.fn(async (parts: TemplateStringsArray, id?: string) => {
          const sql = parts.join("?");
          if (sql.includes('FROM "Tutor"') && sql.includes("FOR UPDATE"))
            events.push(`tutor:${id}:FOR UPDATE`);
          else if (sql.includes("FOR UPDATE")) events.push(`user:${id}:FOR UPDATE`);
          else if (sql.includes("FOR SHARE")) events.push(`user:${id}:FOR SHARE`);
          return [{ id }];
        }),
        accountEmail: {
          findUnique: vi.fn(async () => ({
            userId: linkedUser.id,
            verifiedAt: new Date(),
          })),
        },
        tutor: {
          findUnique: vi.fn(async () => ({
            id: "tutor-1",
            englishName: "Linked Tutor",
            email: "tutor@example.test",
            user: linkedUser,
          })),
        },
        user: {
          findUnique: vi.fn(async () => liveActor),
          findUniqueOrThrow: vi.fn(async () => linkedUser),
        },
        passwordResetToken: { create: mocks.tokenCreate },
      }),
  );

  await expect(issueTutorSetupLink("tutor-1", liveActor.id)).resolves.toEqual({
    ok: true,
    delivery: { emailed: true },
  });
  expect(events).toEqual([
    "advisory:identity:username-namespace",
    "advisory:account-profile:user-tutor-b",
    "user:user-actor-a:FOR SHARE",
    "user:user-tutor-b:FOR UPDATE",
    "tutor:tutor-1:FOR UPDATE",
  ]);

  mocks.tokenCreate.mockClear();
  liveActor.role = "VIEWER";
  await expect(
    issueTutorSetupLink("tutor-1", liveActor.id),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(mocks.tokenCreate).not.toHaveBeenCalled();
});

it("issueAccountVerification and issueTutorSetupLink forward custom database client and record transactional audit with live locked actor", async () => {
  const auditRows: Array<Record<string, unknown>> = [];
  const customTokenCreate = vi.fn(async () => ({ id: "custom-tok" }));
  const targetUser = {
    id: "user-target-custom",
    email: "custom-tutor@example.test",
    emailLocale: "en",
    emailVerifiedAt: null as Date | null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    emails: [{ email: "custom-tutor@example.test" }],
  };
  const liveActor = {
    id: "actor-custom-1",
    name: "Live Locked Admin",
    username: "liveadmin",
    role: "ADMIN",
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
  };
  const customTx = {
    $executeRaw: vi.fn(async () => 1),
    $queryRaw: vi.fn(async () => [{ id: "row-1" }]),
    accountEmail: {
      findUnique: vi.fn(async () => ({
        userId: targetUser.id,
        verifiedAt: new Date(),
      })),
    },
    user: {
      findUnique: vi.fn(async () => liveActor),
      findUniqueOrThrow: vi.fn(async () => targetUser),
    },
    tutor: {
      findUnique: vi.fn(async () => ({
        id: "tutor-custom-1",
        englishName: "Locked Tutor Name",
        user: targetUser,
      })),
    },
    passwordResetToken: {
      count: vi.fn(async () => 0),
      create: customTokenCreate,
    },
    auditLog: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        auditRows.push(data);
        return { id: `audit-${auditRows.length}` };
      }),
    },
  };
  const customDb = {
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn(customTx),
    ),
    user: {
      findFirst: vi.fn(async () => targetUser),
      findUnique: vi.fn(async () => liveActor),
    },
    tutor: {
      findUnique: vi.fn(async () => ({
        id: "tutor-custom-1",
        englishName: "Stale Preflight Name",
        email: targetUser.email,
        user: targetUser,
        retainedOwner: null,
      })),
    },
  };

  // Global db mocks must NOT be called when customDb is provided.
  mocks.transaction.mockClear();
  mocks.findFirst.mockClear();
  mocks.tutorFindUnique.mockClear();

  await expect(
    issueAccountVerification(
      targetUser.id,
      liveActor.id,
      customDb as unknown as Parameters<typeof issueAccountVerification>[2],
    ),
  ).resolves.toEqual({ emailed: true });
  expect(customDb.$transaction).toHaveBeenCalledTimes(1);
  expect(mocks.transaction).not.toHaveBeenCalled();

  await expect(
    issueTutorSetupLink(
      "tutor-custom-1",
      liveActor.id,
      customDb as unknown as Parameters<typeof issueTutorSetupLink>[2],
      { recordSetupAudit: true },
    ),
  ).resolves.toEqual({ ok: true, delivery: { emailed: true } });
  expect(customDb.$transaction).toHaveBeenCalledTimes(2);
  expect(mocks.transaction).not.toHaveBeenCalled();
  expect(mocks.tutorFindUnique).not.toHaveBeenCalled();
  expect(auditRows).toHaveLength(1);
  expect(auditRows[0]).toMatchObject({
    userId: liveActor.id,
    userName: "Live Locked Admin",
    operation: "admin.sendTutorSetup",
    entity: "Tutor",
    entityId: "tutor-custom-1",
    action: "Requested account setup email for Locked Tutor Name",
  });
});

it("issueTutorSetupLink linked-user branch throws CONFLICT without token, email, or audit on concurrent unlink, relink, or email rotation", async () => {
  const initialUser = {
    id: "user-linked-1",
    email: "linked@example.test",
    emailLocale: "en",
    mergedIntoId: null,
    recoveryVoidedAt: null,
  };
  const liveActor = {
    id: "actor-admin-1",
    name: "Admin One",
    username: "admin1",
    role: "ADMIN",
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
  };

  for (const scenario of [
    {
      label: "concurrently unlinked",
      postLockTutor: { id: "tutor-toctou", englishName: "Tutor", user: null },
    },
    {
      label: "concurrently re-linked to another user",
      postLockTutor: {
        id: "tutor-toctou",
        englishName: "Tutor",
        user: { ...initialUser, id: "user-other-2" },
      },
    },
    {
      label: "concurrently rotated email",
      postLockTutor: {
        id: "tutor-toctou",
        englishName: "Tutor",
        user: { ...initialUser, email: "rotated@example.test" },
      },
    },
    {
      label: "concurrently merged/voided user",
      postLockTutor: {
        id: "tutor-toctou",
        englishName: "Tutor",
        user: { ...initialUser, mergedIntoId: "user-survivor" },
      },
    },
  ]) {
    const tokenCreate = vi.fn();
    const auditCreate = vi.fn();
    mocks.sendEmail.mockClear();
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      $queryRaw: vi.fn(async () => [{ id: "row-1" }]),
      user: { findUnique: vi.fn(async () => liveActor) },
      tutor: { findUnique: vi.fn(async () => scenario.postLockTutor) },
      accountEmail: {
        findUnique: vi.fn(async () => ({
          userId: initialUser.id,
          verifiedAt: new Date(),
        })),
      },
      passwordResetToken: { create: tokenCreate },
      auditLog: { create: auditCreate },
    };
    const customDb = {
      $transaction: vi.fn(async (fn: (client: unknown) => Promise<unknown>) =>
        fn(tx),
      ),
      tutor: {
        findUnique: vi.fn(async () => ({
          id: "tutor-toctou",
          englishName: "Tutor",
          email: initialUser.email,
          user: initialUser,
          retainedOwner: null,
        })),
      },
    };

    await expect(
      issueTutorSetupLink(
        "tutor-toctou",
        liveActor.id,
        customDb as unknown as Parameters<typeof issueTutorSetupLink>[2],
        { recordSetupAudit: true },
      ),
      `should reject ${scenario.label}`,
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(tokenCreate).not.toHaveBeenCalled();
    expect(auditCreate).not.toHaveBeenCalled();
    expect(mocks.sendEmail).not.toHaveBeenCalled();
  }
});

it("resetPassword forwards custom database client without touching global db", async () => {
  const customFindUnique = vi.fn(async () => null);
  const customDb = {
    passwordResetToken: { findUnique: customFindUnique },
  };
  mocks.tokenFindUnique.mockClear();

  await expect(
    resetPassword(
      "a".repeat(64),
      "ValidPassword123!",
      customDb as unknown as Parameters<typeof resetPassword>[2],
    ),
  ).resolves.toBeNull();
  expect(customFindUnique).toHaveBeenCalledTimes(1);
  expect(mocks.tokenFindUnique).not.toHaveBeenCalled();
});

it("issueOnboardingSetup binds directly to userId under canonical locks and delivers to the locked live email", async () => {
  const events: string[] = [];
  const tokenCreate = vi.fn(async (_args: unknown) => ({ id: "onboard-tok-1" }));
  const findFirst = vi.fn();
  const customDb = {
    user: { findFirst },
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        $executeRaw: vi.fn(async (_parts: TemplateStringsArray, key?: string) => {
          if (typeof key === "string") events.push(`advisory:${key}`);
          return 1;
        }),
        $queryRaw: vi.fn(async (parts: TemplateStringsArray, id?: string) => {
          const sql = parts.join("?");
          if (sql.includes("FOR UPDATE")) events.push(`user:${id}:FOR UPDATE`);
          return [{ id }];
        }),
        user: {
          findUniqueOrThrow: vi.fn(async () => ({
            id: "user-onboard-1",
            email: "Live-Updated@Example.Test",
            emailLocale: "en",
            emailVerifiedAt: null,
            mustChangePassword: true,
            suspendedAt: null,
            mergedIntoId: null,
            recoveryVoidedAt: null,
          })),
        },
        accountEmail: {
          findUnique: vi.fn(async ({ where }: { where: { email: string } }) => {
            events.push(`accountEmail:${where.email}`);
            return { userId: "user-onboard-1", verifiedAt: null };
          }),
        },
        passwordResetToken: { create: tokenCreate },
      }),
    ),
  };

  mocks.sendEmail.mockClear();
  await expect(
    issueOnboardingSetup(
      "user-onboard-1",
      customDb as unknown as Parameters<typeof issueOnboardingSetup>[1],
    ),
  ).resolves.toEqual({ emailed: true });

  expect(findFirst).not.toHaveBeenCalled();
  expect(events).toEqual([
    "advisory:identity:username-namespace",
    "advisory:account-profile:user-onboard-1",
    "user:user-onboard-1:FOR UPDATE",
    "accountEmail:live-updated@example.test",
  ]);
  expect(tokenCreate).toHaveBeenCalledOnce();
  expect(tokenCreate.mock.calls[0]?.[0]).toMatchObject({
    data: {
      userId: "user-onboard-1",
      targetEmail: "live-updated@example.test",
    },
  });
  expect(mocks.sendEmail).toHaveBeenCalledWith(
    expect.objectContaining({ to: "live-updated@example.test" }),
  );
});

it("issueOnboardingSetup refuses token creation and reports emailed: false for suspended, retired, completed, missing, or unowned-email accounts", async () => {
  const baseUser = {
    id: "user-onboard-guard",
    email: "member@example.test",
    emailLocale: "en",
    emailVerifiedAt: null as Date | null,
    mustChangePassword: true,
    suspendedAt: null as Date | null,
    mergedIntoId: null as string | null,
    recoveryVoidedAt: null as Date | null,
  };

  const cases = [
    {
      label: "suspended under lock",
      lockedRows: [{ id: baseUser.id }],
      user: { ...baseUser, suspendedAt: new Date("2026-10-01T00:00:00Z") },
      addressOwner: baseUser.id,
    },
    {
      label: "merged under lock",
      lockedRows: [{ id: baseUser.id }],
      user: { ...baseUser, mergedIntoId: "survivor-1" },
      addressOwner: baseUser.id,
    },
    {
      label: "recovery-voided under lock",
      lockedRows: [{ id: baseUser.id }],
      user: { ...baseUser, recoveryVoidedAt: new Date("2026-10-01T00:00:00Z") },
      addressOwner: baseUser.id,
    },
    {
      label: "already onboarded under lock",
      lockedRows: [{ id: baseUser.id }],
      user: {
        ...baseUser,
        emailVerifiedAt: new Date("2026-10-01T00:00:00Z"),
        mustChangePassword: false,
      },
      addressOwner: baseUser.id,
    },
    {
      label: "deleted before User FOR UPDATE",
      lockedRows: [] as Array<{ id: string }>,
      user: baseUser,
      addressOwner: baseUser.id,
    },
    {
      label: "primary email reassigned to another owner",
      lockedRows: [{ id: baseUser.id }],
      user: baseUser,
      addressOwner: "other-user",
    },
  ];

  for (const scenario of cases) {
    const tokenCreate = vi.fn();
    mocks.sendEmail.mockClear();
    const customDb = {
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          $executeRaw: vi.fn(async () => 1),
          $queryRaw: vi.fn(async () => scenario.lockedRows),
          user: { findUniqueOrThrow: vi.fn(async () => scenario.user) },
          accountEmail: {
            findUnique: vi.fn(async () => ({
              userId: scenario.addressOwner,
              verifiedAt: null,
            })),
          },
          passwordResetToken: { create: tokenCreate },
        }),
      ),
    };

    await expect(
      issueOnboardingSetup(
        baseUser.id,
        customDb as unknown as Parameters<typeof issueOnboardingSetup>[1],
      ),
      scenario.label,
    ).resolves.toEqual({ emailed: false });
    expect(tokenCreate, scenario.label).not.toHaveBeenCalled();
    expect(mocks.sendEmail, scenario.label).not.toHaveBeenCalled();
  }
});

it("P2-5 scopes supersession by explicit purpose column so public RESET never revokes active 7-day staff or 60-minute onboarding SETUP links", async () => {
  const stored: Array<{
    id: string;
    userId: string;
    purpose: string;
    consumedAt: Date | null;
  }> = [];
  const updateMany = mocks.tokenUpdateMany.mockImplementation(
    async ({
      where,
      data,
    }: {
      where: {
        userId: string;
        purpose: string;
        consumedAt: null;
        id?: { not?: string };
      };
      data: { consumedAt: Date };
    }) => {
      let count = 0;
      for (const row of stored) {
        if (
          row.userId === where.userId &&
          row.purpose === where.purpose &&
          row.consumedAt === null &&
          row.id !== where.id?.not
        ) {
          row.consumedAt = data.consumedAt;
          count += 1;
        }
      }
      return { count };
    },
  );
  const create = vi.fn(
    async ({
      data,
    }: {
      data: { userId: string; purpose: string; targetEmail: string };
    }) => {
      const row = {
        id: `tok-${stored.length + 1}`,
        userId: data.userId,
        purpose: data.purpose,
        consumedAt: null,
      };
      stored.push(row);
      return row;
    },
  );
  const user = {
    id: "user-p25",
    email: "p25@example.test",
    emailLocale: "en",
    emailVerifiedAt: null,
    mustChangePassword: true,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    emails: [],
  };
  mocks.findFirst.mockResolvedValue(user);
  const txObj = {
    $executeRaw: vi.fn().mockResolvedValue(1),
    $queryRaw: vi.fn().mockResolvedValue([{ id: user.id }]),
    accountEmail: {
      findUnique: vi.fn().mockResolvedValue({
        userId: user.id,
        verifiedAt: null,
      }),
    },
    user: {
      findUnique: vi.fn().mockResolvedValue({
        id: "actor-1",
        role: "ADMIN",
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
      }),
      findUniqueOrThrow: vi.fn().mockResolvedValue(user),
    },
    passwordResetToken: {
      count: vi.fn().mockResolvedValue(0),
      updateMany,
      create,
    },
  };
  mocks.transaction.mockImplementation(
    async (fn: (tx: unknown) => Promise<unknown>) => fn(txObj),
  );

  // 1. Issue a 60-minute onboarding SETUP link (same TTL as RESET, distinguished by explicit purpose).
  await expect(issueOnboardingSetup(user.id)).resolves.toEqual({
    emailed: true,
  });
  expect(stored).toHaveLength(1);
  expect(stored[0]).toMatchObject({ purpose: "SETUP", consumedAt: null });

  // 2. Ordinary public RESET request must NOT revoke the 60-minute onboarding SETUP link.
  updateMany.mockClear();
  await issuePasswordReset(user.email);
  expect(updateMany).toHaveBeenCalledWith({
    where: {
      userId: user.id,
      purpose: "RESET",
      consumedAt: null,
      id: { not: "tok-2" },
    },
    data: { consumedAt: expect.any(Date) as Date },
  });
  expect(stored[0]!.consumedAt).toBeNull();
  expect(stored[1]).toMatchObject({ purpose: "RESET", consumedAt: null });

  // 3. A second public RESET supersedes only the first RESET token, still sparing the SETUP link.
  await issuePasswordReset(user.email);
  expect(stored[0]!.consumedAt).toBeNull();
  expect(stored[1]!.consumedAt).toBeInstanceOf(Date);
  expect(stored[2]).toMatchObject({ purpose: "RESET", consumedAt: null });

  // 4. Staff SETUP (issueAccountVerification) supersedes only prior SETUP tokens, leaving RESET untouched.
  updateMany.mockClear();
  await issueAccountVerification(user.id, "actor-1");
  expect(updateMany).toHaveBeenCalledWith({
    where: {
      userId: user.id,
      purpose: "SETUP",
      consumedAt: null,
      id: { not: "tok-4" },
    },
    data: { consumedAt: expect.any(Date) as Date },
  });
  expect(stored[0]!.consumedAt).toBeInstanceOf(Date);
  expect(stored[2]!.consumedAt).toBeNull();
  expect(stored[3]).toMatchObject({ purpose: "SETUP", consumedAt: null });

  // 5. Alternate 60-minute setup mode (issuePasswordReset with mode: "setup") also persists purpose "SETUP".
  await issuePasswordReset(user.email, { mode: "setup" });
  expect(stored[3]!.consumedAt).toBeInstanceOf(Date);
  expect(stored[2]!.consumedAt).toBeNull();
  expect(stored[4]).toMatchObject({ purpose: "SETUP", consumedAt: null });

  // 6. Failed SMTP delivery must NOT supersede prior usable grants.
  updateMany.mockClear();
  mocks.sendEmail.mockRejectedValueOnce(new Error("SMTP rejected"));
  await expect(
    issuePasswordReset(user.email, { mode: "setup" }),
  ).rejects.toThrow("SMTP rejected");
  expect(updateMany).not.toHaveBeenCalled();
  expect(stored[4]!.consumedAt).toBeNull();
});

it("A2 ordinary RESET never supersedes pre-migration LEGACY password reset/setup tokens", async () => {
  const stored: Array<{
    id: string;
    userId: string;
    purpose: string;
    consumedAt: Date | null;
  }> = [
    {
      id: "tok-pre-migration-setup",
      userId: "user-legacy-a2",
      purpose: "LEGACY",
      consumedAt: null,
    },
  ];
  const updateMany = mocks.tokenUpdateMany.mockImplementation(
    async ({
      where,
      data,
    }: {
      where: {
        userId: string;
        purpose: string;
        consumedAt: null;
        id?: { not?: string };
      };
      data: { consumedAt: Date };
    }) => {
      let count = 0;
      for (const row of stored) {
        if (
          row.userId === where.userId &&
          row.purpose === where.purpose &&
          row.consumedAt === null &&
          row.id !== where.id?.not
        ) {
          row.consumedAt = data.consumedAt;
          count += 1;
        }
      }
      return { count };
    },
  );
  const create = vi.fn(
    async ({
      data,
    }: {
      data: { userId: string; purpose: string; targetEmail: string };
    }) => {
      const row = {
        id: `tok-${stored.length + 1}`,
        userId: data.userId,
        purpose: data.purpose,
        consumedAt: null,
      };
      stored.push(row);
      return row;
    },
  );
  const user = {
    id: "user-legacy-a2",
    email: "legacy-a2@example.test",
    emailLocale: "en",
    emailVerifiedAt: null,
    mustChangePassword: true,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    emails: [],
  };
  mocks.findFirst.mockResolvedValue(user);
  mocks.transaction.mockImplementation(
    async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        $executeRaw: vi.fn().mockResolvedValue(1),
        $queryRaw: vi.fn().mockResolvedValue([{ id: user.id }]),
        accountEmail: {
          findUnique: vi.fn().mockResolvedValue({
            userId: user.id,
            verifiedAt: null,
          }),
        },
        user: {
          findUniqueOrThrow: vi.fn().mockResolvedValue(user),
        },
        passwordResetToken: {
          updateMany,
          create,
        },
      }),
  );

  await issuePasswordReset(user.email);

  expect(updateMany).toHaveBeenCalledWith({
    where: {
      userId: user.id,
      purpose: "RESET",
      consumedAt: null,
      id: { not: "tok-2" },
    },
    data: { consumedAt: expect.any(Date) as Date },
  });
  expect(stored[0]).toMatchObject({
    id: "tok-pre-migration-setup",
    purpose: "LEGACY",
    consumedAt: null,
  });
  expect(stored[1]).toMatchObject({
    purpose: "RESET",
    consumedAt: null,
  });
});

it("P2-3 rejects common weak passwords in resetPassword before DB lookup", async () => {
  await expect(
    resetPassword("a".repeat(64), "password123"),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(mocks.tokenFindUnique).not.toHaveBeenCalled();
});
