import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
import type { db as database } from "./db";
import type { DomainDb, TransactionDb } from "./transactions";
import type * as TransactionsMod from "./transactions";
import type * as UsernameMod from "./auth/username";
import type * as QualificationsMod from "./qualifications";
import type * as SessionPlanningMod from "./session-planning";
import type * as NotificationsMod from "./notifications/create";
import { hashPasswordForTest } from "~/test/password-fixture";

const events: string[] = [];

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("./transactions", async (importOriginal) => {
  const original = await importOriginal<typeof TransactionsMod>();
  return {
    ...original,
    inTransaction: async <T>(
      client: DomainDb,
      work: (tx: TransactionDb) => Promise<T>,
    ) => work(client),
    lockEntity: async (_tx: unknown, key: string) => {
      events.push(`lockEntity:${key}`);
    },
  };
});
vi.mock("./auth/username-namespace", () => ({
  lockUsernameNamespace: async () => {
    events.push("lockUsernameNamespace");
  },
}));
vi.mock("./auth/username", async (importOriginal) => {
  const original = await importOriginal<typeof UsernameMod>();
  return {
    ...original,
    lockUsernameNamespace: async () => {
      events.push("lockUsernameNamespace");
    },
    ensureUserUsername: async () => "existinguser",
  };
});
vi.mock("./qualifications", async (importOriginal) => {
  const original = await importOriginal<typeof QualificationsMod>();
  return {
    ...original,
    lockCatalogue: async () => {
      events.push("lockCatalogue");
    },
  };
});
vi.mock("./session-planning", async (importOriginal) => {
  const original = await importOriginal<typeof SessionPlanningMod>();
  return {
    ...original,
    lockSessionPlanning: async () => {
      events.push("lockSessionPlanning");
    },
  };
});
vi.mock("./notifications/create", async (importOriginal) => {
  const original = await importOriginal<typeof NotificationsMod>();
  return {
    ...original,
  };
});
vi.mock("./notifications/management-reconcile", () => ({
  reconcileManagementReviewNotifications: async () => undefined,
}));

import {
  collectRetiredOwnershipChangedReaders,
  correctPersonHistory,
  historyCorrectionInventory,
} from "./person-history-correction";
import { transferPersonParticipation } from "./person-participation";
import {
  redeemAccountInvitation,
} from "./auth/account-invitations";
import {
  completeRegistration,
  registrationCompletionProof,
} from "./auth/registration";
import { createCaller } from "./api/root";

const ACTOR_ID = "c000000000000000000002001";
const SOURCE_ID = "c000000000000000000002002";
const OLD_READER_ID = "c000000000000000000002003";
const NEW_READER_ID = "c000000000000000000002004";
const PERSON_ID = "c000000000000000000002005";
const DEST_PERSON_ID = "c000000000000000000002006";
const PASSWORD = "SyntheticLifecyclePassword123!";
const PASSWORD_HASH = hashPasswordForTest(PASSWORD);

function recordSql(kind: "query" | "execute") {
  return (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join("?");
    const first = typeof values[0] === "string" ? values[0] : "";
    if (sql.includes("LOCK TABLE")) {
      events.push(`LOCK_TABLE:${sql.includes("SHARE ROW EXCLUSIVE") ? "SHARE_ROW_EXCLUSIVE" : "OTHER"}`);
    } else if (sql.includes('"User"') && sql.includes("FOR UPDATE")) {
      events.push(`USER_ROW_FOR_UPDATE:${first}`);
    } else if (sql.includes('"User"') && sql.includes("FOR SHARE")) {
      events.push(`USER_ROW_FOR_SHARE:${first}`);
    } else if (sql.includes("FOR UPDATE")) {
      events.push(`OTHER_ROW_FOR_UPDATE:${sql.slice(0, 40)}`);
    } else {
      events.push(`${kind}:${sql.slice(0, 40)}`);
    }
    return Promise.resolve(kind === "query" ? [] : 0);
  };
}

beforeEach(() => {
  events.length = 0;
  const store = (
    globalThis as { rateLimitStore?: { clear(): void } }
  ).rateLimitStore;
  store?.clear();
});

describe("Round-2 #1076: correctPersonHistory increments historyAccessRevision for changed RetiredHistoryOwnership readers", () => {
  it("collectRetiredOwnershipChangedReaders captures old and new readers on reassignment, quarantine, grant, and skips unchanged", () => {
    expect(
      collectRetiredOwnershipChangedReaders(
        [{ id: SOURCE_ID, readerUserId: OLD_READER_ID }],
        NEW_READER_ID,
      ),
    ).toEqual([OLD_READER_ID, NEW_READER_ID].sort());

    expect(
      collectRetiredOwnershipChangedReaders(
        [{ id: SOURCE_ID, readerUserId: OLD_READER_ID }],
        null,
      ),
    ).toEqual([OLD_READER_ID]);

    expect(
      collectRetiredOwnershipChangedReaders(
        [{ id: SOURCE_ID, readerUserId: null }],
        NEW_READER_ID,
      ),
    ).toEqual([NEW_READER_ID]);

    expect(
      collectRetiredOwnershipChangedReaders(
        [{ id: SOURCE_ID, readerUserId: OLD_READER_ID }],
        OLD_READER_ID,
      ),
    ).toEqual([]);
  });

  it("increments historyAccessRevision for both revoked previous reader and new recipient when no row overrides exist", async () => {
    const userUpdateMany = vi.fn().mockResolvedValue({ count: 2 });
    const recipient = {
      id: NEW_READER_ID,
      name: "New Reader",
      username: "newreader",
      email: "newreader@example.test",
      personId: DEST_PERSON_ID,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      suspendedAt: null,
      emailVerifiedAt: new Date(),
      passwordHash: PASSWORD_HASH,
      mustChangePassword: false,
      schoolDeparture: null,
    };
    const oldReader = {
      id: OLD_READER_ID,
      name: "Old Reader",
      username: "oldreader",
      email: "oldreader@example.test",
      personId: PERSON_ID,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      suspendedAt: null,
      historyAccessRevision: 1,
    };
    const retiredSource = {
      id: SOURCE_ID,
      name: "Retired Source",
      username: "retired",
      email: "retired@example.test",
      personId: PERSON_ID,
      mergedIntoId: OLD_READER_ID,
      recoveryVoidedAt: null,
    };
    const actor = {
      id: ACTOR_ID,
      name: "Head",
      username: "head",
      role: "HEAD",
      mergedIntoId: null,
      recoveryVoidedAt: null,
      suspendedAt: null,
      passwordHash: PASSWORD_HASH,
    };

    const dbMock = {
      personHistoryCorrectionReceipt: {
        findUnique: vi.fn().mockResolvedValue(null),
        findMany: vi.fn().mockResolvedValue([]),
        create: vi.fn().mockResolvedValue({
          id: "11111111-1111-4111-8111-111111111111",
          personId: PERSON_ID,
          destinationPersonId: DEST_PERSON_ID,
          sourceUserIds: [SOURCE_ID],
        }),
      },
      person: {
        findUnique: vi.fn().mockImplementation(({ where }: { where: { id: string } }) =>
          Promise.resolve({
            id: where.id,
            mergedIntoId: null,
            resolutionState: "REVIEW_REQUIRED",
          }),
        ),
        updateMany: vi.fn().mockResolvedValue({ count: 2 }),
      },
      user: {
        findUnique: vi.fn().mockImplementation(({ where }: { where: { id: string } }) => {
          if (where.id === ACTOR_ID) return Promise.resolve(actor);
          if (where.id === NEW_READER_ID) return Promise.resolve(recipient);
          if (where.id === OLD_READER_ID) return Promise.resolve(oldReader);
          if (where.id === SOURCE_ID) return Promise.resolve(retiredSource);
          return Promise.resolve(null);
        }),
        findMany: vi.fn().mockImplementation(({ where }: { where?: { id?: { in?: string[] } } }) => {
          const ids = where?.id?.in ?? [];
          return Promise.resolve(
            [retiredSource, oldReader, recipient].filter((u) => ids.includes(u.id)),
          );
        }),
        update: vi.fn().mockResolvedValue({}),
        updateMany: userUpdateMany,
      },
      retiredHistoryOwnership: {
        findUnique: vi.fn().mockImplementation(({ where }: { where: { sourceUserId: string } }) =>
          Promise.resolve(
            where.sourceUserId === SOURCE_ID
              ? { sourceUserId: SOURCE_ID, readerUserId: OLD_READER_ID, state: "ASSIGNED" }
              : null,
          ),
        ),
        findMany: vi.fn().mockResolvedValue([
          { sourceUserId: SOURCE_ID, readerUserId: OLD_READER_ID, state: "ASSIGNED" },
        ]),
        upsert: vi.fn().mockResolvedValue({}),
      },
      tutor: { findMany: vi.fn().mockResolvedValue([]) },
      tutee: { findMany: vi.fn().mockResolvedValue([]) },
      studentProfileOwnership: { findMany: vi.fn().mockResolvedValue([]) },
      notification: { findMany: vi.fn().mockResolvedValue([]) },
      studentQuarterBlock: { findMany: vi.fn().mockResolvedValue([]) },
      historyRowOwnership: { findMany: vi.fn().mockResolvedValue([]) },
      emailDelivery: { findMany: vi.fn().mockResolvedValue([]) },
      term: { findFirst: vi.fn().mockResolvedValue(null) },
      auditLog: {
        findFirst: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({ id: "audit-1" }),
      },
      $executeRaw: vi.fn().mockImplementation(recordSql("execute")),
      $queryRaw: vi.fn().mockImplementation(recordSql("query")),
    } as unknown as DomainDb;

    const preview = await historyCorrectionInventory(dbMock, {
      personId: PERSON_ID,
      sourceUserIds: [SOURCE_ID],
      recipientUserId: NEW_READER_ID,
    });
    expect(preview.rows).toEqual([]);

    await correctPersonHistory(dbMock, ACTOR_ID, {
      personId: PERSON_ID,
      sourceUserIds: [SOURCE_ID],
      recipientUserId: NEW_READER_ID,
      decisions: [],
      fingerprint: preview.fingerprint,
      reason: "Reassigning retired account ownership without row overrides",
      acknowledged: true,
      operationId: "11111111-1111-4111-8111-111111111111",
      confirmPassword: PASSWORD,
    });

    expect(userUpdateMany).toHaveBeenCalledTimes(1);
    const updateArg = userUpdateMany.mock.calls[0]?.[0] as
      | {
          where: {
            id: { in: string[] };
            mergedIntoId: null;
            recoveryVoidedAt: null;
          };
          data: { historyAccessRevision: { increment: number } };
        }
      | undefined;
    expect(updateArg?.where.mergedIntoId).toBeNull();
    expect(updateArg?.where.recoveryVoidedAt).toBeNull();
    expect(updateArg?.where.id.in).toEqual(
      expect.arrayContaining([OLD_READER_ID, NEW_READER_ID]),
    );
    expect(updateArg?.data).toEqual({ historyAccessRevision: { increment: 1 } });
  });
});

describe("Round-2 #1077: transferPersonParticipation acquires LOCK TABLE before User FOR UPDATE", () => {
  it("acquires canonical lock order with SHARE ROW EXCLUSIVE table fence strictly ahead of User FOR UPDATE, catalogue, and session planning", async () => {
    const dbBase: Record<string, unknown> = {
      personParticipationTransferReceipt: {
        findUnique: vi.fn().mockResolvedValue(null),
      },
      person: {
        findUnique: vi.fn().mockResolvedValue({
          id: PERSON_ID,
          mergedIntoId: null,
          resolutionState: "REVIEW_REQUIRED",
        }),
      },
      user: {
        findUnique: vi
          .fn()
          .mockImplementation(({ where }: { where: { id: string } }) => {
            if (where.id === ACTOR_ID) {
              return Promise.reject(new Error("STOP_AT_REVIEWER"));
            }
            return Promise.resolve({
              id: OLD_READER_ID,
              mergedIntoId: null,
              recoveryVoidedAt: null,
              suspendedAt: null,
              schoolDeparture: null,
            });
          }),
        findMany: vi.fn().mockResolvedValue([
          {
            id: OLD_READER_ID,
            name: "Reader",
            username: "reader",
            email: "r@example.test",
            personId: PERSON_ID,
            mergedIntoId: null,
            recoveryVoidedAt: null,
            suspendedAt: null,
            emailVerifiedAt: new Date(),
            passwordHash: PASSWORD_HASH,
            mustChangePassword: false,
            tutorId: null,
            studentId: null,
            schoolDeparture: null,
          },
        ]),
      },
      tutor: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "tutor-src-1",
            englishName: "Tutor A",
            email: "a@example.test",
            personId: PERSON_ID,
            status: "ACTIVE",
            user: { id: OLD_READER_ID, mergedIntoId: null, recoveryVoidedAt: null },
            retainedOwner: null,
          },
          {
            id: "tutor-src-2",
            englishName: "Tutor B",
            email: "b@example.test",
            personId: PERSON_ID,
            status: "ACTIVE",
            user: null,
            retainedOwner: { userId: OLD_READER_ID },
          },
        ]),
      },
      tutee: { findMany: vi.fn().mockResolvedValue([]) },
      term: { findFirst: vi.fn().mockResolvedValue(null) },
      participantConsolidation: { findMany: vi.fn().mockResolvedValue([]) },
      pairingExecutionSuccessor: { findMany: vi.fn().mockResolvedValue([]) },
      pairing: { findMany: vi.fn().mockResolvedValue([]) },
      sessionPlan: { findMany: vi.fn().mockResolvedValue([]) },
      tutorQualification: { findMany: vi.fn().mockResolvedValue([]) },
      qualificationGrant: { findMany: vi.fn().mockResolvedValue([]) },
      studentSurvey: { findMany: vi.fn().mockResolvedValue([]) },
      tutorStatusRequest: { findMany: vi.fn().mockResolvedValue([]) },
      tuteeRemovalRequest: { findMany: vi.fn().mockResolvedValue([]) },
      studentQuarterBlock: { findMany: vi.fn().mockResolvedValue([]) },
      historyRowOwnership: {
        findUnique: vi.fn().mockResolvedValue(null),
        findMany: vi.fn().mockResolvedValue([]),
      },
      tutorProfileOwnership: {
        findUnique: vi.fn().mockResolvedValue(null),
        findMany: vi.fn().mockResolvedValue([]),
      },
      studentProfileOwnership: {
        findUnique: vi.fn().mockResolvedValue(null),
        findMany: vi.fn().mockResolvedValue([]),
      },
      retiredHistoryOwnership: {
        findUnique: vi.fn().mockResolvedValue(null),
        findMany: vi.fn().mockResolvedValue([]),
      },
      $executeRaw: vi.fn().mockImplementation(recordSql("execute")),
      $queryRaw: vi.fn().mockImplementation(recordSql("query")),
    };
    const dbMock = new Proxy(dbBase, {
      get(target, prop) {
        if (prop in target) return target[prop as string];
        return {
          findUnique: vi.fn().mockResolvedValue(null),
          findFirst: vi.fn().mockResolvedValue(null),
          findMany: vi.fn().mockResolvedValue([]),
          count: vi.fn().mockResolvedValue(0),
        };
      },
    }) as unknown as DomainDb;

    await expect(
      transferPersonParticipation(dbMock, ACTOR_ID, {
        personId: PERSON_ID,
        retainedUserId: OLD_READER_ID,
        activeTutorId: "tutor-src-1",
        activeTuteeId: null,
        tutorIds: ["tutor-src-1", "tutor-src-2"],
        fingerprint: "a".repeat(64),
        reason: "Testing canonical table-fence-before-row-lock ordering",
        acknowledged: true,
        operationId: "22222222-2222-4222-8222-222222222222",
        confirmPassword: PASSWORD,
      }),
    ).rejects.toThrow("STOP_AT_REVIEWER");

    const periodIdx = events.indexOf("lockEntity:program:period");
    const nsIdx = events.indexOf("lockUsernameNamespace");
    const leadIdx = events.indexOf("lockEntity:program:leadership");
    const profileIdx = events.indexOf(`lockEntity:account-profile:${OLD_READER_ID}`);
    const tableFenceIdx = events.indexOf("LOCK_TABLE:SHARE_ROW_EXCLUSIVE");
    const rowLockIdx = events.findIndex((e) => e.startsWith("USER_ROW_FOR_UPDATE"));
    const catIdx = events.indexOf("lockCatalogue");
    const planIdx = events.indexOf("lockSessionPlanning");

    expect(periodIdx).toBeGreaterThanOrEqual(0);
    expect(nsIdx).toBeGreaterThan(periodIdx);
    expect(leadIdx).toBeGreaterThan(nsIdx);
    expect(profileIdx).toBeGreaterThan(leadIdx);
    expect(tableFenceIdx).toBeGreaterThan(profileIdx);
    expect(rowLockIdx).toBeGreaterThan(tableFenceIdx);
    expect(catIdx).toBeGreaterThan(rowLockIdx);
    expect(planIdx).toBeGreaterThan(catIdx);
  });
});

describe("Round-2 #1132: redeemAccountInvitation -> completeRegistrationLocked lock order", () => {
  it("acquires SHARE ROW EXCLUSIVE table fence once strictly before any User FOR UPDATE or user.update", async () => {
    const verifiedAt = new Date("2026-01-01T00:00:00.000Z");
    const future = new Date("2099-01-01T00:00:00.000Z");
    const invitationId = "c000000000000000000002010";
    const regCodeId = "c000000000000000000002011";
    const proof = registrationCompletionProof(
      "invitation",
      `account:${invitationId}`,
      "inv-hash",
      verifiedAt,
    );
    const owner = {
      id: ACTOR_ID,
      email: "existing@example.test",
      name: "Existing User",
      firstName: "Existing",
      lastName: "User",
      preferredName: null,
      alternativeNames: null,
      username: "existinguser",
      role: "TUTOR",
      gradeLevel: 11,
      passwordHash: null,
      emailVerifiedAt: null,
      mustChangePassword: false,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      suspendedAt: null,
      sessionVersion: 0,
      tutorId: null,
    };
    const staffCode = {
      id: regCodeId,
      kind: "ADMIN" as const,
      email: "existing@example.test",
      pendingEmail: "existing@example.test",
      emailVerifiedAt: verifiedAt,
      emailCodeHash: "staff-email-hash",
      emailCodeExpiresAt: future,
      expiresAt: future,
      usedAt: null,
      attempts: 0,
      tutorId: null,
      applicationId: null,
      crewApplicationId: null,
      label: "Admin invite",
      issuedById: null,
      issuedByName: "Head",
    };
    const userUpdate = vi.fn().mockImplementation(() => {
      events.push("tx.user.update");
      return Promise.resolve(owner);
    });
    const dbMock = {
      accountInvitation: {
        findUnique: vi.fn().mockResolvedValue({
          id: invitationId,
          email: "existing@example.test",
          kind: "ADMIN",
          codeHash: "inv-hash",
          verifiedAt,
          completedAt: null,
          expiresAt: future,
          attempts: 0,
          accountId: ACTOR_ID,
          sessionVersion: 0,
          registrationCodeId: regCodeId,
          source: { type: "staff", id: regCodeId, challenge: "staff-email-hash" },
          viewerSignupId: null,
          studentSurveyId: null,
          studentSignupIntentId: null,
          emailLocale: "en",
          receipt: null,
        }),
        update: vi.fn().mockResolvedValue({
          id: invitationId,
          email: "existing@example.test",
          kind: "ADMIN",
          codeHash: "inv-hash",
          source: { type: "staff", id: regCodeId, challenge: "staff-email-hash" },
          verifiedAt,
          completedAt: new Date(),
          completedUserId: ACTOR_ID,
          loginUsedAt: null,
          expiresAt: future,
          attempts: 0,
        }),
      },
      registrationCode: {
        findUnique: vi.fn().mockResolvedValue(staffCode),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        update: vi.fn().mockResolvedValue({}),
      },
      user: {
        findFirst: vi.fn().mockResolvedValue(owner),
        findUnique: vi.fn().mockResolvedValue(owner),
        findUniqueOrThrow: vi.fn().mockResolvedValue(owner),
        update: userUpdate,
      },
      term: { findFirst: vi.fn().mockResolvedValue({ schoolYear: "2026-2027" }) },
      programSettings: { findUnique: vi.fn().mockResolvedValue(null) },
      auditLog: {
        findFirst: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({ id: "audit-1" }),
      },
      $executeRaw: vi.fn().mockImplementation(recordSql("execute")),
      $queryRaw: vi.fn().mockImplementation(recordSql("query")),
    } as unknown as DomainDb;

    const result = await redeemAccountInvitation(
      dbMock,
      {
        invitationId,
        proof,
        firstName: "Existing",
        lastName: "User",
        password: PASSWORD,
        reviewed: true,
      },
      ACTOR_ID,
    );
    expect(result.ok).toBe(true);

    const tableLocks = events.filter((e) => e === "LOCK_TABLE:SHARE_ROW_EXCLUSIVE");
    expect(tableLocks).toHaveLength(1);
    const profileAdvisoryIdx = events.indexOf(
      `lockEntity:account-profile:${ACTOR_ID}`,
    );
    const tableFenceIdx = events.indexOf("LOCK_TABLE:SHARE_ROW_EXCLUSIVE");
    const firstUserRowLockIdx = events.findIndex((e) =>
      e.startsWith("USER_ROW_FOR_UPDATE"),
    );
    const firstUserUpdateIdx = events.indexOf("tx.user.update");

    expect(profileAdvisoryIdx).toBeGreaterThanOrEqual(0);
    expect(tableFenceIdx).toBeGreaterThan(profileAdvisoryIdx);
    expect(firstUserRowLockIdx).toBeGreaterThan(tableFenceIdx);
    expect(firstUserUpdateIdx).toBeGreaterThan(tableFenceIdx);
  });

  it("standalone completeRegistration for management codes acquires account-profile:* before LOCK TABLE before User FOR UPDATE", async () => {
    const verifiedAt = new Date("2026-01-01T00:00:00.000Z");
    const future = new Date("2099-01-01T00:00:00.000Z");
    const regCodeId = "c000000000000000000002012";
    const owner = {
      id: ACTOR_ID,
      email: "standalone@example.test",
      name: "Standalone User",
      firstName: "Standalone",
      lastName: "User",
      preferredName: null,
      alternativeNames: null,
      username: "standalone",
      role: "TUTOR",
      gradeLevel: 11,
      passwordHash: PASSWORD_HASH,
      emailVerifiedAt: verifiedAt,
      mustChangePassword: false,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      suspendedAt: null,
      tutorId: null,
    };
    const dbMock = {
      user: {
        findFirst: vi.fn().mockResolvedValue(owner),
        findUnique: vi.fn().mockResolvedValue(owner),
        findUniqueOrThrow: vi.fn().mockResolvedValue(owner),
        update: vi.fn().mockResolvedValue(owner),
      },
      term: { findFirst: vi.fn().mockResolvedValue({ schoolYear: "2026-2027" }) },
      programSettings: { findUnique: vi.fn().mockResolvedValue(null) },
      registrationCode: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        update: vi.fn().mockResolvedValue({}),
      },
      auditLog: {
        findFirst: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({ id: "audit-1" }),
      },
      $executeRaw: vi.fn().mockImplementation(recordSql("execute")),
      $queryRaw: vi.fn().mockImplementation(recordSql("query")),
    } as unknown as DomainDb;

    const res = await completeRegistration(
      {
        id: regCodeId,
        kind: "COORDINATOR",
        email: "standalone@example.test",
        pendingEmail: "standalone@example.test",
        emailVerifiedAt: verifiedAt,
        emailCodeHash: "hash-standalone",
        emailCodeExpiresAt: future,
        expiresAt: future,
        usedAt: null,
        attempts: 0,
        tutorId: null,
        applicationId: null,
        crewApplicationId: null,
        label: "Coordinator invite",
        issuedById: null,
        issuedByName: "Head",
      } as never,
      {
        completionProof: registrationCompletionProof(
          "invitation",
          regCodeId,
          "hash-standalone",
          verifiedAt,
        ),
        firstName: "Standalone",
        lastName: "User",
        authenticatedUserId: ACTOR_ID,
      },
      dbMock,
    );
    expect(res.ok).toBe(true);

    const profileIdx = events.indexOf(`lockEntity:account-profile:${ACTOR_ID}`);
    const tableFenceIdx = events.indexOf("LOCK_TABLE:SHARE_ROW_EXCLUSIVE");
    const rowLockIdx = events.findIndex((e) =>
      e.startsWith("USER_ROW_FOR_UPDATE"),
    );
    expect(profileIdx).toBeGreaterThanOrEqual(0);
    expect(tableFenceIdx).toBeGreaterThan(profileIdx);
    expect(rowLockIdx).toBeGreaterThan(tableFenceIdx);
  });
});

describe("Round-2 #1130: personCombine, tuteeHistory, and tutorHistory candidate filters", () => {
  const session: Session = {
    user: { id: ACTOR_ID, name: "Head", email: "head@example.test" },
    role: "HEAD",
    tutorId: null,
    historyAccessRevision: 1,
    expires: "2099-01-01T00:00:00.000Z",
  };
  const liveHead = {
    id: ACTOR_ID,
    role: "HEAD",
    name: "Head",
    username: "head",
    email: "head@example.test",
    tutorId: null,
    studentId: null,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    historyAccessRevision: 1,
    schoolDeparture: null,
    crewStatus: null,
    canTranslate: false,
    tutorAccessRevoked: false,
  };

  it("personCombine.candidates marks recovery-voided users as RETIRED / hasLogin: false and ignores voided tutor/tutee owners", async () => {
    const dbMock = {
      user: {
        findUnique: vi.fn().mockResolvedValue(liveHead),
        findMany: vi
          .fn()
          .mockResolvedValueOnce([
            {
              id: SOURCE_ID,
              name: "Voided Account",
              username: "voided",
              email: "voided@example.test",
              personId: PERSON_ID,
              role: "TUTOR",
              mergedIntoId: null,
              recoveryVoidedAt: new Date(),
            },
            {
              id: NEW_READER_ID,
              name: "Live Account",
              username: "live",
              email: "live@example.test",
              personId: DEST_PERSON_ID,
              role: "TUTOR",
              mergedIntoId: null,
              recoveryVoidedAt: null,
            },
          ])
          .mockResolvedValueOnce([]),
      },
      tutor: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "tutor-voided",
            englishName: "Tutor With Voided Owner",
            email: "tv@example.test",
            personId: PERSON_ID,
            status: "ARCHIVED",
            user: { id: SOURCE_ID, mergedIntoId: null, recoveryVoidedAt: new Date() },
            retainedOwner: {
              userId: SOURCE_ID,
              user: { mergedIntoId: null, recoveryVoidedAt: new Date() },
            },
          },
        ]),
      },
      tutee: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: "tutee-voided",
            englishName: "Tutee With Voided Owner",
            email: "stv@example.test",
            personId: PERSON_ID,
            status: "INACTIVE",
            user: { id: SOURCE_ID, mergedIntoId: null, recoveryVoidedAt: new Date() },
          },
        ]),
      },
      studentProfileOwnership: {
        findMany: vi
          .fn()
          .mockResolvedValue([{ tuteeId: "tutee-voided", userId: SOURCE_ID }]),
      },
    };
    const caller = createCaller({
      db: dbMock as unknown as typeof database,
      headers: new Headers(),
      session,
    });
    const rows = await caller.personCombine.candidates({ search: "voided" });
    expect(rows).toEqual([
      expect.objectContaining({
        ref: { kind: "USER", id: SOURCE_ID },
        status: "RETIRED",
        hasLogin: false,
      }),
      expect.objectContaining({
        ref: { kind: "USER", id: NEW_READER_ID },
        status: "TUTOR",
        hasLogin: true,
      }),
      expect.objectContaining({
        ref: { kind: "TUTOR", id: "tutor-voided" },
        hasLogin: false,
      }),
      expect.objectContaining({
        ref: { kind: "TUTEE", id: "tutee-voided" },
        hasLogin: false,
      }),
    ]);
  });

  it("tuteeHistory.candidates and tutorHistory.candidates explicitly filter recoveryVoidedAt: null", async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const dbMock = {
      user: { findUnique: vi.fn().mockResolvedValue(liveHead), findMany },
    };
    const caller = createCaller({
      db: dbMock as unknown as typeof database,
      headers: new Headers(),
      session,
    });
    await caller.tuteeHistory.candidates({ search: "alex" });
    await caller.tutorHistory.candidates({ search: "alex" });
    expect(findMany).toHaveBeenCalledTimes(2);
    for (const [arg] of findMany.mock.calls) {
      expect((arg as { where: Record<string, unknown> }).where).toMatchObject({
        mergedIntoId: null,
        recoveryVoidedAt: null,
      });
    }
  });
});
