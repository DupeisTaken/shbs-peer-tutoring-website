import { randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/db", () => ({ db: {} }));

import { createCallerFactory, createTRPCRouter } from "~/server/api/trpc";
import { crewRouter } from "./crew";

const createCrewCaller = createCallerFactory(
  createTRPCRouter({ crew: crewRouter }),
);

interface MockAccount {
  id: string;
  role: string;
  crewStatus: string | null;
  suspendedAt: Date | null;
  mergedIntoId: string | null;
  recoveryVoidedAt: Date | null;
  emailVerifiedAt: Date | null;
  mustChangePassword: boolean;
  historyAccessRevision: number;
  tutorId: string | null;
  tutorAccessRevoked: boolean;
  canTranslate: boolean;
  tuteeMember: boolean;
  studentId: string | null;
  name: string | null;
  username: string | null;
  schoolDeparture: {
    reason: string | null;
    observerRevoked: boolean;
    tutorDerived: boolean;
  } | null;
}

function makeAccount(overrides: Partial<MockAccount> = {}): MockAccount {
  return {
    id: "crew-1",
    role: "CREW",
    crewStatus: "ACTIVE",
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    emailVerifiedAt: new Date("2026-09-01T00:00:00Z"),
    mustChangePassword: false,
    historyAccessRevision: 0,
    tutorId: null,
    tutorAccessRevoked: false,
    canTranslate: false,
    tuteeMember: false,
    studentId: null,
    name: "Crew Member",
    username: "crew.member",
    schoolDeparture: null,
    ...overrides,
  };
}

function createHarness(options: {
  initialAccount?: MockAccount;
  initialCrewEnabled?: boolean;
  extraUsers?: MockAccount[];
  sessions?: Array<{ id: string }>;
  /** Runs right after `lockAttendanceSchedule` (simulating a concurrent writer committing while `submitPatrol` waits on locks). */
  mutateBeforeLocks?: (state: {
    users: Map<string, MockAccount>;
    crewEnabled: boolean;
  }) => void;
}) {
  const events: string[] = [];
  const state = {
    users: new Map<string, MockAccount>(),
    crewEnabled: options.initialCrewEnabled ?? true,
  };
  const initialAccount = options.initialAccount ?? makeAccount();
  state.users.set(initialAccount.id, { ...initialAccount });
  for (const extra of options.extraUsers ?? []) {
    state.users.set(extra.id, { ...extra });
  }
  let mutated = false;

  const patrolCreate = vi.fn(async () => {
    events.push("patrol.create");
    return { id: "patrol-1" };
  });
  const patrolCreditWindowCreateMany = vi.fn(async () => {
    events.push("patrolCreditWindow.createMany");
    return { count: 1 };
  });
  const sessionFindMany = vi.fn(
    async (arg?: { where?: { id?: { in?: string[] } } }) => {
      if (arg?.where?.id?.in) {
        events.push("session.findMany:postLock");
        return [];
      }
      events.push("session.findMany");
      return options.sessions ?? [];
    },
  );

  const makeClient = (inTx: boolean) => ({
    $executeRaw: vi.fn(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("?").replace(/\s+/g, " ").trim();
        if (sql.includes("pg_advisory_xact_lock_shared")) {
          events.push(`lock:shared:${String(values[0])}`);
          if (inTx && !mutated && options.mutateBeforeLocks) {
            mutated = true;
            options.mutateBeforeLocks(state);
          }
        } else if (sql.includes("pg_advisory_xact_lock")) {
          events.push(`lock:exclusive:${String(values[0])}`);
        } else if (sql.includes('"UsernameNamespaceGuard"')) {
          events.push("fence:UsernameNamespaceGuard");
        } else {
          events.push(`executeRaw:${sql}`);
        }
        return 1;
      },
    ),
    $queryRaw: vi.fn(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("?").replace(/\s+/g, " ").trim();
        if (sql.includes('FROM "User"') && sql.includes("FOR SHARE")) {
          const userId = String(values[0]);
          events.push(`rowLock:User:SHARE:${userId}`);
          return state.users.has(userId) ? [{ id: userId }] : [];
        }
        if (sql.includes('FROM "Room"') && sql.includes("FOR KEY SHARE")) {
          const ids = (values[0] as string[]) ?? [];
          events.push(`rowLock:Room:KEY_SHARE:${ids.join(",")}`);
          return ids.map((id) => ({ id }));
        }
        events.push(`queryRaw:${sql}`);
        return [];
      },
    ),
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        if (inTx) events.push(`tx.user.findUnique:${where.id}`);
        return state.users.get(where.id) ?? null;
      }),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = state.users.get(where.id);
        if (!row) throw new Error(`User ${where.id} not found`);
        return row;
      }),
      findMany: vi.fn(
        async ({
          where,
        }: {
          where?: { mergedIntoId?: { in?: string[] } };
        }) => {
          const targets = where?.mergedIntoId?.in;
          if (!targets) return [];
          return [...state.users.values()]
            .filter((u) => u.mergedIntoId && targets.includes(u.mergedIntoId))
            .sort((a, b) => a.id.localeCompare(b.id))
            .map((u) => ({ id: u.id }));
        },
      ),
    },
    programFeature: {
      findMany: vi.fn(async () => {
        if (inTx) events.push("tx.programFeature.findMany");
        return [{ key: "CREW", enabled: state.crewEnabled }];
      }),
    },
    programSettings: {
      findUnique: vi.fn(async () => ({ timeZone: "Asia/Shanghai" })),
    },
    term: {
      findFirst: vi.fn(async () => ({
        id: "term-1",
        schoolYear: "26-27",
        quarter: "Q1",
        name: "26-27 Q1",
        active: true,
      })),
    },
    patrol: {
      findUnique: vi.fn(async () => null),
      findFirst: vi.fn(async () => null),
      create: patrolCreate,
    },
    patrolCreditWindow: {
      findFirst: vi.fn(async () => null),
      createMany: patrolCreditWindowCreateMany,
    },
    session: {
      findMany: sessionFindMany,
      findUnique: vi.fn(async () => null),
    },
    sessionFlag: {
      findMany: vi.fn(async () => []),
    },
    sessionTutee: {
      findMany: vi.fn(async () => []),
    },
    importedRecordProvenance: {
      findMany: vi.fn(async () => []),
    },
    patrolObservation: {
      findMany: vi.fn(async () => []),
    },
    auditLog: {
      create: vi.fn(async () => ({ id: "audit-1" })),
      update: vi.fn(async () => ({ id: "audit-1" })),
    },
  });

  const txClient = makeClient(true);
  const rootClient = {
    ...makeClient(false),
    $transaction: vi.fn(
      async (fn: (tx: typeof txClient) => Promise<unknown>) => fn(txClient),
    ),
  };

  const session: Session = {
    user: {
      id: initialAccount.id,
      name: initialAccount.name,
      email: "crew@example.test",
    },
    role: initialAccount.role as Session["role"],
    tutorId: initialAccount.tutorId,
    historyAccessRevision: initialAccount.historyAccessRevision,
    expires: "2099-01-01",
  };

  const caller = createCrewCaller({
    db: rootClient as never,
    headers: new Headers(),
    session,
  });

  return {
    caller,
    events,
    state,
    txClient,
    patrolCreate,
    patrolCreditWindowCreateMany,
    sessionFindMany,
  };
}

describe("crew.submitPatrol canonical lock order and post-lock eligibility guards (#1285)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("acquires canonical locks in strict order before rechecking live actor/CREW eligibility and writing", async () => {
    const submissionKey = randomUUID();
    const {
      caller,
      events,
      patrolCreate,
      patrolCreditWindowCreateMany,
      sessionFindMany,
    } = createHarness({
      sessions: [{ id: "session-a" }, { id: "session-b" }],
    });

    const result = await caller.crew.submitPatrol({
      submissionKey,
      observations: [
        { roomId: "room-1", headcount: "TWO", observedAt: new Date() },
      ],
    });

    expect(result).toEqual({ ok: true, id: "patrol-1", hours: 0.5 });
    expect(patrolCreate).toHaveBeenCalledTimes(1);
    expect(patrolCreditWindowCreateMany).toHaveBeenCalledTimes(1);
    // 1 discovery query + 1 batched post-lock syncSessionFlags query.
    expect(sessionFindMany).toHaveBeenCalledTimes(2);

    // Verify exact canonical prefix and domain lock order.
    const orderedLocksAndChecks = [
      "lock:shared:attendance:catalogue-propagation",
      "lock:exclusive:program:period",
      "lock:exclusive:identity:username-namespace",
      "fence:UsernameNamespaceGuard",
      "lock:exclusive:account-profile:crew-1",
      "rowLock:User:SHARE:crew-1",
      "tx.programFeature.findMany",
      `lock:exclusive:patrol-submit:${submissionKey}`,
      "rowLock:Room:KEY_SHARE:room-1",
      "patrol.create",
      "patrolCreditWindow.createMany",
      "session.findMany",
      "lock:exclusive:session-flag:session-a",
      "lock:exclusive:session-flag:session-b",
    ];
    let lastIndex = -1;
    for (const step of orderedLocksAndChecks) {
      const idx = events.indexOf(step, lastIndex + 1);
      expect(idx, `expected "${step}" after index ${lastIndex} in [${events.join(", ")}]`).toBeGreaterThan(lastIndex);
      lastIndex = idx;
    }

    // Confirm the post-lock live User re-read occurred strictly AFTER User FOR SHARE
    // and strictly BEFORE patrol-submit:* and patrol.create.
    const userLockIdx = events.indexOf("rowLock:User:SHARE:crew-1");
    const patrolSubmitIdx = events.indexOf(
      `lock:exclusive:patrol-submit:${submissionKey}`,
    );
    const postLockUserReadIdx = events.indexOf(
      "tx.user.findUnique:crew-1",
      userLockIdx + 1,
    );
    expect(postLockUserReadIdx).toBeGreaterThan(userLockIdx);
    expect(postLockUserReadIdx).toBeLessThan(patrolSubmitIdx);
  });

  it("locks multi-hop retirement chain account-profile:* in ascending sorted ID order before rejecting a concurrently merged login", async () => {
    const submissionKey = randomUUID();
    const {
      caller,
      events,
      patrolCreate,
      patrolCreditWindowCreateMany,
      sessionFindMany,
    } = createHarness({
      initialAccount: makeAccount({ id: "user-z" }),
      extraUsers: [
        makeAccount({ id: "user-m", mergedIntoId: "user-a" }),
        makeAccount({ id: "user-a", mergedIntoId: null }),
      ],
      mutateBeforeLocks: (state) => {
        // Login was merged into a multi-hop chain while submitPatrol waited on locks.
        state.users.get("user-z")!.mergedIntoId = "user-m";
      },
    });

    await expect(
      caller.crew.submitPatrol({
        submissionKey,
        observations: [
          { roomId: "room-1", headcount: "ONE", observedAt: new Date() },
        ],
      }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "This login has been retired.",
    });

    const lockEvents = events.filter((e) => e.startsWith("lock:"));
    expect(lockEvents).toEqual([
      "lock:shared:attendance:catalogue-propagation",
      "lock:exclusive:program:period",
      "lock:exclusive:identity:username-namespace",
      "lock:exclusive:account-profile:user-a",
      "lock:exclusive:account-profile:user-m",
      "lock:exclusive:account-profile:user-z",
    ]);
    expect(patrolCreate).not.toHaveBeenCalled();
    expect(patrolCreditWindowCreateMany).not.toHaveBeenCalled();
    expect(sessionFindMany).not.toHaveBeenCalled();
  });

  it.each<{
    name: string;
    initialAccount?: MockAccount;
    mutate: (state: {
      users: Map<string, MockAccount>;
      crewEnabled: boolean;
    }) => void;
    expectedMessage: RegExp;
  }>([
    {
      name: "crew status revoked to INACTIVE",
      mutate: (state) => {
        state.users.get("crew-1")!.crewStatus = "INACTIVE";
      },
      expectedMessage: /active crew access required/i,
    },
    {
      name: "crew status changed to OPTED_OUT",
      mutate: (state) => {
        state.users.get("crew-1")!.crewStatus = "OPTED_OUT";
      },
      expectedMessage: /active crew access required/i,
    },
    {
      name: "crew status cleared to null",
      mutate: (state) => {
        state.users.get("crew-1")!.crewStatus = null;
      },
      expectedMessage: /active crew access required/i,
    },
    {
      name: "account suspended",
      mutate: (state) => {
        state.users.get("crew-1")!.suspendedAt = new Date();
      },
      expectedMessage: /suspended/i,
    },
    {
      name: "crew school departure confirmed (GRADUATED)",
      mutate: (state) => {
        state.users.get("crew-1")!.schoolDeparture = {
          reason: "GRADUATED",
          observerRevoked: false,
          tutorDerived: false,
        };
      },
      expectedMessage: /school departure is confirmed/i,
    },
    {
      name: "elevated ADMIN school departure confirmed (TRANSFERRED)",
      initialAccount: makeAccount({
        id: "admin-1",
        role: "ADMIN",
        crewStatus: null,
      }),
      mutate: (state) => {
        state.users.get("admin-1")!.schoolDeparture = {
          reason: "TRANSFERRED",
          observerRevoked: false,
          tutorDerived: false,
        };
      },
      expectedMessage: /school departure is confirmed/i,
    },
    {
      name: "account recovery-voided",
      mutate: (state) => {
        state.users.get("crew-1")!.recoveryVoidedAt = new Date();
      },
      expectedMessage: /no longer active/i,
    },
    {
      name: "account hard-deleted while waiting for locks",
      mutate: (state) => {
        state.users.delete("crew-1");
      },
      expectedMessage: /active crew access required/i,
    },
    {
      name: "account demoted to VIEWER even with stale crewStatus ACTIVE",
      mutate: (state) => {
        state.users.get("crew-1")!.role = "VIEWER";
      },
      expectedMessage: /active crew access required/i,
    },
    {
      name: "elevated ADMIN demoted to non-crew TUTOR",
      initialAccount: makeAccount({
        id: "admin-1",
        role: "ADMIN",
        crewStatus: null,
      }),
      mutate: (state) => {
        state.users.get("admin-1")!.role = "TUTOR";
      },
      expectedMessage: /active crew access required/i,
    },
    {
      name: "account flagged mustChangePassword",
      mutate: (state) => {
        state.users.get("crew-1")!.mustChangePassword = true;
      },
      expectedMessage: /confirm your email address and password/i,
    },
    {
      name: "account email unverified",
      mutate: (state) => {
        state.users.get("crew-1")!.emailVerifiedAt = null;
      },
      expectedMessage: /confirm your email address and password/i,
    },
    {
      name: "CREW feature disabled for regular crew",
      mutate: (state) => {
        state.crewEnabled = false;
      },
      expectedMessage: /crew module is disabled/i,
    },
    {
      name: "CREW feature disabled for elevated HEAD",
      initialAccount: makeAccount({
        id: "head-1",
        role: "HEAD",
        crewStatus: null,
      }),
      mutate: (state) => {
        state.crewEnabled = false;
      },
      expectedMessage: /crew module is disabled/i,
    },
  ])(
    "blocks patrol creation, credit issuance, and flag reconciliation when $name before locks are held",
    async ({ initialAccount, mutate, expectedMessage }) => {
      const submissionKey = randomUUID();
      const {
        caller,
        events,
        patrolCreate,
        patrolCreditWindowCreateMany,
        sessionFindMany,
      } = createHarness({
        initialAccount,
        sessions: [{ id: "session-a" }],
        mutateBeforeLocks: mutate,
      });

      let caught: unknown;
      try {
        await caller.crew.submitPatrol({
          submissionKey,
          observations: [
            { roomId: "room-1", headcount: "ZERO", observedAt: new Date() },
          ],
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TRPCError);
      expect((caught as TRPCError).code).toBe("FORBIDDEN");
      expect((caught as TRPCError).message).toMatch(expectedMessage);

      expect(patrolCreate).not.toHaveBeenCalled();
      expect(patrolCreditWindowCreateMany).not.toHaveBeenCalled();
      expect(sessionFindMany).not.toHaveBeenCalled();
      expect(
        events.some((e) => e.startsWith("lock:exclusive:patrol-submit:")),
      ).toBe(false);
      expect(
        events.some((e) => e.startsWith("lock:exclusive:session-flag:")),
      ).toBe(false);
    },
  );

  it("allows elevated HEAD/ADMIN/COORDINATOR accounts without ACTIVE crewStatus when CREW is enabled and live status is eligible", async () => {
    for (const role of ["HEAD", "ADMIN", "COORDINATOR"] as const) {
      const { caller, patrolCreate } = createHarness({
        initialAccount: makeAccount({
          id: `${role.toLowerCase()}-1`,
          role,
          crewStatus: null,
        }),
      });
      const result = await caller.crew.submitPatrol({
        submissionKey: randomUUID(),
        observations: [
          { roomId: "room-1", headcount: "ONE", observedAt: new Date() },
        ],
      });
      expect(result).toEqual({ ok: true, id: "patrol-1", hours: 0.5 });
      expect(patrolCreate).toHaveBeenCalledTimes(1);
    }
  });

  it("rejects same-key retries too when actor eligibility is revoked before locks are held", async () => {
    const submissionKey = randomUUID();
    const { caller, txClient, patrolCreate } = createHarness({
      mutateBeforeLocks: (state) => {
        state.users.get("crew-1")!.crewStatus = "INACTIVE";
      },
    });
    txClient.patrol.findUnique.mockResolvedValueOnce({
      id: "existing-patrol",
      crewUserId: "crew-1",
      hours: 0.5,
      submissionPayloadHash: "any",
    } as never);

    await expect(
      caller.crew.submitPatrol({
        submissionKey,
        observations: [
          { roomId: "room-1", headcount: "ONE", observedAt: new Date() },
        ],
      }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Active crew access required.",
    });
    expect(txClient.patrol.findUnique).not.toHaveBeenCalled();
    expect(patrolCreate).not.toHaveBeenCalled();
  });
});
