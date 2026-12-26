import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { expect, it, vi } from "vitest";
import {
  changeVerifiedPassword,
  checkSessionCurrent,
  evaluateScheduleEventsAccess,
  isSessionCurrent,
  resolveScheduleEventsSession,
} from "./session-version";
import { verifyPassword } from "./password";

it("rejects out-of-range passwords before calling user.updateMany", async () => {
  const updateMany = vi.fn();
  const db = { user: { updateMany } } as unknown as Parameters<
    typeof changeVerifiedPassword
  >[0];

  await expect(
    changeVerifiedPassword(db, "user-1", "old-hash", "short7!"),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(
    changeVerifiedPassword(db, "user-1", "old-hash", "a".repeat(1025)),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(updateMany).not.toHaveBeenCalled();
});

it("accepts boundary 8 and 1024 character passwords with conditional old-hash write", async () => {
  const updateMany = vi.fn().mockResolvedValue({ count: 1 });
  const db = { user: { updateMany } } as unknown as Parameters<
    typeof changeVerifiedPassword
  >[0];

  await changeVerifiedPassword(db, "user-1", "old-hash", "Exact8!!");
  await changeVerifiedPassword(db, "user-1", "old-hash", "b".repeat(1024));

  expect(updateMany).toHaveBeenCalledTimes(2);
  expect(updateMany.mock.calls[0]?.[0]).toMatchObject({
    where: {
      id: "user-1",
      passwordHash: "old-hash",
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
    },
  });
  const firstCall = updateMany.mock.calls[0]?.[0] as {
    data: { passwordHash: string };
  };
  const secondCall = updateMany.mock.calls[1]?.[0] as {
    data: { passwordHash: string };
  };
  expect(verifyPassword("Exact8!!", firstCall.data.passwordHash)).toBe(true);
  expect(verifyPassword("b".repeat(1024), secondCall.data.passwordHash)).toBe(
    true,
  );
});

it("invalidates unconsumed LOGIN_2FA and PASSWORD_CHANGE codes on password change", async () => {
  const userUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
  const codeUpdateMany = vi.fn().mockResolvedValue({ count: 2 });
  const db = {
    user: { updateMany: userUpdateMany },
    emailVerificationCode: { updateMany: codeUpdateMany },
  } as unknown as Parameters<typeof changeVerifiedPassword>[0];

  await changeVerifiedPassword(db, "user-1", "old-hash", "NewPassword123!");
  expect(codeUpdateMany).toHaveBeenCalledWith({
    where: {
      userId: "user-1",
      purpose: { in: ["LOGIN_2FA", "PASSWORD_CHANGE"] },
      consumedAt: null,
    },
    data: { consumedAt: expect.any(Date) as Date },
  });
});

it("fails with CONFLICT without consuming codes when the conditional CAS matches no active unsuspended user", async () => {
  const userUpdateMany = vi.fn().mockResolvedValue({ count: 0 });
  const codeUpdateMany = vi.fn();
  const db = {
    user: { updateMany: userUpdateMany },
    emailVerificationCode: { updateMany: codeUpdateMany },
  } as unknown as Parameters<typeof changeVerifiedPassword>[0];

  await expect(
    changeVerifiedPassword(db, "user-suspended", "old-hash", "NewPassword123!"),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(userUpdateMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: {
        id: "user-suspended",
        passwordHash: "old-hash",
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
      },
    }),
  );
  expect(codeUpdateMany).not.toHaveBeenCalled();
});

it("evaluateScheduleEventsAccess enforces live account eligibility while isSessionCurrent stays session-only for proxy recovery", async () => {
  const baseAccount = {
    sessionVersion: 4,
    historyAccessRevision: 2,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    suspendedAt: null,
    mustChangePassword: false,
    emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
    role: "STUDENT",
    tutorId: null as string | null,
    tutorAccessRevoked: false,
    tutor: null as { status: string } | null,
    tuteeMember: true,
    schoolDeparture: null,
  };
  const baseToken = {
    sub: "user-1",
    sessionVersion: 4,
    historyAccessRevision: 2,
  };
  expect(evaluateScheduleEventsAccess(baseAccount, baseToken)).toBe("ok");
  expect(
    evaluateScheduleEventsAccess(
      {
        ...baseAccount,
        role: "TUTOR",
        tutorId: "tutor-1",
        tutorAccessRevoked: false,
        tutor: { status: "ACTIVE" },
        tuteeMember: false,
      },
      baseToken,
    ),
  ).toBe("ok");
  expect(
    evaluateScheduleEventsAccess(
      {
        ...baseAccount,
        role: "TUTOR",
        tutorId: "tutor-1",
        tutorAccessRevoked: true,
        tutor: { status: "ACTIVE" },
        tuteeMember: false,
      },
      baseToken,
    ),
  ).toBe("forbidden");
  expect(
    evaluateScheduleEventsAccess(
      {
        ...baseAccount,
        role: "TUTOR",
        tutorId: "tutor-1",
        tutorAccessRevoked: false,
        tutor: { status: "ARCHIVED" },
        tuteeMember: false,
      },
      baseToken,
    ),
  ).toBe("forbidden");
  expect(
    evaluateScheduleEventsAccess(
      {
        ...baseAccount,
        role: "CREW",
        tutorId: null,
        tutor: null,
        tuteeMember: false,
      },
      baseToken,
    ),
  ).toBe("forbidden");
  expect(
    evaluateScheduleEventsAccess(
      {
        ...baseAccount,
        role: "STUDENT",
        tutorId: null,
        tutor: null,
        tuteeMember: false,
      },
      baseToken,
    ),
  ).toBe("forbidden");
  expect(
    evaluateScheduleEventsAccess(
      { ...baseAccount, suspendedAt: new Date("2026-01-02T00:00:00Z") },
      baseToken,
    ),
  ).toBe("forbidden");
  expect(
    evaluateScheduleEventsAccess(
      { ...baseAccount, historyAccessRevision: 3 },
      baseToken,
    ),
  ).toBe("unauthorized");
  expect(
    evaluateScheduleEventsAccess(baseAccount, {
      sub: "user-1",
      sessionVersion: 4,
      historyAccessRevision: -1,
    }),
  ).toBe("unauthorized");

  const findUnique = vi.fn().mockResolvedValue({
    sessionVersion: 4,
    mergedIntoId: null,
    recoveryVoidedAt: null,
  });
  expect(
    await isSessionCurrent(
      { user: { findUnique } } as unknown as Parameters<typeof isSessionCurrent>[0],
      { sub: "user-1", sessionVersion: 4 },
    ),
  ).toBe(true);
});

it("checkSessionCurrent distinguishes confirmed older sessionVersion from invalid/missing accounts", async () => {
  const findUnique = vi.fn();
  const db = { user: { findUnique } } as unknown as Parameters<
    typeof checkSessionCurrent
  >[0];

  findUnique.mockResolvedValueOnce({
    sessionVersion: 5,
    mergedIntoId: null,
    recoveryVoidedAt: null,
  });
  expect(await checkSessionCurrent(db, { sub: "u1", sessionVersion: 4 })).toEqual({
    current: false,
    reason: "stale_version",
  });

  findUnique.mockResolvedValueOnce({
    sessionVersion: 3,
    mergedIntoId: null,
    recoveryVoidedAt: null,
  });
  expect(await checkSessionCurrent(db, { sub: "u1", sessionVersion: 4 })).toEqual({
    current: false,
    reason: "invalid",
  });

  findUnique.mockResolvedValueOnce(null);
  expect(await checkSessionCurrent(db, { sub: "u1", sessionVersion: 4 })).toEqual({
    current: false,
    reason: "invalid",
  });
});

it("evaluateScheduleEventsAccess & resolveScheduleEventsSession enforce active scheduling entitlement and staff flag", async () => {
  const baseAccount = {
    sessionVersion: 4,
    historyAccessRevision: 1,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    suspendedAt: null,
    mustChangePassword: false,
    emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
    role: "STUDENT",
    tutorId: null,
    tutorAccessRevoked: false,
    tuteeMember: true,
    schoolDeparture: null,
  };
  const token = { sub: "user-1", sessionVersion: 4, historyAccessRevision: 1 };

  expect(evaluateScheduleEventsAccess(baseAccount, token)).toBe("ok");
  expect(
    evaluateScheduleEventsAccess({ ...baseAccount, tuteeMember: false }, token),
  ).toBe("forbidden");
  expect(
    evaluateScheduleEventsAccess(
      { ...baseAccount, role: "CREW", tuteeMember: false, tutorId: null },
      token,
    ),
  ).toBe("forbidden");
  expect(
    evaluateScheduleEventsAccess(
      {
        ...baseAccount,
        role: "TUTOR",
        tutorId: "tutor-1",
        tutorAccessRevoked: true,
        tuteeMember: false,
      },
      token,
    ),
  ).toBe("forbidden");
  expect(
    evaluateScheduleEventsAccess(
      {
        ...baseAccount,
        role: "TUTOR",
        tutorId: "tutor-1",
        tutorAccessRevoked: false,
        tuteeMember: false,
      },
      token,
    ),
  ).toBe("ok");
  expect(
    evaluateScheduleEventsAccess(
      { ...baseAccount, role: "ADMIN", tuteeMember: false, tutorId: null },
      token,
    ),
  ).toBe("ok");

  const findUnique = vi.fn().mockResolvedValueOnce({
    ...baseAccount,
    role: "COORDINATOR",
    tuteeMember: false,
  });
  expect(
    await resolveScheduleEventsSession(
      { user: { findUnique } } as unknown as Parameters<
        typeof resolveScheduleEventsSession
      >[0],
      token,
    ),
  ).toEqual({ status: "ok", isStaff: true });
});

it("enforces authTime absolute expiry on checkSessionCurrent and evaluateScheduleEventsAccess", async () => {
  const now = Date.UTC(2026, 11, 27, 0, 0, 0);
  const eightDaysAgo = now - 8 * 24 * 60 * 60_000;
  const thirtyOneDaysAgo = now - 31 * 24 * 60 * 60_000;
  const oneHourAgo = now - 60 * 60_000;

  const findUnique = vi.fn();
  const db = { user: { findUnique } } as unknown as Parameters<
    typeof checkSessionCurrent
  >[0];

  findUnique.mockResolvedValueOnce({
    sessionVersion: 2,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    role: "HEAD",
  });
  expect(
    await checkSessionCurrent(
      db,
      { sub: "head-1", sessionVersion: 2, authTime: eightDaysAgo },
      { requireAuthTime: true, now },
    ),
  ).toEqual({ current: false, reason: "invalid" });

  findUnique.mockResolvedValueOnce({
    sessionVersion: 2,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    role: "TUTOR",
  });
  expect(
    await checkSessionCurrent(
      db,
      { sub: "tutor-1", sessionVersion: 2 },
      { requireAuthTime: true, now },
    ),
  ).toEqual({ current: false, reason: "invalid" });

  findUnique.mockResolvedValueOnce({
    sessionVersion: 2,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    role: "TUTOR",
  });
  expect(
    await checkSessionCurrent(
      db,
      { sub: "tutor-1", sessionVersion: 2, authTime: eightDaysAgo },
      { requireAuthTime: true, now },
    ),
  ).toEqual({ current: true });

  const tutorAccount = {
    sessionVersion: 2,
    historyAccessRevision: 0,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    suspendedAt: null,
    mustChangePassword: false,
    emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
    role: "TUTOR",
    tutorId: "t-1",
    tutorAccessRevoked: false,
    tuteeMember: false,
    schoolDeparture: null,
  };
  expect(
    evaluateScheduleEventsAccess(
      tutorAccount,
      { sub: "t-1", sessionVersion: 2, historyAccessRevision: 0, authTime: thirtyOneDaysAgo },
      { requireAuthTime: true, now },
    ),
  ).toBe("unauthorized");
  expect(
    evaluateScheduleEventsAccess(
      tutorAccount,
      { sub: "t-1", sessionVersion: 2, historyAccessRevision: 0, authTime: oneHourAgo },
      { requireAuthTime: true, now },
    ),
  ).toBe("ok");
  expect(
    evaluateScheduleEventsAccess(
      { ...tutorAccount, role: "ADMIN", tutorId: null },
      { sub: "a-1", sessionVersion: 2, historyAccessRevision: 0, authTime: eightDaysAgo },
      { requireAuthTime: true, now },
    ),
  ).toBe("unauthorized");
});

it("keeps src/server/auth/config.ts free of runtime next-auth imports for pruned operator CLIs", () => {
  const configPath = path.resolve(import.meta.dirname, "config.ts");
  const source = readFileSync(configPath, "utf8");
  const { outputText } = ts.transpileModule(source, {
    fileName: configPath,
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      verbatimModuleSyntax: true,
    },
  });
  expect(outputText).not.toMatch(/["']next-auth(?:\/[^"']*)?["']/);
  expect(outputText).not.toMatch(/["']next\/[^"']*["']/);
});
