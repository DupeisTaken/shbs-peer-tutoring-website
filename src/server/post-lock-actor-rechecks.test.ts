import type { Session } from "next-auth";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as BulkRoomAllocationModule from "~/server/bulk-room-allocation";
import type * as RoomAllocationModule from "~/server/room-allocation";

const state = vi.hoisted(() => ({
  locks: [] as string[],
  onLock: null as null | ((lock: string) => void),
  users: new Map<string, Record<string, unknown>>(),
  writes: {
    userUpdate: vi.fn(),
    tutorCreate: vi.fn(),
    tutorUpdate: vi.fn(),
    tuteeCreate: vi.fn(),
    tuteeUpdate: vi.fn(),
    personCreate: vi.fn(),
    pairingUpdate: vi.fn(),
    messageOverrideUpsert: vi.fn(),
    messageOverrideDeleteMany: vi.fn(),
    homeContentUpsert: vi.fn(),
    homeContentDeleteMany: vi.fn(),
    newsTranslationUpsert: vi.fn(),
    landingSectionTranslationUpsert: vi.fn(),
    customPageUpdate: vi.fn(),
    translationDraftCreate: vi.fn(),
    translationIntentReceiptCreate: vi.fn(),
    auditLogCreate: vi.fn(),
    notificationCreateMany: vi.fn(),
    academicProfileUpsert: vi.fn(),
    academicConfirmationCreate: vi.fn(),
  },
  verifyPassword: vi.fn(),
  verifyStepUpCode: vi.fn(),
  changeVerifiedPassword: vi.fn(),
  getFeatures: vi.fn(),
  isEmailDeliveryAvailable: vi.fn(),
  allocateAndPersistRoomUnit: vi.fn(),
  autoAssignUnassignedRooms: vi.fn(),
}));

function recordLock(lock: string) {
  state.locks.push(lock);
  state.onLock?.(lock);
}

function makeDb() {
  const findUser = async ({ where }: { where: { id?: string } }) => {
    const id = where.id;
    const row = id ? state.users.get(id) : undefined;
    return row ? { ...row } : null;
  };
  const findUserOrThrow = async (args: { where: { id?: string } }) => {
    const row = await findUser(args);
    if (!row) throw new Error(`Missing synthetic user ${args.where.id}`);
    return row;
  };

  const tx = {
    $executeRaw: vi.fn(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("?");
        if (sql.includes("pg_advisory_xact_lock")) {
          recordLock(`advisory:${String(values[0])}`);
        }
        return 1;
      },
    ),
    $queryRaw: vi.fn(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("?");
        if (sql.includes('FROM "User"') && sql.includes("FOR UPDATE")) {
          recordLock(`user-row:FOR UPDATE:${String(values[0])}`);
          return [{ id: values[0] }];
        }
        if (sql.includes('FROM "User"') && sql.includes("FOR SHARE")) {
          recordLock(`user-row:FOR SHARE:${String(values[0])}`);
          return [{ id: values[0] }];
        }
        return [];
      },
    ),
    user: {
      findUnique: vi.fn(findUser),
      findUniqueOrThrow: vi.fn(findUserOrThrow),
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      update: state.writes.userUpdate,
    },
    person: {
      create: state.writes.personCreate,
      findUnique: vi.fn(async () => null),
      update: vi.fn(async () => ({})),
    },
    personSource: {
      findUnique: vi.fn(async () => null),
      upsert: vi.fn(async () => ({})),
    },
    tutor: {
      create: state.writes.tutorCreate,
      update: state.writes.tutorUpdate,
      findFirst: vi.fn(async () => null),
      findUnique: vi.fn(async () => null),
    },
    tutee: {
      create: state.writes.tuteeCreate,
      update: state.writes.tuteeUpdate,
      findUnique: vi.fn(async () => null),
    },
    pairing: {
      findFirst: vi.fn(async () => ({
        id: "clpairing0000000000000001",
        termId: "clterm0000000000000000001",
        tutorId: "cltutor000000000000000001",
        roomMode: "AUTO",
        roomId: null,
        roomVersion: 0,
        roomNeedsAssignment: true,
        scheduleConfirmed: true,
        dayOfWeek: 1,
        startMin: 600,
        endMin: 660,
        groupId: null,
        group: null,
        tutees: [],
      })),
      update: state.writes.pairingUpdate,
    },
    pairingExecutionSuccessor: {
      findMany: vi.fn(async () => []),
    },
    programSettings: {
      findUnique: vi.fn(async () => null),
    },
    term: {
      findFirst: vi.fn(async () => ({ schoolYear: "26-27" })),
    },
    schoolDeparture: {
      findUnique: vi.fn(async () => null),
    },
    academicProfile: {
      upsert: state.writes.academicProfileUpsert,
    },
    academicConfirmation: {
      create: state.writes.academicConfirmationCreate,
    },
    language: {
      findUnique: vi.fn(async () => null),
    },
    messageOverride: {
      findUnique: vi.fn(async () => null),
      upsert: state.writes.messageOverrideUpsert,
      deleteMany: state.writes.messageOverrideDeleteMany,
    },
    homeContent: {
      findUnique: vi.fn(async () => null),
      upsert: state.writes.homeContentUpsert,
      deleteMany: state.writes.homeContentDeleteMany,
    },
    newsPost: {
      findUnique: vi.fn(async () => ({ id: "post-1" })),
    },
    newsTranslation: {
      findUnique: vi.fn(async () => null),
      upsert: state.writes.newsTranslationUpsert,
    },
    landingSection: {
      findUnique: vi.fn(async () => ({ id: "section-1" })),
    },
    landingSectionTranslation: {
      findUnique: vi.fn(async () => null),
      upsert: state.writes.landingSectionTranslationUpsert,
    },
    customPage: {
      findUnique: vi.fn(async () => ({
        id: "page-1",
        slug: "page-1",
        title: { en: "Original" },
      })),
      update: state.writes.customPageUpdate,
    },
    translationDraft: {
      create: state.writes.translationDraftCreate,
    },
    translationIntentReceipt: {
      findUnique: vi.fn(async () => null),
      create: state.writes.translationIntentReceiptCreate,
    },
    auditLog: {
      create: state.writes.auditLogCreate,
    },
    notification: {
      createMany: state.writes.notificationCreateMany,
    },
  };

  return {
    ...tx,
    $transaction: vi.fn(async (work: (client: typeof tx) => unknown) =>
      work(tx),
    ),
  };
}

const mockDb: { current: unknown } = vi.hoisted(() => ({ current: null }));

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/db", () => ({
  get db() {
    return mockDb.current;
  },
}));
vi.mock("~/server/auth/password", () => ({
  verifyPassword: state.verifyPassword,
  verifyPasswordAsync: state.verifyPassword,
}));
vi.mock("~/server/auth/step-up", () => ({
  issueStepUpCode: vi.fn(),
  verifyStepUpCode: state.verifyStepUpCode,
}));
vi.mock("~/server/auth/session-version", () => ({
  changeVerifiedPassword: state.changeVerifiedPassword,
}));
vi.mock("~/server/program/features", () => ({
  getFeatures: state.getFeatures,
  assertFeatureEnabled: vi.fn(),
}));
vi.mock("~/server/email/sender", () => ({
  emailSender: { send: vi.fn() },
  isEmailConfigured: () => true,
  isEmailDeliveryAvailable: state.isEmailDeliveryAvailable,
}));
vi.mock("~/server/room-allocation", async (importOriginal) => {
  const actual = await importOriginal<typeof RoomAllocationModule>();
  return {
    ...actual,
    allocateAndPersistRoomUnit: state.allocateAndPersistRoomUnit,
  };
});
vi.mock("~/server/bulk-room-allocation", async (importOriginal) => {
  const actual = await importOriginal<typeof BulkRoomAllocationModule>();
  return {
    ...actual,
    autoAssignUnassignedRooms: state.autoAssignUnassignedRooms,
  };
});
vi.mock("~/server/i18n/overrides", () => ({
  invalidateMessageOverridesCache: vi.fn(),
}));

import { updateAccountProfile } from "~/server/account-profile";
import { accountRouter } from "~/server/api/routers/account";
import { adminRouter } from "~/server/api/routers/admin";
import { homeRouter } from "~/server/api/routers/home";
import { localizationRouter } from "~/server/api/routers/localization";
import { createTRPCRouter } from "~/server/api/trpc";
import { translationPublicationScope } from "~/server/db-scope";
import type { DomainDb } from "~/server/transactions";

const router = createTRPCRouter({
  account: accountRouter,
  admin: adminRouter,
  home: homeRouter,
  localization: localizationRouter,
});

function seedUser(
  id: string,
  overrides: Partial<{
    role: Session["role"];
    name: string;
    username: string | null;
    canTranslate: boolean;
    suspendedAt: Date | null;
    mergedIntoId: string | null;
    recoveryVoidedAt: Date | null;
    sessionVersion: number;
    historyAccessRevision: number;
    profileVersion: number;
    passwordHash: string | null;
    emailVerifiedAt: Date | null;
    mustChangePassword: boolean;
    firstName: string | null;
    lastName: string | null;
    preferredName: string | null;
    alternativeNames: string | null;
    legacyName: string | null;
    tutorId: string | null;
    studentId: string | null;
  }> = {},
) {
  state.users.set(id, {
    id,
    role: "STUDENT",
    name: "Synthetic User",
    email: `${id}@example.test`,
    username: "syntheticuser",
    canTranslate: false,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    sessionVersion: 0,
    historyAccessRevision: 0,
    profileVersion: 0,
    passwordHash: "stored-hash",
    emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
    mustChangePassword: false,
    firstName: "Synthetic",
    lastName: "User",
    preferredName: null,
    alternativeNames: null,
    legacyName: null,
    tutorId: null,
    studentId: null,
    tutorAccessRevoked: false,
    schoolDeparture: null,
    crewStatus: "NONE",
    tuteeMember: false,
    ...overrides,
  });
}

function callerFor(id: string) {
  const user = state.users.get(id)!;
  return router.createCaller({
    db: mockDb.current as never,
    headers: new Headers(),
    session: {
      user: {
        id,
        name: String(user.name),
        email: String(user.email),
      },
      role: user.role as Session["role"],
      tutorId: (user.tutorId as string | null) ?? null,
      sessionVersion: user.sessionVersion as number,
      historyAccessRevision: user.historyAccessRevision as number,
      expires: "2099-01-01T00:00:00Z",
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  state.locks = [];
  state.onLock = null;
  state.users.clear();
  mockDb.current = makeDb();

  state.verifyPassword.mockReturnValue(true);
  state.verifyStepUpCode.mockResolvedValue({ ok: true });
  state.changeVerifiedPassword.mockResolvedValue(undefined);
  state.getFeatures.mockResolvedValue({ EMAIL_2FA: true });
  state.isEmailDeliveryAvailable.mockReturnValue(true);
  state.allocateAndPersistRoomUnit.mockResolvedValue({ ok: true });
  state.autoAssignUnassignedRooms.mockImplementation(async (tx: DomainDb) => {
    const raw = tx as unknown as {
      $executeRaw: (s: TemplateStringsArray, ...v: unknown[]) => Promise<number>;
    };
    await raw.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"program:period"}, 0))`;
    await raw.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"planned-room-schedule"}, 0))`;
    return { assigned: 1, unassigned: 0, total: 1 };
  });
  state.writes.userUpdate.mockImplementation(
    async ({
      where,
      data,
    }: {
      where: { id: string };
      data: Record<string, unknown>;
    }) => {
      const current = state.users.get(where.id)!;
      const updated = {
        ...current,
        ...data,
        profileVersion: (current.profileVersion as number) + 1,
      };
      state.users.set(where.id, updated);
      return updated;
    },
  );
  state.writes.personCreate.mockResolvedValue({
    id: "clperson00000000000000001",
    primaryUserId: null,
  });
  state.writes.tutorCreate.mockResolvedValue({
    id: "cltutor000000000000000002",
    englishName: "Ada Lovelace",
  });
  state.writes.tuteeCreate.mockResolvedValue({
    id: "cltutee000000000000000002",
    englishName: "Grace Hopper",
  });
  state.writes.translationDraftCreate.mockResolvedValue({ id: "draft-1" });
});

describe("post-lock self-service profile & password suspension rechecks", () => {
  it("rejects account.updateName with FORBIDDEN when the user is suspended while waiting on identity locks", async () => {
    const userId = "cluser0000000000000000001";
    seedUser(userId, { role: "TUTOR", name: "Original Name" });

    state.onLock = (lock) => {
      if (lock === "advisory:identity:username-namespace") {
        state.users.get(userId)!.suspendedAt = new Date("2026-06-01T00:00:00Z");
      }
    };

    await expect(
      callerFor(userId).account.updateName({
        name: "Renamed After Suspension",
        firstName: "Renamed",
        lastName: "User",
        expectedProfileVersion: 0,
      }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Your account is suspended.",
    });

    expect(state.locks).toEqual([
      "advisory:identity:username-namespace",
      "advisory:identity:username-namespace",
      `advisory:account-profile:${userId}`,
      `user-row:FOR UPDATE:${userId}`,
    ]);
    expect(state.writes.userUpdate).not.toHaveBeenCalled();
    expect(state.writes.tutorUpdate).not.toHaveBeenCalled();
    expect(state.writes.tuteeUpdate).not.toHaveBeenCalled();
  });

  it("still permits management updateAccountProfile on a suspended user", async () => {
    const userId = "cluser0000000000000000002";
    seedUser(userId, {
      role: "TUTOR",
      name: "Suspended User",
      suspendedAt: new Date("2026-06-01T00:00:00Z"),
    });

    const updated = await updateAccountProfile(
      mockDb.current as DomainDb,
      userId,
      { firstName: "Staff", lastName: "Correction" },
      { management: true },
    );
    expect(updated.name).toBe("Staff Correction");
    expect(
      state.writes.userUpdate.mock.calls.some((call: unknown[]) => {
        const record = call[0] as
          | { where?: { id?: string }; data?: { name?: string } }
          | undefined;
        return (
          record?.where?.id === userId &&
          record?.data?.name === "Staff Correction"
        );
      }),
    ).toBe(true);
  });

  it.each([
    {
      label: "suspended",
      mutate: (row: Record<string, unknown>) => {
        row.suspendedAt = new Date("2026-06-01T00:00:00Z");
      },
      code: "FORBIDDEN",
    },
    {
      label: "retired",
      mutate: (row: Record<string, unknown>) => {
        row.mergedIntoId = "clsurviving00000000000001";
      },
      code: "UNAUTHORIZED",
    },
    {
      label: "recovery-voided",
      mutate: (row: Record<string, unknown>) => {
        row.recoveryVoidedAt = new Date("2026-06-01T00:00:00Z");
      },
      code: "UNAUTHORIZED",
    },
  ])(
    "rejects account.changePassword before step-up verification when account is $label while waiting on locks",
    async ({ mutate, code }) => {
      const userId = `clpwuser0000000000000${code === "FORBIDDEN" ? "001" : "002"}`;
      seedUser(userId, { role: "TUTOR" });

      state.onLock = (lock) => {
        if (lock === "advisory:program:period") {
          mutate(state.users.get(userId)!);
        }
      };

      await expect(
        callerFor(userId).account.changePassword({
          currentPassword: "CurrentPassword123!",
          newPassword: "NewPassword123!",
          code: "1234",
        }),
      ).rejects.toMatchObject({ code });

      expect(state.locks).toEqual([
        "advisory:program:period",
        "advisory:identity:username-namespace",
        `advisory:account-profile:${userId}`,
        `user-row:FOR UPDATE:${userId}`,
      ]);
      expect(state.verifyStepUpCode).not.toHaveBeenCalled();
      expect(state.changeVerifiedPassword).not.toHaveBeenCalled();
    },
  );
});

describe("post-lock keyless translation setter revocation rechecks", () => {
  const keylessSetters = [
    {
      name: "localization.setString",
      call: (c: ReturnType<typeof callerFor>) =>
        c.localization.setString({
          locale: "en",
          key: "common.save",
          value: "Updated Save",
        }),
    },
    {
      name: "home.setContent",
      call: (c: ReturnType<typeof callerFor>) =>
        c.home.setContent({
          locale: "en",
          key: "heroTitle",
          value: "Updated Title",
        }),
    },
    {
      name: "home.setNewsTranslation",
      call: (c: ReturnType<typeof callerFor>) =>
        c.home.setNewsTranslation({
          postId: "post-1",
          locale: "en",
          title: "Updated News",
          body: "Updated Body",
        }),
    },
    {
      name: "home.setSectionTranslation",
      call: (c: ReturnType<typeof callerFor>) =>
        c.home.setSectionTranslation({
          sectionId: "section-1",
          locale: "en",
          title: "Updated Section",
          body: "Updated Body",
        }),
    },
    {
      name: "home.setPageTitle",
      call: (c: ReturnType<typeof callerFor>) =>
        c.home.setPageTitle({
          id: "page-1",
          locale: "en",
          value: "Updated Page",
        }),
    },
  ] as const;

  it.each(keylessSetters)(
    "$name acquires canonical N -> D -> account-profile -> User locks and rejects revoked translator after lock wait",
    async (setter) => {
      const userId = "cltrans000000000000000001";
      seedUser(userId, { role: "ADMIN", canTranslate: true });

      state.onLock = (lock) => {
        if (lock === "advisory:translation:destinations") {
          state.users.get(userId)!.canTranslate = false;
        }
      };

      await expect(setter.call(callerFor(userId))).rejects.toMatchObject({
        code: "FORBIDDEN",
        message: "Translation access required.",
      });

      expect(state.locks).toEqual([
        "advisory:identity:username-namespace",
        "advisory:translation:destinations",
        `advisory:account-profile:${userId}`,
        `user-row:FOR UPDATE:${userId}`,
      ]);
      expect(state.writes.messageOverrideUpsert).not.toHaveBeenCalled();
      expect(state.writes.homeContentUpsert).not.toHaveBeenCalled();
      expect(state.writes.newsTranslationUpsert).not.toHaveBeenCalled();
      expect(
        state.writes.landingSectionTranslationUpsert,
      ).not.toHaveBeenCalled();
      expect(state.writes.customPageUpdate).not.toHaveBeenCalled();
      expect(state.writes.translationDraftCreate).not.toHaveBeenCalled();
      expect(state.writes.translationIntentReceiptCreate).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      scenario: "suspended",
      role: "ADMIN" as const,
      mutate: (row: Record<string, unknown>) => {
        row.suspendedAt = new Date("2026-06-01T00:00:00Z");
      },
      code: "FORBIDDEN",
    },
    {
      scenario: "demoted to VIEWER",
      role: "ADMIN" as const,
      mutate: (row: Record<string, unknown>) => {
        row.role = "VIEWER";
      },
      code: "FORBIDDEN",
    },
    {
      scenario: "demoted from ADMIN to STUDENT (mode PUBLISH -> DRAFT)",
      role: "ADMIN" as const,
      mutate: (row: Record<string, unknown>) => {
        row.role = "STUDENT";
      },
      code: "CONFLICT",
    },
    {
      scenario: "promoted from STUDENT to ADMIN (mode DRAFT -> PUBLISH)",
      role: "STUDENT" as const,
      mutate: (row: Record<string, unknown>) => {
        row.role = "ADMIN";
      },
      code: "CONFLICT",
    },
    {
      scenario: "sessionVersion rotated",
      role: "STUDENT" as const,
      mutate: (row: Record<string, unknown>) => {
        row.sessionVersion = 1;
      },
      code: "UNAUTHORIZED",
    },
    {
      scenario: "historyAccessRevision rotated",
      role: "STUDENT" as const,
      mutate: (row: Record<string, unknown>) => {
        row.historyAccessRevision = 1;
      },
      code: "UNAUTHORIZED",
    },
    {
      scenario: "retired",
      role: "STUDENT" as const,
      mutate: (row: Record<string, unknown>) => {
        row.mergedIntoId = "clsurviving00000000000001";
      },
      code: "UNAUTHORIZED",
    },
    {
      scenario: "recovery-voided",
      role: "STUDENT" as const,
      mutate: (row: Record<string, unknown>) => {
        row.recoveryVoidedAt = new Date("2026-06-01T00:00:00Z");
      },
      code: "UNAUTHORIZED",
    },
  ])(
    "rejects keyless localization.setString when actor is $scenario during lock wait",
    async ({ role, mutate, code }) => {
      const userId = "cltrans000000000000000002";
      seedUser(userId, { role, canTranslate: true });

      state.onLock = (lock) => {
        if (lock === "advisory:identity:username-namespace") {
          mutate(state.users.get(userId)!);
        }
      };

      await expect(
        callerFor(userId).localization.setString({
          locale: "en",
          key: "common.save",
          value: "Should Not Commit",
        }),
      ).rejects.toMatchObject({ code });

      expect(state.writes.messageOverrideUpsert).not.toHaveBeenCalled();
      expect(state.writes.translationDraftCreate).not.toHaveBeenCalled();
      expect(state.writes.translationIntentReceiptCreate).not.toHaveBeenCalled();
    },
  );

  it("preserves internal translationPublicationScope publication for an unassigned Admin reviewer", async () => {
    const reviewerId = "clreviewer000000000000001";
    seedUser(reviewerId, { role: "ADMIN", canTranslate: false });

    const result = await translationPublicationScope.run(
      { reviewerId, operation: "localization.setString" },
      () =>
        callerFor(reviewerId).localization.setString({
          locale: "en",
          key: "common.save",
          value: "Reviewed Publication",
        }),
    );

    expect(result).toEqual({ ok: true, cleared: false });
    expect(state.writes.messageOverrideUpsert).toHaveBeenCalledTimes(1);
    expect(state.writes.translationDraftCreate).not.toHaveBeenCalled();
    expect(state.locks).toEqual([
      "advisory:identity:username-namespace",
      "advisory:translation:destinations",
    ]);
  });
});

describe("post-lock activeManagementActor checks on direct adminProcedure mutations", () => {
  const roomMutations = [
    {
      name: "admin.setPairingRoom",
      call: (c: ReturnType<typeof callerFor>) =>
        c.admin.setPairingRoom({
          id: "clpairing0000000000000001",
          expectedRoomVersion: 0,
          roomMode: "NONE",
        }),
    },
    {
      name: "admin.retryRoomAllocation",
      call: (c: ReturnType<typeof callerFor>) =>
        c.admin.retryRoomAllocation({
          id: "clpairing0000000000000001",
          expectedRoomVersion: 0,
        }),
    },
    {
      name: "admin.autoAssignUnassignedRooms",
      call: (c: ReturnType<typeof callerFor>) =>
        c.admin.autoAssignUnassignedRooms({
          targets: [{ id: "clpairing0000000000000001", expectedRoomVersion: 0 }],
        }),
    },
  ] as const;

  const rosterCreateMutations = [
    {
      name: "admin.createTutor",
      call: (c: ReturnType<typeof callerFor>) =>
        c.admin.createTutor({
          firstName: "Ada",
          lastName: "Lovelace",
          status: "ACTIVE",
        }),
    },
    {
      name: "admin.createTutee",
      call: (c: ReturnType<typeof callerFor>) =>
        c.admin.createTutee({
          englishName: "Grace Hopper",
          status: "ACTIVE",
        }),
    },
  ] as const;

  it.each(roomMutations)(
    "$name acquires program:period -> username-namespace -> activeManagementActor -> planned-room-schedule in canonical order",
    async (mutation) => {
      const adminId = "cladmin000000000000000001";
      seedUser(adminId, { role: "ADMIN" });

      await mutation.call(callerFor(adminId));

      const periodIdx = state.locks.indexOf("advisory:program:period");
      const nsIdx = state.locks.indexOf("advisory:identity:username-namespace");
      const actorIdx = state.locks.indexOf(`user-row:FOR SHARE:${adminId}`);
      const roomIdx = state.locks.indexOf("advisory:planned-room-schedule");
      expect(periodIdx).toBeGreaterThanOrEqual(0);
      expect(nsIdx).toBeGreaterThan(periodIdx);
      expect(actorIdx).toBeGreaterThan(nsIdx);
      expect(roomIdx).toBeGreaterThan(actorIdx);
    },
  );

  it.each(rosterCreateMutations)(
    "$name acquires username-namespace before activeManagementActor in canonical order",
    async (mutation) => {
      const adminId = "cladmin000000000000000003";
      seedUser(adminId, { role: "ADMIN" });

      await mutation.call(callerFor(adminId));

      expect(state.locks.slice(0, 2)).toEqual([
        "advisory:identity:username-namespace",
        `user-row:FOR SHARE:${adminId}`,
      ]);
    },
  );

  it.each([
    ...roomMutations.map((m) => ({
      ...m,
      barrierLock: "advisory:program:period",
    })),
    ...rosterCreateMutations.map((m) => ({
      ...m,
      barrierLock: "advisory:identity:username-namespace",
    })),
  ])(
    "$name rejects with FORBIDDEN when the admin is suspended, demoted, retired, or voided while waiting on $barrierLock",
    async ({ call, barrierLock }) => {
      for (const transition of [
        (row: Record<string, unknown>) => {
          row.suspendedAt = new Date("2026-06-01T00:00:00Z");
        },
        (row: Record<string, unknown>) => {
          row.role = "COORDINATOR";
        },
        (row: Record<string, unknown>) => {
          row.mergedIntoId = "clsurviving00000000000001";
        },
        (row: Record<string, unknown>) => {
          row.recoveryVoidedAt = new Date("2026-06-01T00:00:00Z");
        },
      ]) {
        vi.clearAllMocks();
        state.locks = [];
        const adminId = "cladmin000000000000000002";
        seedUser(adminId, { role: "ADMIN" });
        state.onLock = (lock) => {
          if (lock === barrierLock) {
            transition(state.users.get(adminId)!);
          }
        };

        await expect(call(callerFor(adminId))).rejects.toMatchObject({
          code: "FORBIDDEN",
          message: "Administrator access required.",
        });

        expect(state.locks).toContain(`user-row:FOR SHARE:${adminId}`);
        expect(state.locks).not.toContain("advisory:planned-room-schedule");
        expect(state.allocateAndPersistRoomUnit).not.toHaveBeenCalled();
        expect(state.autoAssignUnassignedRooms).not.toHaveBeenCalled();
        expect(state.writes.personCreate).not.toHaveBeenCalled();
        expect(state.writes.tutorCreate).not.toHaveBeenCalled();
        expect(state.writes.tuteeCreate).not.toHaveBeenCalled();
      }
    },
  );
});

describe("Issue #1172 & #1174: canonical two-phase lock order, retired/voided setCrewStatus guards, and self-service academic suspension rechecks", () => {
  const adminAccountMutations = [
    {
      name: "admin.setCrewStatus",
      needsPeriodLock: false,
      call: (c: ReturnType<typeof callerFor>, userId: string) =>
        c.admin.setCrewStatus({ userId, status: "ACTIVE" }),
    },
    {
      name: "admin.updateAccountAcademics",
      needsPeriodLock: true,
      call: (c: ReturnType<typeof callerFor>, userId: string) =>
        c.admin.updateAccountAcademics({
          userId,
          status: "REPORTED",
          gradeLevel: 10,
          expectedSchoolYear: "26-27",
          expectedProfileVersion: 0,
        }),
    },
    {
      name: "admin.updateAccountProfile",
      needsPeriodLock: false,
      call: (c: ReturnType<typeof callerFor>, userId: string) =>
        c.admin.updateAccountProfile({
          userId,
          name: "Updated Name",
          firstName: "Updated",
          lastName: "Name",
          alternativeNames: null,
          expectedProfileVersion: 0,
        }),
    },
  ] as const;

  it.each(adminAccountMutations)(
    "$name on self (actorId === targetId) acquires canonical locks with zero FOR SHARE -> FOR UPDATE upgrade",
    async ({ name, needsPeriodLock, call }) => {
      const selfId = "clselfadmin00000000000001";
      seedUser(selfId, { role: "ADMIN", name: "Self Admin" });

      await call(callerFor(selfId), selfId);

      const expectedPrefix = [
        ...(needsPeriodLock ? ["advisory:program:period"] : []),
        "advisory:identity:username-namespace",
        `advisory:account-profile:${selfId}`,
        `user-row:FOR UPDATE:${selfId}`,
      ];
      expect(
        state.locks.slice(0, expectedPrefix.length),
        `${name} lock prefix`,
      ).toEqual(expectedPrefix);
      // Only an already-held reentrant username-namespace call (e.g. inside
      // syncAccountPerson) may follow; no program:period, account-profile, or User row locks.
      expect(
        state.locks
          .slice(expectedPrefix.length)
          .every((lock) => lock === "advisory:identity:username-namespace"),
      ).toBe(true);
      expect(
        state.locks.some((lock) => lock.startsWith("user-row:FOR SHARE:")),
      ).toBe(false);
    },
  );

  it.each(
    adminAccountMutations.flatMap((mutation) => [
      {
        ...mutation,
        orderLabel: "actorId < targetId",
        actorId: "claadmin00000000000000001",
        targetId: "clztarget0000000000000001",
      },
      {
        ...mutation,
        orderLabel: "actorId > targetId",
        actorId: "clzadmin00000000000000001",
        targetId: "clatarget0000000000000001",
      },
    ]),
  )(
    "$name cross-user ($orderLabel) acquires [program:period ->] username-namespace -> account-profile:target -> sorted User row locks",
    async ({ needsPeriodLock, call, actorId, targetId }) => {
      seedUser(actorId, { role: "ADMIN", name: "Acting Admin" });
      seedUser(targetId, { role: "STUDENT", name: "Target User" });

      await call(callerFor(actorId), targetId);

      const sortedRowLocks = [actorId, targetId]
        .sort()
        .map((id) =>
          id === targetId
            ? `user-row:FOR UPDATE:${id}`
            : `user-row:FOR SHARE:${id}`,
        );
      const expectedPrefix = [
        ...(needsPeriodLock ? ["advisory:program:period"] : []),
        "advisory:identity:username-namespace",
        `advisory:account-profile:${targetId}`,
        ...sortedRowLocks,
      ];
      expect(state.locks.slice(0, expectedPrefix.length)).toEqual(
        expectedPrefix,
      );
      expect(
        state.locks
          .slice(expectedPrefix.length)
          .every((lock) => lock === "advisory:identity:username-namespace"),
      ).toBe(true);
    },
  );

  it.each(adminAccountMutations)(
    "$name rejects with FORBIDDEN when actor is suspended, demoted, retired, or voided during lock wait",
    async ({ needsPeriodLock, call }) => {
      const barrierLock = needsPeriodLock
        ? "advisory:program:period"
        : "advisory:identity:username-namespace";
      for (const transition of [
        (row: Record<string, unknown>) => {
          row.suspendedAt = new Date("2026-06-01T00:00:00Z");
        },
        (row: Record<string, unknown>) => {
          row.role = "COORDINATOR";
        },
        (row: Record<string, unknown>) => {
          row.mergedIntoId = "clsurviving00000000000001";
        },
        (row: Record<string, unknown>) => {
          row.recoveryVoidedAt = new Date("2026-06-01T00:00:00Z");
        },
      ]) {
        vi.clearAllMocks();
        state.locks = [];
        const actorId = "cladminlock00000000000001";
        const targetId = "cltargetlock0000000000001";
        seedUser(actorId, { role: "ADMIN", name: "Acting Admin" });
        seedUser(targetId, { role: "STUDENT", name: "Target User" });
        state.onLock = (lock) => {
          if (lock === barrierLock) {
            transition(state.users.get(actorId)!);
          }
        };

        await expect(call(callerFor(actorId), targetId)).rejects.toMatchObject({
          code: "FORBIDDEN",
          message: "Administrator access required.",
        });

        expect(state.writes.userUpdate).not.toHaveBeenCalled();
        expect(state.writes.academicProfileUpsert).not.toHaveBeenCalled();
        expect(state.writes.academicConfirmationCreate).not.toHaveBeenCalled();
        // tRPC audit middleware may log kind: "ATTEMPT" on rejection, never kind: "ACTION".
        expect(
          state.writes.auditLogCreate.mock.calls.some(
            (entry: unknown[]) =>
              (entry[0] as { data?: { kind?: string } } | undefined)?.data
                ?.kind !== "ATTEMPT",
          ),
        ).toBe(false);
      }
    },
  );

  it.each([
    {
      label: "retired (mergedIntoId)",
      overrides: { mergedIntoId: "clsurvivor000000000000001" },
    },
    {
      label: "recovery-voided (recoveryVoidedAt)",
      overrides: { recoveryVoidedAt: new Date("2026-06-01T00:00:00Z") },
    },
  ] as const)(
    "admin.setCrewStatus rejects $label targets with CONFLICT after locking",
    async ({ overrides }) => {
      const actorId = "cladmincrew00000000000001";
      const targetId = "cltargetcrew0000000000001";
      seedUser(actorId, { role: "ADMIN", name: "Acting Admin" });
      seedUser(targetId, { role: "CREW", name: "Retired Crew", ...overrides });

      const expectedLocks = [
        "advisory:identity:username-namespace",
        `advisory:account-profile:${targetId}`,
        ...[actorId, targetId]
          .sort()
          .map((id) =>
            id === targetId
              ? `user-row:FOR UPDATE:${id}`
              : `user-row:FOR SHARE:${id}`,
          ),
      ];

      for (const status of ["ACTIVE", "INACTIVE", "OPTED_OUT"] as const) {
        state.locks = [];
        await expect(
          callerFor(actorId).admin.setCrewStatus({ userId: targetId, status }),
        ).rejects.toMatchObject({
          code: "CONFLICT",
          message: "Cannot modify a retired or recovery-voided account.",
        });
        expect(state.locks).toEqual(expectedLocks);
      }

      expect(state.writes.userUpdate).not.toHaveBeenCalled();
      expect(
        state.writes.auditLogCreate.mock.calls.some(
          (entry: unknown[]) =>
            (entry[0] as { data?: { kind?: string } } | undefined)?.data
              ?.kind !== "ATTEMPT",
        ),
      ).toBe(false);
    },
  );

  it("rejects self-service account.updateAcademics with FORBIDDEN when suspended while waiting on locks", async () => {
    const userId = "clacaduser000000000000001";
    seedUser(userId, { role: "STUDENT", name: "Academic Student" });

    state.onLock = (lock) => {
      if (lock === "advisory:identity:username-namespace") {
        state.users.get(userId)!.suspendedAt = new Date("2026-06-01T00:00:00Z");
      }
    };

    await expect(
      callerFor(userId).account.updateAcademics({
        status: "REPORTED",
        gradeLevel: 10,
        expectedSchoolYear: "26-27",
        expectedProfileVersion: 0,
      }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Your account is suspended.",
    });

    expect(state.locks).toEqual([
      "advisory:program:period",
      "advisory:identity:username-namespace",
      `advisory:account-profile:${userId}`,
      `user-row:FOR UPDATE:${userId}`,
    ]);
    expect(state.writes.academicProfileUpsert).not.toHaveBeenCalled();
    expect(state.writes.academicConfirmationCreate).not.toHaveBeenCalled();
    expect(state.writes.userUpdate).not.toHaveBeenCalled();
    expect(state.writes.tutorUpdate).not.toHaveBeenCalled();
    expect(state.writes.tuteeUpdate).not.toHaveBeenCalled();
  });

  it("still permits management admin.updateAccountAcademics on a suspended target account", async () => {
    const adminId = "clacadadmin00000000000001";
    const targetId = "clacadsusp000000000000001";
    seedUser(adminId, { role: "ADMIN", name: "Staff Admin" });
    seedUser(targetId, {
      role: "STUDENT",
      name: "Suspended Student",
      suspendedAt: new Date("2026-06-01T00:00:00Z"),
    });

    await expect(
      callerFor(adminId).admin.updateAccountAcademics({
        userId: targetId,
        status: "REPORTED",
        gradeLevel: 11,
        expectedSchoolYear: "26-27",
        expectedProfileVersion: 0,
      }),
    ).resolves.toEqual({ profileVersion: 1 });

    expect(state.writes.academicProfileUpsert).toHaveBeenCalledTimes(1);
    expect(state.writes.academicConfirmationCreate).toHaveBeenCalledTimes(1);
  });
});
