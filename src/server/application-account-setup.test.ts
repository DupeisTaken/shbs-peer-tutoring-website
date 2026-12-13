import { describe, expect, it, vi } from "vitest";
import type { DomainDb } from "~/server/transactions";
import { applicationAccountSetup } from "./application-account-setup";

function setupFixture(userOverrides: Record<string, unknown> = {}) {
  const user = {
    name: "Alex Applicant",
    username: "aapplicant",
    role: "TUTOR",
    emailVerifiedAt: null as Date | null,
    tutorAccessRevoked: false,
    suspendedAt: null as Date | null,
    mergedIntoId: null as string | null,
    recoveryVoidedAt: null as Date | null,
    schoolDeparture: null as { reason: string | null } | null,
    ...userOverrides,
  };
  const db = {
    tutorApplication: {
      findUnique: vi.fn().mockResolvedValue({
        id: "app-1",
        type: "INITIAL",
        status: "ACCEPTED",
        email: "alex@example.test",
        promotedTutorId: "tutor-1",
      }),
    },
    registrationCode: {
      findMany: vi.fn().mockResolvedValue([
        {
          id: "code-1",
          code: "AB12C",
          email: "alex@example.test",
          tutorId: "tutor-1",
          attempts: 0,
          usedAt: null,
          expiresAt: new Date(Date.now() + 86_400_000),
          emailVerifiedAt: null,
          emailCodeExpiresAt: null,
          createdAt: new Date(),
        },
      ]),
    },
    tutor: {
      findUnique: vi.fn().mockResolvedValue({
        status: "ACTIVE",
        user,
      }),
    },
  } as unknown as DomainDb;
  return { db, user };
}

describe("applicationAccountSetup", () => {
  it("reports accountRestricted when the linked account has recoveryVoidedAt set (#1046)", async () => {
    const { db } = setupFixture({
      recoveryVoidedAt: new Date("2026-05-01T00:00:00Z"),
    });
    const result = await applicationAccountSetup(db, "app-1");
    expect(result?.state).toBe("accountRestricted");
    expect(result?.invitation).toBeNull();
  });

  it("selects recoveryVoidedAt when inspecting the linked tutor account", async () => {
    const { db } = setupFixture({ recoveryVoidedAt: null });
    const result = await applicationAccountSetup(db, "app-1");
    expect(result?.state).toBe("active");
    const tutorFindUnique = (
      db as unknown as { tutor: { findUnique: ReturnType<typeof vi.fn> } }
    ).tutor.findUnique;
    const callArg = tutorFindUnique.mock.calls[0]?.[0] as
      | { select?: { user?: { select?: { recoveryVoidedAt?: boolean } } } }
      | undefined;
    expect(callArg?.select?.user?.select?.recoveryVoidedAt).toBe(true);
  });
});
