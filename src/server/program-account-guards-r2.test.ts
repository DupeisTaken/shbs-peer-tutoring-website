import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
import type { db as database } from "./db";
import type { DomainDb, TransactionDb } from "./transactions";
import type * as TransactionsMod from "./transactions";
import type * as UsernameMod from "./auth/username";

const lockEvents: string[] = [];
const mockDbRef = vi.hoisted((): { current: Record<string, unknown> } => ({
  current: {},
}));

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/db", () => ({
  db: new Proxy(
    {},
    {
      get(_target, prop) {
        return mockDbRef.current[prop as string];
      },
    },
  ),
}));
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
vi.mock("./program/calendar", () => ({
  saveProgramCalendar: vi.fn().mockResolvedValue({ ok: true }),
  removeProgramCalendar: vi.fn().mockResolvedValue({ ok: true }),
}));

import { createCaller } from "./api/root";
import { saveNotificationLocks } from "./program/notification-locks";
import { notificationCategories } from "~/lib/notification-categories";

const ACTOR_ID = "c000000000000000000003001";
const USER_ID = "c000000000000000000003002";

function makeSession(role: Session["role"] = "ADMIN", id = ACTOR_ID): Session {
  return {
    user: { id, name: "Synthetic Actor", email: "actor@example.test" },
    role,
    tutorId: null,
    historyAccessRevision: 1,
    expires: "2099-01-01T00:00:00.000Z",
  };
}

function recordSql(kind: "query" | "execute") {
  return (strings: TemplateStringsArray | { sql?: string }) => {
    const sql = Array.isArray(strings)
      ? strings.join("?")
      : String((strings as { sql?: string })?.sql ?? "");
    if (sql.includes("LOCK TABLE")) lockEvents.push("LOCK_TABLE:EXCLUSIVE");
    else if (sql.includes("FOR SHARE")) lockEvents.push("USER_FOR_SHARE");
    else if (sql.includes("FOR UPDATE")) lockEvents.push("USER_FOR_UPDATE");
    return Promise.resolve(kind === "query" ? [] : 0);
  };
}

function staleActorDb(
  actorOverride: Record<string, unknown>,
  simulateToctouAfterMiddleware = true,
) {
  const upsert = vi.fn();
  let lockBarrierPassed = !simulateToctouAfterMiddleware;
  const liveAdmin = {
    id: ACTOR_ID,
    name: "Live Admin",
    username: "liveadmin",
    email: "actor@example.test",
    role: "ADMIN",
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
    refreshAuthorityRevision: 0,
  };
  const staleAdmin = { ...liveAdmin, ...actorOverride };
  const findUnique = vi.fn().mockImplementation(() =>
    Promise.resolve(lockBarrierPassed ? staleAdmin : liveAdmin),
  );
  const recordWithBarrier = (kind: "query" | "execute") => {
    const inner = recordSql(kind);
    return (strings: TemplateStringsArray | { sql?: string }) => {
      const sql = Array.isArray(strings)
        ? strings.join("?")
        : String((strings as { sql?: string })?.sql ?? "");
      if (sql.includes("LOCK TABLE") || sql.includes("FOR SHARE")) {
        lockBarrierPassed = true;
      }
      return inner(strings);
    };
  };
  return {
    upsert,
    db: {
      user: { findUnique },
      programSettings: {
        findUnique: vi.fn().mockResolvedValue(null),
        upsert,
      },
      $executeRaw: vi.fn().mockImplementation(recordWithBarrier("execute")),
      $queryRaw: vi.fn().mockImplementation(recordWithBarrier("query")),
    },
  };
}

beforeEach(() => {
  lockEvents.length = 0;
  const store = (
    globalThis as { rateLimitStore?: { clear(): void } }
  ).rateLimitStore;
  store?.clear();
});

describe("Round-2 #1097: program.* post-lock live-actor authority checks", () => {
  const staleActors = [
    ["demoted", { role: "TUTOR" }],
    ["suspended", { suspendedAt: new Date() }],
    ["merged", { mergedIntoId: "survivor" }],
    ["recoveryVoided", { recoveryVoidedAt: new Date() }],
  ] as const;

  it.each(staleActors)(
    "program.setNameFields passes ctx.session.user and rejects %s actors after EXCLUSIVE table lock",
    async (_label, override) => {
      lockEvents.length = 0;
      const { db, upsert } = staleActorDb(override);
      const caller = createCaller({
        db: db as unknown as typeof database,
        headers: new Headers(),
        session: makeSession("ADMIN"),
      });
      await expect(
        caller.program.setNameFields({
          accountType: "TUTOR",
          states: {
            firstName: "required",
            lastName: "required",
            preferredName: "optional",
            alternativeNames: "optional",
          },
          expectedVersion: 0,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(upsert).not.toHaveBeenCalled();
      expect(lockEvents.indexOf("lockUsernameNamespace")).toBeGreaterThanOrEqual(0);
      expect(lockEvents.indexOf("LOCK_TABLE:EXCLUSIVE")).toBeGreaterThan(
        lockEvents.indexOf("lockUsernameNamespace"),
      );
    },
  );

  it("saveNotificationLocks rejects recoveryVoidedAt actors after acquiring username-namespace and email-notifications-setting", async () => {
    const categories = notificationCategories.map((category) => ({
      category,
      badgeLocked: false,
      emailLocked: false,
    }));
    const { db, upsert } = staleActorDb({ recoveryVoidedAt: new Date() }, false);
    await expect(
      saveNotificationLocks(
        db as unknown as DomainDb,
        { categories, expectedCategories: categories },
        { id: ACTOR_ID, name: "Voided Admin" },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(upsert).not.toHaveBeenCalled();
    expect(lockEvents).toEqual([
      "lockUsernameNamespace",
      "lockEntity:email-notifications-setting",
      "USER_FOR_SHARE",
    ]);
  });

  it("all 7 direct program.* mutations reject demoted/suspended/merged/recovery-voided actors post-lock in canonical lock order", async () => {
    const policy = {
      requireLatinNames: true,
      requireLatinLegalNames: false,
      usePreferredNames: true,
      showAlternateNames: true,
      offeredGrades: [9, 10, 11, 12],
    };
    const cases: Array<{
      name: string;
      expectedLockPrefix: string[];
      invoke: (caller: ReturnType<typeof createCaller>) => Promise<unknown>;
    }> = [
      {
        name: "setCalendarDay",
        expectedLockPrefix: [
          "lockEntity:program:period",
          "lockUsernameNamespace",
          "USER_FOR_SHARE",
        ],
        invoke: (c) =>
          c.program.setCalendarDay({
            date: "2026-10-15",
            endDate: "2026-10-15",
            reason: "Holiday",
            schedulingEffect: "PAUSE_REGULAR",
            expectedVersion: 0,
          }),
      },
      {
        name: "removeCalendarDay",
        expectedLockPrefix: [
          "lockEntity:program:period",
          "lockUsernameNamespace",
          "USER_FOR_SHARE",
        ],
        invoke: (c) =>
          c.program.removeCalendarDay({
            date: "2026-10-15",
            expectedVersion: 1,
          }),
      },
      {
        name: "setCaptcha",
        expectedLockPrefix: [
          "lockUsernameNamespace",
          "lockEntity:program:captcha",
          "USER_FOR_SHARE",
        ],
        invoke: (c) =>
          c.program.setCaptcha({ enabled: false, expectedVersion: 0 }),
      },
      {
        name: "setProfilePolicy",
        expectedLockPrefix: [
          "lockUsernameNamespace",
          "lockEntity:program:profile-policy",
          "LOCK_TABLE:EXCLUSIVE",
          "USER_FOR_SHARE",
        ],
        invoke: (c) =>
          c.program.setProfilePolicy({ ...policy, expectedPolicy: policy }),
      },
      {
        name: "setSignupField",
        expectedLockPrefix: [
          "lockUsernameNamespace",
          "lockEntity:signup-fields",
          "USER_FOR_SHARE",
        ],
        invoke: (c) =>
          c.program.setSignupField({
            form: "tutee",
            field: "phone",
            state: "optional",
            expectedState: "optional",
          }),
      },
      {
        name: "setEmailNotifications",
        expectedLockPrefix: [
          "lockUsernameNamespace",
          "lockEntity:email-notifications-setting",
          "USER_FOR_SHARE",
        ],
        invoke: (c) =>
          c.program.setEmailNotifications({
            enabled: false,
            expectedEnabled: false,
          }),
      },
      {
        name: "setSecondaryEmailBinding",
        expectedLockPrefix: [
          "lockUsernameNamespace",
          "lockEntity:secondary-email-binding-setting",
          "USER_FOR_SHARE",
        ],
        invoke: (c) =>
          c.program.setSecondaryEmailBinding({
            enabled: true,
            expectedEnabled: true,
          }),
      },
      {
        name: "resendStuckEmails",
        expectedLockPrefix: [
          "lockUsernameNamespace",
          "lockEntity:email-notifications-setting",
          "USER_FOR_SHARE",
        ],
        invoke: (c) => c.program.resendStuckEmails(),
      },
      {
        name: "acknowledgeUncertainEmails",
        expectedLockPrefix: [
          "lockUsernameNamespace",
          "lockEntity:email-notifications-setting",
          "USER_FOR_SHARE",
        ],
        invoke: (c) =>
          c.program.acknowledgeUncertainEmails({ ids: ["delivery-1"] }),
      },
    ];

    for (const testCase of cases) {
      for (const [, override] of staleActors) {
        lockEvents.length = 0;
        const { db, upsert } = staleActorDb(override);
        const caller = createCaller({
          db: db as unknown as typeof database,
          headers: new Headers(),
          session: makeSession("ADMIN"),
        });
        await expect(
          testCase.invoke(caller),
          `expected ${testCase.name} to reject stale actor`,
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
        expect(upsert).not.toHaveBeenCalled();
        expect(lockEvents.slice(0, testCase.expectedLockPrefix.length)).toEqual(
          testCase.expectedLockPrefix,
        );
      }
    }
  });
});

describe("Round-2 #1138: account.requestMemberships throttling, single PENDING cap, and departed-account guard", () => {
  const baseMembership = {
    rank: "NONE" as const,
    viewer: false,
    tutor: false,
    tutee: false,
    translator: true,
    crew: false,
  };

  function membershipDb(opts?: {
    departed?: boolean;
    existingExact?: { id: string; state: string } | null;
    existingAnyPending?: { id: string } | null;
  }) {
    const createApproval = vi.fn().mockResolvedValue({
      id: "apr-created",
      state: "PENDING",
    });
    const dbObj: Record<string, unknown> = {
      user: {
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: USER_ID,
          name: "Student",
          username: "student",
          role: "STUDENT",
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
        }),
        findUnique: vi.fn().mockResolvedValue({
          id: USER_ID,
          role: "VIEWER",
          name: "Student",
          username: "student",
          email: "student@example.test",
          profileVersion: 0,
          historyAccessRevision: 1,
          schoolDeparture: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
          suspendedAt: null,
          tuteeMember: false,
          canTranslate: false,
          crewStatus: null,
          tutorId: null,
          studentId: null,
          tutorAccessRevoked: false,
        }),
        findMany: vi.fn().mockResolvedValue([]),
      },
      schoolDeparture: {
        findUnique: vi
          .fn()
          .mockResolvedValue(opts?.departed ? { reason: "GRADUATED" } : null),
      },
      approvalRequest: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce(opts?.existingExact ?? null)
          .mockResolvedValueOnce(opts?.existingAnyPending ?? null),
        create: createApproval,
      },
      term: { findFirst: vi.fn().mockResolvedValue(null) },
      auditLog: { create: vi.fn().mockResolvedValue({ id: "audit-1" }) },
      notification: { createMany: vi.fn().mockResolvedValue({ count: 0 }) },
      $queryRaw: vi.fn().mockImplementation(recordSql("query")),
    };
    const dbProxy = new Proxy(dbObj, {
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
    mockDbRef.current = dbProxy;
    return { createApproval, db: dbProxy };
  }

  it("rejects departed accounts from submitting participation membership requests", async () => {
    const { db, createApproval } = membershipDb({ departed: true });
    const caller = createCaller({
      db: db as unknown as typeof database,
      headers: new Headers(),
      session: makeSession("STUDENT", USER_ID),
    });
    await expect(
      caller.account.requestMemberships(baseMembership),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(createApproval).not.toHaveBeenCalled();
  });

  it("rejects a second distinct active PENDING self-service membership proposal with CONFLICT", async () => {
    const { db, createApproval } = membershipDb({
      existingExact: null,
      existingAnyPending: { id: "apr-existing-other" },
    });
    const caller = createCaller({
      db: db as unknown as typeof database,
      headers: new Headers(),
      session: makeSession("VIEWER", USER_ID),
    });
    await expect(
      caller.account.requestMemberships({ ...baseMembership, crew: true }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(createApproval).not.toHaveBeenCalled();
  });

  it("rate limits rapid repeated account.requestMemberships calls per user with TOO_MANY_REQUESTS", async () => {
    const caller = createCaller({
      db: membershipDb({
        existingExact: { id: "apr-1", state: "PENDING" },
      }).db as unknown as typeof database,
      headers: new Headers(),
      session: makeSession("VIEWER", USER_ID),
    });
    // First 5 requests consume the per-user window
    for (let i = 0; i < 5; i++) {
      const c = createCaller({
        db: membershipDb({
          existingExact: { id: "apr-1", state: "PENDING" },
        }).db as unknown as typeof database,
        headers: new Headers(),
        session: makeSession("VIEWER", USER_ID),
      });
      await expect(c.account.requestMemberships(baseMembership)).resolves.toEqual({
        id: "apr-1",
        state: "PENDING",
      });
    }
    // 6th call within the window fails fast with TOO_MANY_REQUESTS
    await expect(
      caller.account.requestMemberships(baseMembership),
    ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  });

  it("queueProposal enforces admin.setMemberships and admin.setCrewStatus parity guards (retired/voided/suspended, VIEWER, departed ARCHIVED tutor, departed OPTED_OUT crew)", async () => {
    const { queueProposal } = await import("./approvals");
    const TARGET_USER = "c000000000000000000003099";
    const makeQueueDb = (
      targetUser: Record<string, unknown>,
      departed = false,
    ) => {
      const createApproval = vi.fn().mockResolvedValue({
        id: "apr-ok",
        state: "PENDING",
      });
      const dbObj: Record<string, unknown> = {
        user: {
          findUniqueOrThrow: vi.fn().mockResolvedValue({
            id: ACTOR_ID,
            name: "Coordinator",
            username: "coord",
            role: "COORDINATOR",
            suspendedAt: null,
            mergedIntoId: null,
            recoveryVoidedAt: null,
          }),
          findUnique: vi
            .fn()
            .mockImplementation(({ where }: { where: { id?: string } }) =>
              Promise.resolve(
                where.id === TARGET_USER
                  ? targetUser
                  : {
                      id: ACTOR_ID,
                      role: "COORDINATOR",
                      name: "Coordinator",
                      username: "coord",
                    },
              ),
            ),
          findMany: vi.fn().mockResolvedValue([]),
        },
        schoolDeparture: {
          findUnique: vi
            .fn()
            .mockResolvedValue(departed ? { reason: "GRADUATED" } : null),
        },
        approvalRequest: {
          findFirst: vi.fn().mockResolvedValue(null),
          create: createApproval,
        },
        term: { findFirst: vi.fn().mockResolvedValue(null) },
        auditLog: { create: vi.fn().mockResolvedValue({ id: "audit-1" }) },
        notification: { createMany: vi.fn().mockResolvedValue({ count: 0 }) },
        $queryRaw: vi.fn().mockImplementation(recordSql("query")),
      };
      const proxy = new Proxy(dbObj, {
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
      mockDbRef.current = proxy;
      return { createApproval };
    };

    const coordSession = makeSession("COORDINATOR", ACTOR_ID);

    // 1. admin.setMemberships rejects suspended/merged/voided with CONFLICT
    for (const patch of [
      { suspendedAt: new Date() },
      { mergedIntoId: "survivor" },
      { recoveryVoidedAt: new Date() },
    ]) {
      makeQueueDb({
        id: TARGET_USER,
        role: "STUDENT",
        profileVersion: 0,
        mergedIntoId: null,
        recoveryVoidedAt: null,
        suspendedAt: null,
        tuteeMember: false,
        canTranslate: false,
        crewStatus: null,
        tutorId: null,
        tutorAccessRevoked: false,
        tutor: null,
        ...patch,
      });
      await expect(
        queueProposal(coordSession, "admin.setMemberships", {
          userId: TARGET_USER,
          membership: {
            rank: "NONE",
            viewer: false,
            tutor: false,
            tutee: true,
            translator: false,
            crew: false,
          },
          reason: "Parity check",
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    }

    // 2. admin.setMemberships rejects departed account enabling tutor when tutor.status === "ARCHIVED"
    makeQueueDb(
      {
        id: TARGET_USER,
        role: "STUDENT",
        profileVersion: 0,
        mergedIntoId: null,
        recoveryVoidedAt: null,
        suspendedAt: null,
        tuteeMember: false,
        canTranslate: false,
        crewStatus: null,
        tutorId: "tutor-archived",
        tutorAccessRevoked: false,
        tutor: { status: "ARCHIVED" },
      },
      true,
    );
    await expect(
      queueProposal(coordSession, "admin.setMemberships", {
        userId: TARGET_USER,
        membership: {
          rank: "NONE",
          viewer: false,
          tutor: true,
          tutee: false,
          translator: false,
          crew: false,
        },
        reason: "Re-enable archived tutor on departed user",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // 3. admin.setMemberships does NOT falsely reject departed account with OPTED_OUT crew keeping crew: true
    const { createApproval } = makeQueueDb(
      {
        id: TARGET_USER,
        role: "STUDENT",
        profileVersion: 0,
        mergedIntoId: null,
        recoveryVoidedAt: null,
        suspendedAt: null,
        tuteeMember: true,
        canTranslate: false,
        crewStatus: "OPTED_OUT",
        tutorId: null,
        tutorAccessRevoked: false,
        tutor: null,
      },
      true,
    );
    await expect(
      queueProposal(coordSession, "admin.setMemberships", {
        userId: TARGET_USER,
        membership: {
          rank: "NONE",
          viewer: false,
          tutor: false,
          tutee: false,
          translator: false,
          crew: true,
        },
        reason: "Drop tutee while keeping opted-out crew status",
      }),
    ).resolves.toMatchObject({ id: "apr-ok" });
    expect(createApproval).toHaveBeenCalledTimes(1);

    // 4. admin.setCrewStatus rejects suspended (CONFLICT) and VIEWER (BAD_REQUEST)
    makeQueueDb({
      id: TARGET_USER,
      role: "STUDENT",
      crewStatus: "ACTIVE",
      profileVersion: 0,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      suspendedAt: new Date(),
    });
    await expect(
      queueProposal(coordSession, "admin.setCrewStatus", {
        userId: TARGET_USER,
        status: "INACTIVE",
        reason: "Suspended target",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    makeQueueDb({
      id: TARGET_USER,
      role: "VIEWER",
      crewStatus: null,
      profileVersion: 0,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      suspendedAt: null,
    });
    await expect(
      queueProposal(coordSession, "admin.setCrewStatus", {
        userId: TARGET_USER,
        status: "ACTIVE",
        reason: "Viewer target",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});
