import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
import type { db as database } from "./db";
import type { DomainDb, TransactionDb } from "./transactions";
import type * as TransactionsMod from "./transactions";
import type * as UsernameMod from "./auth/username";
import type * as QualificationsMod from "./qualifications";
import type * as RoomBookingsMod from "./room-bookings";
import type * as CheckpointMod from "./recovery/checkpoint";
import { hashPasswordForTest } from "~/test/password-fixture";

const lockEvents: string[] = [];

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
      lockEvents.push(`lockEntity:${key}`);
    },
  };
});
vi.mock("./auth/username-namespace", () => ({
  lockUsernameNamespace: async () => {
    lockEvents.push("lockUsernameNamespace");
  },
}));
vi.mock("./auth/username", async (importOriginal) => {
  const original = await importOriginal<typeof UsernameMod>();
  return {
    ...original,
    lockUsernameNamespace: async () => {
      lockEvents.push("lockUsernameNamespace");
    },
  };
});
vi.mock("./qualifications", async (importOriginal) => {
  const original = await importOriginal<typeof QualificationsMod>();
  return {
    ...original,
    lockCatalogue: async () => {
      lockEvents.push("lockCatalogue");
    },
  };
});
vi.mock("./room-bookings", async (importOriginal) => {
  const original = await importOriginal<typeof RoomBookingsMod>();
  return {
    ...original,
    lockPlannedRoomSchedule: async () => {
      lockEvents.push("lockPlannedRoomSchedule");
    },
  };
});
vi.mock("./recovery/checkpoint", async (importOriginal) => {
  const original = await importOriginal<typeof CheckpointMod>();
  return {
    ...original,
    withParticipantLifecycleCheckpoint: async (
      _tx: unknown,
      _spec: unknown,
      _actor: unknown,
      work: () => Promise<unknown>,
    ) => work(),
  };
});

import { createCaller } from "./api/root";
import { previewDeleteAccount } from "./delete-account";
import { previewCombine } from "./combine-accounts";

const ACTOR_ID = "c000000000000000000001001";
const TARGET_ID = "c000000000000000000001002";
const CUID_A = "c000000000000000000001003";
const PASSWORD = "SyntheticAdminPassword123!";
const PASSWORD_HASH = hashPasswordForTest(PASSWORD);

function makeSession(role: Session["role"] = "HEAD", id = ACTOR_ID): Session {
  return {
    user: { id, name: "Synthetic Admin", email: "admin@example.test" },
    role,
    tutorId: null,
    historyAccessRevision: 1,
    expires: "2099-01-01T00:00:00.000Z",
  };
}

function activeActor(role: "ADMIN" | "HEAD" = "HEAD", id = ACTOR_ID) {
  return {
    id,
    role,
    name: "Synthetic Admin",
    username: "synadmin",
    email: "admin@example.test",
    passwordHash: PASSWORD_HASH,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    historyAccessRevision: 1,
    schoolDeparture: null,
    tutorId: null,
    studentId: null,
    tuteeMember: false,
    canTranslate: false,
    crewStatus: null,
    tutorAccessRevoked: false,
  };
}

function recordQueryRaw(strings: TemplateStringsArray, ...values: unknown[]) {
  const sql = strings.join("?");
  const first = typeof values[0] === "string" ? values[0] : "";
  if (sql.includes("FOR UPDATE")) {
    lockEvents.push(`userRow:FOR UPDATE:${first}`);
  } else if (sql.includes("FOR SHARE")) {
    lockEvents.push(`userRow:FOR SHARE:${first}`);
  }
  return Promise.resolve([]);
}

beforeEach(() => {
  lockEvents.length = 0;
  const store = (
    globalThis as { rateLimitStore?: { clear(): void } }
  ).rateLimitStore;
  store?.clear();
});

describe("Round-2 #1078: Direct admin account/membership guards & canonical lock order", () => {
  it("admin.setMemberships rejects retired, recovery-voided, suspended, and departed tutee/translator targets", async () => {
    const baseMembership = {
      rank: "NONE" as const,
      viewer: false,
      tutor: false,
      tutee: false,
      translator: false,
      crew: false,
    };

    for (const [label, patch] of [
      ["merged", { mergedIntoId: "other-user" }],
      ["recoveryVoided", { recoveryVoidedAt: new Date() }],
      ["suspended", { suspendedAt: new Date(), role: "VIEWER" }],
    ] as const) {
      lockEvents.length = 0;
      const update = vi.fn();
      const dbMock = {
        user: {
          findUnique: vi.fn().mockResolvedValue(activeActor()),
          findUniqueOrThrow: vi.fn().mockResolvedValue({
            ...activeActor("ADMIN", TARGET_ID),
            role: "STUDENT",
            tutor: null,
            ...patch,
          }),
          update,
        },
        $queryRaw: vi.fn().mockImplementation(recordQueryRaw),
      };
      const caller = createCaller({
        db: dbMock as unknown as typeof database,
        headers: new Headers(),
        session: makeSession(),
      });
      await expect(
        caller.admin.setMemberships({
          userId: TARGET_ID,
          membership: { ...baseMembership, translator: true },
          confirmPassword: PASSWORD,
        }),
        `expected ${label} target to be rejected`,
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(update).not.toHaveBeenCalled();

      // Verify canonical lock order: account-profile:* before any User row lock
      const targetProfileIdx = lockEvents.indexOf(
        `lockEntity:account-profile:${TARGET_ID}`,
      );
      const firstRowIdx = lockEvents.findIndex((e) =>
        e.startsWith("userRow:"),
      );
      expect(targetProfileIdx).toBeGreaterThanOrEqual(0);
      expect(
        lockEvents.indexOf(`lockEntity:account-profile:${ACTOR_ID}`),
      ).toBe(-1);
      expect(firstRowIdx).toBeGreaterThan(targetProfileIdx);
    }

    // Departed user enabling tutee or translator is rejected by requireSchoolParticipation
    for (const field of ["tutee", "translator"] as const) {
      const update = vi.fn();
      const dbMock = {
        user: {
          findUnique: vi.fn().mockResolvedValue(activeActor()),
          findUniqueOrThrow: vi.fn().mockResolvedValue({
            ...activeActor("ADMIN", TARGET_ID),
            role: "STUDENT",
            tutor: null,
            tuteeMember: false,
            canTranslate: false,
          }),
          update,
        },
        programSettings: { findUnique: vi.fn().mockResolvedValue(null) },
        schoolDeparture: {
          findUnique: vi.fn().mockResolvedValue({ reason: "GRADUATED" }),
        },
        $queryRaw: vi.fn().mockImplementation(recordQueryRaw),
      };
      const caller = createCaller({
        db: dbMock as unknown as typeof database,
        headers: new Headers(),
        session: makeSession(),
      });
      await expect(
        caller.admin.setMemberships({
          userId: TARGET_ID,
          membership: { ...baseMembership, [field]: true },
          confirmPassword: PASSWORD,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(update).not.toHaveBeenCalled();
    }
  });

  it("admin.setCrewStatus acquires sorted account-profile:* before User row locks and rejects merged, voided, suspended, and VIEWER targets", async () => {
    for (const [label, targetPatch, expectedCode] of [
      ["merged", { role: "CREW", mergedIntoId: "survivor" }, "CONFLICT"],
      ["recoveryVoided", { role: "CREW", recoveryVoidedAt: new Date() }, "CONFLICT"],
      ["suspended", { role: "CREW", suspendedAt: new Date() }, "CONFLICT"],
      ["viewer", { role: "VIEWER" }, "BAD_REQUEST"],
    ] as const) {
      lockEvents.length = 0;
      const update = vi.fn();
      const dbMock = {
        user: {
          findUnique: vi
            .fn()
            .mockImplementation(({ where }: { where: { id: string } }) =>
              Promise.resolve(
                where.id === TARGET_ID
                  ? {
                      id: TARGET_ID,
                      mergedIntoId: null,
                      recoveryVoidedAt: null,
                      suspendedAt: null,
                      ...targetPatch,
                    }
                  : activeActor(),
              ),
            ),
          update,
        },
        $queryRaw: vi.fn().mockImplementation(recordQueryRaw),
      };
      const caller = createCaller({
        db: dbMock as unknown as typeof database,
        headers: new Headers(),
        session: makeSession(),
      });
      await expect(
        caller.admin.setCrewStatus({ userId: TARGET_ID, status: "INACTIVE" }),
        `expected ${label} to fail with ${expectedCode}`,
      ).rejects.toMatchObject({ code: expectedCode });
      expect(update).not.toHaveBeenCalled();

      const targetProfileIdx = lockEvents.indexOf(
        `lockEntity:account-profile:${TARGET_ID}`,
      );
      const firstRowIdx = lockEvents.findIndex((e) =>
        e.startsWith("userRow:"),
      );
      expect(targetProfileIdx).toBeGreaterThanOrEqual(0);
      expect(
        lockEvents.indexOf(`lockEntity:account-profile:${ACTOR_ID}`),
      ).toBe(-1);
      expect(firstRowIdx).toBeGreaterThan(targetProfileIdx);
    }
  });

  it("admin.suspendUser and admin.reinstateUser run inside a transaction with canonical locks and reject merged/voided targets", async () => {
    for (const op of ["suspendUser", "reinstateUser"] as const) {
      for (const patch of [
        { mergedIntoId: "survivor" },
        { recoveryVoidedAt: new Date() },
      ]) {
        lockEvents.length = 0;
        const update = vi.fn();
        const dbMock = {
          user: {
            findUnique: vi.fn().mockResolvedValue(activeActor()),
            findUniqueOrThrow: vi.fn().mockResolvedValue({
              id: TARGET_ID,
              role: "VIEWER",
              name: "Viewer",
              mergedIntoId: null,
              recoveryVoidedAt: null,
              ...patch,
            }),
            update,
          },
          $queryRaw: vi.fn().mockImplementation(recordQueryRaw),
        };
        const caller = createCaller({
          db: dbMock as unknown as typeof database,
          headers: new Headers(),
          session: makeSession(),
        });
        await expect(
          caller.admin[op]({ userId: TARGET_ID }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        expect(update).not.toHaveBeenCalled();

        const nsIdx = lockEvents.indexOf("lockUsernameNamespace");
        const leadIdx = lockEvents.indexOf("lockEntity:program:leadership");
        const targetProfileIdx = lockEvents.indexOf(
          `lockEntity:account-profile:${TARGET_ID}`,
        );
        const firstRowIdx = lockEvents.findIndex((e) =>
          e.startsWith("userRow:"),
        );
        expect(nsIdx).toBeGreaterThanOrEqual(0);
        expect(leadIdx).toBeGreaterThan(nsIdx);
        expect(targetProfileIdx).toBeGreaterThan(leadIdx);
        expect(
          lockEvents.indexOf(`lockEntity:account-profile:${ACTOR_ID}`),
        ).toBe(-1);
        expect(firstRowIdx).toBeGreaterThan(targetProfileIdx);
      }
    }
  });

  it("admin.setUserCanTranslate runs inside a transaction with canonical locks and rejects merged, voided, suspended, and departed targets", async () => {
    for (const [label, targetPatch, departed, expectedCode] of [
      ["retired", { mergedIntoId: "survivor" }, false, "CONFLICT"],
      ["recovery-voided", { recoveryVoidedAt: new Date() }, false, "CONFLICT"],
      ["suspended", { suspendedAt: new Date() }, false, "CONFLICT"],
      ["departed", {}, true, "FORBIDDEN"],
    ] as const) {
      lockEvents.length = 0;
      const update = vi.fn();
      const dbMock = {
        user: {
          findUnique: vi
            .fn()
            .mockImplementation(({ where }: { where: { id?: string } }) =>
              Promise.resolve(
                where.id === TARGET_ID
                  ? {
                      id: TARGET_ID,
                      role: "STUDENT",
                      name: "Target",
                      canTranslate: false,
                      mergedIntoId: null,
                      recoveryVoidedAt: null,
                      suspendedAt: null,
                      ...targetPatch,
                    }
                  : activeActor(),
              ),
            ),
          findUniqueOrThrow: vi.fn().mockResolvedValue({
            id: TARGET_ID,
            role: "STUDENT",
            name: "Target",
            canTranslate: false,
            mergedIntoId: null,
            recoveryVoidedAt: null,
            suspendedAt: null,
            ...targetPatch,
          }),
          update,
        },
        schoolDeparture: {
          findUnique: vi
            .fn()
            .mockResolvedValue(departed ? { reason: "GRADUATED" } : null),
        },
        $queryRaw: vi.fn().mockImplementation(recordQueryRaw),
      };
      const caller = createCaller({
        db: dbMock as unknown as typeof database,
        headers: new Headers(),
        session: makeSession(),
      });
      await expect(
        caller.admin.setUserCanTranslate({
          userId: TARGET_ID,
          canTranslate: true,
        }),
        `expected setUserCanTranslate(${label}) to fail with ${expectedCode}`,
      ).rejects.toMatchObject({ code: expectedCode });
      expect(update).not.toHaveBeenCalled();

      const targetProfileIdx = lockEvents.indexOf(
        `lockEntity:account-profile:${TARGET_ID}`,
      );
      const firstRowIdx = lockEvents.findIndex((e) =>
        e.startsWith("userRow:"),
      );
      expect(targetProfileIdx).toBeGreaterThanOrEqual(0);
      expect(
        lockEvents.indexOf(`lockEntity:account-profile:${ACTOR_ID}`),
      ).toBe(-1);
      expect(firstRowIdx).toBeGreaterThan(targetProfileIdx);
    }
  });

  it("admin.setUserCanTutor rejects merged, recovery-voided, and suspended targets with canonical lock order", async () => {
    for (const patch of [
      { mergedIntoId: "survivor" },
      { recoveryVoidedAt: new Date() },
      { suspendedAt: new Date() },
    ]) {
      lockEvents.length = 0;
      const update = vi.fn();
      const dbMock = {
        user: {
          findUnique: vi.fn().mockResolvedValue(activeActor()),
          findUniqueOrThrow: vi.fn().mockResolvedValue({
            ...activeActor("ADMIN", TARGET_ID),
            role: "STUDENT",
            ...patch,
          }),
          update,
        },
        $queryRaw: vi.fn().mockImplementation(recordQueryRaw),
      };
      const caller = createCaller({
        db: dbMock as unknown as typeof database,
        headers: new Headers(),
        session: makeSession(),
      });
      await expect(
        caller.admin.setUserCanTutor({ userId: TARGET_ID, canTutor: true }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(update).not.toHaveBeenCalled();

      const lastProfileIdx = Math.max(
        lockEvents.indexOf(`lockEntity:account-profile:${ACTOR_ID}`),
        lockEvents.indexOf(`lockEntity:account-profile:${TARGET_ID}`),
      );
      const firstRowIdx = lockEvents.findIndex((e) =>
        e.startsWith("userRow:"),
      );
      expect(firstRowIdx).toBeGreaterThan(lastProfileIdx);
    }
  });
});

describe("Round-2 #1079: Primary email intake checks in previewDeleteAccount and previewCombineAccounts", () => {
  it("previewDeleteAccount includes primary user.email in studentSurvey.count even when AccountEmail is empty", async () => {
    const surveyCount = vi.fn().mockResolvedValue(1);
    const zeroCount = () => ({ count: vi.fn().mockResolvedValue(0) });
    const dbMock = {
      user: {
        findUnique: vi.fn().mockResolvedValue({
          id: TARGET_ID,
          name: "Legacy User",
          email: "legacy-primary@example.test",
          username: "legacyuser",
          role: "STUDENT",
          tutorId: null,
          studentId: null,
          personId: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
          emails: [],
        }),
        count: vi.fn().mockResolvedValue(0),
      },
      person: { findUnique: vi.fn().mockResolvedValue(null) },
      tutorProfileOwnership: { findMany: vi.fn().mockResolvedValue([]) },
      studentProfileOwnership: { findMany: vi.fn().mockResolvedValue([]) },
      notification: zeroCount(),
      accountEmail: zeroCount(),
      passwordResetToken: zeroCount(),
      emailVerificationCode: zeroCount(),
      studentActionConfirmation: zeroCount(),
      sessionCalendarToken: zeroCount(),
      emailDelivery: zeroCount(),
      crewStatusRequest: zeroCount(),
      accountAppeal: zeroCount(),
      announcementAck: zeroCount(),
      academicProfile: zeroCount(),
      academicConfirmation: zeroCount(),
      schoolDeparture: zeroCount(),
      schoolDepartureEvent: zeroCount(),
      patrol: zeroCount(),
      patrolObservation: zeroCount(),
      patrolCreditWindow: zeroCount(),
      directMessage: zeroCount(),
      policyAcceptance: zeroCount(),
      auditLog: zeroCount(),
      approvalRequest: zeroCount(),
      studentRequestReview: zeroCount(),
      studentQuarterBlock: zeroCount(),
      studentSurvey: { count: surveyCount },
      sessionNotice: zeroCount(),
      sessionTuteeExcuse: zeroCount(),
      term: { findFirst: vi.fn().mockResolvedValue({ id: "term-active" }) },
    } as unknown as DomainDb;

    const preview = await previewDeleteAccount(dbMock, ACTOR_ID, TARGET_ID);
    expect(preview.blockers).toContain("intake");
    expect(surveyCount).toHaveBeenCalledTimes(1);
    const deleteSurveyWhere = (
      surveyCount.mock.calls[0]?.[0] as {
        where: {
          email: { in: string[] };
          intakeTermId: string;
          state: string;
          confirmedAt: null;
          OR: [{ verificationDueAt: null }, { verificationDueAt: { gt: Date } }];
        };
      }
    ).where;
    expect(deleteSurveyWhere.email).toEqual({
      in: ["legacy-primary@example.test"],
    });
    expect(deleteSurveyWhere.intakeTermId).toBe("term-active");
    expect(deleteSurveyWhere.state).toBe("OPEN");
    expect(deleteSurveyWhere.confirmedAt).toBeNull();
    expect(deleteSurveyWhere.OR[0]).toEqual({ verificationDueAt: null });
    expect(deleteSurveyWhere.OR[1].verificationDueAt.gt).toBeInstanceOf(Date);

    // Ended-term / no-active-term surveys must never block deletion (#1010).
    surveyCount.mockClear();
    (dbMock as unknown as { term: { findFirst: ReturnType<typeof vi.fn> } }).term.findFirst.mockResolvedValueOnce(null);
    const noActiveTermPreview = await previewDeleteAccount(dbMock, ACTOR_ID, TARGET_ID);
    expect(noActiveTermPreview.blockers).not.toContain("intake");
    expect(surveyCount).not.toHaveBeenCalled();
  });

  it("previewCombineAccounts includes primary duplicate.email in studentSurvey.count even when AccountEmail is empty", async () => {
    const surveyCount = vi.fn().mockResolvedValue(1);
    const survivor = {
      id: ACTOR_ID,
      name: "Survivor",
      email: "survivor@example.test",
      username: "survivor",
      role: "TUTOR",
      tutorId: null,
      studentId: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      suspendedAt: null,
      passwordHash: PASSWORD_HASH,
      emailVerifiedAt: new Date(),
      mustChangePassword: false,
      emails: [],
      tutor: null,
      student: null,
      schoolDeparture: null,
      combinedAccounts: [],
      retainedTutorProfiles: [],
    };
    const duplicate = {
      ...survivor,
      id: TARGET_ID,
      name: "Duplicate",
      email: "dup-primary@example.test",
      username: "dup",
      emails: [],
    };
    const dbBase: Record<string, unknown> = {
      user: {
        findUnique: vi
          .fn()
          .mockImplementation(({ where }: { where: { id: string } }) =>
            Promise.resolve(where.id === ACTOR_ID ? survivor : duplicate),
          ),
        count: vi.fn().mockResolvedValue(0),
      },
      studentSurvey: { count: surveyCount },
      approvalRequest: { findMany: vi.fn().mockResolvedValue([]) },
      studentProfileOwnership: {
        count: vi.fn().mockResolvedValue(0),
        findMany: vi.fn().mockResolvedValue([]),
      },
      tutorProfileOwnership: {
        count: vi.fn().mockResolvedValue(0),
        findMany: vi.fn().mockResolvedValue([]),
      },
      notification: { count: vi.fn().mockResolvedValue(0) },
      patrol: { count: vi.fn().mockResolvedValue(0) },
      directMessage: { count: vi.fn().mockResolvedValue(0) },
      policyAcceptance: { count: vi.fn().mockResolvedValue(0) },
      academicConfirmation: { count: vi.fn().mockResolvedValue(0) },
      emailDelivery: { count: vi.fn().mockResolvedValue(0) },
      studentQuarterBlock: { count: vi.fn().mockResolvedValue(0) },
      crewStatusRequest: { count: vi.fn().mockResolvedValue(0) },
      tutorStatusRequest: { count: vi.fn().mockResolvedValue(0) },
      tuteeRemovalRequest: { count: vi.fn().mockResolvedValue(0) },
      studentRequestReview: { count: vi.fn().mockResolvedValue(0) },
      accountAppeal: { count: vi.fn().mockResolvedValue(0) },
      term: { findFirst: vi.fn().mockResolvedValue({ id: "term-active" }) },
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

    const preview = await previewCombine(dbMock, {
      survivorId: ACTOR_ID,
      duplicateId: TARGET_ID,
    });
    expect(surveyCount).toHaveBeenCalledTimes(1);
    const combineSurveyWhere = (
      surveyCount.mock.calls[0]?.[0] as {
        where: {
          email: { in: string[] };
          intakeTermId: string;
          state: string;
          confirmedAt: null;
          OR: [{ verificationDueAt: null }, { verificationDueAt: { gt: Date } }];
        };
      }
    ).where;
    expect(combineSurveyWhere.email).toEqual({
      in: ["dup-primary@example.test"],
    });
    expect(combineSurveyWhere.intakeTermId).toBe("term-active");
    expect(combineSurveyWhere.state).toBe("OPEN");
    expect(combineSurveyWhere.confirmedAt).toBeNull();
    expect(combineSurveyWhere.OR[0]).toEqual({ verificationDueAt: null });
    expect(combineSurveyWhere.OR[1].verificationDueAt.gt).toBeInstanceOf(Date);
    expect(
      preview.conflicts.some((c) => c.includes("unconfirmed student intake")),
    ).toBe(true);

    // No active term: ended-term surveys must never block combine (#1010).
    surveyCount.mockClear();
    (dbBase.term as { findFirst: ReturnType<typeof vi.fn> }).findFirst.mockResolvedValueOnce(null);
    const noActiveTermPreview = await previewCombine(dbMock, {
      survivorId: ACTOR_ID,
      duplicateId: TARGET_ID,
    });
    expect(
      noActiveTermPreview.conflicts.some((c) =>
        c.includes("unconfirmed student intake"),
      ),
    ).toBe(false);
    expect(surveyCount).not.toHaveBeenCalled();
  });

  it("admin.deleteCrewMember rejects a clean non-CREW account with BAD_REQUEST (crewOnly guard)", async () => {
    const passwordHash = hashPasswordForTest("secret-pass-123");
    const dbBase: Record<string, unknown> = {
      user: {
        findUnique: vi
          .fn()
          .mockImplementation(({ where }: { where: { id?: string } }) =>
            Promise.resolve(
              where.id === TARGET_ID
                ? {
                    id: TARGET_ID,
                    role: "STUDENT",
                    name: "Clean Student",
                    username: "cleanstudent",
                    email: "clean@example.test",
                    tutorId: null,
                    studentId: null,
                    crewStatus: null,
                    mergedIntoId: null,
                    recoveryVoidedAt: null,
                    suspendedAt: null,
                    emails: [],
                    schoolDeparture: null,
                  }
                : { ...activeActor(), passwordHash },
            ),
          ),
        delete: vi.fn(),
        count: vi.fn().mockResolvedValue(0),
      },
      $queryRaw: vi.fn().mockImplementation(recordQueryRaw),
      $executeRaw: vi.fn().mockResolvedValue(0),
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
    }) as unknown as typeof database;

    const caller = createCaller({
      db: dbMock,
      headers: new Headers(),
      session: makeSession(),
    });
    await expect(
      caller.admin.deleteCrewMember({
        userId: TARGET_ID,
        confirmPassword: "secret-pass-123",
        fingerprint: "0".repeat(64),
        reason: "Non-crew deletion attempt",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect((dbBase.user as { delete: ReturnType<typeof vi.fn> }).delete).not.toHaveBeenCalled();
  });
});

describe("Round-2 #1130: admin.accountProfile and admin.accounts filter recoveryVoidedAt: null", () => {
  it("passes recoveryVoidedAt: null in both accountProfile and accounts queries", async () => {
    const findUnique = vi
      .fn()
      .mockImplementation(({ where }: { where: { id?: string } }) =>
        Promise.resolve(where.id === ACTOR_ID ? activeActor() : null),
      );
    const findMany = vi.fn().mockResolvedValue([]);
    const dbMock = {
      user: { findUnique, findMany },
      term: {
        findFirst: vi.fn().mockResolvedValue(null),
        findMany: vi.fn().mockResolvedValue([]),
      },
      tutor: { findMany: vi.fn().mockResolvedValue([]) },
      registrationCode: { findMany: vi.fn().mockResolvedValue([]) },
      studentProfileOwnership: { findMany: vi.fn().mockResolvedValue([]) },
      tutee: { findMany: vi.fn().mockResolvedValue([]) },
      person: { findMany: vi.fn().mockResolvedValue([]) },
      schoolDeparture: { findMany: vi.fn().mockResolvedValue([]) },
      retiredHistoryOwnership: { findMany: vi.fn().mockResolvedValue([]) },
    };
    const caller = createCaller({
      db: dbMock as unknown as typeof database,
      headers: new Headers(),
      session: makeSession(),
    });

    await expect(
      caller.admin.accountProfile({ userId: TARGET_ID }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    const profileCall = findUnique.mock.calls.find(
      (call) =>
        (call[0] as { where?: { id?: string } } | undefined)?.where?.id ===
        TARGET_ID,
    )?.[0] as { where?: Record<string, unknown> } | undefined;
    expect(profileCall?.where).toMatchObject({
      id: TARGET_ID,
      mergedIntoId: null,
      recoveryVoidedAt: null,
    });

    await caller.admin.accounts();
    const accountsCall = findMany.mock.calls[0]?.[0] as
      | { where?: Record<string, unknown> }
      | undefined;
    expect(accountsCall?.where).toMatchObject({
      mergedIntoId: null,
      recoveryVoidedAt: null,
    });
  });
});

describe("Round-2 #1132: admin.updateTutor and admin.updateTutee canonical lock order", () => {
  it("admin.updateTutor acquires account-profile:* before any User row lock (including self-edit)", async () => {
    const dbMock = {
      user: {
        findUnique: vi.fn().mockImplementation(
          ({ where }: { where: { id?: string; tutorId?: string } }) => {
            if (where.tutorId === CUID_A) {
              return Promise.resolve({
                id: ACTOR_ID,
                email: "admin@example.test",
              });
            }
            return Promise.resolve(activeActor());
          },
        ),
      },
      tutor: {
        findUnique: vi.fn().mockResolvedValue({
          id: CUID_A,
          status: "ACTIVE",
          englishName: "Self Tutor",
        }),
        findUniqueOrThrow: vi
          .fn()
          .mockResolvedValueOnce({
            gradeLevel: null,
            academicallyGraduated: false,
          })
          .mockRejectedValue(new Error("STOP_AFTER_LOCKS")),
      },
      $queryRaw: vi.fn().mockImplementation(recordQueryRaw),
      $executeRaw: vi.fn().mockResolvedValue(0),
    };
    const caller = createCaller({
      db: dbMock as unknown as typeof database,
      headers: new Headers(),
      session: makeSession(),
    });

    await expect(
      caller.admin.updateTutor({
        id: CUID_A,
        expectedUpdatedAt: new Date(),
        status: "ACTIVE",
      }),
    ).rejects.toThrow("STOP_AFTER_LOCKS");

    const profileIdx = lockEvents.indexOf(
      `lockEntity:account-profile:${ACTOR_ID}`,
    );
    const firstRowIdx = lockEvents.findIndex((e) => e.startsWith("userRow:"));
    const catIdx = lockEvents.indexOf("lockCatalogue");
    const roomIdx = lockEvents.indexOf("lockPlannedRoomSchedule");
    const planningIdx = lockEvents.indexOf("lockEntity:session-planning");
    const tutorIdx = lockEvents.indexOf(`lockEntity:tutor:${CUID_A}`);
    expect(profileIdx).toBeGreaterThanOrEqual(0);
    expect(firstRowIdx).toBeGreaterThan(profileIdx);
    // Self-edit acquires FOR UPDATE directly (no FOR SHARE -> FOR UPDATE upgrade)
    expect(lockEvents[firstRowIdx]).toBe(`userRow:FOR UPDATE:${ACTOR_ID}`);
    // Canonical tier order: User -> course-catalogue -> planned-room-schedule -> session-planning -> tutor:<id>
    expect(catIdx).toBeGreaterThan(firstRowIdx);
    expect(roomIdx).toBeGreaterThan(catIdx);
    expect(planningIdx).toBeGreaterThan(roomIdx);
    expect(tutorIdx).toBeGreaterThan(planningIdx);
  });

  it("admin.updateTutee acquires account-profile:* before any User row lock before catalogue, room schedule, and session-planning", async () => {
    const dbBase: Record<string, unknown> = {
      user: {
        findUnique: vi.fn().mockImplementation(
          ({ where }: { where: { id?: string; studentId?: string } }) => {
            if (where.studentId === CUID_A) {
              return Promise.resolve({
                id: TARGET_ID,
                email: "tutee@example.test",
              });
            }
            return Promise.resolve(activeActor());
          },
        ),
        findMany: vi.fn().mockResolvedValue([]),
      },
      studentSurvey: {
        findUnique: vi.fn().mockResolvedValue(null),
      },
      tutee: {
        findUnique: vi.fn().mockResolvedValue({
          id: CUID_A,
          status: "ACTIVE",
          englishName: "Student One",
        }),
        findUniqueOrThrow: vi.fn().mockRejectedValue(new Error("STOP_AFTER_LOCKS")),
      },
      schoolDeparture: { findUnique: vi.fn().mockResolvedValue(null) },
      studentProfileOwnership: {
        findFirst: vi.fn().mockResolvedValue(null),
        findUnique: vi.fn().mockResolvedValue(null),
      },
      participantConsolidation: { findMany: vi.fn().mockResolvedValue([]) },
      programSettings: { findUnique: vi.fn().mockResolvedValue(null) },
      term: { findFirst: vi.fn().mockResolvedValue(null) },
      pairing: { findFirst: vi.fn().mockResolvedValue(null), findMany: vi.fn().mockResolvedValue([]) },
      pairingExecutionSuccessor: { findMany: vi.fn().mockResolvedValue([]) },
      $queryRaw: vi.fn().mockImplementation(recordQueryRaw),
      $executeRaw: vi.fn().mockResolvedValue(0),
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
    });
    const caller = createCaller({
      db: dbMock as unknown as typeof database,
      headers: new Headers(),
      session: makeSession(),
    });

    await expect(
      caller.admin.updateTutee({
        id: CUID_A,
        expectedUpdatedAt: new Date(),
        englishName: "Student One",
        status: "INACTIVE",
      }),
    ).rejects.toThrow("STOP_AFTER_LOCKS");

    const targetProfileIdx = lockEvents.indexOf(
      `lockEntity:account-profile:${TARGET_ID}`,
    );
    const firstRowIdx = lockEvents.findIndex((e) => e.startsWith("userRow:"));
    const catIdx = lockEvents.indexOf("lockCatalogue");
    const roomIdx = lockEvents.indexOf("lockPlannedRoomSchedule");
    const planningIdx = lockEvents.indexOf("lockEntity:session-planning");
    expect(targetProfileIdx).toBeGreaterThanOrEqual(0);
    expect(
      lockEvents.indexOf(`lockEntity:account-profile:${ACTOR_ID}`),
    ).toBe(-1);
    expect(firstRowIdx).toBeGreaterThan(targetProfileIdx);
    expect(catIdx).toBeGreaterThan(firstRowIdx);
    expect(roomIdx).toBeGreaterThan(catIdx);
    expect(planningIdx).toBeGreaterThan(roomIdx);
  });
});

describe("Round-2 #1134: admin.deleteApplication retention guards", () => {
  function appDb(
    rowOverrides: Record<string, unknown>,
    importedRecord: unknown = null,
  ) {
    const deleteFn = vi.fn().mockResolvedValue({ id: CUID_A, name: "Applicant" });
    return {
      deleteFn,
      db: {
        user: {
          findUnique: vi.fn().mockResolvedValue(activeActor()),
        },
        importedRecordProvenance: {
          findFirst: vi.fn().mockResolvedValue(importedRecord ?? null),
        },
        tutorApplication: {
          findUnique: vi.fn().mockResolvedValue({
            id: CUID_A,
            name: "Applicant",
            email: "app@example.test",
            type: "INITIAL",
            status: "PENDING",
            isInvalid: false,
            promotedTutorId: null,
            interviewCompletedAt: null,
            ...rowOverrides,
          }),
          findUniqueOrThrow: vi.fn().mockResolvedValue({
            id: CUID_A,
            name: "Applicant",
            email: "app@example.test",
            type: "INITIAL",
            status: "PENDING",
            isInvalid: false,
            promotedTutorId: null,
            interviewCompletedAt: null,
            ...rowOverrides,
          }),
          delete: deleteFn,
        },
        registrationCode: {
          count: vi.fn().mockResolvedValue(0),
          updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        },
        auditLog: { create: vi.fn().mockResolvedValue({ id: "audit-1" }) },
        $queryRaw: vi.fn().mockResolvedValue([]),
      },
    };
  }

  it("rejects deleting directly-promoted applications, qualification applications, completed interviews, and imported archive applications", async () => {
    for (const [label, overrides, imported, expectedCode] of [
      ["promoted", { status: "ACCEPTED", promotedTutorId: "tutor-1" }, null, "PRECONDITION_FAILED"],
      ["qualification-subject", { type: "ADDITIONAL_SUBJECT", status: "PENDING" }, null, "FORBIDDEN"],
      ["qualification-level", { type: "HIGHER_LEVEL", status: "ACCEPTED" }, null, "FORBIDDEN"],
      ["completed-interview", { status: "REJECTED", interviewCompletedAt: new Date() }, null, "PRECONDITION_FAILED"],
      [
        "imported-archive",
        { status: "REJECTED" },
        { entity: "TutorApplication" },
        "CONFLICT",
      ],
    ] as const) {
      const { db, deleteFn } = appDb(overrides, imported);
      const caller = createCaller({
        db: db as unknown as typeof database,
        headers: new Headers(),
        session: makeSession(),
      });
      await expect(
        caller.admin.deleteApplication({ id: CUID_A }),
        `expected ${label} deletion to fail with ${expectedCode}`,
      ).rejects.toMatchObject({ code: expectedCode });
      expect(deleteFn).not.toHaveBeenCalled();
    }
  });

  it("permits deleting an unpromoted, non-interview-completed, mutable INITIAL application and expires unused codes", async () => {
    const { db, deleteFn } = appDb({
      type: "INITIAL",
      status: "PENDING",
      promotedTutorId: null,
      interviewCompletedAt: null,
    });
    const caller = createCaller({
      db: db as unknown as typeof database,
      headers: new Headers(),
      session: makeSession(),
    });
    await expect(
      caller.admin.deleteApplication({ id: CUID_A }),
    ).resolves.toMatchObject({ id: CUID_A });
    expect(db.registrationCode.updateMany).toHaveBeenCalled();
    expect(deleteFn).toHaveBeenCalledWith({ where: { id: CUID_A } });
  });

  it("rejects TOCTOU qualification change, legacy promoted registrationCode (tutorId != null), and legacy decidedByTutorId with PRECONDITION_FAILED", async () => {
    // 1. TOCTOU: middleware findUnique sees INITIAL, post-lock findUniqueOrThrow sees ADDITIONAL_SUBJECT
    const toctou = appDb({ type: "INITIAL", status: "PENDING" });
    toctou.db.tutorApplication.findUniqueOrThrow = vi.fn().mockResolvedValue({
      id: CUID_A,
      name: "Applicant",
      email: "app@example.test",
      type: "ADDITIONAL_SUBJECT",
      status: "PENDING",
      isInvalid: false,
      promotedTutorId: null,
      interviewCompletedAt: null,
      decidedByTutorId: null,
    });
    const toctouCaller = createCaller({
      db: toctou.db as unknown as typeof database,
      headers: new Headers(),
      session: makeSession(),
    });
    await expect(
      toctouCaller.admin.deleteApplication({ id: CUID_A }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(toctou.deleteFn).not.toHaveBeenCalled();

    // 2. Legacy promoted application whose RegistrationCode carries tutorId != null
    const legacyPromoted = appDb({
      type: "INITIAL",
      status: "ACCEPTED",
      promotedTutorId: null,
      interviewCompletedAt: null,
      decidedByTutorId: null,
    });
    legacyPromoted.db.registrationCode.count = vi.fn().mockResolvedValue(1);
    const legacyCaller = createCaller({
      db: legacyPromoted.db as unknown as typeof database,
      headers: new Headers(),
      session: makeSession(),
    });
    await expect(
      legacyCaller.admin.deleteApplication({ id: CUID_A }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(legacyPromoted.deleteFn).not.toHaveBeenCalled();

    // 3. Legacy interviewed application with decidedByTutorId != null
    const legacyDecided = appDb({
      type: "INITIAL",
      status: "REJECTED",
      promotedTutorId: null,
      interviewCompletedAt: null,
      decidedByTutorId: "tutor-chair-1",
    });
    const decidedCaller = createCaller({
      db: legacyDecided.db as unknown as typeof database,
      headers: new Headers(),
      session: makeSession(),
    });
    await expect(
      decidedCaller.admin.deleteApplication({ id: CUID_A }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(legacyDecided.deleteFn).not.toHaveBeenCalled();
  });
});
