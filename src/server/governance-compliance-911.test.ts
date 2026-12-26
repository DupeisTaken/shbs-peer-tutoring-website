import type { Session } from "next-auth";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { db as database } from "~/server/db";
import type * as TransactionsModule from "~/server/transactions";
import type * as UsernameModule from "~/server/auth/username";
import type * as UsernameNamespaceModule from "~/server/auth/username-namespace";
import type { DomainDb } from "~/server/transactions";

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/db", () => ({ db: {} }));

const lockOrder: string[] = [];

vi.mock("~/server/transactions", async (importOriginal) => {
  const actual = await importOriginal<typeof TransactionsModule>();
  return {
    ...actual,
    inTransaction: async <T>(
      client: DomainDb,
      work: (tx: DomainDb) => Promise<T>,
    ) => work(client),
    lockEntity: vi.fn().mockImplementation(async (_tx: unknown, key: string) => {
      lockOrder.push(`entity:${key}`);
    }),
  };
});

vi.mock("~/server/auth/username", async (importOriginal) => {
  const actual = await importOriginal<typeof UsernameModule>();
  return {
    ...actual,
    lockUsernameNamespace: vi.fn().mockImplementation(async () => {
      lockOrder.push("username-namespace");
    }),
  };
});

vi.mock("~/server/auth/username-namespace", async (importOriginal) => {
  const actual = await importOriginal<typeof UsernameNamespaceModule>();
  return {
    ...actual,
    lockUsernameNamespace: vi.fn().mockImplementation(async () => {
      lockOrder.push("username-namespace");
    }),
  };
});

import { createCaller } from "~/server/api/root";
import { isIdentityApprovalOperation } from "~/server/api/routers/approval";
import { buildNavSections } from "~/app/_components/admin-nav";
import { deleteAccount } from "~/server/delete-account";
import { updateAccountUsername } from "~/server/account-username";
import { DEFAULT_FEATURES, type Features } from "~/server/program/features";

const allFeatures: Features = { ...DEFAULT_FEATURES };

function makeSession(role: Session["role"] = "ADMIN", id = "c000000000000000000000911"): Session {
  return {
    user: { id, name: "Actor", email: "actor@example.test" },
    role,
    tutorId: null,
    historyAccessRevision: 1,
    expires: "2099-01-01",
  };
}

function activeActor(role: Session["role"] = "ADMIN", id = "c000000000000000000000911") {
  return {
    id,
    role,
    name: "Actor",
    username: "actor",
    email: "actor@example.test",
    tutorId: null,
    studentId: null,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null as Date | null,
    historyAccessRevision: 1,
    schoolDeparture: null,
    crewStatus: null,
    canTranslate: false,
    tutorAccessRevoked: false,
    passwordHash: null,
  };
}

beforeEach(() => {
  lockOrder.length = 0;
  vi.clearAllMocks();
});

describe("Issue #911 governance & compliance guards", () => {
  it("marks admin.updateRoomAvailability as an identity approval operation", () => {
    expect(isIdentityApprovalOperation("admin.updateRoomAvailability")).toBe(true);
  });

  it("hides /admin/academic-corrections and /admin/program from Viewers while exposing them to elevated staff (#928)", () => {
    const t = (key: string) => key;
    const hrefsFor = (role: string) =>
      buildNavSections({ role, features: allFeatures, t }).flatMap((s) =>
        s.items.map((i) => i.href),
      );
    expect(hrefsFor("VIEWER")).not.toContain("/admin/academic-corrections");
    expect(hrefsFor("COORDINATOR")).toContain("/admin/academic-corrections");
    expect(hrefsFor("ADMIN")).toContain("/admin/academic-corrections");
    expect(hrefsFor("HEAD")).toContain("/admin/academic-corrections");
    // Confirmed product decision (#928): /admin/program is elevatedOnly (visible to Coordinators, hidden from Viewers).
    expect(hrefsFor("VIEWER")).not.toContain("/admin/program");
    expect(hrefsFor("COORDINATOR")).toContain("/admin/program");
    expect(hrefsFor("ADMIN")).toContain("/admin/program");
    expect(hrefsFor("HEAD")).toContain("/admin/program");
  });

  it("acquires username-namespace before program:profile-policy in program.setProfilePolicy", async () => {
    const actor = activeActor("ADMIN");
    const policy = {
      requireLatinNames: true,
      requireLatinLegalNames: false,
      usePreferredNames: true,
      showAlternateNames: true,
      offeredGrades: [9, 10, 11, 12],
    };
    const dbMock = {
      user: {
        findUnique: vi.fn().mockResolvedValue(actor),
        findMany: vi.fn().mockResolvedValue([]),
      },
      tutor: { findMany: vi.fn().mockResolvedValue([]) },
      tutee: { findMany: vi.fn().mockResolvedValue([]) },
      programSettings: {
        findUnique: vi.fn().mockResolvedValue({
          id: "program",
          ...policy,
          nameFieldPolicy: null,
          nameFieldsVersion: 1,
        }),
        upsert: vi.fn().mockResolvedValue({ id: "program", ...policy }),
      },
      auditLog: { create: vi.fn().mockResolvedValue({ id: "a1" }) },
      $executeRaw: vi.fn().mockImplementation(async () => {
        lockOrder.push("table-lock");
        return 0;
      }),
      $queryRaw: vi.fn().mockResolvedValue([]),
    };
    const caller = createCaller({
      db: dbMock as unknown as typeof database,
      headers: new Headers(),
      session: makeSession("ADMIN"),
    });
    await caller.program.setProfilePolicy({
      ...policy,
      expectedPolicy: policy,
    });
    const nsIdx = lockOrder.indexOf("username-namespace");
    const policyIdx = lockOrder.indexOf("entity:program:profile-policy");
    const tableIdx = lockOrder.indexOf("table-lock");
    expect(nsIdx).toBeGreaterThanOrEqual(0);
    expect(policyIdx).toBeGreaterThan(nsIdx);
    expect(tableIdx).toBeGreaterThan(policyIdx);
  });

  it("restricts admin.auditFilterOptions User enumeration for masked observers", async () => {
    const viewer = activeActor("VIEWER");
    const findManyUsers = vi
      .fn()
      .mockResolvedValue([{ id: "u-audit", name: "Audit Actor", username: "auditactor" }]);
    const dbMock = {
      user: {
        findUnique: vi.fn().mockResolvedValue(viewer),
        findMany: findManyUsers,
      },
      auditLog: {
        findMany: vi
          .fn()
          .mockResolvedValueOnce([{ userId: "u-audit", userName: "Audit Actor" }])
          .mockResolvedValueOnce([{ operation: "admin.updateRoom" }])
          .mockResolvedValueOnce([{ entity: "Room" }]),
      },
    };
    const caller = createCaller({
      db: dbMock as unknown as typeof database,
      headers: new Headers(),
      session: makeSession("VIEWER"),
    });
    const options = await caller.admin.auditFilterOptions();
    expect(findManyUsers).toHaveBeenCalledWith({
      where: { id: { in: ["u-audit"] } },
      select: { id: true, name: true, username: true },
      orderBy: { name: "asc" },
    });
    expect(options.users).toEqual([
      { id: "u-audit", label: "Audit Actor", username: "auditactor", former: false },
    ]);
  });

  it("locks program:period in admin.createAdjustment before reading active period", async () => {
    const actor = activeActor("ADMIN");
    const dbMock = {
      user: { findUnique: vi.fn().mockResolvedValue(actor) },
      $queryRaw: vi.fn().mockImplementation(async () => {
        lockOrder.push("user-row-share");
        return [{ id: actor.id }];
      }),
      programFeature: {
        findMany: vi.fn().mockImplementation(async () => {
          lockOrder.push("read-features");
          return [{ key: "SERVICE_HOURS", enabled: true }];
        }),
      },
      term: {
        findFirst: vi.fn().mockImplementation(async () => {
          lockOrder.push("read-active-period");
          return { schoolYear: "26-27", quarter: "Q2", active: true };
        }),
      },
      tutor: {
        findUnique: vi.fn().mockResolvedValue({
          id: "c000000000000000000000912",
        }),
      },
      serviceHourAdjustment: {
        create: vi.fn().mockResolvedValue({ id: "adj-1" }),
      },
      auditLog: { create: vi.fn().mockResolvedValue({ id: "a1" }) },
    };
    const caller = createCaller({
      db: dbMock as unknown as typeof database,
      headers: new Headers(),
      session: makeSession("ADMIN"),
    });
    await caller.admin.createAdjustment({
      tutorId: "c000000000000000000000912",
      month: "2026-11",
      type: "EXTRA",
      amount: 1,
      reason: "Test",
    });
    const periodLockIdx = lockOrder.indexOf("entity:program:period");
    const nsLockIdx = lockOrder.indexOf("username-namespace");
    const actorLockIdx = lockOrder.indexOf("user-row-share");
    const featuresIdx = lockOrder.indexOf("read-features");
    const readPeriodIdx = lockOrder.indexOf("read-active-period");
    expect(periodLockIdx).toBeGreaterThanOrEqual(0);
    expect(nsLockIdx).toBeGreaterThan(periodLockIdx);
    expect(actorLockIdx).toBeGreaterThan(nsLockIdx);
    expect(featuresIdx).toBeGreaterThan(actorLockIdx);
    expect(readPeriodIdx).toBeGreaterThan(featuresIdx);
  });

  it("enforces CREW feature and school participation in admin.setCrewStatus when activating", async () => {
    const actor = activeActor("ADMIN");
    const targetId = "c000000000000000000000913";
    const crewTarget = {
      id: targetId,
      role: "CREW",
      mergedIntoId: null,
      recoveryVoidedAt: null,
      suspendedAt: null,
    };
    const findUniqueUser = vi
      .fn()
      .mockImplementation(({ where }: { where: { id: string } }) =>
        Promise.resolve(where.id === targetId ? crewTarget : actor),
      );
    const dbDisabled = {
      user: {
        findUnique: findUniqueUser,
        update: vi.fn(),
      },
      programFeature: {
        findMany: vi.fn().mockResolvedValue([{ key: "CREW", enabled: false }]),
      },
      schoolDeparture: { findUnique: vi.fn().mockResolvedValue(null) },
      $queryRaw: vi.fn().mockResolvedValue([]),
      auditLog: { create: vi.fn().mockResolvedValue({ id: "a1" }) },
    };
    const callerDisabled = createCaller({
      db: dbDisabled as unknown as typeof database,
      headers: new Headers(),
      session: makeSession("ADMIN"),
    });
    await expect(
      callerDisabled.admin.setCrewStatus({ userId: targetId, status: "ACTIVE" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(dbDisabled.user.update).not.toHaveBeenCalled();

    const dbDeparted = {
      ...dbDisabled,
      programFeature: {
        findMany: vi.fn().mockResolvedValue([{ key: "CREW", enabled: true }]),
      },
      schoolDeparture: {
        findUnique: vi.fn().mockResolvedValue({ reason: "GRADUATED" }),
      },
    };
    const callerDeparted = createCaller({
      db: dbDeparted as unknown as typeof database,
      headers: new Headers(),
      session: makeSession("ADMIN"),
    });
    await expect(
      callerDeparted.admin.setCrewStatus({ userId: targetId, status: "ACTIVE" }),
    ).rejects.toThrow(/School departure/i);
    expect(dbDeparted.user.update).not.toHaveBeenCalled();
  });

  it("rejects recoveryVoidedAt actors in deleteAccount and updateAccountUsername", async () => {
    const voidedActor = { ...activeActor("ADMIN"), recoveryVoidedAt: new Date() };
    const dbMock = {
      user: {
        findUnique: vi.fn().mockResolvedValue(voidedActor),
      },
      $executeRaw: vi.fn().mockResolvedValue(0),
      $queryRaw: vi.fn().mockResolvedValue([]),
    } as unknown as DomainDb;

    await expect(
      deleteAccount(dbMock, voidedActor.id, {
        userId: "c000000000000000000000914",
        fingerprint: "a".repeat(64),
        confirmPassword: "Password123!",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await expect(
      updateAccountUsername(dbMock, voidedActor.id, {
        userId: "c000000000000000000000914",
        username: "newuser",
        expectedProfileVersion: 1,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("enforces delete-account invariants and lock ordering in admin.deleteCrewMember", async () => {
    const { hashPasswordForTest } = await import("~/test/password-fixture");
    const { previewDeleteAccount } = await import("./delete-account");
    const confirmPassword = "SyntheticCrewPassword123!";
    const actor = {
      ...activeActor("ADMIN"),
      passwordHash: hashPasswordForTest(confirmPassword),
    };
    const targetId = "c000000000000000000000915";
    const targetUser = {
      id: targetId,
      role: "CREW",
      name: "Crew Member",
      username: "crewmember",
      email: "crew@example.test",
      tutorId: null,
      studentId: null,
      personId: "person-1",
      mergedIntoId: null,
      recoveryVoidedAt: null,
      emails: [{ email: "crew@example.test" }],
    };
    const studentActionDeleteMany = vi.fn().mockResolvedValue({ count: 1 });
    const personUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    const emailDeliveryUpdateMany = vi.fn().mockResolvedValue({ count: 0 });
    const userDelete = vi.fn().mockResolvedValue({ id: targetId });
    const zeroCount = () => ({ count: vi.fn().mockResolvedValue(0) });
    const baseDb = (overrides?: {
      studentOwnership?: number;
      unconfirmedIntake?: number;
      personReceipts?: number;
      recoveryVoidedAt?: Date | null;
    }) => {
      const currentTarget = {
        ...targetUser,
        recoveryVoidedAt: overrides?.recoveryVoidedAt ?? null,
      };
      return {
        user: {
          findUnique: vi
            .fn()
            .mockImplementation(({ where }: { where: { id: string } }) =>
              Promise.resolve(where.id === targetId ? currentTarget : actor),
            ),
          count: vi.fn().mockResolvedValue(0),
          update: vi.fn(),
          delete: userDelete,
        },
        person: {
          findUnique: vi.fn().mockResolvedValue({
            resolutionState: "RESOLVED",
            _count: {
              users: 1,
              tutors: 0,
              tutees: 0,
              receipts: overrides?.personReceipts ?? 0,
            },
          }),
          updateMany: personUpdateMany,
        },
        tutorProfileOwnership: { findMany: vi.fn().mockResolvedValue([]) },
        studentProfileOwnership: {
          findMany: vi
            .fn()
            .mockResolvedValue(
              overrides?.studentOwnership
                ? [{ tuteeId: "tutee-1" }]
                : [],
            ),
        },
        notification: zeroCount(),
        accountEmail: zeroCount(),
        passwordResetToken: zeroCount(),
        emailVerificationCode: zeroCount(),
        studentActionConfirmation: {
          count: vi.fn().mockResolvedValue(0),
          deleteMany: studentActionDeleteMany,
        },
        sessionCalendarToken: zeroCount(),
        emailDelivery: {
          count: vi.fn().mockResolvedValue(0),
          updateMany: emailDeliveryUpdateMany,
        },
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
        auditLog: {
          count: vi.fn().mockResolvedValue(0),
          create: vi.fn().mockResolvedValue({ id: "a1" }),
        },
        approvalRequest: zeroCount(),
        studentRequestReview: zeroCount(),
        studentQuarterBlock: zeroCount(),
        studentSurvey: {
          count: vi.fn().mockResolvedValue(overrides?.unconfirmedIntake ?? 0),
        },
        term: {
          findFirst: vi.fn().mockResolvedValue({ id: "term-active" }),
        },
        sessionNotice: zeroCount(),
        sessionTuteeExcuse: zeroCount(),
        $executeRaw: vi.fn().mockImplementation(async () => {
          lockOrder.push("table-fence");
          return 0;
        }),
        $queryRaw: vi.fn().mockResolvedValue([]),
      };
    };

    const previewFor = async (dbInstance: ReturnType<typeof baseDb>) =>
      previewDeleteAccount(
        dbInstance as unknown as DomainDb,
        actor.id,
        targetId,
      );

    // Rejects wrong password
    const wrongPwDb = baseDb();
    const cleanPreview = await previewFor(wrongPwDb);
    await expect(
      createCaller({
        db: wrongPwDb as unknown as typeof database,
        headers: new Headers(),
        session: makeSession("ADMIN"),
      }).admin.deleteCrewMember({
        userId: targetId,
        confirmPassword: "WrongPassword123!",
        fingerprint: cleanPreview.fingerprint,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(userDelete).not.toHaveBeenCalled();

    // Rejects stale fingerprint
    await expect(
      createCaller({
        db: baseDb() as unknown as typeof database,
        headers: new Headers(),
        session: makeSession("ADMIN"),
      }).admin.deleteCrewMember({
        userId: targetId,
        confirmPassword,
        fingerprint: "f".repeat(64),
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(userDelete).not.toHaveBeenCalled();

    // Blocks recovery-voided tombstones
    const voidedDb = baseDb({ recoveryVoidedAt: new Date() });
    await expect(
      createCaller({
        db: voidedDb as unknown as typeof database,
        headers: new Headers(),
        session: makeSession("ADMIN"),
      }).admin.deleteCrewMember({
        userId: targetId,
        confirmPassword,
        fingerprint: (await previewFor(voidedDb)).fingerprint,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(userDelete).not.toHaveBeenCalled();

    // Blocks when retained student ownership exists
    const studentDb = baseDb({ studentOwnership: 1 });
    await expect(
      createCaller({
        db: studentDb as unknown as typeof database,
        headers: new Headers(),
        session: makeSession("ADMIN"),
      }).admin.deleteCrewMember({
        userId: targetId,
        confirmPassword,
        fingerprint: (await previewFor(studentDb)).fingerprint,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(userDelete).not.toHaveBeenCalled();

    // Blocks when unconfirmed intake exists
    const intakeDb = baseDb({ unconfirmedIntake: 1 });
    await expect(
      createCaller({
        db: intakeDb as unknown as typeof database,
        headers: new Headers(),
        session: makeSession("ADMIN"),
      }).admin.deleteCrewMember({
        userId: targetId,
        confirmPassword,
        fingerprint: (await previewFor(intakeDb)).fingerprint,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(userDelete).not.toHaveBeenCalled();

    // Blocks when Person has combined receipts
    const combinedDb = baseDb({ personReceipts: 1 });
    await expect(
      createCaller({
        db: combinedDb as unknown as typeof database,
        headers: new Headers(),
        session: makeSession("ADMIN"),
      }).admin.deleteCrewMember({
        userId: targetId,
        confirmPassword,
        fingerprint: (await previewFor(combinedDb)).fingerprint,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(userDelete).not.toHaveBeenCalled();

    // Clean delete clears person.primaryUserId, deletes studentActionConfirmation, and holds leadership + table fence
    lockOrder.length = 0;
    const okDb = baseDb();
    await createCaller({
      db: okDb as unknown as typeof database,
      headers: new Headers(),
      session: makeSession("ADMIN"),
    }).admin.deleteCrewMember({
      userId: targetId,
      confirmPassword,
      fingerprint: (await previewFor(okDb)).fingerprint,
    });
    expect(lockOrder).toContain("entity:program:period");
    expect(lockOrder).toContain("username-namespace");
    expect(lockOrder).toContain("entity:program:leadership");
    expect(lockOrder).toContain("table-fence");
    expect(studentActionDeleteMany).toHaveBeenCalledWith({
      where: { userId: targetId },
    });
    expect(personUpdateMany).toHaveBeenCalledWith({
      where: { primaryUserId: targetId },
      data: { primaryUserId: null },
    });
    expect(emailDeliveryUpdateMany).toHaveBeenCalledWith({
      where: {
        userId: targetId,
        status: "PENDING",
        attemptStartedAt: null,
      },
      data: {
        status: "SKIPPED",
        completedAt: expect.any(Date) as Date,
        leaseUntil: null,
      },
    });
    expect(userDelete).toHaveBeenCalledWith({ where: { id: targetId } });
  });
});
