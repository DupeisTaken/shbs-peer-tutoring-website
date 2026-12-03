import { expect, it, vi } from "vitest";
import { changeVerifiedPassword } from "./session-version";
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
