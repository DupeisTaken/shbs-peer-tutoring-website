import type { Session } from "next-auth";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CURRENT_POLICY_ACCEPTANCE_REQUIRED_ERROR } from "~/lib/policy-evidence";

type SyntheticUser = {
  id: string;
  role: Session["role"];
  name: string | null;
  username: string | null;
  email: string;
  tutorId: string | null;
  studentId: string | null;
  tutorAccessRevoked: boolean;
  suspendedAt: Date | null;
  mergedIntoId: string | null;
  recoveryVoidedAt: Date | null;
  emailVerifiedAt: Date | null;
  mustChangePassword: boolean;
  historyAccessRevision: number;
  canTranslate: boolean;
  crewStatus: "NONE" | "ACTIVE";
  tuteeMember: boolean;
  refreshAuthorityRevision: number;
  schoolDeparture: { reason: string | null } | null;
};

type SyntheticTutor = {
  id: string;
  englishName: string;
  status:
    | "ACTIVE"
    | "PENDING"
    | "OPTED_OUT"
    | "GRADUATED"
    | "TRANSFERRED"
    | "ARCHIVED";
};

type SyntheticAnnouncement = {
  id: string;
  title: string;
  body: string;
  active: boolean;
  pinned: boolean;
  audienceRestricted: boolean;
  recipientTutorIds: string[];
};

type SyntheticTerm = {
  id: string;
  name: string;
  schoolYear: string;
  quarter: string;
  active: boolean;
  createdAt: Date;
  signupEnabled: boolean;
  signupOpensAt: Date | null;
  signupClosesAt: Date | null;
  signupPreviewUrl: string | null;
  signupOpeningStateSince: Date | null;
  signupFirstOpenedAt: Date | null;
  tutorSignupEnabled: boolean;
  tutorSignupOpensAt: Date | null;
  tutorSignupClosesAt: Date | null;
  tutorSignupPreviewUrl: string | null;
};

type SyntheticPolicyDoc = {
  slug: string;
  locale: string;
  title: string;
  body: string;
  version: string;
};

type SyntheticPolicyAcceptance = {
  id: string;
  userId: string;
  slug: string;
  revision: string;
  acceptedAt: Date;
};

type SyntheticAuditLog = {
  id: string;
  userId: string | null;
  userName: string | null;
  entity: string;
  entityId: string | null;
  operation: string | null;
  action: string;
  details: unknown;
};

const ADMIN_ID = "c000000000000000000014421";
const SURVIVOR_ID = "c000000000000000000014422";
const TUTOR_USER_ID = "c000000000000000000014411";
const TUTOR_ID = "c000000000000000000014412";
const OTHER_TUTOR_ID = "c000000000000000000014413";
const TERM_ID = "c000000000000000000014429";

const state = vi.hoisted(() => ({
  locks: [] as string[],
  onLock: null as null | ((lock: string) => void),
  announcementReads: 0,
  announcementAckUpserts: 0,
  termFindFirstCalls: 0,
  failTermAuditOnTx: false,
  txTermAuditCalls: 0,
  rootTermAuditCalls: 0,
  users: new Map<string, SyntheticUser>(),
  tutors: new Map<string, SyntheticTutor>(),
  announcements: new Map<string, SyntheticAnnouncement>(),
  announcementAcks: new Map<string, { announcementId: string; userId: string }>(),
  terms: new Map<string, SyntheticTerm>(),
  policyDocs: [] as SyntheticPolicyDoc[],
  policyAcceptances: [] as SyntheticPolicyAcceptance[],
  auditLogs: [] as SyntheticAuditLog[],
}));

const mockDb: { current: unknown } = vi.hoisted(() => ({ current: null }));

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/db", () => ({
  get db() {
    return mockDb.current;
  },
}));

import { createTRPCRouter } from "~/server/api/trpc";
import { programRouter } from "~/server/api/routers/program";
import { tutorRouter } from "~/server/api/routers/tutor";
import { currentPolicy } from "~/server/policy-acceptance";
import type { DomainDb } from "~/server/transactions";

const router = createTRPCRouter({
  tutor: tutorRouter,
  program: programRouter,
});

function recordLock(lock: string) {
  state.locks.push(lock);
  state.onLock?.(lock);
}

function matchesAnnouncementWhere(
  row: SyntheticAnnouncement,
  where: Record<string, unknown> | undefined,
): boolean {
  if (!where) return true;
  if (typeof where.id === "string" && row.id !== where.id) return false;
  if (typeof where.active === "boolean" && row.active !== where.active)
    return false;
  if (Array.isArray(where.OR)) {
    const anyMatch = where.OR.some((clause) => {
      if (!clause || typeof clause !== "object") return false;
      const c = clause as Record<string, unknown>;
      if (
        typeof c.audienceRestricted === "boolean" &&
        row.audienceRestricted === c.audienceRestricted
      ) {
        return true;
      }
      if (
        c.recipientTutorIds &&
        typeof c.recipientTutorIds === "object" &&
        "has" in c.recipientTutorIds
      ) {
        const target = c.recipientTutorIds.has;
        return typeof target === "string" && row.recipientTutorIds.includes(target);
      }
      return false;
    });
    if (!anyMatch) return false;
  }
  return true;
}

function cloneTerms(src: Map<string, SyntheticTerm>) {
  return new Map(Array.from(src.entries(), ([k, v]) => [k, { ...v }]));
}

function cloneAcks(
  src: Map<string, { announcementId: string; userId: string }>,
) {
  return new Map(Array.from(src.entries(), ([k, v]) => [k, { ...v }]));
}

function makeClient(txState: {
  inTx: boolean;
  terms: Map<string, SyntheticTerm>;
  announcementAcks: Map<string, { announcementId: string; userId: string }>;
  auditLogs: SyntheticAuditLog[];
}) {
  const resolveUser = (id: string | undefined) => {
    if (!id) return null;
    const row = state.users.get(id);
    if (!row) return null;
    const linkedTutor = row.tutorId ? (state.tutors.get(row.tutorId) ?? null) : null;
    return {
      ...row,
      tutor: linkedTutor ? { ...linkedTutor } : null,
    };
  };

  return {
    $executeRaw: vi.fn(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("?");
        if (sql.includes("pg_advisory_xact_lock") && typeof values[0] === "string") {
          recordLock(`advisory:${values[0]}`);
        }
        return 1;
      },
    ),
    $queryRaw: vi.fn(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("?").replace(/\s+/g, " ");
        const firstValue = typeof values[0] === "string" ? values[0] : "";
        if (sql.includes('FROM "User"') && sql.includes("FOR SHARE")) {
          recordLock(`row:User:SHARE:${firstValue}`);
          return [{ id: values[0] }];
        }
        if (sql.includes('FROM "User"') && sql.includes("FOR UPDATE")) {
          recordLock(`row:User:UPDATE:${firstValue}`);
          return [{ id: values[0] }];
        }
        if (sql.includes('FROM "Term"') && sql.includes("FOR UPDATE")) {
          recordLock(`row:Term:UPDATE:${firstValue}`);
          return [{ id: values[0] }];
        }
        return [];
      },
    ),
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id?: string } }) =>
        resolveUser(where.id),
      ),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id?: string } }) => {
        const row = resolveUser(where.id);
        if (!row) throw new Error(`Missing synthetic user ${where.id}`);
        return row;
      }),
      findMany: vi.fn(async () => []),
    },
    retiredHistoryOwnership: {
      findMany: vi.fn(async () => []),
    },
    tutor: {
      findUnique: vi.fn(async ({ where }: { where: { id?: string } }) => {
        const row = where.id ? state.tutors.get(where.id) : undefined;
        return row ? { ...row } : null;
      }),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id?: string } }) => {
        const row = where.id ? state.tutors.get(where.id) : undefined;
        if (!row) throw new Error(`Missing synthetic tutor ${where.id}`);
        return { ...row };
      }),
    },
    policyDocument: {
      findMany: vi.fn(async ({ where }: { where?: { slug?: string } }) =>
        state.policyDocs
          .filter((doc) => !where?.slug || doc.slug === where.slug)
          .sort((a, b) => a.locale.localeCompare(b.locale))
          .map((doc) => ({ ...doc })),
      ),
    },
    policyAcceptance: {
      findFirst: vi.fn(
        async ({
          where,
        }: {
          where: {
            userId?: { in?: string[] } | string;
            slug?: string;
            revision?: string;
          };
        }) => {
          const userIds =
            typeof where.userId === "string"
              ? [where.userId]
              : (where.userId?.in ?? []);
          const found = state.policyAcceptances.find(
            (acc) =>
              userIds.includes(acc.userId) &&
              (!where.slug || acc.slug === where.slug) &&
              (!where.revision || acc.revision === where.revision),
          );
          return found ? { ...found } : null;
        },
      ),
    },
    announcement: {
      findFirst: vi.fn(
        async ({ where }: { where?: Record<string, unknown> }) => {
          state.announcementReads += 1;
          for (const row of state.announcements.values()) {
            if (matchesAnnouncementWhere(row, where)) {
              return { id: row.id };
            }
          }
          return null;
        },
      ),
    },
    announcementAck: {
      upsert: vi.fn(
        async ({
          create,
        }: {
          where: {
            announcementId_userId: { announcementId: string; userId: string };
          };
          update: Record<string, unknown>;
          create: { announcementId: string; userId: string };
        }) => {
          state.announcementAckUpserts += 1;
          if (!state.announcements.has(create.announcementId)) {
            const fkErr = Object.assign(
              new Error("Foreign key constraint violated: AnnouncementAck_announcementId_fkey"),
              { code: "P2003" },
            );
            throw fkErr;
          }
          const key = `${create.announcementId}:${create.userId}`;
          const row = {
            announcementId: create.announcementId,
            userId: create.userId,
          };
          txState.announcementAcks.set(key, row);
          return row;
        },
      ),
    },
    term: {
      findFirst: vi.fn(
        async ({ where }: { where?: { active?: boolean } }) => {
          state.termFindFirstCalls += 1;
          const rows = [...txState.terms.values()]
            .filter((t) =>
              where?.active === undefined ? true : t.active === where.active,
            )
            .sort((a, b) => +b.createdAt - +a.createdAt);
          return rows[0] ? { ...rows[0] } : null;
        },
      ),
      findUnique: vi.fn(async ({ where }: { where: { id?: string } }) => {
        const row = where.id ? txState.terms.get(where.id) : undefined;
        return row ? { ...row } : null;
      }),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id?: string } }) => {
        const row = where.id ? txState.terms.get(where.id) : undefined;
        if (!row) throw new Error(`Missing synthetic term ${where.id}`);
        return { ...row };
      }),
      update: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: Partial<SyntheticTerm>;
        }) => {
          const current = txState.terms.get(where.id);
          if (!current) throw new Error(`Missing synthetic term ${where.id}`);
          const next = { ...current };
          for (const [k, v] of Object.entries(data)) {
            if (v !== undefined) {
              (next as Record<string, unknown>)[k] = v;
            }
          }
          txState.terms.set(where.id, next);
          return { ...next };
        },
      ),
    },
    programSettings: {
      findUnique: vi.fn(async () => ({
        id: "program",
        timeZone: "Asia/Shanghai",
      })),
    },
    auditLog: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        if (data.entity === "Term") {
          if (txState.inTx) {
            state.txTermAuditCalls += 1;
            if (state.failTermAuditOnTx) {
              throw new Error("Simulated audit persistence failure");
            }
          } else {
            state.rootTermAuditCalls += 1;
          }
        }
        const entry: SyntheticAuditLog = {
          id: `audit-${txState.auditLogs.length + 1}`,
          userId: typeof data.userId === "string" ? data.userId : null,
          userName: typeof data.userName === "string" ? data.userName : null,
          entity: typeof data.entity === "string" ? data.entity : "",
          entityId: typeof data.entityId === "string" ? data.entityId : null,
          operation: typeof data.operation === "string" ? data.operation : null,
          action: typeof data.action === "string" ? data.action : "",
          details: data.details ?? null,
        };
        txState.auditLogs.push(entry);
        return entry;
      }),
    },
  };
}

function makeRootDb() {
  const rootState = {
    inTx: false,
    get terms() {
      return state.terms;
    },
    get announcementAcks() {
      return state.announcementAcks;
    },
    get auditLogs() {
      return state.auditLogs;
    },
  };
  const rootClient = makeClient(rootState);
  return {
    ...rootClient,
    $transaction: vi.fn(async <T>(work: (tx: unknown) => Promise<T>) => {
      // Snapshot mutable domain tables so throwing rolls back all staged writes.
      const stagedTerms = cloneTerms(state.terms);
      const stagedAcks = cloneAcks(state.announcementAcks);
      const stagedAudits = state.auditLogs.map((row) => ({ ...row }));
      const txClient = makeClient({
        inTx: true,
        terms: stagedTerms,
        announcementAcks: stagedAcks,
        auditLogs: stagedAudits,
      });
      const result = await work(txClient);
      state.terms = stagedTerms;
      state.announcementAcks = stagedAcks;
      state.auditLogs = stagedAudits;
      return result;
    }),
  };
}

function callerFor(params: {
  userId: string;
  name?: string;
  role: Session["role"];
  tutorId?: string | null;
}) {
  return router.createCaller({
    db: mockDb.current as never,
    headers: new Headers(),
    session: {
      user: {
        id: params.userId,
        name: params.name ?? `Session ${params.userId}`,
        email: `${params.userId}@example.test`,
      },
      role: params.role,
      tutorId: params.tutorId ?? null,
      historyAccessRevision: 0,
      expires: "2099-01-01T00:00:00.000Z",
    },
  });
}

async function seedBaseFixtures() {
  state.tutors.set(TUTOR_ID, {
    id: TUTOR_ID,
    englishName: "Active Tutor",
    status: "ACTIVE",
  });
  state.tutors.set(OTHER_TUTOR_ID, {
    id: OTHER_TUTOR_ID,
    englishName: "Other Active Tutor",
    status: "ACTIVE",
  });
  state.users.set(ADMIN_ID, {
    id: ADMIN_ID,
    role: "ADMIN",
    name: "Initial Admin Name",
    username: "initialadmin",
    email: `${ADMIN_ID}@example.test`,
    tutorId: null,
    studentId: null,
    tutorAccessRevoked: false,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
    mustChangePassword: false,
    historyAccessRevision: 0,
    canTranslate: false,
    crewStatus: "NONE",
    tuteeMember: false,
    refreshAuthorityRevision: 0,
    schoolDeparture: null,
  });
  state.users.set(TUTOR_USER_ID, {
    id: TUTOR_USER_ID,
    role: "TUTOR",
    name: "Active Tutor User",
    username: "activetutor",
    email: `${TUTOR_USER_ID}@example.test`,
    tutorId: TUTOR_ID,
    studentId: null,
    tutorAccessRevoked: false,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
    mustChangePassword: false,
    historyAccessRevision: 0,
    canTranslate: false,
    crewStatus: "NONE",
    tuteeMember: false,
    refreshAuthorityRevision: 0,
    schoolDeparture: null,
  });
  state.terms.set(TERM_ID, {
    id: TERM_ID,
    name: "2026-2027 Q1",
    schoolYear: "26-27",
    quarter: "Q1",
    active: true,
    createdAt: new Date("2026-09-01T00:00:00Z"),
    signupEnabled: false,
    signupOpensAt: null,
    signupClosesAt: null,
    signupPreviewUrl: null,
    signupOpeningStateSince: null,
    signupFirstOpenedAt: null,
    tutorSignupEnabled: false,
    tutorSignupOpensAt: null,
    tutorSignupClosesAt: null,
    tutorSignupPreviewUrl: null,
  });
  state.policyDocs = [
    {
      slug: "tutor-policy",
      locale: "en",
      title: "Tutor Policy v1",
      body: "Tutor policy v1",
      version: "1",
    },
  ];
  const policy = await currentPolicy(mockDb.current as DomainDb, "tutor-policy");
  state.policyAcceptances = [
    {
      id: "acc-tutor-v1",
      userId: TUTOR_USER_ID,
      slug: "tutor-policy",
      revision: policy.revision,
      acceptedAt: new Date("2026-09-01T00:00:00Z"),
    },
  ];
}

beforeEach(async () => {
  vi.clearAllMocks();
  state.locks = [];
  state.onLock = null;
  state.announcementReads = 0;
  state.announcementAckUpserts = 0;
  state.termFindFirstCalls = 0;
  state.failTermAuditOnTx = false;
  state.txTermAuditCalls = 0;
  state.rootTermAuditCalls = 0;
  state.users.clear();
  state.tutors.clear();
  state.announcements.clear();
  state.announcementAcks.clear();
  state.terms.clear();
  state.policyDocs = [];
  state.policyAcceptances = [];
  state.auditLogs = [];
  mockDb.current = makeRootDb();
  await seedBaseFixtures();
});

describe("#1441 tutor.acknowledgeAnnouncement transactional locks and live verification", () => {
  it("acquires canonical locks (username-namespace -> User FOR SHARE -> policy:tutor-policy -> announcements) and acknowledges idempotently", async () => {
    state.announcements.set("ann-1", {
      id: "ann-1",
      title: "Team update",
      body: "Read carefully",
      active: true,
      pinned: false,
      audienceRestricted: true,
      recipientTutorIds: [TUTOR_ID],
    });
    const caller = callerFor({
      userId: TUTOR_USER_ID,
      role: "TUTOR",
      tutorId: TUTOR_ID,
    });

    await expect(
      caller.tutor.acknowledgeAnnouncement({ announcementId: "ann-1" }),
    ).resolves.toEqual({ ok: true });
    await expect(
      caller.tutor.acknowledgeAnnouncement({ announcementId: "ann-1" }),
    ).resolves.toEqual({ ok: true });

    expect(state.locks.slice(0, 4)).toEqual([
      "advisory:identity:username-namespace",
      `row:User:SHARE:${TUTOR_USER_ID}`,
      "advisory:policy:tutor-policy",
      "advisory:announcements",
    ]);
    expect(state.announcementAcks.size).toBe(1);
    expect(state.announcementAcks.get(`ann-1:${TUTOR_USER_ID}`)).toEqual({
      announcementId: "ann-1",
      userId: TUTOR_USER_ID,
    });
  });

  const revocationCases: Array<{ label: string; mutate: () => void }> = [
    {
      label: "revoked tutor access",
      mutate: () => {
        state.users.get(TUTOR_USER_ID)!.tutorAccessRevoked = true;
      },
    },
    {
      label: "archived tutor status",
      mutate: () => {
        state.tutors.get(TUTOR_ID)!.status = "ARCHIVED";
      },
    },
    {
      label: "opted-out tutor status",
      mutate: () => {
        state.tutors.get(TUTOR_ID)!.status = "OPTED_OUT";
      },
    },
    {
      label: "confirmed school departure",
      mutate: () => {
        state.users.get(TUTOR_USER_ID)!.schoolDeparture = {
          reason: "GRADUATED",
        };
      },
    },
    {
      label: "suspended account",
      mutate: () => {
        state.users.get(TUTOR_USER_ID)!.suspendedAt = new Date(
          "2026-06-01T00:00:00Z",
        );
      },
    },
    {
      label: "merged account",
      mutate: () => {
        state.users.get(TUTOR_USER_ID)!.mergedIntoId = SURVIVOR_ID;
      },
    },
    {
      label: "recovery-voided account",
      mutate: () => {
        state.users.get(TUTOR_USER_ID)!.recoveryVoidedAt = new Date(
          "2026-06-01T00:00:00Z",
        );
      },
    },
    {
      label: "demoted to VIEWER role",
      mutate: () => {
        state.users.get(TUTOR_USER_ID)!.role = "VIEWER";
      },
    },
    {
      label: "relinked to a different tutorId",
      mutate: () => {
        state.users.get(TUTOR_USER_ID)!.tutorId = OTHER_TUTOR_ID;
      },
    },
    {
      label: "deleted account",
      mutate: () => {
        state.users.delete(TUTOR_USER_ID);
      },
    },
  ];

  it.each(revocationCases)(
    "rejects concurrently $label with FORBIDDEN without probing announcement existence or inserting AnnouncementAck",
    async ({ mutate }) => {
      let mutated = false;
      state.onLock = (lock) => {
        if (!mutated && lock === "advisory:identity:username-namespace") {
          mutated = true;
          mutate();
        }
      };
      const caller = callerFor({
        userId: TUTOR_USER_ID,
        role: "TUTOR",
        tutorId: TUTOR_ID,
      });

      // Nonexistent announcement ID proves FORBIDDEN fires before any announcement
      // lookup (no NOT_FOUND existence oracle for revoked accounts).
      await expect(
        caller.tutor.acknowledgeAnnouncement({
          announcementId: "nonexistent-announcement-id",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      expect(mutated).toBe(true);
      expect(state.announcementReads).toBe(0);
      expect(state.announcementAckUpserts).toBe(0);
      expect(state.locks).not.toContain("advisory:announcements");
      expect(state.announcementAcks.size).toBe(0);
    },
  );

  it("rejects tutors who lack current tutor-policy acceptance before probing announcement existence", async () => {
    let bumped = false;
    state.onLock = (lock) => {
      if (!bumped && lock === "advisory:policy:tutor-policy") {
        bumped = true;
        state.policyDocs = [
          {
            slug: "tutor-policy",
            locale: "en",
            title: "Tutor Policy v2",
            body: "Tutor policy v2",
            version: "2",
          },
        ];
      }
    };
    const caller = callerFor({
      userId: TUTOR_USER_ID,
      role: "TUTOR",
      tutorId: TUTOR_ID,
    });

    await expect(
      caller.tutor.acknowledgeAnnouncement({
        announcementId: "nonexistent-announcement-id",
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: CURRENT_POLICY_ACCEPTANCE_REQUIRED_ERROR,
    });

    expect(bumped).toBe(true);
    expect(state.announcementReads).toBe(0);
    expect(state.announcementAckUpserts).toBe(0);
    expect(state.locks).not.toContain("advisory:announcements");
    expect(state.announcementAcks.size).toBe(0);
  });

  it("serializes with concurrent announcement deletion under 'announcements' and returns NOT_FOUND cleanly instead of FK P2003", async () => {
    state.announcements.set("ann-del", {
      id: "ann-del",
      title: "Soon deleted",
      body: "Will be deleted concurrently",
      active: true,
      pinned: false,
      audienceRestricted: false,
      recipientTutorIds: [],
    });
    let deleted = false;
    state.onLock = (lock) => {
      if (!deleted && lock === "advisory:announcements") {
        deleted = true;
        state.announcements.delete("ann-del");
      }
    };
    const caller = callerFor({
      userId: TUTOR_USER_ID,
      role: "TUTOR",
      tutorId: TUTOR_ID,
    });

    await expect(
      caller.tutor.acknowledgeAnnouncement({ announcementId: "ann-del" }),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Announcement not found.",
    });

    expect(deleted).toBe(true);
    expect(state.announcementAckUpserts).toBe(0);
    expect(state.announcementAcks.size).toBe(0);
  });

  it.each([
    {
      label: "deactivation",
      mutate: (row: SyntheticAnnouncement) => {
        row.active = false;
      },
    },
    {
      label: "audience narrowing",
      mutate: (row: SyntheticAnnouncement) => {
        row.audienceRestricted = true;
        row.recipientTutorIds = [OTHER_TUTOR_ID];
      },
    },
  ])(
    "serializes with concurrent announcement $label under 'announcements' and returns NOT_FOUND",
    async ({ mutate }) => {
      state.announcements.set("ann-changed", {
        id: "ann-changed",
        title: "Soon restricted",
        body: "Modified concurrently",
        active: true,
        pinned: false,
        audienceRestricted: false,
        recipientTutorIds: [],
      });
      let changed = false;
      state.onLock = (lock) => {
        if (!changed && lock === "advisory:announcements") {
          changed = true;
          mutate(state.announcements.get("ann-changed")!);
        }
      };
      const caller = callerFor({
        userId: TUTOR_USER_ID,
        role: "TUTOR",
        tutorId: TUTOR_ID,
      });

      await expect(
        caller.tutor.acknowledgeAnnouncement({ announcementId: "ann-changed" }),
      ).rejects.toMatchObject({
        code: "NOT_FOUND",
        message: "Announcement not found.",
      });

      expect(changed).toBe(true);
      expect(state.announcementAckUpserts).toBe(0);
      expect(state.announcementAcks.size).toBe(0);
    },
  );
});

describe("#1442 program.setSignupWindow transactional audit, live actor userName, and canonical locks", () => {
  it.each(["tutee", "tutor"] as const)(
    "commits Term and AuditLog atomically inside tx with live post-lock actor userName and canonical lock order for %s audience",
    async (audience) => {
      let renamed = false;
      state.onLock = (lock) => {
        if (!renamed && lock === "advisory:program:period") {
          renamed = true;
          const admin = state.users.get(ADMIN_ID)!;
          admin.name = "Live Renamed Admin";
          admin.role = "HEAD";
        }
      };
      const caller = callerFor({
        userId: ADMIN_ID,
        name: "Stale Session Name",
        role: "ADMIN",
      });
      const opensAt = new Date("2026-10-01T00:00:00.000Z");

      await caller.program.setSignupWindow({
        audience,
        expectedTermId: TERM_ID,
        enabled: true,
        opensAt,
        closesAt: null,
        previewUrl: "https://example.test/window",
      });

      expect(renamed).toBe(true);
      expect(state.txTermAuditCalls).toBe(1);
      expect(state.rootTermAuditCalls).toBe(0);

      const distinctLockOrder = state.locks.filter(
        (event, idx) => state.locks.indexOf(event) === idx,
      );
      expect(distinctLockOrder.slice(0, 3)).toEqual([
        "advisory:program:period",
        "advisory:identity:username-namespace",
        `row:User:SHARE:${ADMIN_ID}`,
      ]);

      const savedTerm = state.terms.get(TERM_ID)!;
      if (audience === "tutee") {
        expect(savedTerm.signupEnabled).toBe(true);
        expect(savedTerm.signupOpensAt).toEqual(opensAt);
        expect(savedTerm.signupPreviewUrl).toBe("https://example.test/window");
      } else {
        expect(savedTerm.tutorSignupEnabled).toBe(true);
        expect(savedTerm.tutorSignupOpensAt).toEqual(opensAt);
        expect(savedTerm.tutorSignupPreviewUrl).toBe(
          "https://example.test/window",
        );
      }

      const termAudits = state.auditLogs.filter(
        (row) =>
          row.entity === "Term" &&
          row.entityId === TERM_ID &&
          row.action === `Updated ${audience} recruitment window`,
      );
      expect(termAudits).toHaveLength(1);
      expect(termAudits[0]).toMatchObject({
        userId: ADMIN_ID,
        userName: "Live Renamed Admin",
        entity: "Term",
        entityId: TERM_ID,
        action: `Updated ${audience} recruitment window`,
        details: { actorRole: "HEAD" },
      });
    },
  );

  it("falls back to live actor username when live actor name is cleared", async () => {
    let updated = false;
    state.onLock = (lock) => {
      if (!updated && lock === "advisory:program:period") {
        updated = true;
        const admin = state.users.get(ADMIN_ID)!;
        admin.name = null;
        admin.username = "livehandle";
      }
    };
    const caller = callerFor({
      userId: ADMIN_ID,
      name: "Stale Session Name",
      role: "ADMIN",
    });

    await caller.program.setSignupWindow({
      audience: "tutor",
      expectedTermId: TERM_ID,
      enabled: true,
      opensAt: null,
      previewUrl: null,
    });

    expect(updated).toBe(true);
    expect(state.txTermAuditCalls).toBe(1);
    expect(state.rootTermAuditCalls).toBe(0);
    const termAudit = state.auditLogs.find(
      (row) =>
        row.entity === "Term" &&
        row.entityId === TERM_ID &&
        row.action === "Updated tutor recruitment window",
    );
    expect(termAudit?.userName).toBe("livehandle");
  });

  it.each(["tutee", "tutor"] as const)(
    "rolls back Term update in lockstep when recordAudit fails inside the transaction (%s audience)",
    async (audience) => {
      state.failTermAuditOnTx = true;
      const caller = callerFor({
        userId: ADMIN_ID,
        role: "ADMIN",
      });

      await expect(
        caller.program.setSignupWindow({
          audience,
          expectedTermId: TERM_ID,
          enabled: true,
          opensAt: new Date("2026-10-01T00:00:00.000Z"),
          previewUrl: "https://example.test/rollback",
        }),
      ).rejects.toThrow("Simulated audit persistence failure");

      // Proves recordAudit ran inside tx (never root db) and rolled back Term.
      expect(state.txTermAuditCalls).toBe(1);
      expect(state.rootTermAuditCalls).toBe(0);

      const afterTerm = state.terms.get(TERM_ID)!;
      expect(afterTerm.signupEnabled).toBe(false);
      expect(afterTerm.signupOpensAt).toBeNull();
      expect(afterTerm.signupPreviewUrl).toBeNull();
      expect(afterTerm.tutorSignupEnabled).toBe(false);
      expect(afterTerm.tutorSignupOpensAt).toBeNull();
      expect(afterTerm.tutorSignupPreviewUrl).toBeNull();
      expect(
        state.auditLogs.filter(
          (row) =>
            row.entity === "Term" &&
            row.entityId === TERM_ID &&
            row.action === `Updated ${audience} recruitment window`,
        ),
      ).toHaveLength(0);
    },
  );

  const adminRevocationCases: Array<{ label: string; mutate: () => void }> = [
    {
      label: "demoted to COORDINATOR",
      mutate: () => {
        state.users.get(ADMIN_ID)!.role = "COORDINATOR";
      },
    },
    {
      label: "suspended",
      mutate: () => {
        state.users.get(ADMIN_ID)!.suspendedAt = new Date(
          "2026-06-01T00:00:00Z",
        );
      },
    },
    {
      label: "merged",
      mutate: () => {
        state.users.get(ADMIN_ID)!.mergedIntoId = SURVIVOR_ID;
      },
    },
    {
      label: "recovery-voided",
      mutate: () => {
        state.users.get(ADMIN_ID)!.recoveryVoidedAt = new Date(
          "2026-06-01T00:00:00Z",
        );
      },
    },
    {
      label: "deleted",
      mutate: () => {
        state.users.delete(ADMIN_ID);
      },
    },
  ];

  it.each(adminRevocationCases)(
    "rejects concurrently $label admin under program:period barrier without modifying Term or writing AuditLog",
    async ({ mutate }) => {
      let mutated = false;
      state.onLock = (lock) => {
        if (!mutated && lock === "advisory:program:period") {
          mutated = true;
          mutate();
        }
      };
      const caller = callerFor({
        userId: ADMIN_ID,
        role: "ADMIN",
      });

      await expect(
        caller.program.setSignupWindow({
          audience: "tutor",
          expectedTermId: TERM_ID,
          enabled: true,
          opensAt: null,
          previewUrl: null,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      expect(mutated).toBe(true);
      expect(state.termFindFirstCalls).toBe(0);
      expect(state.txTermAuditCalls).toBe(0);
      expect(state.rootTermAuditCalls).toBe(0);
      expect(state.terms.get(TERM_ID)!.tutorSignupEnabled).toBe(false);
    },
  );

  it.each([
    {
      label: "PRECONDITION_FAILED (missing active term)",
      setup: () => {
        state.terms.clear();
      },
      input: {
        audience: "tutor" as const,
        enabled: true,
        opensAt: null,
        previewUrl: null,
      },
    },
    {
      label: "CONFLICT (mismatched expectedTermId)",
      setup: () => undefined,
      input: {
        audience: "tutor" as const,
        expectedTermId: "stale-term-id",
        enabled: true,
        opensAt: null,
        previewUrl: null,
      },
    },
    {
      label: "BAD_REQUEST (stored closesAt <= opensAt)",
      setup: () => {
        state.terms.get(TERM_ID)!.tutorSignupClosesAt = new Date(
          "2026-09-15T00:00:00.000Z",
        );
      },
      input: {
        audience: "tutor" as const,
        expectedTermId: TERM_ID,
        enabled: true,
        opensAt: new Date("2026-10-01T00:00:00.000Z"),
        previewUrl: null,
      },
    },
  ])(
    "rejects concurrently revoked admin with FORBIDDEN before $label oracle without reading Term",
    async ({ setup, input }) => {
      setup();
      let demoted = false;
      state.onLock = (lock) => {
        if (!demoted && lock === "advisory:program:period") {
          demoted = true;
          state.users.get(ADMIN_ID)!.role = "COORDINATOR";
        }
      };
      const caller = callerFor({
        userId: ADMIN_ID,
        role: "ADMIN",
      });

      await expect(caller.program.setSignupWindow(input)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });

      expect(demoted).toBe(true);
      expect(state.termFindFirstCalls).toBe(0);
      expect(state.txTermAuditCalls).toBe(0);
      expect(state.rootTermAuditCalls).toBe(0);
    },
  );
});
