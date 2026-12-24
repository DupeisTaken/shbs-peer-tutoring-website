import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TransactionDb } from "~/server/transactions";

vi.mock("~/server/participant-source-restrictions", () => ({
  participantSourceRestrictions: vi.fn(),
}));

import { participantSourceRestrictions } from "~/server/participant-source-restrictions";
import {
  assertEmailMatchedTutorReusable,
  emailMatchedTutorBlockReason,
} from "~/server/auth/registration";
import { promoteApplicantToTutorPrelocked } from "./promote";

function makeTx(options?: {
  linkedUserId?: string | null;
  retainedOwnerUserId?: string | null;
  ownership?: { readerUserId: string | null; quarantineUserIds: string[] } | null;
  consolidationActive?: boolean;
}) {
  return {
    tutor: {
      findUnique: vi.fn(async () => ({
        user: options?.linkedUserId ? { id: options.linkedUserId } : null,
        retainedOwner: options?.retainedOwnerUserId
          ? { userId: options.retainedOwnerUserId }
          : null,
      })),
    },
    historyRowOwnership: {
      findUnique: vi.fn(async () => options?.ownership ?? null),
    },
    participantConsolidation: {
      findUnique: vi.fn(async () =>
        options?.consolidationActive === undefined
          ? null
          : { active: options.consolidationActive },
      ),
    },
  } as unknown as TransactionDb;
}

describe("emailMatchedTutorBlockReason & assertEmailMatchedTutorReusable (#1109)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(participantSourceRestrictions).mockResolvedValue({
      kind: "TUTOR",
      sourceId: "tutor-1",
      sourceUserIds: [],
      ownershipRevision: null,
      retained: null,
      direct: null,
      receiptIds: [],
      accounts: [],
      blockers: [],
    });
  });

  it("blocks linked, retained-owner, history-owned, quarantined, consolidated, and source-restricted tutors", async () => {
    await expect(
      assertEmailMatchedTutorReusable(
        makeTx({ linkedUserId: "other-user" }),
        "tutor-1",
        "target-user",
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    await expect(
      assertEmailMatchedTutorReusable(
        makeTx({ retainedOwnerUserId: "other-user" }),
        "tutor-1",
        "target-user",
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Accountless applicant/registration cannot claim a detached retained-owner tutor.
    await expect(
      assertEmailMatchedTutorReusable(
        makeTx({ retainedOwnerUserId: "detached-owner" }),
        "tutor-1",
        null,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    await expect(
      assertEmailMatchedTutorReusable(
        makeTx({
          ownership: {
            readerUserId: "target-user",
            quarantineUserIds: ["target-user"],
          },
        }),
        "tutor-1",
        "target-user",
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    await expect(
      assertEmailMatchedTutorReusable(
        makeTx({
          ownership: { readerUserId: null, quarantineUserIds: [] },
        }),
        "tutor-1",
        null,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    await expect(
      assertEmailMatchedTutorReusable(
        makeTx({ consolidationActive: true }),
        "tutor-1",
        "target-user",
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    vi.mocked(participantSourceRestrictions).mockResolvedValueOnce({
      kind: "TUTOR",
      sourceId: "tutor-1",
      sourceUserIds: ["source-1"],
      ownershipRevision: null,
      retained: null,
      direct: null,
      receiptIds: [],
      accounts: [],
      blockers: [{ userId: "source-1", reason: "SUSPENDED" }],
    });
    await expect(
      assertEmailMatchedTutorReusable(makeTx(), "tutor-1", "target-user"),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("exempts only the exact re-admitted user's VOIDED blocker while still rejecting SUSPENDED/SCHOOL_DEPARTURE/other users", () => {
    expect(
      emailMatchedTutorBlockReason({
        targetUserId: "user-1",
        linkedUserId: null,
        retainedOwnerUserId: "user-1",
        ownership: { readerUserId: "user-1", quarantineUserIds: [] },
        consolidationActive: false,
        restrictionBlockers: [{ userId: "user-1", reason: "VOIDED" }],
        allowVoidedUserId: "user-1",
      }),
    ).toBeNull();

    expect(
      emailMatchedTutorBlockReason({
        targetUserId: "user-1",
        linkedUserId: null,
        retainedOwnerUserId: "user-1",
        ownership: null,
        consolidationActive: false,
        restrictionBlockers: [
          { userId: "user-1", reason: "VOIDED" },
          { userId: "user-1", reason: "SCHOOL_DEPARTURE" },
        ],
        allowVoidedUserId: "user-1",
      }),
    ).toBe("SOURCE_RESTRICTION");

    expect(
      emailMatchedTutorBlockReason({
        targetUserId: "user-1",
        linkedUserId: null,
        retainedOwnerUserId: null,
        ownership: null,
        consolidationActive: false,
        restrictionBlockers: [{ userId: "other-user", reason: "VOIDED" }],
        allowVoidedUserId: "user-1",
      }),
    ).toBe("SOURCE_RESTRICTION");
  });

  it("blocks email-matched tutor reuse when user and tutor hold distinct school-hours account keys (#1443)", async () => {
    expect(
      emailMatchedTutorBlockReason({
        targetUserId: "user-1",
        linkedUserId: null,
        retainedOwnerUserId: null,
        ownership: null,
        consolidationActive: false,
        restrictionBlockers: [],
        schoolHoursConflict: true,
      }),
    ).toBe("SCHOOL_HOURS_ACCOUNT_KEY_CONFLICT");

    const makeSchoolHoursTx = (userKey: string, tutorKey: string) =>
      ({
        ...(makeTx() as object),
        user: {
          findMany: vi.fn(async () => [
            { id: "target-user", tutorId: null, mergedIntoId: null },
          ]),
        },
        tutor: {
          findUnique: vi.fn(async () => ({ user: null, retainedOwner: null })),
          findMany: vi.fn(async () => [
            { id: "tutor-1", retainedOwner: null },
          ]),
        },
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
                  beneficiaryId: "user:target-user",
                  schoolAccountKey: userKey,
                  components: { earned: 0, extras: 0, deductions: 0, crew: 1 },
                  carryHours: "0",
                  provenanceUserIds: ["target-user"],
                  provenanceTutorIds: [],
                },
                {
                  beneficiaryId: "tutor:tutor-1",
                  schoolAccountKey: tutorKey,
                  components: { earned: 2, extras: 0, deductions: 0, crew: 0 },
                  carryHours: "0",
                  provenanceUserIds: [],
                  provenanceTutorIds: ["tutor-1"],
                },
              ],
              sources: [],
              consumedOpeningIds: [],
            },
          })),
        },
      }) as unknown as TransactionDb;

    await expect(
      assertEmailMatchedTutorReusable(
        makeSchoolHoursTx("S001", "S002"),
        "tutor-1",
        "target-user",
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    await expect(
      assertEmailMatchedTutorReusable(
        makeSchoolHoursTx("S001", " S001 "),
        "tutor-1",
        "target-user",
      ),
    ).resolves.toBeUndefined();
  });
});

describe("promoteApplicantToTutorPrelocked pending REENTRY reconciliation & lock order (#1509)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(participantSourceRestrictions).mockResolvedValue({
      kind: "TUTOR",
      sourceId: "tutor-1",
      sourceUserIds: [],
      ownershipRevision: null,
      retained: null,
      direct: null,
      receiptIds: [],
      accounts: [],
      blockers: [],
    });
  });

  function makePromotionTx(options?: { tutorAccessRevoked?: boolean }) {
    const events: string[] = [];
    const statusRequestUpdates: Array<{ where: unknown; data: unknown }> = [];
    const account = {
      id: "user-1",
      personId: "person-1",
      email: "returning@example.test",
      name: "Returning Tutor",
      legacyName: null,
      firstName: "Returning",
      lastName: "Tutor",
      preferredName: null,
      alternativeNames: [],
      tutorId: "tutor-1",
      studentId: null,
      tuteeMember: false,
      crewStatus: null,
      role: "TUTOR",
      profileVersion: 1,
      emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
      username: "returning_tutor",
      tutorAccessRevoked: options?.tutorAccessRevoked ?? false,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      schoolDeparture: null,
    };
    const tutorRow = {
      id: "tutor-1",
      email: "returning@example.test",
      englishName: "Returning Tutor",
      firstName: "Returning",
      lastName: "Tutor",
      preferredName: null,
      alternativeNames: [],
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      status: "OPTED_OUT",
      gradeLevel: 10,
      gradeSchoolYear: "25-26",
      personId: "person-1",
      user: { id: "user-1" },
      retainedOwner: null,
    };
    const tx = {
      $executeRaw: vi.fn(
        async (first: unknown, ...values: unknown[]) => {
          const sql = Array.isArray(first)
            ? first.join("?")
            : String((first as { sql?: string } | null)?.sql ?? "");
          if (sql.includes("pg_advisory_xact_lock")) {
            const key = Array.isArray(first)
              ? values[0]
              : (first as { values?: unknown[] } | null)?.values?.[0];
            events.push(`advisory:${String(key)}`);
            return 0;
          }
          return 1;
        },
      ),
      $queryRaw: vi.fn(
        async (first: unknown, ...values: unknown[]) => {
          const sql = Array.isArray(first)
            ? first.join("?")
            : String((first as { sql?: string } | null)?.sql ?? "");
          if (sql.includes('FROM "Tutor"') && sql.includes("FOR NO KEY UPDATE")) {
            const id = Array.isArray(first)
              ? values[0]
              : (first as { values?: unknown[] } | null)?.values?.[0];
            events.push(`row:tutor:${String(id)}`);
          }
          return [];
        },
      ),
      $transaction: vi.fn(
        async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx),
      ),
      programSettings: { findUnique: vi.fn(async () => null) },
      importedRecordProvenance: { findFirst: vi.fn(async () => null) },
      tutorApplication: {
        findUnique: vi.fn(async () => ({
          id: "app-1",
          name: "Returning Tutor",
          firstName: "Returning",
          lastName: "Tutor",
          preferredName: null,
          alternativeNames: [],
          email: "returning@example.test",
          emailLocale: "en",
          type: "INITIAL",
          invalidatedAt: null,
        })),
        update: vi.fn(async () => ({ id: "app-1" })),
      },
      user: {
        findUnique: vi.fn(async () => account),
        findUniqueOrThrow: vi.fn(async () => account),
        findFirst: vi.fn(async () => null),
        findMany: vi.fn(async () => [account]),
        update: vi.fn(async () => account),
      },
      tutor: {
        findUnique: vi.fn(async () => tutorRow),
        findUniqueOrThrow: vi.fn(async () => tutorRow),
        findFirst: vi.fn(async () => null),
        findMany: vi.fn(async () => [tutorRow]),
        update: vi.fn(async () => {
          events.push("write:tutor.update");
          return { id: "tutor-1", status: "ACTIVE" };
        }),
      },
      tutorStatusRequest: {
        updateMany: vi.fn(async (args: { where: unknown; data: unknown }) => {
          events.push("write:tutorStatusRequest.updateMany");
          statusRequestUpdates.push(args);
          return { count: 1 };
        }),
      },
      historyRowOwnership: { findUnique: vi.fn(async () => null) },
      participantConsolidation: { findUnique: vi.fn(async () => null) },
      schoolHoursSchedule: { findUnique: vi.fn(async () => null) },
      schoolDeparture: { findUnique: vi.fn(async () => null) },
      academicProfile: {
        findUnique: vi.fn(async () => ({ userId: "user-1" })),
        upsert: vi.fn(async () => ({ userId: "user-1" })),
      },
      academicConfirmation: { findFirst: vi.fn(async () => null) },
      tutee: { findUnique: vi.fn(async () => null) },
      term: { findFirst: vi.fn(async () => null) },
      person: {
        findUnique: vi.fn(async () => ({
          id: "person-1",
          mergedIntoId: null,
        })),
        findUniqueOrThrow: vi.fn(async () => ({
          id: "person-1",
          mergedIntoId: null,
          firstName: "Returning",
          lastName: "Tutor",
          preferredName: null,
          alternativeNames: [],
        })),
        update: vi.fn(async () => ({ id: "person-1" })),
        create: vi.fn(async () => ({ id: "person-1" })),
      },
      personSourceInitialization: { findUnique: vi.fn(async () => ({ id: "init-1" })) },
    };
    return {
      tx: tx as unknown as TransactionDb,
      events,
      statusRequestUpdates,
    };
  }

  it("locks tutor -> membership:tutor -> Tutor row in canonical order and closes pending REENTRY requests on readmission", async () => {
    const f = makePromotionTx();
    await promoteApplicantToTutorPrelocked("app-1", f.tx, ["user-1"], {
      id: "chair-1",
      name: "Chair",
    });

    const tutorLockIdx = f.events.indexOf("advisory:tutor:tutor-1");
    const membershipLockIdx = f.events.indexOf(
      "advisory:membership:tutor:tutor-1",
    );
    const tutorRowIdx = f.events.indexOf("row:tutor:tutor-1");
    const writeIdx = f.events.indexOf("write:tutorStatusRequest.updateMany");
    expect(tutorLockIdx).toBeGreaterThan(-1);
    expect(membershipLockIdx).toBeGreaterThan(tutorLockIdx);
    expect(tutorRowIdx).toBeGreaterThan(membershipLockIdx);
    expect(writeIdx).toBeGreaterThan(tutorRowIdx);

    const anyDate: unknown = expect.any(Date);
    expect(f.statusRequestUpdates).toHaveLength(1);
    expect(f.statusRequestUpdates[0]).toEqual({
      where: {
        tutorId: "tutor-1",
        kind: "REENTRY",
        state: "PENDING",
      },
      data: {
        state: "DENIED",
        resolvedAt: anyDate,
        resolvedById: "chair-1",
        resolvedByName: "Tutor readmission",
      },
    });
  });

  it("leaves pending REENTRY requests untouched when promotion fails a restriction guard", async () => {
    const f = makePromotionTx({ tutorAccessRevoked: true });
    await expect(
      promoteApplicantToTutorPrelocked("app-1", f.tx, ["user-1"], {
        id: "chair-1",
        name: "Chair",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(f.statusRequestUpdates).toHaveLength(0);
  });
});
