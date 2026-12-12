import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as RegistrationAuthModule from "~/server/auth/registration";
import type * as TimingSafeModule from "~/server/auth/timing-safe";
import { resetRateLimitsForTest } from "~/server/rate-limit";

const mocks = vi.hoisted(() => ({
  resolveUsableCode: vi.fn(),
  deliverAccountInvitation: vi.fn(),
  hashesEqualSpy: vi.fn(),
}));

vi.mock("~/server/auth", () => ({ auth: vi.fn() }));
vi.mock("~/server/db", () => ({ db: {} }));
vi.mock("~/server/auth/account-invitations", () => ({
  deliverAccountInvitation: mocks.deliverAccountInvitation,
}));
vi.mock("~/server/auth/registration", async (importOriginal) => {
  const actual = await importOriginal<typeof RegistrationAuthModule>();
  return {
    ...actual,
    resolveUsableCode: mocks.resolveUsableCode,
  };
});
vi.mock("~/server/auth/timing-safe", async (importOriginal) => {
  const actual = await importOriginal<typeof TimingSafeModule>();
  return {
    hashesEqual: (a: string, b: string) => {
      mocks.hashesEqualSpy(a, b);
      return actual.hashesEqual(a, b);
    },
  };
});

import { registrationCompletionProof } from "~/server/auth/registration";
import { createCallerFactory } from "~/server/api/trpc";
import { registrationRouter } from "./registration";

const createCaller = createCallerFactory(registrationRouter);

describe("registration.complete constant-time completionProof check", () => {
  const verifiedAt = new Date("2026-03-01T00:00:00Z");
  const baseRow = {
    id: "reg-row-1",
    kind: "TUTOR" as const,
    emailVerifiedAt: verifiedAt,
    emailCodeHash: "e".repeat(64),
    pendingEmail: "candidate@example.test",
  };
  const validProof = registrationCompletionProof(
    "invitation",
    baseRow.id,
    baseRow.emailCodeHash,
    verifiedAt,
  );
  const baseInput = {
    code: "AB12C",
    firstName: "Alice",
    lastName: "Chen",
    preferredName: null,
    password: "Password123!",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    resetRateLimitsForTest();
    mocks.resolveUsableCode.mockResolvedValue({ ok: true, row: baseRow });
    mocks.deliverAccountInvitation.mockResolvedValue(undefined);
  });

  it("compares completionProof with constant-time hashesEqual and delivers invitation on match", async () => {
    const caller = createCaller({
      db: {} as never,
      session: null,
      headers: new Headers(),
    });
    await expect(
      caller.complete({ ...baseInput, completionProof: validProof }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

    expect(mocks.hashesEqualSpy).toHaveBeenCalledTimes(1);
    expect(mocks.hashesEqualSpy).toHaveBeenCalledWith(validProof, validProof);
    expect(mocks.deliverAccountInvitation).toHaveBeenCalledTimes(1);
  });

  it("rejects a 1-character tampered completionProof via hashesEqual without delivering invitation", async () => {
    const flipped =
      (validProof.startsWith("a") ? "b" : "a") + validProof.slice(1);
    const caller = createCaller({
      db: {} as never,
      session: null,
      headers: new Headers(),
    });
    await expect(
      caller.complete({ ...baseInput, completionProof: flipped }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Verify your email before finishing.",
    });

    expect(mocks.hashesEqualSpy).toHaveBeenCalledTimes(1);
    expect(mocks.hashesEqualSpy).toHaveBeenCalledWith(flipped, validProof);
    expect(mocks.deliverAccountInvitation).not.toHaveBeenCalled();
  });

  it("rejects an unverified registration row before calling hashesEqual or delivering invitation", async () => {
    mocks.resolveUsableCode.mockResolvedValueOnce({
      ok: true,
      row: { ...baseRow, emailVerifiedAt: null },
    });
    const caller = createCaller({
      db: {} as never,
      session: null,
      headers: new Headers(),
    });
    await expect(
      caller.complete({ ...baseInput, completionProof: validProof }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Verify your email before finishing.",
    });

    expect(mocks.hashesEqualSpy).not.toHaveBeenCalled();
    expect(mocks.deliverAccountInvitation).not.toHaveBeenCalled();
  });
});
