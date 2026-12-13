import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainDb, TransactionDb } from "~/server/transactions";

const mocks = vi.hoisted(() => ({
  lockUsernameNamespace: vi.fn(),
  getFeatures: vi.fn(),
  deliverAccountInvitation: vi.fn(),
}));

vi.mock("~/server/auth/username", () => ({
  lockUsernameNamespace: mocks.lockUsernameNamespace,
}));
vi.mock("~/server/program/features", () => ({
  getFeatures: mocks.getFeatures,
}));
vi.mock("~/server/auth/account-invitations", () => ({
  deliverAccountInvitation: mocks.deliverAccountInvitation,
  invitationEmailOwner: vi.fn(),
}));
vi.mock("~/server/transactions", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    inTransaction: vi.fn(
      async (db: DomainDb, fn: (tx: TransactionDb) => Promise<unknown>) =>
        fn(db),
    ),
  };
});

import { Prisma } from "../../../generated/prisma";
import { hashCode } from "~/server/auth/registration";
import { CREW_CODE_TTL_MINUTES, verifyCrewApplication } from "./signup";

describe("verifyCrewApplication codeExpiresAt first-verification extension (#1014)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.lockUsernameNamespace.mockResolvedValue(undefined);
    mocks.getFeatures.mockResolvedValue({ CREW: true });
    mocks.deliverAccountInvitation.mockResolvedValue({
      invitationId: "inv-crew-1",
      code: "AB3D7",
      proof: "a".repeat(64),
      email: "crew@example.test",
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("extends codeExpiresAt by CREW_CODE_TTL_MINUTES on first verification, does not re-extend on retries, and clamps RegistrationCode.emailCodeExpiresAt to grant.expiresAt", async () => {
    vi.useFakeTimers();
    const t0 = new Date("2026-10-15T10:00:00.000Z");
    vi.setSystemTime(t0);

    const code = "4821";
    const verificationRow: {
      id: string;
      email: string;
      emailLocale: string;
      draft: unknown;
      applicationId: string | null;
      codeHash: string;
      codeExpiresAt: Date;
      attempts: number;
      verifiedAt: Date | null;
      createdAt: Date;
    } = {
      id: "crew-ver-1",
      email: "crew@example.test",
      emailLocale: "en",
      draft: null,
      applicationId: "crew-app-1",
      codeHash: hashCode(code),
      // Only 10 seconds remaining when user verifies!
      codeExpiresAt: new Date(t0.getTime() + 10_000),
      attempts: 0,
      verifiedAt: null,
      createdAt: new Date(t0.getTime() - 14 * 60_000 - 50_000),
    };
    const grantRow = {
      id: "reg-grant-1",
      kind: "CREW",
      email: "crew@example.test",
      crewApplicationId: "crew-app-1",
      usedAt: null,
      // Grant expires in 10 minutes (so emailCodeExpiresAt should clamp to grant.expiresAt, not the old 10s deadline).
      expiresAt: new Date(t0.getTime() + 10 * 60_000),
      attempts: 0,
      emailCodeHash: null as string | null,
      emailCodeExpiresAt: null as Date | null,
      emailVerifiedAt: null as Date | null,
    };

    const regUpdate = vi.fn(async (args: { data: Record<string, unknown> }) => {
      Object.assign(grantRow, args.data);
      return { ...grantRow };
    });
    const verUpdate = vi.fn(async (args: { data: Record<string, unknown> }) => {
      Object.assign(verificationRow, {
        ...args.data,
        ...(args.data.draft === Prisma.DbNull ? { draft: null } : {}),
      });
      return { ...verificationRow };
    });

    const tx = {
      $queryRaw: vi.fn(async () => [{ id: verificationRow.id }]),
      crewSignupVerification: {
        findUnique: vi.fn(async () => ({ ...verificationRow })),
        update: verUpdate,
      },
      crewApplication: {
        findUnique: vi.fn(async () => ({
          id: "crew-app-1",
          email: "crew@example.test",
          status: "ACCEPTED",
        })),
      },
      registrationCode: {
        findFirst: vi.fn(async () => ({ ...grantRow })),
        findUnique: vi.fn(async () => ({ ...grantRow })),
        update: regUpdate,
      },
    } as unknown as DomainDb;

    const first = await verifyCrewApplication(
      tx,
      { email: "crew@example.test", code },
      new Headers(),
    );

    const expectedExtendedExpiry = new Date(
      t0.getTime() + CREW_CODE_TTL_MINUTES * 60_000,
    );
    expect(verificationRow.verifiedAt).toEqual(t0);
    expect(verificationRow.codeExpiresAt).toEqual(expectedExtendedExpiry);
    // RegistrationCode.emailCodeExpiresAt is clamped to min(grant.expiresAt, verification.codeExpiresAt) = 10m (NOT 10s).
    expect(grantRow.emailCodeExpiresAt).toEqual(grantRow.expiresAt);
    expect(first.invitationState).toBe("AVAILABLE");

    // Advance 2 minutes and retry verification: verifiedAt and codeExpiresAt must NOT advance!
    vi.advanceTimersByTime(2 * 60_000);
    const retry = await verifyCrewApplication(
      tx,
      { email: "crew@example.test", code },
      new Headers(),
    );
    expect(retry.statusProof).toBe(first.statusProof);
    expect(verificationRow.verifiedAt).toEqual(t0);
    expect(verificationRow.codeExpiresAt).toEqual(expectedExtendedExpiry);
    const secondVerUpdate = verUpdate.mock.calls[1]?.[0] as {
      data: Record<string, unknown>;
    };
    expect(secondVerUpdate.data).not.toHaveProperty("codeExpiresAt");
  });
});
