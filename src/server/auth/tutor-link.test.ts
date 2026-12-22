import { beforeEach, expect, it, vi } from "vitest";
import type { DomainDb } from "~/server/transactions";
import {
  checkTutorEmailClaim,
  resolveTutorLink,
  tutorEmailClaimBlocker,
} from "./tutor-link";

const user = vi.fn(),
  tutor = vi.fn(),
  ownership = vi.fn(),
  consolidation = vi.fn();
const db = {
  user: { findUnique: user },
  tutor: { findMany: tutor },
  historyRowOwnership: { findUnique: ownership },
  participantConsolidation: { findUnique: consolidation },
} as unknown as DomainDb;
beforeEach(() => {
  vi.clearAllMocks();
  user.mockResolvedValue({
    role: "TUTOR",
    tutorId: null,
    tutorAccessRevoked: false,
    emailVerifiedAt: new Date(),
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
  });
  tutor.mockResolvedValue([{ id: "legacy", user: null, retainedOwner: null }]);
  ownership.mockResolvedValue(null);
  consolidation.mockResolvedValue(null);
});
const resolve = () => resolveTutorLink(db, "claimant", "claimant@example.test");

it("keeps eligible unowned legacy linking", async () => {
  expect(await resolve()).toBe("legacy");
});
it.each([
  { user: { id: "other" }, retainedOwner: null },
  { user: null, retainedOwner: { userId: "other" } },
])(
  "declines a matching email with another current or retained owner (%j)",
  async (owners) => {
    tutor.mockResolvedValue([{ id: "legacy", ...owners }]);
    expect(await resolve()).toBeNull();
  },
);
it("preserves same-owner retained linking allowed by the database guard", async () => {
  tutor.mockResolvedValue([
    {
      id: "legacy",
      user: null,
      retainedOwner: { userId: "claimant" },
    },
  ]);
  ownership.mockResolvedValue({ readerUserId: "claimant" });
  expect(await resolve()).toBe("legacy");
});
it.each([null, "other"])(
  "declines reviewed quarantine or foreign history ownership (%s)",
  async (readerUserId) => {
    ownership.mockResolvedValue({ readerUserId });
    expect(await resolve()).toBeNull();
  },
);
it("does not restore an actively consolidated source through an email match", async () => {
  consolidation.mockResolvedValue({ active: true });
  expect(await resolve()).toBeNull();
});
it("does not let an inactive consolidation block an otherwise eligible source", async () => {
  consolidation.mockResolvedValue({ active: false });
  expect(await resolve()).toBe("legacy");
});
it("preserves explicit direct linkage without inferring another profile from email", async () => {
  user.mockResolvedValue({
    role: "TUTOR",
    tutorId: "explicit",
    emailVerifiedAt: new Date(),
  });
  expect(await resolve()).toBe("explicit");
  expect(tutor).not.toHaveBeenCalled();
});
it.each(["STUDENT", "VIEWER"])(
  "does not infer a tutor link for a public %s account",
  async (role) => {
    user.mockResolvedValue({
      role,
      tutorId: null,
      emailVerifiedAt: new Date(),
      suspendedAt: null,
    });
    expect(await resolve()).toBeNull();
    expect(tutor).not.toHaveBeenCalled();
  },
);
it("skips legacy tutor linking when the account is suspended", async () => {
  user.mockResolvedValue({
    role: "TUTOR",
    tutorId: null,
    tutorAccessRevoked: false,
    emailVerifiedAt: new Date(),
    suspendedAt: new Date("2026-10-01T00:00:00Z"),
  });
  expect(await resolve()).toBeNull();
  expect(user).toHaveBeenCalledOnce();
  expect(user.mock.calls[0]?.[0]).toMatchObject({
    select: { suspendedAt: true, mergedIntoId: true, recoveryVoidedAt: true },
  });
  expect(tutor).not.toHaveBeenCalled();
});

it.each([
  ["merged", { mergedIntoId: "survivor-1", tutorId: "existing" }],
  ["recovery-voided", { recoveryVoidedAt: new Date("2026-10-01T00:00:00Z"), tutorId: "existing" }],
] as const)(
  "returns null without querying tutors when the account is %s",
  async (_label, overrides) => {
    user.mockResolvedValue({
      role: "TUTOR",
      tutorAccessRevoked: false,
      emailVerifiedAt: new Date(),
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      ...overrides,
    });
    expect(await resolve()).toBeNull();
    expect(tutor).not.toHaveBeenCalled();
  },
);

it("normalizes email case-insensitively and declines ambiguous multi-case matches", async () => {
  expect(await resolveTutorLink(db, "claimant", "  Claimant@Example.TEST ")).toBe(
    "legacy",
  );
  expect(tutor).toHaveBeenCalledWith(
    expect.objectContaining({
      where: {
        email: { equals: "claimant@example.test", mode: "insensitive" },
      },
    }),
  );
  tutor.mockResolvedValueOnce([
    { id: "legacy-1", user: null, retainedOwner: null },
    { id: "legacy-2", user: null, retainedOwner: null },
  ]);
  expect(await resolve()).toBeNull();
});

it("classifies every ownership and consolidation blocker in tutorEmailClaimBlocker", () => {
  expect(
    tutorEmailClaimBlocker("u1", {
      linkedUserId: null,
      retainedOwnerUserId: null,
      historyOwnership: null,
      activeConsolidation: false,
    }),
  ).toBeNull();
  expect(
    tutorEmailClaimBlocker("u1", {
      linkedUserId: "u2",
      retainedOwnerUserId: null,
      historyOwnership: null,
      activeConsolidation: false,
    }),
  ).toBe("LINKED_TO_OTHER_USER");
  expect(
    tutorEmailClaimBlocker("u1", {
      linkedUserId: null,
      retainedOwnerUserId: "u2",
      historyOwnership: null,
      activeConsolidation: false,
    }),
  ).toBe("RETAINED_BY_OTHER_USER");
  expect(
    tutorEmailClaimBlocker("u1", {
      linkedUserId: null,
      retainedOwnerUserId: null,
      historyOwnership: { readerUserId: "u2" },
      activeConsolidation: false,
    }),
  ).toBe("HISTORY_OWNED_BY_OTHER_USER");
  // Quarantined HistoryRowOwnership (readerUserId: null) still blocks email claiming.
  expect(
    tutorEmailClaimBlocker("u1", {
      linkedUserId: null,
      retainedOwnerUserId: null,
      historyOwnership: { readerUserId: null },
      activeConsolidation: false,
    }),
  ).toBe("HISTORY_OWNED_BY_OTHER_USER");
  expect(
    tutorEmailClaimBlocker("u1", {
      linkedUserId: null,
      retainedOwnerUserId: null,
      historyOwnership: null,
      activeConsolidation: true,
    }),
  ).toBe("ACTIVE_CONSOLIDATION_SOURCE");
  expect(
    tutorEmailClaimBlocker("u1", {
      linkedUserId: "u1",
      retainedOwnerUserId: "u1",
      historyOwnership: { readerUserId: "u1" },
      activeConsolidation: false,
    }),
  ).toBeNull();
});

it("checkTutorEmailClaim blocks all four ownership/consolidation collisions", async () => {
  expect(
    await checkTutorEmailClaim(db, "claimant", {
      id: "legacy",
      user: { id: "other" },
      retainedOwner: null,
    }),
  ).toBe("LINKED_TO_OTHER_USER");
  expect(ownership).not.toHaveBeenCalled();

  expect(
    await checkTutorEmailClaim(db, "claimant", {
      id: "legacy",
      user: null,
      retainedOwner: { userId: "other" },
    }),
  ).toBe("RETAINED_BY_OTHER_USER");

  ownership.mockResolvedValueOnce({ readerUserId: null });
  expect(
    await checkTutorEmailClaim(db, "claimant", {
      id: "legacy",
      user: null,
      retainedOwner: null,
    }),
  ).toBe("HISTORY_OWNED_BY_OTHER_USER");

  ownership.mockResolvedValueOnce(null);
  consolidation.mockResolvedValueOnce({ active: true });
  expect(
    await checkTutorEmailClaim(db, "claimant", {
      id: "legacy",
      user: null,
      retainedOwner: null,
    }),
  ).toBe("ACTIVE_CONSOLIDATION_SOURCE");
});

it("blocks email-matched tutor linking when user and tutor hold distinct school-hours account keys (#1443)", async () => {
  expect(
    tutorEmailClaimBlocker("u1", {
      linkedUserId: null,
      retainedOwnerUserId: null,
      historyOwnership: null,
      activeConsolidation: false,
      schoolHoursConflict: true,
    }),
  ).toBe("SCHOOL_HOURS_ACCOUNT_KEY_CONFLICT");

  const makeDbWithSchoolHours = (userKey: string, tutorKey: string) =>
    ({
      user: {
        findUnique: vi.fn(async () => ({
          role: "TUTOR",
          tutorId: null,
          tutorAccessRevoked: false,
          emailVerifiedAt: new Date(),
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
        })),
        findMany: vi.fn(async () => [
          { id: "claimant", tutorId: null, mergedIntoId: null },
        ]),
      },
      tutor: {
        findMany: vi.fn(async () => [
          { id: "legacy", user: null, retainedOwner: null },
        ]),
      },
      historyRowOwnership: { findUnique: vi.fn(async () => null) },
      participantConsolidation: { findUnique: vi.fn(async () => null) },
      schoolHoursSchedule: {
        findUnique: vi.fn(async () => ({
          headReportId: "head-1",
          openingBaseline: { people: [], sources: [] },
        })),
      },
      schoolHoursReport: {
        findUnique: vi.fn(async () => ({
          id: "head-1",
          sourceBaseline: {
            people: [
              {
                beneficiaryId: "user:claimant",
                schoolAccountKey: userKey,
                components: { earned: 0, extras: 0, deductions: 0, crew: 1 },
                carryHours: "0",
                provenanceUserIds: ["claimant"],
                provenanceTutorIds: [],
              },
              {
                beneficiaryId: "tutor:legacy",
                schoolAccountKey: tutorKey,
                components: { earned: 2, extras: 0, deductions: 0, crew: 0 },
                carryHours: "0",
                provenanceUserIds: [],
                provenanceTutorIds: ["legacy"],
              },
            ],
            sources: [],
            consumedOpeningIds: [],
          },
        })),
      },
    }) as unknown as DomainDb;

  const conflictDb = makeDbWithSchoolHours("S001", "S002");
  expect(
    await checkTutorEmailClaim(conflictDb, "claimant", {
      id: "legacy",
      user: null,
      retainedOwner: null,
    }),
  ).toBe("SCHOOL_HOURS_ACCOUNT_KEY_CONFLICT");
  expect(
    await resolveTutorLink(conflictDb, "claimant", "claimant@example.test"),
  ).toBeNull();

  // Same normalized key is still allowed.
  const sameKeyDb = makeDbWithSchoolHours("S001", " S001 ");
  expect(
    await checkTutorEmailClaim(sameKeyDb, "claimant", {
      id: "legacy",
      user: null,
      retainedOwner: null,
    }),
  ).toBeNull();
  expect(
    await resolveTutorLink(sameKeyDb, "claimant", "claimant@example.test"),
  ).toBe("legacy");
});
