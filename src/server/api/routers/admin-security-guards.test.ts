import { randomUUID } from "node:crypto";
import type { Session } from "next-auth";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as NotificationsCreateModule from "~/server/notifications/create";
import type * as TransactionsModule from "~/server/transactions";
import { resetRateLimitsForTest } from "~/server/rate-limit";

const mocks = vi.hoisted(() => ({
  findUniqueUser: vi.fn(),
  findUniqueOrThrowUser: vi.fn(),
  findManyUser: vi.fn(),
  updateUser: vi.fn(),
  auditCreate: vi.fn(),
  countResetTokens: vi.fn(),
  createResetToken: vi.fn(),
  verifyPasswordAsync: vi.fn(),
  verifyPassword: vi.fn(),
  isEmailDeliveryAvailable: vi.fn(),
  sendEmailWithReceipt: vi.fn(),
  ensureNameFallbackForRole: vi.fn(),
  reconcileManagementReviewNotifications: vi.fn(),
  lockAccountProfile: vi.fn(),
  lockUsernameNamespace: vi.fn(),
  lockEntity: vi.fn(),
  queryRaw: vi.fn(),
}));

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/db", () => ({
  db: {
    user: {
      findUnique: mocks.findUniqueUser,
      findUniqueOrThrow: mocks.findUniqueOrThrowUser,
      findMany: mocks.findManyUser,
      update: mocks.updateUser,
    },
    passwordResetToken: {
      count: mocks.countResetTokens,
      create: mocks.createResetToken,
    },
    schoolDeparture: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
    auditLog: { create: mocks.auditCreate },
    $executeRaw: vi.fn(),
    $queryRaw: mocks.queryRaw,
  },
}));
vi.mock("~/server/auth/password", () => ({
  verifyPassword: mocks.verifyPassword,
  verifyPasswordAsync: mocks.verifyPasswordAsync,
}));
vi.mock("~/server/email/sender", () => ({
  isEmailDeliveryAvailable: mocks.isEmailDeliveryAvailable,
  emailSender: { send: vi.fn() },
}));
vi.mock("~/server/email/direct-delivery", () => ({
  sendEmailWithReceipt: mocks.sendEmailWithReceipt,
}));
vi.mock("~/server/program/name-fields", () => ({
  ensureNameFallbackForRole: mocks.ensureNameFallbackForRole,
}));
vi.mock("~/server/notifications/create", async (importOriginal) => {
  const actual = await importOriginal<typeof NotificationsCreateModule>();
  return {
    ...actual,
  };
});
vi.mock("~/server/notifications/management-reconcile", () => ({
  reconcileManagementReviewNotifications:
    mocks.reconcileManagementReviewNotifications,
}));
vi.mock("~/server/account-profile", () => ({
  lockAccountProfile: mocks.lockAccountProfile,
  updateAccountProfile: vi.fn(),
}));
vi.mock("~/server/auth/username", () => ({
  defaultUsername: vi.fn(),
  ensureUniqueUsername: vi.fn(),
  canonicalUsername: vi.fn(),
  lockUsernameNamespace: mocks.lockUsernameNamespace,
  backfillStudentUsernames: vi.fn(),
  ensureUserUsername: vi.fn(),
  splitDisplayName: vi.fn(),
}));
vi.mock("~/server/auth/username-namespace", () => ({
  lockUsernameNamespace: mocks.lockUsernameNamespace,
}));
vi.mock("~/server/transactions", async (importOriginal) => {
  const actual = await importOriginal<typeof TransactionsModule>();
  return {
    ...actual,
    lockEntity: mocks.lockEntity,
  };
});

import { db } from "~/server/db";
import { createTRPCRouter } from "~/server/api/trpc";
import { adminRouter } from "./admin";

const router = createTRPCRouter({ admin: adminRouter });
const historyAccessRevision = 5;
const TARGET_ID = "cjld2cjxh0000qzrmn831i7rn";
const HEAD_TARGET_ID = "cjld2cjxh0001qzrmn831i7ro";

function makeAccount(overrides: Record<string, unknown> = {}) {
  return {
    id: "actor-admin-1",
    role: "ADMIN" as const,
    email: "admin@example.test",
    name: "Admin User",
    passwordHash: "scrypt$secret-hash-must-never-leak",
    tutorId: null,
    tutorAccessRevoked: false,
    tuteeMember: false,
    canTranslate: false,
    crewStatus: null,
    historyAccessRevision,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    suspendedAt: null,
    mustChangePassword: false,
    emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
    emailLocale: "en",
    schoolDeparture: null,
    ...overrides,
  };
}

const caller = (actorId: string, role: Session["role"] = "ADMIN") =>
  router.createCaller({
    db,
    headers: new Headers(),
    session: {
      user: { id: actorId },
      role,
      tutorId: null,
      historyAccessRevision,
      expires: "2099-01-01",
    },
  });

describe("admin router security guards (#1065, #1066, #1061)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRateLimitsForTest();
    mocks.verifyPasswordAsync.mockResolvedValue(true);
    mocks.isEmailDeliveryAvailable.mockReturnValue(true);
    mocks.sendEmailWithReceipt.mockResolvedValue(true);
    mocks.countResetTokens.mockResolvedValue(0);
    mocks.createResetToken.mockResolvedValue({ id: "tok-1" });
    mocks.ensureNameFallbackForRole.mockResolvedValue(undefined);
    mocks.reconcileManagementReviewNotifications.mockResolvedValue(undefined);
  });

  it("#1065 & #1061: admin.setUserRole projects only { id, role }, excludes passwordHash, and awaits async verification", async () => {
    const actorId = `admin-${randomUUID()}`;
    mocks.findUniqueUser.mockResolvedValue(makeAccount({ id: actorId, role: "ADMIN" }));
    mocks.findUniqueOrThrowUser.mockResolvedValue(
      makeAccount({ id: TARGET_ID, role: "STUDENT" }),
    );
    mocks.updateUser.mockImplementation(
      async (args: { data: { role: string }; select?: Record<string, boolean> }) => {
        // Simulate Prisma respecting `select` vs leaking full row when `select` is omitted.
        const full = makeAccount({ id: TARGET_ID, role: args.data.role });
        if (!args.select) return full;
        return Object.fromEntries(
          Object.entries(full).filter(([k]) => args.select?.[k]),
        );
      },
    );

    const res = await caller(actorId, "ADMIN").admin.setUserRole({
      userId: TARGET_ID,
      role: "COORDINATOR",
      confirmPassword: "valid-password",
    });

    expect(res).toEqual({ id: TARGET_ID, role: "COORDINATOR" });
    expect(Object.keys(res).sort()).toEqual(["id", "role"]);
    expect("passwordHash" in res).toBe(false);
    expect(mocks.updateUser).toHaveBeenCalledWith(
      expect.objectContaining({
        select: { id: true, role: true },
      }),
    );
    expect(mocks.verifyPasswordAsync).toHaveBeenCalledWith(
      "valid-password",
      "scrypt$secret-hash-must-never-leak",
    );
    expect(mocks.verifyPassword).not.toHaveBeenCalled();
  });

  it.each([
    ["mergedIntoId", { mergedIntoId: "survivor-1" }],
    ["recoveryVoidedAt", { recoveryVoidedAt: new Date("2026-02-01T00:00:00Z") }],
  ] as const)(
    "#1065: admin.setUserRole rejects retired targets (%s) with CONFLICT",
    async (_label, overrides) => {
      const actorId = `admin-${randomUUID()}`;
      mocks.findUniqueUser.mockResolvedValue(makeAccount({ id: actorId, role: "HEAD" }));
      mocks.findUniqueOrThrowUser.mockResolvedValue(
        makeAccount({ id: TARGET_ID, role: "STUDENT", ...overrides }),
      );

      await expect(
        caller(actorId, "HEAD").admin.setUserRole({
          userId: TARGET_ID,
          role: "COORDINATOR",
          confirmPassword: "valid-password",
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(mocks.updateUser).not.toHaveBeenCalled();
    },
  );

  it("#1065: admin.setUserCanTranslate projects only { id, canTranslate } and blocks non-HEAD from targeting HEAD", async () => {
    const adminId = `admin-${randomUUID()}`;
    const headId = `head-${randomUUID()}`;

    // Non-HEAD ADMIN targeting HEAD -> FORBIDDEN (both true and false).
    mocks.findUniqueUser.mockResolvedValue(makeAccount({ id: adminId, role: "ADMIN" }));
    mocks.findUniqueOrThrowUser.mockResolvedValue(
      makeAccount({ id: HEAD_TARGET_ID, role: "HEAD" }),
    );
    for (const canTranslate of [true, false]) {
      await expect(
        caller(adminId, "ADMIN").admin.setUserCanTranslate({
          userId: HEAD_TARGET_ID,
          canTranslate,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    expect(mocks.updateUser).not.toHaveBeenCalled();

    // HEAD targeting HEAD succeeds with narrow projection (no passwordHash).
    mocks.findUniqueUser.mockResolvedValue(makeAccount({ id: headId, role: "HEAD" }));
    mocks.findUniqueOrThrowUser.mockResolvedValue(
      makeAccount({ id: HEAD_TARGET_ID, role: "HEAD" }),
    );
    mocks.updateUser.mockImplementation(
      async (args: { data: { canTranslate: boolean }; select?: Record<string, boolean> }) => {
        const full = makeAccount({
          id: HEAD_TARGET_ID,
          role: "HEAD",
          canTranslate: args.data.canTranslate,
        });
        if (!args.select) return full;
        return Object.fromEntries(
          Object.entries(full).filter(([k]) => args.select?.[k]),
        );
      },
    );

    const res = await caller(headId, "HEAD").admin.setUserCanTranslate({
      userId: HEAD_TARGET_ID,
      canTranslate: true,
    });
    expect(res).toEqual({ id: HEAD_TARGET_ID, canTranslate: true });
    expect(Object.keys(res).sort()).toEqual(["canTranslate", "id"]);
    expect("passwordHash" in res).toBe(false);
    expect(mocks.updateUser).toHaveBeenCalledWith(
      expect.objectContaining({
        select: { id: true, canTranslate: true },
      }),
    );

    // Self-modification (HEAD updating its own translator flag) takes account-profile
    // before a single User FOR UPDATE lock (no FOR SHARE -> FOR UPDATE upgrade).
    mocks.lockEntity.mockClear();
    mocks.queryRaw.mockClear();
    mocks.findUniqueUser.mockResolvedValue(
      makeAccount({ id: HEAD_TARGET_ID, role: "HEAD" }),
    );
    await expect(
      caller(HEAD_TARGET_ID, "HEAD").admin.setUserCanTranslate({
        userId: HEAD_TARGET_ID,
        canTranslate: false,
      }),
    ).resolves.toEqual({ id: HEAD_TARGET_ID, canTranslate: false });
    expect(mocks.lockEntity).toHaveBeenCalledWith(
      expect.anything(),
      `account-profile:${HEAD_TARGET_ID}`,
    );
    expect(mocks.queryRaw).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["mergedIntoId", { mergedIntoId: "survivor-1" }],
    ["recoveryVoidedAt", { recoveryVoidedAt: new Date("2026-02-01T00:00:00Z") }],
  ] as const)(
    "#1065: admin.setUserCanTranslate rejects retired targets (%s) with CONFLICT",
    async (_label, overrides) => {
      const actorId = `admin-${randomUUID()}`;
      mocks.findUniqueUser.mockResolvedValue(makeAccount({ id: actorId, role: "HEAD" }));
      mocks.findUniqueOrThrowUser.mockResolvedValue(
        makeAccount({ id: TARGET_ID, role: "STUDENT", ...overrides }),
      );

      await expect(
        caller(actorId, "HEAD").admin.setUserCanTranslate({
          userId: TARGET_ID,
          canTranslate: true,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(mocks.updateUser).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["demoted", { role: "STUDENT" }],
    ["suspended", { suspendedAt: new Date("2026-02-01T00:00:00Z") }],
    ["merged", { mergedIntoId: "survivor-1" }],
    ["voided", { recoveryVoidedAt: new Date("2026-02-01T00:00:00Z") }],
  ] as const)(
    "#1066: admin.sendAccountVerification passes actorId and ctx.db and rejects %s staff under lock with FORBIDDEN",
    async (_label, revokedOverrides) => {
      const staffId = `staff-${randomUUID()}`;
      // Pre-lock reads (protectedProcedure / audit evidence) see active ADMIN;
      // once issueAccountVerification takes its FOR SHARE/FOR UPDATE row locks ($queryRaw),
      // the post-lock actor re-read sees the concurrently revoked staff state.
      mocks.findUniqueUser.mockImplementation(
        async (args: { where: { id: string } }) => {
          if (args.where.id === TARGET_ID) {
            return makeAccount({
              id: TARGET_ID,
              role: "STUDENT",
              emailVerifiedAt: null,
            });
          }
          if (mocks.queryRaw.mock.calls.length > 0) {
            return makeAccount({
              id: staffId,
              role: "ADMIN",
              ...revokedOverrides,
            });
          }
          return makeAccount({ id: staffId, role: "ADMIN" });
        },
      );
      mocks.findUniqueOrThrowUser.mockResolvedValue(
        makeAccount({
          id: TARGET_ID,
          role: "STUDENT",
          emailVerifiedAt: null,
        }),
      );

      await expect(
        caller(staffId, "ADMIN").admin.sendAccountVerification({
          userId: TARGET_ID,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      expect(mocks.queryRaw).toHaveBeenCalled();
      expect(mocks.createResetToken).not.toHaveBeenCalled();
      expect(mocks.sendEmailWithReceipt).not.toHaveBeenCalled();
    },
  );

  it("enforces Pillar 5 input bounds on createAdjustment, subjects, rooms, and subject levels", async () => {
    const actorId = `admin-${randomUUID()}`;
    mocks.findUniqueUser.mockResolvedValue(
      makeAccount({ id: actorId, role: "ADMIN" }),
    );
    const admin = caller(actorId, "ADMIN");
    await expect(
      admin.admin.createAdjustment({
        tutorId: "cl00000000000000000000001",
        month: "2026-10",
        type: "EXTRA",
        amount: 201,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      admin.admin.createAdjustment({
        tutorId: "cl00000000000000000000001",
        month: "2026-10",
        type: "EXTRA",
        amount: Number.POSITIVE_INFINITY,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      admin.admin.createSubject({ name: "a".repeat(121) }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      admin.admin.importSubjects({
        subjects: [{ name: "a".repeat(121) }],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      admin.admin.createRoom({ name: "r".repeat(121) }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      admin.admin.updateRoom({
        id: "cl00000000000000000000001",
        name: "r".repeat(121),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      admin.admin.createSubjectLevel({ name: "Honors", rank: 100_001 }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const updateSubjectParser = (
      router._def.procedures as unknown as Record<
        string,
        { _def: { inputs: Array<{ safeParse: (v: unknown) => { success: boolean } }> } }
      >
    )["admin.updateSubject"]!._def.inputs[0]!;
    expect(
      updateSubjectParser.safeParse({
        id: "cl00000000000000000000001",
        name: "a".repeat(161),
        active: true,
      }).success,
    ).toBe(false);
    const updateSubjectLevelParser = (
      router._def.procedures as unknown as Record<
        string,
        { _def: { inputs: Array<{ safeParse: (v: unknown) => { success: boolean } }> } }
      >
    )["admin.updateSubjectLevel"]!._def.inputs[0]!;
    expect(
      updateSubjectLevelParser.safeParse({
        id: "cl00000000000000000000001",
        rank: -100_001,
      }).success,
    ).toBe(false);
  });

  it("blocks non-HEAD ADMIN from mutating HEAD via setCrewStatus, updateAccountProfile, and setUserCanTutor", async () => {
    const actorId = `admin-${randomUUID()}`;
    mocks.findUniqueUser.mockImplementation(
      async (args: { where: { id: string } }) => {
        if (args.where.id === TARGET_ID) {
          return makeAccount({ id: TARGET_ID, role: "HEAD" });
        }
        return makeAccount({ id: actorId, role: "ADMIN" });
      },
    );
    mocks.findUniqueOrThrowUser.mockResolvedValue(
      makeAccount({ id: TARGET_ID, role: "HEAD" }),
    );
    const admin = caller(actorId, "ADMIN");
    await expect(
      admin.admin.setCrewStatus({ userId: TARGET_ID, status: "INACTIVE" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      admin.admin.updateAccountProfile({
        userId: TARGET_ID,
        name: "Tampered Head",
        alternativeNames: null,
        expectedProfileVersion: 0,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      admin.admin.setUserCanTutor({ userId: TARGET_ID, canTutor: false }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("enforces confirmPassword on admin.setMemberships even inside approvalScope replay", async () => {
    const actorId = `admin-${randomUUID()}`;
    const { approvalScope } = await import("~/server/db-scope");
    mocks.verifyPasswordAsync.mockResolvedValue(false);
    mocks.findUniqueUser.mockResolvedValue(
      makeAccount({ id: actorId, role: "ADMIN" }),
    );
    await expect(
      approvalScope.run("approval-replay-1", () =>
        caller(actorId, "ADMIN").admin.setMemberships({
          userId: TARGET_ID,
          membership: {
            viewer: false,
            rank: "NONE",
            tutor: false,
            tutee: true,
            crew: false,
            translator: false,
          },
        }),
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      approvalScope.run("approval-replay-1", () =>
        caller(actorId, "ADMIN").admin.setMemberships({
          userId: TARGET_ID,
          confirmPassword: "wrong-password",
          membership: {
            viewer: false,
            rank: "NONE",
            tutor: false,
            tutee: true,
            crew: false,
            translator: false,
          },
        }),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});
