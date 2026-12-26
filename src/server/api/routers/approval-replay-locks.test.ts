import type { Session } from "next-auth";
import superjson from "superjson";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma, PrismaClient } from "../../../../generated/prisma";
import type * as ApprovalsModule from "~/server/approvals";
import { autoAbsenceCardTuteeIds } from "~/lib/attendance-submission";
import { lockAttendanceSchedule } from "~/server/attendance-schedule-lock";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { databaseScope } from "~/server/db-scope";
import { executionParticipantIdsBatch } from "~/server/participant-execution";
import { participantOwnerIds } from "~/server/recovery/adapters/participant";
import {
  lockCheckpointActorAndProfiles,
  resolveCheckpointProfileLockIds,
} from "~/server/recovery/checkpoint";
import { lockEntity } from "~/server/transactions";

type SyntheticUser = {
  id: string;
  role: Session["role"];
  name: string;
  username: string;
  email: string;
  tutorId: string | null;
  studentId: string | null;
  tutorAccessRevoked: boolean;
  tuteeMember: boolean;
  canTranslate: boolean;
  crewStatus: string | null;
  sessionVersion: number;
  historyAccessRevision: number;
  suspendedAt: Date | null;
  mergedIntoId: string | null;
  recoveryVoidedAt: Date | null;
  mustChangePassword: boolean;
  emailVerifiedAt: Date | null;
  schoolDeparture: { reason: string | null } | null;
  retainedTutorIds?: string[];
  retainedTuteeIds?: string[];
};

type SyntheticApprovalRequest = {
  id: string;
  operation: string;
  requesterId: string;
  requesterName: string;
  payload: unknown;
  targets: Record<string, unknown>;
  fingerprint: string;
  state: "PENDING" | "APPROVED" | "REJECTED" | "CANCELLED";
  createdAt: Date;
  reviewerId?: string | null;
  reviewerName?: string | null;
  reviewNote?: string | null;
  reviewedAt?: Date | null;
};

type SyntheticSession = {
  id: string;
  mergeGroupId: string | null;
  tutees: Array<{
    tuteeId: string;
    status: "PRESENT" | "EXCUSED_ABSENT" | "UNEXCUSED_ABSENT";
  }>;
};

type SyntheticSessionFlag = {
  id: string;
  sessionId: string;
  expected: number;
  observed: number;
};

type SyntheticCard = {
  id: string;
  tuteeId: string;
};

type SyntheticCheckpoint = {
  id: string;
  adapter: string;
  sourceId: string;
  action: { before: unknown };
};

const state = vi.hoisted(() => ({
  locks: [] as string[],
  users: new Map<string, SyntheticUser>(),
  tutors: new Map<
    string,
    {
      id: string;
      email: string;
      personId: string | null;
      historyIdentityRevision: number;
    }
  >(),
  tutees: new Map<
    string,
    { id: string; personId: string | null; historyIdentityRevision: number }
  >(),
  sessions: new Map<string, SyntheticSession>(),
  sessionFlags: new Map<string, SyntheticSessionFlag>(),
  cards: new Map<string, SyntheticCard>(),
  checkpoints: new Map<string, SyntheticCheckpoint>(),
  requests: new Map<string, SyntheticApprovalRequest>(),
  pairings: [] as Array<{
    id: string;
    termId: string;
    tutorId: string;
    tuteeIds: string[];
  }>,
  consolidations: new Map<string, { targetId: string; active: boolean }>(),
  applications: new Map<
    string,
    {
      id: string;
      type: "INITIAL" | "ADDITIONAL_SUBJECT" | "HIGHER_LEVEL";
      status: string;
      email: string;
      promotedTutorId: string | null;
      updatedAt: Date;
    }
  >(),
  registrationCodes: [] as Array<{
    applicationId: string;
    tutorId: string | null;
  }>,
  surveys: new Map<string, { id: string; tuteeId: string; email: string }>(),
  actualProposalTargets: null as null | typeof ApprovalsModule.proposalTargets,
  activeTermId: "term-active-1",
  replayHandlers: {
    decideSessionFlag:
      vi.fn<(input: unknown, session: Session) => Promise<unknown>>(),
    restoreCheckpoint:
      vi.fn<(input: unknown, session: Session) => Promise<unknown>>(),
    setApplicationStatus:
      vi.fn<(input: unknown, session: Session) => Promise<unknown>>(),
    assignInterviewers:
      vi.fn<(input: unknown, session: Session) => Promise<unknown>>(),
    setMemberships:
      vi.fn<(input: unknown, session: Session) => Promise<unknown>>(),
    setCaptcha:
      vi.fn<(input: unknown, session: Session) => Promise<unknown>>(),
    setSignupField:
      vi.fn<(input: unknown, session: Session) => Promise<unknown>>(),
    setSignupContactOptions:
      vi.fn<(input: unknown, session: Session) => Promise<unknown>>(),
  },
  parseProposalSpy: vi.fn<typeof ApprovalsModule.parseProposal>(
    async () => ({}),
  ),
  proposalTargetsSpy: vi.fn<typeof ApprovalsModule.proposalTargets>(
    async (): Promise<Record<string, Prisma.InputJsonValue>> => ({
      snapshot: "unchanged",
    }),
  ),
}));

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/db", () => ({ db: {} }));

vi.mock("~/server/approvals", async (importOriginal) => {
  const actual = await importOriginal<typeof ApprovalsModule>();
  state.actualProposalTargets = actual.proposalTargets;
  return {
    ...actual,
    parseProposal: (...args: Parameters<typeof actual.parseProposal>) =>
      state.parseProposalSpy(...args),
    proposalTargets: (...args: Parameters<typeof actual.proposalTargets>) =>
      state.proposalTargetsSpy(...args),
  };
});

import { fingerprint } from "~/server/approvals";
import {
  registerAppRouterDispatch,
  type RegisteredAppRouter,
} from "~/server/api/dispatch";
import { createTRPCRouter } from "~/server/api/trpc";
import {
  approvalRouter,
  approvalSettingLockKey,
  isIdentityApprovalOperation,
  isPeriodIdentityApprovalOperation,
  resolveApprovalProfileLockIds,
} from "./approval";

const router = createTRPCRouter({ approval: approvalRouter });

registerAppRouterDispatch({
  appRouter: router as unknown as RegisteredAppRouter,
  createCaller: (ctx: { session: Session }) => ({
    admin: {
      decideSessionFlag: (input: unknown) =>
        state.replayHandlers.decideSessionFlag(input, ctx.session),
      setApplicationStatus: (input: unknown) =>
        state.replayHandlers.setApplicationStatus(input, ctx.session),
      assignInterviewers: (input: unknown) =>
        state.replayHandlers.assignInterviewers(input, ctx.session),
      setMemberships: (input: unknown) =>
        state.replayHandlers.setMemberships(input, ctx.session),
    },
    recovery: {
      restoreCheckpoint: (input: unknown) =>
        state.replayHandlers.restoreCheckpoint(input, ctx.session),
    },
    program: {
      setCaptcha: (input: unknown) =>
        state.replayHandlers.setCaptcha(input, ctx.session),
      setSignupField: (input: unknown) =>
        state.replayHandlers.setSignupField(input, ctx.session),
      setSignupContactOptions: (input: unknown) =>
        state.replayHandlers.setSignupContactOptions(input, ctx.session),
    },
  }),
});

function addUser(overrides: Partial<SyntheticUser> & { id: string }) {
  const user: SyntheticUser = {
    role: "ADMIN",
    name: `User ${overrides.id}`,
    username: overrides.id,
    email: `${overrides.id}@example.test`,
    tutorId: null,
    studentId: null,
    tutorAccessRevoked: false,
    tuteeMember: false,
    canTranslate: false,
    crewStatus: null,
    sessionVersion: 0,
    historyAccessRevision: 0,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    mustChangePassword: false,
    emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
    schoolDeparture: null,
    ...overrides,
  };
  state.users.set(user.id, user);
  return user;
}

function makeSession(user: SyntheticUser): Session {
  return {
    user: { id: user.id, name: user.name, email: user.email },
    role: user.role,
    tutorId: user.tutorId,
    sessionVersion: user.sessionVersion,
    historyAccessRevision: user.historyAccessRevision,
    expires: "2099-01-01T00:00:00Z",
  };
}

function matchesStringFilter(
  actual: string | null | undefined,
  filter: unknown,
): boolean {
  if (typeof filter === "string") return actual === filter;
  if (filter && typeof filter === "object" && "in" in filter) {
    const list = (filter as { in: string[] }).in;
    return typeof actual === "string" && list.includes(actual);
  }
  return false;
}

function matchesUserWhere(
  user: SyntheticUser,
  where: Record<string, unknown> | undefined,
): boolean {
  if (!where) return true;
  if ("id" in where && !matchesStringFilter(user.id, where.id)) return false;
  if ("tutorId" in where && !matchesStringFilter(user.tutorId, where.tutorId))
    return false;
  if (
    "studentId" in where &&
    !matchesStringFilter(user.studentId, where.studentId)
  )
    return false;
  return true;
}

function matchesSessionWhere(
  session: SyntheticSession,
  where: Record<string, unknown> | undefined,
): boolean {
  if (!where) return true;
  if ("id" in where && session.id !== where.id) return false;
  if ("mergeGroupId" in where && session.mergeGroupId !== where.mergeGroupId)
    return false;
  if ("OR" in where && Array.isArray(where.OR)) {
    const clauses = where.OR as Array<Record<string, unknown>>;
    return clauses.some((clause) => matchesSessionWhere(session, clause));
  }
  return true;
}

function makeSyntheticDb(): PrismaClient {
  const tx = {
    $executeRaw: vi.fn(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("?");
        if (sql.includes("pg_advisory_xact_lock_shared")) {
          state.locks.push(`advisory-shared:${String(values[0])}`);
        } else if (sql.includes("pg_advisory_xact_lock")) {
          state.locks.push(`advisory:${String(values[0])}`);
        } else if (sql.includes('"UsernameNamespaceGuard"')) {
          state.locks.push("fence:UsernameNamespaceGuard");
        }
        return 1;
      },
    ),
    $queryRaw: vi.fn(
      async (
        strings:
          | TemplateStringsArray
          | { strings?: readonly string[]; values?: unknown[] },
        ...values: unknown[]
      ) => {
        const isTemplate = Array.isArray(strings);
        const sql: string = isTemplate
          ? (strings as readonly string[]).join("?")
          : ((strings as { strings?: readonly string[] }).strings?.join("?") ??
            "");
        const params: unknown[] = isTemplate
          ? values
          : ((strings as { values?: unknown[] }).values ?? []);
        if (sql.includes('FROM "User"') && sql.includes("FOR UPDATE")) {
          state.locks.push(`user-row:FOR UPDATE:${String(params[0])}`);
          return [{ id: params[0] }];
        }
        if (sql.includes('FROM "User"') && sql.includes("FOR SHARE")) {
          state.locks.push(`user-row:FOR SHARE:${String(params[0])}`);
          return [{ id: params[0] }];
        }
        if (
          sql.includes('FROM "TutorApplication"') &&
          sql.includes("FOR UPDATE")
        ) {
          state.locks.push(`app-row:FOR UPDATE:${String(params[0])}`);
          return [{ id: params[0] }];
        }
        if (
          sql.includes('FROM "StudentSurvey"') &&
          sql.includes("FOR UPDATE")
        ) {
          state.locks.push(`survey-row:FOR UPDATE:${String(params[0])}`);
          return [{ id: params[0] }];
        }
        return [];
      },
    ),
    $queryRawUnsafe: vi.fn(async () => []),
    user: {
      findUnique: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        for (const user of state.users.values()) {
          if (matchesUserWhere(user, where)) return { ...user };
        }
        return null;
      }),
      findUniqueOrThrow: vi.fn(
        async ({ where }: { where: Record<string, unknown> }) => {
          for (const user of state.users.values()) {
            if (matchesUserWhere(user, where)) return { ...user };
          }
          throw new Error(`Missing synthetic user: ${JSON.stringify(where)}`);
        },
      ),
      findMany: vi.fn(async ({ where }: { where?: Record<string, unknown> }) => {
        return [...state.users.values()]
          .filter((user) => matchesUserWhere(user, where))
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((user) => ({ ...user }));
      }),
    },
    tutor: {
      findUnique: vi.fn(
        async ({ where }: { where: { id?: string; email?: string } }) => {
          if (where.id) {
            const tutor = state.tutors.get(where.id);
            return tutor ? { ...tutor } : null;
          }
          if (where.email) {
            for (const tutor of state.tutors.values()) {
              if (tutor.email.toLowerCase() === where.email.toLowerCase()) {
                return { ...tutor };
              }
            }
          }
          return null;
        },
      ),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const tutor = state.tutors.get(where.id);
        if (!tutor) throw new Error(`Missing synthetic tutor: ${where.id}`);
        return { ...tutor };
      }),
    },
    tutorApplication: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const app = state.applications.get(where.id);
        return app ? { ...app } : null;
      }),
    },
    registrationCode: {
      findMany: vi.fn(
        async ({ where }: { where?: { applicationId?: string } }) =>
          state.registrationCodes.filter(
            (row) =>
              !where?.applicationId ||
              row.applicationId === where.applicationId,
          ),
      ),
    },
    studentSurvey: {
      findUnique: vi.fn(async ({ where }: { where: { tuteeId?: string } }) => {
        if (!where.tuteeId) return null;
        const survey = state.surveys.get(where.tuteeId);
        return survey ? { ...survey } : null;
      }),
      findMany: vi.fn(async () => []),
    },
    tutee: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const tutee = state.tutees.get(where.id);
        return tutee ? { ...tutee } : null;
      }),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const tutee = state.tutees.get(where.id);
        if (!tutee) throw new Error(`Missing synthetic tutee: ${where.id}`);
        return { ...tutee };
      }),
    },
    person: {
      findUnique: vi.fn(async () => null),
    },
    historyRowOwnership: {
      findUnique: vi.fn(async () => null),
    },
    personCombineReceipt: {
      findMany: vi.fn(async () => []),
    },
    tutorProfileOwnership: {
      findMany: vi.fn(
        async ({ where }: { where: { tutorId?: { in: string[] } } }) => {
          const tutorIds = where.tutorId?.in ?? [];
          const rows: Array<{ userId: string; tutorId: string }> = [];
          for (const user of state.users.values()) {
            for (const tutorId of user.retainedTutorIds ?? []) {
              if (tutorIds.includes(tutorId))
                rows.push({ userId: user.id, tutorId });
            }
          }
          return rows;
        },
      ),
      findUnique: vi.fn(async ({ where }: { where: { tutorId: string } }) => {
        for (const user of state.users.values()) {
          if ((user.retainedTutorIds ?? []).includes(where.tutorId)) {
            return { userId: user.id, tutorId: where.tutorId, revision: 1 };
          }
        }
        return null;
      }),
    },
    studentProfileOwnership: {
      findMany: vi.fn(
        async ({
          where,
        }: {
          where: { userId?: string; tuteeId?: { in: string[] } };
        }) => {
          const rows: Array<{ userId: string; tuteeId: string }> = [];
          for (const user of state.users.values()) {
            if (where.userId && user.id !== where.userId) continue;
            for (const tuteeId of user.retainedTuteeIds ?? []) {
              if (where.tuteeId?.in && !where.tuteeId.in.includes(tuteeId))
                continue;
              rows.push({ userId: user.id, tuteeId });
            }
          }
          return rows;
        },
      ),
      findUnique: vi.fn(async ({ where }: { where: { tuteeId: string } }) => {
        for (const user of state.users.values()) {
          if ((user.retainedTuteeIds ?? []).includes(where.tuteeId)) {
            return { userId: user.id, tuteeId: where.tuteeId, revision: 1 };
          }
        }
        return null;
      }),
    },
    sessionFlag: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const flag = state.sessionFlags.get(where.id);
        if (!flag) return null;
        const session = state.sessions.get(flag.sessionId);
        return {
          ...flag,
          session: session
            ? { id: session.id, mergeGroupId: session.mergeGroupId }
            : null,
        };
      }),
    },
    session: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const session = state.sessions.get(where.id);
        return session ? { ...session } : null;
      }),
      findMany: vi.fn(async ({ where }: { where?: Record<string, unknown> }) => {
        return [...state.sessions.values()]
          .filter((session) => matchesSessionWhere(session, where))
          .map((session) => ({
            ...session,
            tutees: session.tutees.map((row) => ({ ...row })),
          }));
      }),
    },
    sessionTutee: {
      findMany: vi.fn(
        async ({
          where,
        }: {
          where?: { session?: Record<string, unknown> };
        }) => {
          const rows: Array<{
            tuteeId: string;
            status: "PRESENT" | "EXCUSED_ABSENT" | "UNEXCUSED_ABSENT";
          }> = [];
          for (const session of state.sessions.values()) {
            if (matchesSessionWhere(session, where?.session)) {
              for (const row of session.tutees) rows.push({ ...row });
            }
          }
          return rows;
        },
      ),
    },
    disciplinaryCard: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const card = state.cards.get(where.id);
        return card ? { ...card } : null;
      }),
    },
    recoveryCheckpoint: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const cp = state.checkpoints.get(where.id);
        return cp ? { ...cp, action: { before: cp.action.before } } : null;
      }),
    },
    participantConsolidation: {
      findUnique: vi.fn(
        async ({
          where,
        }: {
          where: { kind_sourceId: { kind: string; sourceId: string } };
        }) => {
          const entry = state.consolidations.get(
            `${where.kind_sourceId.kind}:${where.kind_sourceId.sourceId}`,
          );
          return entry ? { ...entry } : null;
        },
      ),
      findMany: vi.fn(
        async ({ where }: { where?: { kind?: string; active?: boolean } }) => {
          const rows: Array<{ sourceId: string; targetId: string }> = [];
          for (const [key, entry] of state.consolidations.entries()) {
            const [kind, sourceId] = key.split(":");
            if (where?.kind && kind !== where.kind) continue;
            if (where?.active !== undefined && entry.active !== where.active)
              continue;
            rows.push({ sourceId: sourceId!, targetId: entry.targetId });
          }
          return rows;
        },
      ),
    },
    term: {
      findFirst: vi.fn(async () => ({ id: state.activeTermId })),
    },
    pairing: {
      findMany: vi.fn(
        async ({
          where,
        }: {
          where: {
            termId?: string;
            tutorId?: string;
            tutees?: { some: { tuteeId: string } };
          };
        }) =>
          state.pairings
            .filter((p) => {
              if (where.termId && p.termId !== where.termId) return false;
              if (where.tutorId && p.tutorId !== where.tutorId) return false;
              if (
                where.tutees?.some.tuteeId &&
                !p.tuteeIds.includes(where.tutees.some.tuteeId)
              )
                return false;
              return true;
            })
            .map((p) => ({
              tutorId: p.tutorId,
              tutees: p.tuteeIds.map((tuteeId) => ({ tuteeId })),
            })),
      ),
    },
    approvalRequest: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const req = state.requests.get(where.id);
        return req ? { ...req } : null;
      }),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const req = state.requests.get(where.id);
        if (!req) throw new Error(`Missing approvalRequest ${where.id}`);
        return { ...req };
      }),
      update: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: Partial<SyntheticApprovalRequest>;
        }) => {
          const req = state.requests.get(where.id);
          if (!req) throw new Error(`Missing approvalRequest ${where.id}`);
          const updated = { ...req, ...data };
          state.requests.set(where.id, updated);
          return { ...updated };
        },
      ),
    },
    auditLog: {
      create: vi.fn(async () => ({ id: "audit-1" })),
    },
    notification: {
      create: vi.fn(async () => ({ id: "notif-1" })),
    },
  };

  return {
    ...tx,
    $transaction: vi.fn(
      async <T>(callback: (client: typeof tx) => Promise<T>): Promise<T> =>
        callback(tx),
    ),
  } as unknown as PrismaClient;
}

function createCallerFor(db: PrismaClient, user: SyntheticUser) {
  return router.createCaller({
    db,
    headers: new Headers(),
    session: makeSession(user),
  });
}

function seedPendingRequest(params: {
  id: string;
  operation: string;
  requesterId: string;
  payloadValue: unknown;
}) {
  const targets: Record<string, unknown> = { snapshot: "unchanged" };
  const req: SyntheticApprovalRequest = {
    id: params.id,
    operation: params.operation,
    requesterId: params.requesterId,
    requesterName: `Requester ${params.requesterId}`,
    payload: superjson.serialize(params.payloadValue),
    targets,
    fingerprint: fingerprint(targets),
    state: "PENDING",
    createdAt: new Date("2026-04-01T12:00:00Z"),
  };
  state.requests.set(req.id, req);
  return req;
}

/**
 * Verifies canonical approval replay lock discipline across the full transaction:
 * - Optional `attendance-schedule` strictly precedes `program:period`.
 * - Optional `program:period` strictly precedes `identity:username-namespace`.
 * - Optional setting lock strictly follows `identity:username-namespace` and
 *   strictly precedes all `User` row locks and `approval:<id>`.
 * - Every `account-profile:*` lock acquired anywhere (including during replay)
 *   was already pre-locked before `approval:<id>` in sorted ascending order and
 *   strictly before all `User` row locks.
 * - Upfront `User` row locks are in sorted ascending ID order.
 * - Zero `User FOR SHARE` -> `User FOR UPDATE` self-upgrades occur anywhere.
 * - Zero new `attendance-schedule`, `program:period`, setting, or
 *   `account-profile:*` locks are introduced after their canonical tier.
 */
function assertCanonicalReplayLocks(params: {
  approvalId: string;
  expectAttendanceSchedule?: boolean;
  expectPeriodLock?: boolean;
  expectSettingLock?: string;
  expectedProfileIds: readonly string[];
}) {
  const approvalLock = `advisory:approval:${params.approvalId}`;
  const approvalIdx = state.locks.indexOf(approvalLock);
  expect(approvalIdx).toBeGreaterThan(-1);

  const beforeApproval = state.locks.slice(0, approvalIdx);
  const afterApproval = state.locks.slice(approvalIdx + 1);

  const namespaceIdx = beforeApproval.indexOf(
    "advisory:identity:username-namespace",
  );
  expect(namespaceIdx).toBeGreaterThan(-1);

  if (params.expectAttendanceSchedule) {
    const scheduleIdx = beforeApproval.indexOf(
      "advisory-shared:attendance:catalogue-propagation",
    );
    expect(scheduleIdx).toBeGreaterThan(-1);
    const periodIdx = beforeApproval.indexOf("advisory:program:period");
    expect(periodIdx).toBeGreaterThan(scheduleIdx);
  }

  if (params.expectPeriodLock) {
    const periodIdx = beforeApproval.indexOf("advisory:program:period");
    expect(periodIdx).toBeGreaterThan(-1);
    expect(periodIdx).toBeLessThan(namespaceIdx);
  } else {
    // If period was not pre-locked before namespace, replay must never acquire it later.
    expect(state.locks).not.toContain("advisory:program:period");
  }

  const firstPreUserIdx = beforeApproval.findIndex((entry) =>
    entry.startsWith("user-row:"),
  );
  expect(firstPreUserIdx).toBeGreaterThan(namespaceIdx);

  if (params.expectSettingLock) {
    const settingLock = `advisory:${params.expectSettingLock}`;
    const settingIdx = beforeApproval.indexOf(settingLock);
    expect(settingIdx).toBeGreaterThan(namespaceIdx);
    expect(settingIdx).toBeLessThan(firstPreUserIdx);
  }

  const prelockedProfiles = beforeApproval
    .filter((entry) => entry.startsWith("advisory:account-profile:"))
    .map((entry) => entry.slice("advisory:account-profile:".length));
  const prelockedProfileSet = new Set(prelockedProfiles);

  expect(prelockedProfiles).toEqual([...prelockedProfiles].sort());
  for (const id of params.expectedProfileIds) {
    expect(prelockedProfileSet.has(id)).toBe(true);
  }

  const lastPreProfileIdx = beforeApproval.reduce(
    (max, entry, idx) =>
      entry.startsWith("advisory:account-profile:") ? idx : max,
    -1,
  );
  if (lastPreProfileIdx !== -1) {
    expect(lastPreProfileIdx).toBeGreaterThan(namespaceIdx);
    expect(lastPreProfileIdx).toBeLessThan(firstPreUserIdx);
  }

  const preUserIds = beforeApproval
    .filter((entry) => entry.startsWith("user-row:"))
    .map((entry) => entry.replace(/^user-row:FOR (?:UPDATE|SHARE):/, ""));
  expect(preUserIds).toEqual([...preUserIds].sort());

  // Zero new account-profile:* locks may be introduced after approval:<id>.
  for (const entry of afterApproval) {
    if (entry.startsWith("advisory:account-profile:")) {
      const id = entry.slice("advisory:account-profile:".length);
      expect(
        prelockedProfileSet.has(id),
        `account-profile:${id} was acquired after ${approvalLock} without being pre-locked upfront`,
      ).toBe(true);
    }
    if (
      entry === "advisory:program:period" &&
      !beforeApproval.includes("advisory:program:period")
    ) {
      throw new Error(
        `program:period was acquired after ${approvalLock} without being pre-locked before username-namespace`,
      );
    }
    if (
      entry === "advisory-shared:attendance:catalogue-propagation" &&
      !beforeApproval.includes(
        "advisory-shared:attendance:catalogue-propagation",
      )
    ) {
      throw new Error(
        `attendance:catalogue-propagation was acquired after ${approvalLock} without being pre-locked before program:period`,
      );
    }
    if (
      (entry === "advisory:program:captcha" ||
        entry === "advisory:signup-fields") &&
      !beforeApproval.includes(entry)
    ) {
      throw new Error(
        `${entry} was acquired after ${approvalLock} without being pre-locked before User FOR SHARE`,
      );
    }
  }

  // Zero User FOR SHARE -> FOR UPDATE self-upgrades anywhere in the transaction.
  const firstUserMode = new Map<string, "SHARE" | "UPDATE">();
  for (const entry of state.locks) {
    const match = /^user-row:FOR (SHARE|UPDATE):(.+)$/.exec(entry);
    if (!match) continue;
    const mode = match[1] as "SHARE" | "UPDATE";
    const userId = match[2]!;
    const existing = firstUserMode.get(userId);
    if (!existing) {
      firstUserMode.set(userId, mode);
    } else if (existing === "SHARE" && mode === "UPDATE") {
      throw new Error(
        `User row lock self-upgrade detected for ${userId}: FOR SHARE -> FOR UPDATE`,
      );
    }
  }
}

beforeEach(() => {
  state.locks = [];
  state.users.clear();
  state.tutors.clear();
  state.tutees.clear();
  state.sessions.clear();
  state.sessionFlags.clear();
  state.cards.clear();
  state.checkpoints.clear();
  state.requests.clear();
  state.pairings = [];
  state.consolidations.clear();
  state.applications.clear();
  state.registrationCodes = [];
  state.surveys.clear();
  state.activeTermId = "term-active-1";
  state.replayHandlers.decideSessionFlag.mockReset();
  state.replayHandlers.restoreCheckpoint.mockReset();
  state.replayHandlers.setApplicationStatus.mockReset();
  state.replayHandlers.assignInterviewers.mockReset();
  state.replayHandlers.setCaptcha.mockReset();
  state.replayHandlers.setSignupField.mockReset();
  state.replayHandlers.setSignupContactOptions.mockReset();
  state.parseProposalSpy.mockReset();
  state.parseProposalSpy.mockResolvedValue({});
  state.proposalTargetsSpy.mockReset();
  state.proposalTargetsSpy.mockResolvedValue({ snapshot: "unchanged" });
});

describe("#1283: approval.decide replay of admin.decideSessionFlag lock ordering", () => {
  it("classifies admin.decideSessionFlag in both IDENTITY and PERIOD_IDENTITY approval sets", () => {
    expect(isIdentityApprovalOperation("admin.decideSessionFlag")).toBe(true);
    expect(isPeriodIdentityApprovalOperation("admin.decideSessionFlag")).toBe(
      true,
    );
  });

  it("pre-locks program:period -> username-namespace -> account-profile:* -> User FOR UPDATE/SHARE before approval:<id> when dismissing a submission-warning flag across a merged block with consolidated tutees", async () => {
    const db = makeSyntheticDb();
    const rawOwner = addUser({
      id: "a-raw-absent-owner",
      role: "STUDENT",
      studentId: "tutee-raw-1",
    });
    const execOwner = addUser({
      id: "b-exec-absent-owner",
      role: "STUDENT",
      retainedTuteeIds: ["tutee-exec-1"],
    });
    const reviewer = addUser({
      id: "m-admin-reviewer",
      role: "ADMIN",
    });
    const pairingTutor = addUser({
      id: "p-pairing-tutor",
      role: "TUTOR",
      tutorId: "tutor-active-1",
    });
    const presentOwner = addUser({
      id: "q-present-owner",
      role: "STUDENT",
      studentId: "tutee-present-1",
    });
    const requester = addUser({
      id: "z-coord-requester",
      role: "COORDINATOR",
    });

    state.tutors.set("tutor-active-1", {
      id: "tutor-active-1",
      email: pairingTutor.email,
      personId: null,
      historyIdentityRevision: 0,
    });
    state.tutees.set("tutee-raw-1", {
      id: "tutee-raw-1",
      personId: null,
      historyIdentityRevision: 0,
    });
    state.tutees.set("tutee-exec-1", {
      id: "tutee-exec-1",
      personId: null,
      historyIdentityRevision: 0,
    });
    state.tutees.set("tutee-present-1", {
      id: "tutee-present-1",
      personId: null,
      historyIdentityRevision: 0,
    });
    state.consolidations.set("TUTEE:tutee-raw-1", {
      targetId: "tutee-exec-1",
      active: true,
    });
    state.pairings.push({
      id: "pairing-1",
      termId: "term-active-1",
      tutorId: "tutor-active-1",
      tuteeIds: ["tutee-exec-1"],
    });

    // Merged session block: primary session has PRESENT tutee, merged child has UNEXCUSED_ABSENT tutee.
    state.sessions.set("sess-primary", {
      id: "sess-primary",
      mergeGroupId: "sess-primary",
      tutees: [{ tuteeId: "tutee-present-1", status: "PRESENT" }],
    });
    state.sessions.set("sess-child", {
      id: "sess-child",
      mergeGroupId: "sess-primary",
      tutees: [{ tuteeId: "tutee-raw-1", status: "UNEXCUSED_ABSENT" }],
    });
    state.sessionFlags.set("flag-warn-1", {
      id: "flag-warn-1",
      sessionId: "sess-primary",
      expected: -1,
      observed: -1,
    });

    const payloadValue = { flagId: "flag-warn-1", action: "DISMISS" as const };
    const resolved = await resolveApprovalProfileLockIds(
      db,
      "admin.decideSessionFlag",
      superjson.serialize(payloadValue),
      [],
      reviewer.id,
      requester.id,
    );
    expect(resolved).toEqual(
      [rawOwner.id, execOwner.id, pairingTutor.id].sort(),
    );
    expect(resolved).not.toContain(presentOwner.id);

    // Simulate admin.decideSessionFlag's exact downstream lock sequence.
    state.replayHandlers.decideSessionFlag.mockImplementation(
      async (input, session) => {
        const tx = databaseScope.getStore();
        if (!tx) throw new Error("Missing transaction scope");
        const { flagId } = input as { flagId: string };
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        const ref = await tx.sessionFlag.findUnique({
          where: { id: flagId },
          select: {
            sessionId: true,
            expected: true,
            observed: true,
            session: { select: { id: true, mergeGroupId: true } },
          },
        });
        const primaryId = ref!.session.mergeGroupId ?? ref!.session.id;
        const blockTutees = await tx.sessionTutee.findMany({
          where: {
            session: { OR: [{ id: primaryId }, { mergeGroupId: primaryId }] },
          },
          select: { tuteeId: true, status: true },
        });
        const absentIds = autoAbsenceCardTuteeIds({
          tutorStatus: "PRESENT",
          tutees: blockTutees,
          overlappingReviewHold: false,
        }).sort();
        const execMap = await executionParticipantIdsBatch(
          tx,
          "TUTEE",
          absentIds,
        );
        const lockTutees = [
          ...new Set([
            ...absentIds,
            ...absentIds.map((id) => execMap.get(id) ?? id),
          ]),
        ].sort();
        const ownerIds = new Set<string>();
        for (const tuteeId of lockTutees) {
          for (const ownerId of await participantOwnerIds(tx, "TUTEE", tuteeId))
            ownerIds.add(ownerId);
        }
        await lockCheckpointActorAndProfiles(tx, session.user.id, [
          ...ownerIds,
        ]);
        await lockEntity(tx, `session-flag:${primaryId}`);
        return { ok: true };
      },
    );

    const req = seedPendingRequest({
      id: "req-flag-dismiss-1",
      operation: "admin.decideSessionFlag",
      requesterId: requester.id,
      payloadValue,
    });

    await createCallerFor(db, reviewer).approval.decide({
      id: req.id,
      approve: true,
      note: "Approving submission-warning dismissal",
    });

    expect(state.replayHandlers.decideSessionFlag).toHaveBeenCalledTimes(1);
    assertCanonicalReplayLocks({
      approvalId: req.id,
      expectPeriodLock: true,
      expectedProfileIds: [rawOwner.id, execOwner.id, pairingTutor.id],
    });
  });

  it("pre-locks reviewer and requester FOR UPDATE without self-upgrade when both own candidate absent tutee profiles", async () => {
    const db = makeSyntheticDb();
    const reviewer = addUser({
      id: "c-admin-reviewer",
      role: "ADMIN",
      studentId: "tutee-reviewer-owned",
    });
    const requester = addUser({
      id: "k-coord-requester",
      role: "COORDINATOR",
      retainedTuteeIds: ["tutee-requester-exec"],
    });

    state.tutees.set("tutee-reviewer-owned", {
      id: "tutee-reviewer-owned",
      personId: null,
      historyIdentityRevision: 0,
    });
    state.tutees.set("tutee-requester-raw", {
      id: "tutee-requester-raw",
      personId: null,
      historyIdentityRevision: 0,
    });
    state.tutees.set("tutee-requester-exec", {
      id: "tutee-requester-exec",
      personId: null,
      historyIdentityRevision: 0,
    });
    state.consolidations.set("TUTEE:tutee-requester-raw", {
      targetId: "tutee-requester-exec",
      active: true,
    });
    state.sessions.set("sess-overlap", {
      id: "sess-overlap",
      mergeGroupId: null,
      tutees: [
        { tuteeId: "tutee-reviewer-owned", status: "UNEXCUSED_ABSENT" },
        { tuteeId: "tutee-requester-raw", status: "UNEXCUSED_ABSENT" },
      ],
    });
    state.sessionFlags.set("flag-overlap", {
      id: "flag-overlap",
      sessionId: "sess-overlap",
      expected: -1,
      observed: 0,
    });

    state.replayHandlers.decideSessionFlag.mockImplementation(
      async (_input, session) => {
        const tx = databaseScope.getStore()!;
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await lockCheckpointActorAndProfiles(tx, session.user.id, [
          reviewer.id,
          requester.id,
        ]);
        await lockEntity(tx, "session-flag:sess-overlap");
        return { ok: true };
      },
    );

    const req = seedPendingRequest({
      id: "req-flag-overlap",
      operation: "admin.decideSessionFlag",
      requesterId: requester.id,
      payloadValue: { flagId: "flag-overlap", action: "DISMISS" },
    });

    await createCallerFor(db, reviewer).approval.decide({
      id: req.id,
      approve: true,
      note: "Approving flag where reviewer and requester own absent tutees",
    });

    expect(state.replayHandlers.decideSessionFlag).toHaveBeenCalledTimes(1);
    assertCanonicalReplayLocks({
      approvalId: req.id,
      expectPeriodLock: true,
      expectedProfileIds: [reviewer.id, requester.id],
    });
    // Both reviewer and requester must be locked FOR UPDATE directly, never FOR SHARE.
    expect(state.locks).toContain(`user-row:FOR UPDATE:${reviewer.id}`);
    expect(state.locks).toContain(`user-row:FOR UPDATE:${requester.id}`);
    expect(state.locks).not.toContain(`user-row:FOR SHARE:${reviewer.id}`);
    expect(state.locks).not.toContain(`user-row:FOR SHARE:${requester.id}`);
  });

  it("keeps program:period -> username-namespace order without spurious profile locks for non-DISMISS or crew-check flags", async () => {
    const db = makeSyntheticDb();
    const tuteeOwner = addUser({
      id: "a-tutee-owner",
      role: "STUDENT",
      studentId: "tutee-1",
    });
    const reviewer = addUser({ id: "m-admin", role: "ADMIN" });
    const requester = addUser({ id: "z-coord", role: "COORDINATOR" });

    state.tutees.set("tutee-1", {
      id: "tutee-1",
      personId: null,
      historyIdentityRevision: 0,
    });
    state.sessions.set("sess-crew", {
      id: "sess-crew",
      mergeGroupId: null,
      tutees: [{ tuteeId: "tutee-1", status: "UNEXCUSED_ABSENT" }],
    });
    state.sessionFlags.set("flag-crew", {
      id: "flag-crew",
      sessionId: "sess-crew",
      expected: 2,
      observed: 1,
    });
    state.sessionFlags.set("flag-warn-non-dismiss", {
      id: "flag-warn-non-dismiss",
      sessionId: "sess-crew",
      expected: -1,
      observed: -1,
    });

    expect(
      await resolveApprovalProfileLockIds(
        db,
        "admin.decideSessionFlag",
        superjson.serialize({ flagId: "flag-crew", action: "DISMISS" }),
        [],
        reviewer.id,
        requester.id,
      ),
    ).toEqual([]);
    expect(
      await resolveApprovalProfileLockIds(
        db,
        "admin.decideSessionFlag",
        superjson.serialize({ flagId: "flag-warn-non-dismiss", action: "WARN" }),
        [],
        reviewer.id,
        requester.id,
      ),
    ).toEqual([]);
    expect(tuteeOwner.id).toBe("a-tutee-owner");

    state.replayHandlers.decideSessionFlag.mockImplementation(async () => {
      const tx = databaseScope.getStore()!;
      await lockEntity(tx, "session-flag:sess-crew");
      return { ok: true };
    });

    const req = seedPendingRequest({
      id: "req-flag-warn",
      operation: "admin.decideSessionFlag",
      requesterId: requester.id,
      payloadValue: { flagId: "flag-warn-non-dismiss", action: "WARN" },
    });
    await createCallerFor(db, reviewer).approval.decide({
      id: req.id,
      approve: true,
      note: "Issuing warning on flag",
    });

    assertCanonicalReplayLocks({
      approvalId: req.id,
      expectPeriodLock: true,
      expectedProfileIds: [],
    });
  });
});

describe("#1308: approval.decide replay of CARD and ATTENDANCE checkpoint restores", () => {
  it("pre-locks CARD checkpoint tutee + consolidated + active-pairing owners (including reviewer/requester overlap) before approval:<id>", async () => {
    const db = makeSyntheticDb();
    const reviewer = addUser({
      id: "b-admin-reviewer",
      role: "ADMIN",
      tutorId: "tutor-card-1",
    });
    const requester = addUser({
      id: "d-coord-requester",
      role: "COORDINATOR",
      retainedTuteeIds: ["tutee-card-exec"],
    });
    const rawOwner = addUser({
      id: "a-card-raw-owner",
      role: "STUDENT",
      studentId: "tutee-card-raw",
    });

    state.tutors.set("tutor-card-1", {
      id: "tutor-card-1",
      email: reviewer.email,
      personId: null,
      historyIdentityRevision: 0,
    });
    state.tutees.set("tutee-card-raw", {
      id: "tutee-card-raw",
      personId: null,
      historyIdentityRevision: 0,
    });
    state.tutees.set("tutee-card-exec", {
      id: "tutee-card-exec",
      personId: null,
      historyIdentityRevision: 0,
    });
    state.consolidations.set("TUTEE:tutee-card-raw", {
      targetId: "tutee-card-exec",
      active: true,
    });
    state.pairings.push({
      id: "pairing-card-1",
      termId: "term-active-1",
      tutorId: "tutor-card-1",
      tuteeIds: ["tutee-card-exec"],
    });
    state.cards.set("card-1", { id: "card-1", tuteeId: "tutee-card-raw" });
    state.checkpoints.set("cp-card-1", {
      id: "cp-card-1",
      adapter: "CARD",
      sourceId: "card-1",
      action: { before: {} },
    });

    const payloadValue = {
      checkpointId: "cp-card-1",
      expectedFingerprint: "a".repeat(64),
      clientKey: "11111111-1111-4111-8111-111111111111",
      reason: "Restore disciplinary card review",
    };

    const directExpected = await resolveCheckpointProfileLockIds(
      db,
      "CARD",
      "card-1",
      {},
      reviewer.id,
    );
    const approvalResolved = await resolveApprovalProfileLockIds(
      db,
      "recovery.restoreCheckpoint",
      superjson.serialize(payloadValue),
      [],
      reviewer.id,
      requester.id,
    );
    expect(approvalResolved).toEqual(directExpected);
    expect(approvalResolved).toEqual(
      [rawOwner.id, reviewer.id, requester.id].sort(),
    );

    // Simulate applyRecoveryCheckpoint's exact lock acquisition sequence for CARD.
    state.replayHandlers.restoreCheckpoint.mockImplementation(
      async (input, session) => {
        const tx = databaseScope.getStore()!;
        const { checkpointId } = input as { checkpointId: string };
        const cp = state.checkpoints.get(checkpointId)!;
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        const ownerIds = await resolveCheckpointProfileLockIds(
          tx,
          "CARD",
          cp.sourceId,
          cp.action.before,
          session.user.id,
        );
        await lockCheckpointActorAndProfiles(tx, session.user.id, ownerIds);
        return { restored: true };
      },
    );

    const req = seedPendingRequest({
      id: "req-restore-card-1",
      operation: "recovery.restoreCheckpoint",
      requesterId: requester.id,
      payloadValue,
    });

    await createCallerFor(db, reviewer).approval.decide({
      id: req.id,
      approve: true,
      note: "Approving CARD checkpoint restore",
      ticket: "fresh-reviewer-ticket",
    });

    expect(state.replayHandlers.restoreCheckpoint).toHaveBeenCalledTimes(1);
    assertCanonicalReplayLocks({
      approvalId: req.id,
      expectPeriodLock: true,
      expectedProfileIds: [rawOwner.id, reviewer.id, requester.id],
    });
    expect(state.locks).not.toContain(`user-row:FOR SHARE:${reviewer.id}`);
    expect(state.locks).not.toContain(`user-row:FOR SHARE:${requester.id}`);
  });

  it("pre-locks attendance-schedule -> program:period -> username-namespace -> account-profile:* -> User FOR UPDATE/SHARE before approval:<id> for ATTENDANCE checkpoint restores", async () => {
    const db = makeSyntheticDb();
    const reviewer = addUser({
      id: "m-admin-reviewer",
      role: "ADMIN",
      studentId: "tutee-att-reviewer",
    });
    const requester = addUser({
      id: "z-coord-requester",
      role: "COORDINATOR",
      retainedTuteeIds: ["tutee-att-exec"],
    });
    const coTuteeOwner = addUser({
      id: "a-att-cotutee-owner",
      role: "STUDENT",
      studentId: "tutee-att-cotutee",
    });

    state.tutees.set("tutee-att-reviewer", {
      id: "tutee-att-reviewer",
      personId: null,
      historyIdentityRevision: 0,
    });
    state.tutees.set("tutee-att-raw", {
      id: "tutee-att-raw",
      personId: null,
      historyIdentityRevision: 0,
    });
    state.tutees.set("tutee-att-exec", {
      id: "tutee-att-exec",
      personId: null,
      historyIdentityRevision: 0,
    });
    state.tutees.set("tutee-att-cotutee", {
      id: "tutee-att-cotutee",
      personId: null,
      historyIdentityRevision: 0,
    });
    state.consolidations.set("TUTEE:tutee-att-raw", {
      targetId: "tutee-att-exec",
      active: true,
    });
    state.pairings.push({
      id: "pairing-att-1",
      termId: "term-active-1",
      tutorId: "tutor-unowned",
      tuteeIds: ["tutee-att-exec", "tutee-att-cotutee"],
    });

    state.sessions.set("sess-att-primary", {
      id: "sess-att-primary",
      mergeGroupId: "sess-att-primary",
      tutees: [{ tuteeId: "tutee-att-reviewer", status: "PRESENT" }],
    });
    state.sessions.set("sess-att-child", {
      id: "sess-att-child",
      mergeGroupId: "sess-att-primary",
      tutees: [{ tuteeId: "tutee-att-raw", status: "UNEXCUSED_ABSENT" }],
    });
    state.checkpoints.set("cp-att-1", {
      id: "cp-att-1",
      adapter: "ATTENDANCE",
      sourceId: "sess-att-child",
      action: { before: {} },
    });

    const payloadValue = {
      checkpointId: "cp-att-1",
      expectedFingerprint: "b".repeat(64),
      clientKey: "22222222-2222-4222-8222-222222222222",
      reason: "Restore merged attendance block",
    };

    const directExpected = await resolveCheckpointProfileLockIds(
      db,
      "ATTENDANCE",
      "sess-att-child",
      {},
      reviewer.id,
    );
    const approvalResolved = await resolveApprovalProfileLockIds(
      db,
      "recovery.restoreCheckpoint",
      superjson.serialize(payloadValue),
      [],
      reviewer.id,
      requester.id,
    );
    expect(approvalResolved).toEqual(directExpected);
    expect(approvalResolved).toEqual(
      [coTuteeOwner.id, reviewer.id, requester.id].sort(),
    );

    // Simulate applyRecoveryCheckpoint's exact lock acquisition sequence for ATTENDANCE.
    state.replayHandlers.restoreCheckpoint.mockImplementation(
      async (input, session) => {
        const tx = databaseScope.getStore()!;
        const { checkpointId } = input as { checkpointId: string };
        const cp = state.checkpoints.get(checkpointId)!;
        await lockAttendanceSchedule(tx);
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        const ownerIds = await resolveCheckpointProfileLockIds(
          tx,
          "ATTENDANCE",
          cp.sourceId,
          cp.action.before,
          session.user.id,
        );
        await lockCheckpointActorAndProfiles(tx, session.user.id, ownerIds);
        return { restored: true };
      },
    );

    const req = seedPendingRequest({
      id: "req-restore-att-1",
      operation: "recovery.restoreCheckpoint",
      requesterId: requester.id,
      payloadValue,
    });

    await createCallerFor(db, reviewer).approval.decide({
      id: req.id,
      approve: true,
      note: "Approving ATTENDANCE checkpoint restore",
      ticket: "fresh-reviewer-ticket",
    });

    expect(state.replayHandlers.restoreCheckpoint).toHaveBeenCalledTimes(1);
    assertCanonicalReplayLocks({
      approvalId: req.id,
      expectAttendanceSchedule: true,
      expectPeriodLock: true,
      expectedProfileIds: [coTuteeOwner.id, reviewer.id, requester.id],
    });
    expect(state.locks).not.toContain(`user-row:FOR SHARE:${reviewer.id}`);
    expect(state.locks).not.toContain(`user-row:FOR SHARE:${requester.id}`);
  });

  it("locks non-owner reviewer/requester FOR SHARE and target tutee owners FOR UPDATE in sorted order for CARD checkpoint restores", async () => {
    const db = makeSyntheticDb();
    const reviewer = addUser({ id: "a-admin-reviewer", role: "ADMIN" });
    const targetOwner = addUser({
      id: "m-student-owner",
      role: "STUDENT",
      studentId: "tutee-card-distinct",
    });
    const requester = addUser({ id: "z-coord-requester", role: "COORDINATOR" });

    state.tutees.set("tutee-card-distinct", {
      id: "tutee-card-distinct",
      personId: null,
      historyIdentityRevision: 0,
    });
    state.cards.set("card-distinct", {
      id: "card-distinct",
      tuteeId: "tutee-card-distinct",
    });
    state.checkpoints.set("cp-card-distinct", {
      id: "cp-card-distinct",
      adapter: "CARD",
      sourceId: "card-distinct",
      action: { before: {} },
    });

    const payloadValue = {
      checkpointId: "cp-card-distinct",
      expectedFingerprint: "c".repeat(64),
      clientKey: "33333333-3333-4333-8333-333333333333",
      reason: "Restore distinct card review",
    };

    state.replayHandlers.restoreCheckpoint.mockImplementation(
      async (input, session) => {
        const tx = databaseScope.getStore()!;
        const { checkpointId } = input as { checkpointId: string };
        const cp = state.checkpoints.get(checkpointId)!;
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        const ownerIds = await resolveCheckpointProfileLockIds(
          tx,
          "CARD",
          cp.sourceId,
          cp.action.before,
          session.user.id,
        );
        await lockCheckpointActorAndProfiles(tx, session.user.id, ownerIds);
        return { restored: true };
      },
    );

    const req = seedPendingRequest({
      id: "req-restore-card-distinct",
      operation: "recovery.restoreCheckpoint",
      requesterId: requester.id,
      payloadValue,
    });

    await createCallerFor(db, reviewer).approval.decide({
      id: req.id,
      approve: true,
      note: "Approving CARD checkpoint restore with distinct reviewer",
      ticket: "fresh-reviewer-ticket",
    });

    assertCanonicalReplayLocks({
      approvalId: req.id,
      expectPeriodLock: true,
      expectedProfileIds: [targetOwner.id],
    });
    const approvalIdx = state.locks.indexOf(`advisory:approval:${req.id}`);
    const preUserLocks = state.locks
      .slice(0, approvalIdx)
      .filter((entry) => entry.startsWith("user-row:"));
    expect(preUserLocks).toEqual([
      `user-row:FOR SHARE:${reviewer.id}`,
      `user-row:FOR UPDATE:${targetOwner.id}`,
      `user-row:FOR SHARE:${requester.id}`,
    ]);
  });
});

describe("#1327: approval.decide pre-locks program:captcha and signup-fields before User FOR SHARE and approval:<id>", () => {
  it("maps setting pre-lock keys for program.setCaptcha, program.setSignupField, and program.setSignupContactOptions", () => {
    expect(approvalSettingLockKey("program.setCaptcha")).toBe(
      "program:captcha",
    );
    expect(approvalSettingLockKey("program.setSignupField")).toBe(
      "signup-fields",
    );
    expect(approvalSettingLockKey("program.setSignupContactOptions")).toBe(
      "signup-fields",
    );
    expect(approvalSettingLockKey("program.setEmailNotifications")).toBe(
      "email-notifications-setting",
    );
    expect(approvalSettingLockKey("program.setNotificationLocks")).toBe(
      "email-notifications-setting",
    );
    expect(approvalSettingLockKey("program.setSecondaryEmailBinding")).toBe(
      "secondary-email-binding-setting",
    );
    expect(approvalSettingLockKey("toString")).toBeNull();
  });

  it.each([
    {
      operation: "program.setCaptcha" as const,
      expectedSettingLock: "program:captcha",
      handlerKey: "setCaptcha" as const,
      payloadValue: { enabled: true, expectedVersion: 1 },
    },
    {
      operation: "program.setSignupField" as const,
      expectedSettingLock: "signup-fields",
      handlerKey: "setSignupField" as const,
      payloadValue: {
        form: "tutee",
        field: "phone",
        state: "OPTIONAL",
        expectedState: "REQUIRED",
      },
    },
    {
      operation: "program.setSignupContactOptions" as const,
      expectedSettingLock: "signup-fields",
      handlerKey: "setSignupContactOptions" as const,
      payloadValue: {
        expectedVersion: 0,
        methods: ["email"],
        phoneSample: "13800138000",
        contactSample: "wechat-id",
      },
    },
  ])(
    "acquires username-namespace -> $expectedSettingLock -> User FOR SHARE -> approval:<id> for $operation replay",
    async ({ operation, expectedSettingLock, handlerKey, payloadValue }) => {
      const db = makeSyntheticDb();
      const reviewer = addUser({ id: "b-admin-reviewer", role: "ADMIN" });
      const requester = addUser({ id: "y-coord-requester", role: "COORDINATOR" });

      // Simulate proposalTargets -> assertApprovalPreconditions acquiring the setting lock.
      state.proposalTargetsSpy.mockImplementation(async () => {
        const tx = databaseScope.getStore();
        if (!tx) throw new Error("Missing transaction scope");
        await lockEntity(tx, expectedSettingLock);
        return { snapshot: "unchanged" };
      });

      // Simulate direct program router handler acquiring username-namespace -> setting -> User FOR SHARE.
      state.replayHandlers[handlerKey].mockImplementation(
        async (_input, session) => {
          const tx = databaseScope.getStore()!;
          await lockUsernameNamespace(tx);
          await lockEntity(tx, expectedSettingLock);
          await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${session.user.id} FOR SHARE`;
          return { ok: true };
        },
      );

      const req = seedPendingRequest({
        id: `req-${handlerKey}`,
        operation,
        requesterId: requester.id,
        payloadValue,
      });

      await createCallerFor(db, reviewer).approval.decide({
        id: req.id,
        approve: true,
        note: `Approving ${operation}`,
      });

      expect(state.replayHandlers[handlerKey]).toHaveBeenCalledTimes(1);
      assertCanonicalReplayLocks({
        approvalId: req.id,
        expectPeriodLock: false,
        expectSettingLock: expectedSettingLock,
        expectedProfileIds: [],
      });
    },
  );

  it.each([
    {
      operation: "program.setCaptcha" as const,
      handlerKey: "setCaptcha" as const,
      payloadValue: { enabled: false, expectedVersion: 2 },
    },
    {
      operation: "program.setSignupField" as const,
      handlerKey: "setSignupField" as const,
      payloadValue: {
        form: "tutee",
        field: "phone",
        state: "OPTIONAL",
        expectedState: "REQUIRED",
      },
    },
    {
      operation: "program.setSignupContactOptions" as const,
      handlerKey: "setSignupContactOptions" as const,
      payloadValue: {
        expectedVersion: 0,
        methods: ["email"],
        phoneSample: "13800138000",
        contactSample: "wechat-id",
      },
    },
  ])(
    "does not acquire setting locks or replay handler when rejecting $operation",
    async ({ operation, handlerKey, payloadValue }) => {
      const db = makeSyntheticDb();
      const reviewer = addUser({ id: "admin-1", role: "ADMIN" });
      const requester = addUser({ id: "coord-1", role: "COORDINATOR" });

      const req = seedPendingRequest({
        id: `req-reject-${handlerKey}`,
        operation,
        requesterId: requester.id,
        payloadValue,
      });

      await createCallerFor(db, reviewer).approval.decide({
        id: req.id,
        approve: false,
        note: `Rejecting ${operation}`,
      });

      expect(state.replayHandlers[handlerKey]).not.toHaveBeenCalled();
      expect(state.locks).not.toContain("advisory:program:captcha");
      expect(state.locks).not.toContain("advisory:signup-fields");
      expect(
        state.locks.indexOf("advisory:identity:username-namespace"),
      ).toBeLessThan(state.locks.indexOf(`user-row:FOR SHARE:${reviewer.id}`));
      expect(
        state.locks.indexOf(`user-row:FOR SHARE:${reviewer.id}`),
      ).toBeLessThan(state.locks.indexOf(`advisory:approval:${req.id}`));
    },
  );
});

describe("#1403 & #1372: approval.decide & proposalTargets canonical lock order for application revocation and assignTuteeToTutor", () => {
  it("classifies admin.setApplicationStatus and admin.assignInterviewers in PERIOD_IDENTITY_APPROVAL_OPERATIONS", () => {
    expect(isPeriodIdentityApprovalOperation("admin.setApplicationStatus")).toBe(
      true,
    );
    expect(isPeriodIdentityApprovalOperation("admin.assignInterviewers")).toBe(
      true,
    );
  });

  it.each([
    {
      operation: "admin.setApplicationStatus" as const,
      handlerKey: "setApplicationStatus" as const,
      payloadValue: (updatedAt: Date) => ({
        id: "app-rev-1",
        status: "REJECTED",
        expectedUpdatedAt: updatedAt,
      }),
    },
    {
      operation: "admin.assignInterviewers" as const,
      handlerKey: "assignInterviewers" as const,
      payloadValue: (updatedAt: Date) => ({
        applicationId: "app-rev-1",
        tutorIds: ["tutor-panel-1"],
        headTutorId: "tutor-panel-1",
        expectedUpdatedAt: updatedAt,
      }),
    },
  ])(
    "acquires program:period -> username-namespace -> account-profile:* -> sorted User (UPDATE/SHARE) -> approval:<id> -> course-catalogue -> planned-room-schedule -> session-planning -> interview:<id> for $operation replay",
    async ({ operation, handlerKey, payloadValue }) => {
      const db = makeSyntheticDb();
      const updatedAt = new Date("2026-04-01T10:00:00Z");
      const promotedOwner = addUser({
        id: "b-reviewer-promoted",
        role: "ADMIN",
        email: "changed-email@example.test",
        tutorId: "tutor-promoted-1",
      });
      const grantOwner = addUser({
        id: "a-grant-owner",
        role: "TUTOR",
        email: "grant-owner@example.test",
        tutorId: "tutor-grant-1",
      });
      const requester = addUser({
        id: "z-coord-requester",
        role: "COORDINATOR",
      });
      state.tutors.set("tutor-promoted-1", {
        id: "tutor-promoted-1",
        email: "changed-email@example.test",
        personId: null,
        historyIdentityRevision: 0,
      });
      state.tutors.set("tutor-grant-1", {
        id: "tutor-grant-1",
        email: "grant-owner@example.test",
        personId: null,
        historyIdentityRevision: 0,
      });
      state.applications.set("app-rev-1", {
        id: "app-rev-1",
        type: "INITIAL",
        status: "ACCEPTED",
        email: "original-applicant@example.test",
        promotedTutorId: "tutor-promoted-1",
        updatedAt,
      });
      state.registrationCodes.push({
        applicationId: "app-rev-1",
        tutorId: "tutor-grant-1",
      });

      const rawPayload = payloadValue(updatedAt);
      const serialized = superjson.serialize(rawPayload);

      // Run the REAL proposalTargets (with prelockedScope: true) inside approval.decide
      // so we verify the actual lock order in src/server/approvals.ts.
      const realTargets = await state.actualProposalTargets!(
        db,
        operation,
        serialized,
        false,
        false,
        requester.id,
        false,
        false,
        { prelockedScope: true },
      );
      state.locks = [];

      state.proposalTargetsSpy.mockImplementation((...args) =>
        state.actualProposalTargets!(...args),
      );
      state.replayHandlers[handlerKey].mockImplementation(async () => {
        const tx = databaseScope.getStore()!;
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await lockEntity(tx, `account-profile:${grantOwner.id}`);
        await lockEntity(tx, `account-profile:${promotedOwner.id}`);
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${grantOwner.id} FOR UPDATE`;
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${promotedOwner.id} FOR UPDATE`;
        await lockEntity(tx, "course-catalogue");
        await lockEntity(tx, "planned-room-schedule");
        await lockEntity(tx, "session-planning");
        await lockEntity(tx, "interview:app-rev-1");
        return { ok: true };
      });

      const req: SyntheticApprovalRequest = {
        id: `req-${handlerKey}`,
        operation,
        requesterId: requester.id,
        requesterName: requester.name,
        payload: serialized,
        targets: realTargets,
        fingerprint: fingerprint(realTargets),
        state: "PENDING",
        createdAt: new Date("2026-04-01T12:00:00Z"),
      };
      state.requests.set(req.id, req);

      await createCallerFor(db, promotedOwner).approval.decide({
        id: req.id,
        approve: true,
        note: `Approving ${operation}`,
      });

      expect(state.replayHandlers[handlerKey]).toHaveBeenCalledTimes(1);
      assertCanonicalReplayLocks({
        approvalId: req.id,
        expectPeriodLock: true,
        expectedProfileIds: [grantOwner.id, promotedOwner.id],
      });

      // Exact domain lock order inside proposalTargets AFTER approval:<id>:
      // course-catalogue -> planned-room-schedule -> session-planning -> interview:<id>
      const approvalIdx = state.locks.indexOf(`advisory:approval:${req.id}`);
      const catIdx = state.locks.indexOf("advisory:course-catalogue");
      const roomIdx = state.locks.indexOf("advisory:planned-room-schedule");
      const planIdx = state.locks.indexOf("advisory:session-planning");
      const interviewIdx = state.locks.indexOf("advisory:interview:app-rev-1");

      expect(catIdx).toBeGreaterThan(approvalIdx);
      expect(roomIdx).toBeGreaterThan(catIdx);
      expect(planIdx).toBeGreaterThan(roomIdx);
      expect(interviewIdx).toBeGreaterThan(planIdx);
    },
  );

  it("proposalTargets for admin.assignTuteeToTutor locks student-survey:<email> BEFORE tutee:<id> (#1372)", async () => {
    const db = makeSyntheticDb();
    state.tutees.set("tutee-survey-1", {
      id: "tutee-survey-1",
      personId: null,
      historyIdentityRevision: 0,
    });
    state.surveys.set("tutee-survey-1", {
      id: "survey-1",
      tuteeId: "tutee-survey-1",
      email: "student@example.test",
    });

    await state.actualProposalTargets!(
      db,
      "admin.assignTuteeToTutor",
      superjson.serialize({
        tuteeId: "tutee-survey-1",
        tutorId: "tutor-1",
        termId: "term-active-1",
        subject: "Math",
      }),
      false,
      false,
      undefined,
      false,
      false,
      { prelockedScope: true },
    );

    const catIdx = state.locks.indexOf("advisory:course-catalogue");
    const surveyIdx = state.locks.indexOf(
      "advisory:student-survey:student@example.test",
    );
    const tuteeIdx = state.locks.indexOf("advisory:tutee:tutee-survey-1");
    expect(catIdx).toBeGreaterThan(-1);
    expect(surveyIdx).toBeGreaterThan(catIdx);
    expect(tuteeIdx).toBeGreaterThan(surveyIdx);
  });

  it("requires confirmPassword when approving admin.setMemberships and forwards it on replay (Bug 3)", async () => {
    const db = makeSyntheticDb();
    const head = addUser({ id: "user-head", role: "HEAD" });
    const admin = addUser({ id: "user-admin", role: "ADMIN" });
    const target = addUser({ id: "user-target", role: "TUTOR" });
    const setMembershipsSpy = vi.fn(async () => ({ ok: true }));
    (state.replayHandlers as Record<string, unknown>).setMemberships =
      setMembershipsSpy;
    state.proposalTargetsSpy.mockResolvedValue({ syntheticTarget: true });

    const payload = superjson.serialize({
      userId: target.id,
      role: "ADMIN",
    });
    const req: SyntheticApprovalRequest = {
      id: "req-set-memberships",
      operation: "admin.setMemberships",
      requesterId: admin.id,
      requesterName: admin.name,
      payload,
      targets: { syntheticTarget: true },
      fingerprint: fingerprint({ syntheticTarget: true }),
      state: "PENDING",
      createdAt: new Date("2026-04-01T12:00:00Z"),
    };
    state.requests.set(req.id, req);

    await expect(
      createCallerFor(db, head).approval.decide({
        id: req.id,
        approve: true,
        note: "Attempt without password",
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Enter your current password to confirm this change.",
    });
    expect(setMembershipsSpy).not.toHaveBeenCalled();

    await createCallerFor(db, head).approval.decide({
      id: req.id,
      approve: true,
      note: "Verified with reviewer password",
      confirmPassword: "head-current-password",
    });
    expect(setMembershipsSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: target.id,
        role: "ADMIN",
        confirmPassword: "head-current-password",
      }),
      expect.anything(),
    );
  });

  it("throws TRPCError NOT_FOUND instead of P2025 when approvalRequest ID is missing (Bug 5)", async () => {
    const db = makeSyntheticDb();
    const head = addUser({ id: "user-head", role: "HEAD" });

    await expect(
      createCallerFor(db, head).approval.decide({
        id: "non-existent-approval",
        approve: true,
        note: "Try approving missing request",
      }),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Approval request not found.",
    });

    await expect(
      createCallerFor(db, head).approval.decide({
        id: "non-existent-approval",
        approve: false,
        note: "Try rejecting missing request",
      }),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Approval request not found.",
    });
  });
});
