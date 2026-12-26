import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as RegistrationAuthModule from "~/server/auth/registration";
import type * as TimingSafeModule from "~/server/auth/timing-safe";
import { resetRateLimitsForTest } from "~/server/rate-limit";

const mocks = vi.hoisted(() => ({
  resolveUsableCode: vi.fn(),
  setEmailVerification: vi.fn(),
  deliverAccountInvitation: vi.fn(),
  stageAccountInvitation: vi.fn(),
  dispatchStagedAccountInvitation: vi.fn(),
  abortStagedAccountInvitation: vi.fn(),
  lockUsernameNamespace: vi.fn(),
  hashesEqualSpy: vi.fn(),
  withSignupAdmission: vi.fn(
    async (
      _db: unknown,
      _headers: unknown,
      _lane: unknown,
      _identity: unknown,
      work: () => Promise<unknown>,
    ) => work(),
  ),
}));

vi.mock("~/server/auth", () => ({ auth: vi.fn() }));
vi.mock("~/server/db", () => ({ db: {} }));
vi.mock("~/server/signup-admission", () => ({
  withSignupAdmission: mocks.withSignupAdmission,
}));
vi.mock("~/server/email/sender", () => ({
  isEmailDeliveryAvailable: () => true,
}));
vi.mock("~/server/auth/username", () => ({
  lockUsernameNamespace: mocks.lockUsernameNamespace,
}));
vi.mock("~/server/auth/account-invitations", () => ({
  deliverAccountInvitation: mocks.deliverAccountInvitation,
  stageAccountInvitation: mocks.stageAccountInvitation,
  dispatchStagedAccountInvitation: mocks.dispatchStagedAccountInvitation,
  abortStagedAccountInvitation: mocks.abortStagedAccountInvitation,
}));
vi.mock("~/server/auth/registration", async (importOriginal) => {
  const actual = await importOriginal<typeof RegistrationAuthModule>();
  return {
    ...actual,
    resolveUsableCode: mocks.resolveUsableCode,
    setEmailVerification: mocks.setEmailVerification,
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

describe("registration.sendEmailCode off-lock SMTP and conditional compensation (#1014)", () => {
  const regPrior = {
    pendingEmail: "old@example.test",
    emailCodeHash: "old-reg-hash",
    emailCodeExpiresAt: new Date("2026-03-01T00:15:00Z"),
    emailCodeAttempts: 1,
    emailVerifiedAt: null,
  };
  const codeRow = {
    id: "reg-row-smtp",
    kind: "TUTOR" as const,
    code: "AB23C",
    email: null,
    ...regPrior,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    resetRateLimitsForTest();
    mocks.lockUsernameNamespace.mockResolvedValue(undefined);
    mocks.resolveUsableCode.mockResolvedValue({ ok: true, row: codeRow });
  });

  it("releases the staging transaction before SMTP dispatch and conditionally restores RegistrationCode on SMTP failure", async () => {
    const events: string[] = [];
    const stagedHash = "new-staged-hash";
    mocks.setEmailVerification.mockImplementationOnce(async () => {
      events.push("stage-tx:setEmailVerification");
      return {
        ok: true,
        emailCode: "4821",
        stagedHash,
        prior: regPrior,
      };
    });
    mocks.stageAccountInvitation.mockImplementationOnce(
      async (_tx: unknown, _input: unknown, opts: { deferSend?: boolean }) => {
        events.push(`stage-tx:stageAccountInvitation(defer=${String(opts?.deferSend)})`);
        return {
          sent: false,
          receipt: { invitationId: "inv-reg-1" },
        };
      },
    );
    mocks.dispatchStagedAccountInvitation.mockImplementationOnce(
      async (
        _client: unknown,
        _staged: unknown,
        opts?: { onSendCompensated?: () => Promise<void> },
      ) => {
        events.push("post-commit:dispatch-smtp-fail");
        await opts?.onSendCompensated?.();
        throw new Error("SMTP connection timed out");
      },
    );
    const updateManyRegCode = vi.fn(async () => {
      events.push("compensate:registrationCode.updateMany");
      return { count: 1 };
    });
    const fakeDb = {
      $transaction: vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => {
        events.push("stage-tx:start");
        const res = await cb({
          registrationCode: {
            findUniqueOrThrow: vi.fn(async () => ({
              ...codeRow,
              pendingEmail: "candidate@example.test",
              emailCodeHash: stagedHash,
            })),
          },
        });
        events.push("stage-tx:commit");
        return res;
      }),
      registrationCode: {
        updateMany: updateManyRegCode,
      },
    };

    const caller = createCaller({
      db: fakeDb as never,
      session: null,
      headers: new Headers(),
    });

    await expect(
      caller.sendEmailCode({ code: "AB23C", email: "candidate@example.test" }),
    ).rejects.toThrow("SMTP connection timed out");

    expect(events).toEqual([
      "stage-tx:start",
      "stage-tx:setEmailVerification",
      "stage-tx:stageAccountInvitation(defer=true)",
      "stage-tx:commit",
      "post-commit:dispatch-smtp-fail",
      "compensate:registrationCode.updateMany",
    ]);
    expect(updateManyRegCode).toHaveBeenCalledWith({
      where: {
        id: codeRow.id,
        usedAt: null,
        emailCodeHash: stagedHash,
        emailVerifiedAt: null,
        emailCodeAttempts: 0,
      },
      data: regPrior,
    });
  });

  it("commits and returns invitation receipt without compensating RegistrationCode when SMTP succeeds", async () => {
    const stagedHash = "ok-staged-hash";
    mocks.setEmailVerification.mockResolvedValueOnce({
      ok: true,
      emailCode: "5910",
      stagedHash,
      prior: regPrior,
    });
    mocks.stageAccountInvitation.mockResolvedValueOnce({
      sent: false,
      receipt: { invitationId: "inv-reg-ok" },
    });
    mocks.dispatchStagedAccountInvitation.mockResolvedValueOnce({
      invitationId: "inv-reg-ok",
    });
    const updateManyRegCode = vi.fn();
    const fakeDb = {
      $transaction: vi.fn(async (cb: (tx: unknown) => Promise<unknown>) =>
        cb({
          registrationCode: {
            findUniqueOrThrow: vi.fn(async () => ({
              ...codeRow,
              pendingEmail: "candidate@example.test",
              emailCodeHash: stagedHash,
            })),
          },
        }),
      ),
      registrationCode: { updateMany: updateManyRegCode },
    };

    const caller = createCaller({
      db: fakeDb as never,
      session: null,
      headers: new Headers(),
    });

    await expect(
      caller.sendEmailCode({ code: "AB23C", email: "candidate@example.test" }),
    ).resolves.toEqual({ ok: true, invitationId: "inv-reg-ok" });
    expect(mocks.withSignupAdmission).toHaveBeenCalledWith(
      fakeDb,
      expect.any(Headers),
      "mail",
      "candidate@example.test",
      expect.any(Function),
    );
    expect(updateManyRegCode).not.toHaveBeenCalled();
  });

  it("does not revert RegistrationCode if dispatch throws without compensating AccountInvitation (e.g., post-SMTP audit error or concurrent guess)", async () => {
    const stagedHash = "kept-staged-hash";
    mocks.setEmailVerification.mockResolvedValueOnce({
      ok: true,
      emailCode: "5910",
      stagedHash,
      prior: regPrior,
    });
    mocks.stageAccountInvitation.mockResolvedValueOnce({
      sent: false,
      receipt: { invitationId: "inv-reg-kept" },
    });
    // Simulate post-SMTP audit failure or concurrent attempt where onSendCompensated is NOT invoked.
    mocks.dispatchStagedAccountInvitation.mockRejectedValueOnce(
      new Error("Post-SMTP audit write failed"),
    );
    const updateManyRegCode = vi.fn();
    const fakeDb = {
      $transaction: vi.fn(async (cb: (tx: unknown) => Promise<unknown>) =>
        cb({
          registrationCode: {
            findUniqueOrThrow: vi.fn(async () => ({
              ...codeRow,
              pendingEmail: "candidate@example.test",
              emailCodeHash: stagedHash,
            })),
          },
        }),
      ),
      registrationCode: { updateMany: updateManyRegCode },
    };

    const caller = createCaller({
      db: fakeDb as never,
      session: null,
      headers: new Headers(),
    });

    await expect(
      caller.sendEmailCode({ code: "AB23C", email: "candidate@example.test" }),
    ).rejects.toThrow("Post-SMTP audit write failed");
    expect(updateManyRegCode).not.toHaveBeenCalled();
  });
});
