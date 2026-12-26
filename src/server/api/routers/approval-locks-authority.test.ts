import { TRPCError } from "@trpc/server";
import type { Session } from "next-auth";
import superjson from "superjson";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma, PrismaClient } from "../../../../generated/prisma";
import type * as ApprovalsModule from "~/server/approvals";
import { lockAccountProfiles } from "~/server/account-profile-lock";
import { databaseScope } from "~/server/db-scope";
import {
  lockCheckpointActorAndProfiles,
  resolveCheckpointProfileLockIds,
} from "~/server/recovery/checkpoint";
import { lockEntity } from "~/server/transactions";
import { resolveStudentReviewWithdrawalProfileLockIds } from "~/server/student-workflow";
import { resolvePromotionProfileLockIds } from "~/server/tutors/promote";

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
  verifiedEmails?: string[];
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

type SyntheticCheckpoint = {
  id: string;
  adapter: string;
  sourceId: string;
  action: { before: unknown };
};

const state = vi.hoisted(() => ({
  locks: [] as string[],
  txCount: 0,
  onLockEntity: null as ((key: string) => void) | null,
  onUserShareLock: null as ((userId: string) => void) | null,
  auditLogs: [] as Array<Record<string, unknown>>,
  users: new Map<string, SyntheticUser>(),
  tutors: new Map<
    string,
    { id: string; email: string; personId: string | null; historyIdentityRevision: number }
  >(),
  tutees: new Map<
    string,
    { id: string; personId: string | null; historyIdentityRevision: number }
  >(),
  applications: new Map<
    string,
    { id: string; email: string; type: "INITIAL" | "ADDITIONAL" }
  >(),
  checkpoints: new Map<string, SyntheticCheckpoint>(),
  requests: new Map<string, SyntheticApprovalRequest>(),
  reviews: new Map<
    string,
    {
      id: string;
      kind: "SCHEDULE_CONFLICT" | "SUBJECT_DROP" | "STUDENT_ABORT";
      surveyId: string | null;
      legacyTuteeId: string | null;
      requestedByUserId: string;
    }
  >(),
  surveys: new Map<string, { id: string; tuteeId: string | null }>(),
  pairings: [] as Array<{
    id: string;
    termId: string;
    tutorId: string;
    tuteeIds: string[];
  }>,
  consolidations: new Map<string, { targetId: string; active: boolean }>(),
  activeTermId: "term-active-1",
  replayHandlers: {
    setApplicationStatus:
      vi.fn<(input: unknown, session: Session) => Promise<unknown>>(),
    decideInterview:
      vi.fn<(input: unknown, session: Session) => Promise<unknown>>(),
    restoreCheckpoint:
      vi.fn<(input: unknown, session: Session) => Promise<unknown>>(),
    resolveReview:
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
import { approvalRouter, resolveApprovalProfileLockIds } from "./approval";

const router = createTRPCRouter({ approval: approvalRouter });

registerAppRouterDispatch({
  appRouter: router as unknown as RegisteredAppRouter,
  createCaller: (ctx: { session: Session }) => ({
    admin: {
      setApplicationStatus: (input: unknown) =>
        state.replayHandlers.setApplicationStatus(input, ctx.session),
    },
    tutor: {
      decideInterview: (input: unknown) =>
        state.replayHandlers.decideInterview(input, ctx.session),
    },
    recovery: {
      restoreCheckpoint: (input: unknown) =>
        state.replayHandlers.restoreCheckpoint(input, ctx.session),
    },
    studentWorkflow: {
      resolveReview: (input: unknown) =>
        state.replayHandlers.resolveReview(input, ctx.session),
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
  if (filter && typeof filter === "object" && "equals" in filter) {
    const { equals, mode } = filter as { equals: string; mode?: string };
    if (typeof actual !== "string") return false;
    return mode === "insensitive"
      ? actual.toLowerCase() === equals.toLowerCase()
      : actual === equals;
  }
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
  if ("email" in where && !matchesStringFilter(user.email, where.email))
    return false;
  if ("tutorId" in where && !matchesStringFilter(user.tutorId, where.tutorId))
    return false;
  if (
    "studentId" in where &&
    !matchesStringFilter(user.studentId, where.studentId)
  )
    return false;
  if ("emails" in where) {
    const some = (where.emails as { some?: { email?: unknown } }).some;
    const verified = user.verifiedEmails ?? [];
    if (!some?.email) return false;
    if (!verified.some((email) => matchesStringFilter(email, some.email)))
      return false;
  }
  if ("retainedTutorProfiles" in where) {
    const some = (
      where.retainedTutorProfiles as { some?: { tutorId?: string } }
    ).some;
    if (!some?.tutorId || !(user.retainedTutorIds ?? []).includes(some.tutorId))
      return false;
  }
  if ("OR" in where && Array.isArray(where.OR)) {
    const clauses = where.OR as Array<Record<string, unknown>>;
    if (!clauses.some((clause) => matchesUserWhere(user, clause))) return false;
  }
  return true;
}

function makeSyntheticDb(): PrismaClient {
  const tx = {
    $executeRaw: vi.fn(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("?");
        if (sql.includes("pg_advisory_xact_lock")) {
          const key = String(values[0]);
          state.locks.push(`advisory:${key}`);
          state.onLockEntity?.(key);
        } else if (sql.includes('"UsernameNamespaceGuard"')) {
          state.locks.push("fence:UsernameNamespaceGuard");
        }
        return 1;
      },
    ),
    $queryRaw: vi.fn(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("?");
        if (sql.includes('FROM "User"') && sql.includes("FOR UPDATE")) {
          state.locks.push(`user-row:FOR UPDATE:${String(values[0])}`);
          return [{ id: values[0] }];
        }
        if (sql.includes('FROM "User"') && sql.includes("FOR SHARE")) {
          const userId = String(values[0]);
          state.locks.push(`user-row:FOR SHARE:${userId}`);
          state.onUserShareLock?.(userId);
          return [{ id: values[0] }];
        }
        return [];
      },
    ),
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
        const matches = [...state.users.values()]
          .filter((user) => matchesUserWhere(user, where))
          .sort((a, b) => a.id.localeCompare(b.id));
        return matches.map((user) => ({ ...user }));
      }),
    },
    tutor: {
      findUnique: vi.fn(
        async ({ where }: { where: { id?: string; email?: string } }) => {
          for (const tutor of state.tutors.values()) {
            if (where.id && tutor.id === where.id) return { ...tutor };
            if (where.email && tutor.email === where.email) return { ...tutor };
          }
          return null;
        },
      ),
      findUniqueOrThrow: vi.fn(
        async ({ where }: { where: { id?: string; email?: string } }) => {
          for (const tutor of state.tutors.values()) {
            if (where.id && tutor.id === where.id) return { ...tutor };
            if (where.email && tutor.email === where.email) return { ...tutor };
          }
          throw new Error(`Missing synthetic tutor: ${JSON.stringify(where)}`);
        },
      ),
    },
    tutee: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const tutee = state.tutees.get(where.id);
        return tutee ? { ...tutee } : null;
      }),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const tutee = state.tutees.get(where.id);
        if (!tutee)
          throw new Error(`Missing synthetic tutee: ${JSON.stringify(where)}`);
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
              if (
                where.tuteeId?.in &&
                !where.tuteeId.in.includes(tuteeId)
              ) {
                continue;
              }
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
    tutorApplication: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const app = state.applications.get(where.id);
        return app ? { ...app } : null;
      }),
    },
    recoveryCheckpoint: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const cp = state.checkpoints.get(where.id);
        return cp ? { ...cp, action: { before: cp.action.before } } : null;
      }),
      findMany: vi.fn(
        async ({ where }: { where?: { id?: { in: string[] } } }) => {
          const ids = where?.id?.in ?? [...state.checkpoints.keys()];
          return ids
            .map((id) => state.checkpoints.get(id))
            .filter((cp): cp is SyntheticCheckpoint => !!cp)
            .map((cp) => ({ id: cp.id, adapter: cp.adapter }));
        },
      ),
    },
    studentRequestReview: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const review = state.reviews.get(where.id);
        return review ? { ...review } : null;
      }),
    },
    studentSurvey: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const survey = state.surveys.get(where.id);
        return survey ? { ...survey } : null;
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
      findMany: vi.fn(
        async ({
          where,
        }: {
          where?: {
            id?: string;
            state?: string;
            requesterId?: string | { in: string[] };
          };
        }) => {
          return [...state.requests.values()]
            .filter((req) => {
              if (where?.id && req.id !== where.id) return false;
              if (where?.state && req.state !== where.state) return false;
              if (
                where?.requesterId &&
                !matchesStringFilter(req.requesterId, where.requesterId)
              )
                return false;
              return true;
            })
            .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
            .map((req) => ({ ...req }));
        },
      ),
      count: vi.fn(
        async ({
          where,
        }: {
          where?: {
            id?: string;
            state?: string;
            requesterId?: string | { in: string[] };
          };
        }) => {
          return [...state.requests.values()].filter((req) => {
            if (where?.id && req.id !== where.id) return false;
            if (where?.state && req.state !== where.state) return false;
            if (
              where?.requesterId &&
              !matchesStringFilter(req.requesterId, where.requesterId)
            )
              return false;
            return true;
          }).length;
        },
      ),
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
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        state.auditLogs.push(data);
        return { id: `audit-${state.auditLogs.length}` };
      }),
    },
    notification: {
      create: vi.fn(async () => ({ id: "notif-1" })),
    },
  };

  return {
    ...tx,
    $transaction: vi.fn(
      async <T>(callback: (client: typeof tx) => Promise<T>): Promise<T> => {
        state.txCount += 1;
        return callback(tx);
      },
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
  reviewAuthority?: Record<string, unknown>;
  state?: SyntheticApprovalRequest["state"];
}) {
  const targets: Record<string, unknown> = {
    snapshot: "unchanged",
    ...(params.reviewAuthority
      ? { reviewAuthority: params.reviewAuthority }
      : {}),
  };
  const req: SyntheticApprovalRequest = {
    id: params.id,
    operation: params.operation,
    requesterId: params.requesterId,
    requesterName: `Requester ${params.requesterId}`,
    payload: superjson.serialize(params.payloadValue),
    targets,
    fingerprint: fingerprint(targets),
    state: params.state ?? "PENDING",
    createdAt: new Date("2026-04-01T12:00:00Z"),
  };
  state.requests.set(req.id, req);
  return req;
}

/**
 * Verifies canonical approval replay lock discipline:
 * 1. Every `account-profile:*` lock acquired anywhere in the transaction (including
 *    during replayed downstream handlers) was already acquired upfront before `approval:<id>`.
 * 2. Upfront `account-profile:*` locks precede upfront `User` row locks, both in sorted ID order.
 * 3. Zero `User FOR SHARE` -> `User FOR UPDATE` self-upgrades occur anywhere in the transaction.
 */
function assertCanonicalApprovalLocks(
  approvalId: string,
  expectedProfileIds: readonly string[],
) {
  const approvalLock = `advisory:approval:${approvalId}`;
  const approvalIdx = state.locks.indexOf(approvalLock);
  expect(approvalIdx).toBeGreaterThan(-1);

  const beforeApproval = state.locks.slice(0, approvalIdx);
  const afterApproval = state.locks.slice(approvalIdx + 1);

  const prelockedProfiles = beforeApproval
    .filter((entry) => entry.startsWith("advisory:account-profile:"))
    .map((entry) => entry.slice("advisory:account-profile:".length));
  const prelockedProfileSet = new Set(prelockedProfiles);

  // Every expected profile must be pre-locked before approval:<id>.
  for (const id of expectedProfileIds) {
    expect(prelockedProfileSet.has(id)).toBe(true);
  }
  // Upfront account-profile locks must be in sorted order and precede all User row locks.
  expect(prelockedProfiles).toEqual([...prelockedProfiles].sort());
  const lastPreProfileIdx = beforeApproval.reduce(
    (max, entry, idx) =>
      entry.startsWith("advisory:account-profile:") ? idx : max,
    -1,
  );
  const firstPreUserIdx = beforeApproval.findIndex((entry) =>
    entry.startsWith("user-row:"),
  );
  if (lastPreProfileIdx !== -1 && firstPreUserIdx !== -1) {
    expect(lastPreProfileIdx).toBeLessThan(firstPreUserIdx);
  }

  // Upfront User row locks must be in sorted ascending ID order.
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
        `Lock-order inversion: account-profile:${id} acquired after ${approvalLock}`,
      ).toBe(true);
    }
  }

  // Zero FOR SHARE -> FOR UPDATE self-upgrades across the entire transaction.
  const heldUpdate = new Set<string>();
  const heldShareOnly = new Set<string>();
  for (const entry of state.locks) {
    if (entry.startsWith("user-row:FOR UPDATE:")) {
      const id = entry.slice("user-row:FOR UPDATE:".length);
      expect(
        heldShareOnly.has(id),
        `Self-upgrade detected: User ${id} locked FOR SHARE before FOR UPDATE`,
      ).toBe(false);
      heldUpdate.add(id);
    } else if (entry.startsWith("user-row:FOR SHARE:")) {
      const id = entry.slice("user-row:FOR SHARE:".length);
      if (!heldUpdate.has(id)) {
        heldShareOnly.add(id);
      }
    }
  }

  // Every User FOR UPDATE acquired after approval:<id> must already have been held upfront.
  const preUpdateIds = new Set(
    beforeApproval
      .filter((entry) => entry.startsWith("user-row:FOR UPDATE:"))
      .map((entry) => entry.slice("user-row:FOR UPDATE:".length)),
  );
  for (const entry of afterApproval) {
    if (entry.startsWith("user-row:FOR UPDATE:")) {
      const id = entry.slice("user-row:FOR UPDATE:".length);
      expect(
        preUpdateIds.has(id),
        `Post-approval User FOR UPDATE on ${id} was not pre-locked upfront`,
      ).toBe(true);
    }
  }
}

beforeEach(() => {
  state.locks = [];
  state.txCount = 0;
  state.onLockEntity = null;
  state.onUserShareLock = null;
  state.auditLogs = [];
  state.users.clear();
  state.tutors.clear();
  state.tutees.clear();
  state.applications.clear();
  state.checkpoints.clear();
  state.requests.clear();
  state.reviews.clear();
  state.surveys.clear();
  state.pairings = [];
  state.consolidations.clear();
  state.activeTermId = "term-active-1";
  state.parseProposalSpy.mockClear();
  state.proposalTargetsSpy.mockClear();
  state.replayHandlers.setApplicationStatus.mockReset();
  state.replayHandlers.decideInterview.mockReset();
  state.replayHandlers.restoreCheckpoint.mockReset();
  state.replayHandlers.resolveReview.mockReset();
});

describe("#1184: application/interview non-ACCEPTED replays and STUDENT_QUARTER_WITHDRAWAL checkpoint restores", () => {
  it("pre-locks promotion profiles for ALL admin.setApplicationStatus statuses (including non-ACCEPTED)", async () => {
    const db = makeSyntheticDb();
    addUser({
      id: "user-direct",
      role: "STUDENT",
      email: "applicant@example.test",
    });
    addUser({
      id: "user-owner",
      role: "TUTOR",
      email: "owner@example.test",
      tutorId: "tutor-existing",
    });
    addUser({
      id: "user-secondary",
      role: "STUDENT",
      email: "other@example.test",
      verifiedEmails: ["APPLICANT@EXAMPLE.TEST"],
    });
    addUser({
      id: "user-retained",
      role: "VIEWER",
      email: "retained@example.test",
      retainedTutorIds: ["tutor-existing"],
    });
    state.tutors.set("tutor-existing", {
      id: "tutor-existing",
      email: "applicant@example.test",
      personId: null,
      historyIdentityRevision: 0,
    });
    state.applications.set("app-initial-1", {
      id: "app-initial-1",
      email: "Applicant@Example.Test",
      type: "INITIAL",
    });
    state.applications.set("app-additional-1", {
      id: "app-additional-1",
      email: "applicant@example.test",
      type: "ADDITIONAL",
    });

    const expected = [
      "user-direct",
      "user-owner",
      "user-retained",
      "user-secondary",
    ];
    for (const status of ["REJECTED", "PENDING", "INTERVIEW", "ACCEPTED"]) {
      const ids = await resolveApprovalProfileLockIds(
        db,
        "admin.setApplicationStatus",
        superjson.serialize({ id: "app-initial-1", status }),
        [],
      );
      expect(ids).toEqual(expected);
    }

    const additionalIds = await resolveApprovalProfileLockIds(
      db,
      "admin.setApplicationStatus",
      superjson.serialize({ id: "app-additional-1", status: "REJECTED" }),
      [],
    );
    expect(additionalIds).toEqual([]);
  });

  it("pre-locks promotion profiles for BOTH accept:false and accept:true tutor.decideInterview payloads", async () => {
    const db = makeSyntheticDb();
    addUser({
      id: "user-applicant",
      role: "STUDENT",
      email: "candidate@example.test",
    });
    state.applications.set("app-interview-1", {
      id: "app-interview-1",
      email: "candidate@example.test",
      type: "INITIAL",
    });

    for (const accept of [false, true]) {
      const ids = await resolveApprovalProfileLockIds(
        db,
        "tutor.decideInterview",
        superjson.serialize({ applicationId: "app-interview-1", accept }),
        [],
      );
      expect(ids).toEqual(["user-applicant"]);
    }
  });

  it("replays non-ACCEPTED admin.setApplicationStatus and accept:false tutor.decideInterview without lock-order inversion or FOR SHARE -> FOR UPDATE upgrade", async () => {
    const db = makeSyntheticDb();
    // Place reviewer's email on the application as a verified secondary address so any
    // omitted pre-lock would also trigger a FOR SHARE -> FOR UPDATE self-upgrade.
    const reviewer = addUser({
      id: "admin-reviewer",
      role: "ADMIN",
      email: "reviewer@example.test",
      verifiedEmails: ["applicant@example.test"],
    });
    const coordinator = addUser({
      id: "coord-requester",
      role: "COORDINATOR",
      email: "coord@example.test",
    });
    const applicant = addUser({
      id: "applicant-user",
      role: "STUDENT",
      email: "applicant@example.test",
    });
    state.applications.set("app-1", {
      id: "app-1",
      email: "applicant@example.test",
      type: "INITIAL",
    });

    // Simulate reconcileApplication's unconditional lock acquisition inside replay.
    state.replayHandlers.setApplicationStatus.mockImplementation(
      async (input) => {
        const tx = databaseScope.getStore();
        if (!tx) throw new Error("Missing transaction scope");
        const { id } = input as { id: string };
        const prelockedIds = await resolvePromotionProfileLockIds(tx, id);
        await lockAccountProfiles(tx, prelockedIds);
        return { ok: true };
      },
    );
    state.replayHandlers.decideInterview.mockImplementation(async (input) => {
      const tx = databaseScope.getStore();
      if (!tx) throw new Error("Missing transaction scope");
      const { applicationId } = input as { applicationId: string };
      const prelockedIds = await resolvePromotionProfileLockIds(
        tx,
        applicationId,
      );
      await lockAccountProfiles(tx, prelockedIds);
      return { ok: true };
    });

    const statusReq = seedPendingRequest({
      id: "req-status-reject",
      operation: "admin.setApplicationStatus",
      requesterId: coordinator.id,
      payloadValue: { id: "app-1", status: "REJECTED" },
    });

    await createCallerFor(db, reviewer).approval.decide({
      id: statusReq.id,
      approve: true,
      note: "Rejecting initial application",
    });
    expect(state.replayHandlers.setApplicationStatus).toHaveBeenCalledTimes(1);
    assertCanonicalApprovalLocks(statusReq.id, [reviewer.id, applicant.id]);

    state.locks = [];
    const interviewReq = seedPendingRequest({
      id: "req-interview-reject",
      operation: "tutor.decideInterview",
      requesterId: coordinator.id,
      payloadValue: {
        applicationId: "app-1",
        accept: false,
        comment: "Not ready yet",
      },
    });

    await createCallerFor(db, reviewer).approval.decide({
      id: interviewReq.id,
      approve: true,
      note: "Approving rejection interview decision",
    });
    expect(state.replayHandlers.decideInterview).toHaveBeenCalledTimes(1);
    assertCanonicalApprovalLocks(interviewReq.id, [reviewer.id, applicant.id]);
  });

  it("pre-locks STUDENT_QUARTER_WITHDRAWAL checkpoint owners from snapshot and live review before approval:<id>", async () => {
    const db = makeSyntheticDb();
    const reviewer = addUser({
      id: "admin-reviewer",
      role: "ADMIN",
      email: "admin@example.test",
    });
    const coordinator = addUser({
      id: "coord-requester",
      role: "COORDINATOR",
      email: "coord@example.test",
    });
    const liveStudent = addUser({
      id: "student-live",
      role: "STUDENT",
      email: "live@example.test",
      studentId: "tutee-primary",
    });
    const retainedOwner = addUser({
      id: "student-retained",
      role: "STUDENT",
      email: "retained@example.test",
      retainedTuteeIds: ["tutee-exec"],
    });
    addUser({
      id: "student-snapshot-only",
      role: "STUDENT",
      email: "snapshot@example.test",
    });

    state.reviews.set("review-abort-1", {
      id: "review-abort-1",
      kind: "STUDENT_ABORT",
      surveyId: "survey-1",
      legacyTuteeId: null,
      requestedByUserId: liveStudent.id,
    });
    state.surveys.set("survey-1", {
      id: "survey-1",
      tuteeId: "tutee-primary",
    });
    state.consolidations.set("TUTEE:tutee-primary", {
      targetId: "tutee-exec",
      active: true,
    });

    const checkpoint: SyntheticCheckpoint = {
      id: "cp-withdrawal-1",
      adapter: "STUDENT_QUARTER_WITHDRAWAL",
      sourceId: "review-abort-1",
      action: {
        before: {
          version: 1,
          reviewId: "review-abort-1",
          evidence: {
            owner: { id: "student-snapshot-only" },
            profiles: [
              {
                directOwnerIds: [reviewer.id],
                retainedOwner: { userId: retainedOwner.id },
              },
            ],
          },
        },
      },
    };
    state.checkpoints.set(checkpoint.id, checkpoint);

    const resolvedIds = await resolveApprovalProfileLockIds(
      db,
      "recovery.restoreCheckpoint",
      superjson.serialize({ checkpointId: checkpoint.id }),
      [],
      reviewer.id,
    );
    expect(resolvedIds).toEqual(
      [
        reviewer.id,
        liveStudent.id,
        retainedOwner.id,
        "student-snapshot-only",
      ].sort(),
    );

    // Simulate applyRecoveryCheckpoint's real lock sequence on replay.
    state.replayHandlers.restoreCheckpoint.mockImplementation(
      async (input, session) => {
        const tx = databaseScope.getStore();
        if (!tx) throw new Error("Missing transaction scope");
        const { checkpointId } = input as { checkpointId: string };
        const cp = state.checkpoints.get(checkpointId)!;
        const targetOwnerIds = await resolveCheckpointProfileLockIds(
          tx,
          "STUDENT_QUARTER_WITHDRAWAL",
          cp.sourceId,
          cp.action.before,
          session.user.id,
        );
        await lockCheckpointActorAndProfiles(
          tx,
          session.user.id,
          targetOwnerIds,
        );
        return { checkpointId: cp.id };
      },
    );

    const req = seedPendingRequest({
      id: "req-restore-withdrawal",
      operation: "recovery.restoreCheckpoint",
      requesterId: coordinator.id,
      payloadValue: {
        checkpointId: checkpoint.id,
        expectedFingerprint: "a".repeat(64),
        clientKey: "11111111-1111-4111-8111-111111111111",
        reason: "Inspect withdrawal checkpoint",
      },
    });

    await createCallerFor(db, reviewer).approval.decide({
      id: req.id,
      approve: true,
      note: "Approving withdrawal checkpoint restore replay",
    });
    expect(state.replayHandlers.restoreCheckpoint).toHaveBeenCalledTimes(1);
    assertCanonicalApprovalLocks(req.id, [
      reviewer.id,
      liveStudent.id,
      retainedOwner.id,
      "student-snapshot-only",
    ]);

    // Also verify when the acting reviewer is distinct from all withdrawal owners:
    // reviewer holds FOR SHARE while every withdrawal owner holds account-profile:* + FOR UPDATE before approval:<id>.
    state.locks = [];
    const distinctReviewer = addUser({
      id: "distinct-head-reviewer",
      role: "HEAD",
      email: "head@example.test",
    });
    const reqDistinct = seedPendingRequest({
      id: "req-restore-withdrawal-distinct",
      operation: "recovery.restoreCheckpoint",
      requesterId: coordinator.id,
      payloadValue: {
        checkpointId: checkpoint.id,
        expectedFingerprint: "a".repeat(64),
        clientKey: "11111111-1111-4111-8111-111111111112",
        reason: "Inspect withdrawal checkpoint with distinct reviewer",
      },
    });
    await createCallerFor(db, distinctReviewer).approval.decide({
      id: reqDistinct.id,
      approve: true,
      note: "Distinct Head approving withdrawal checkpoint restore replay",
    });
    expect(state.replayHandlers.restoreCheckpoint).toHaveBeenCalledTimes(2);
    assertCanonicalApprovalLocks(reqDistinct.id, [
      reviewer.id,
      liveStudent.id,
      retainedOwner.id,
      "student-snapshot-only",
    ]);
  });
});

describe("#1193: acting reviewer actorId pre-locking for studentWorkflow.resolveReview", () => {
  it.each([
    { kind: "SCHEDULE_CONFLICT" as const, approve: true },
    { kind: "SUBJECT_DROP" as const, approve: true },
    { kind: "STUDENT_ABORT" as const, approve: false },
  ])(
    "pre-locks acting reviewer account-profile and User FOR UPDATE upfront for $kind (approve=$approve)",
    async ({ kind, approve }) => {
      const db = makeSyntheticDb();
      // Choose IDs where reviewer sorts between student and coordinator to exercise sorted ordering.
      const student = addUser({
        id: "a-student-owner",
        role: "STUDENT",
        email: "student@example.test",
        studentId: "tutee-1",
      });
      const reviewer = addUser({
        id: "m-admin-reviewer",
        role: "ADMIN",
        email: "admin@example.test",
      });
      const coordinator = addUser({
        id: "z-coord-requester",
        role: "COORDINATOR",
        email: "coord@example.test",
      });
      const tutorUser = addUser({
        id: "t-tutor-owner",
        role: "TUTOR",
        email: "tutor@example.test",
        tutorId: "tutor-1",
      });
      state.tutors.set("tutor-1", {
        id: "tutor-1",
        email: tutorUser.email,
        personId: null,
        historyIdentityRevision: 0,
      });
      state.tutees.set("tutee-1", {
        id: "tutee-1",
        personId: null,
        historyIdentityRevision: 0,
      });
      state.surveys.set("survey-review-1", {
        id: "survey-review-1",
        tuteeId: "tutee-1",
      });
      state.pairings.push({
        id: "pairing-1",
        termId: "term-active-1",
        tutorId: "tutor-1",
        tuteeIds: ["tutee-1"],
      });
      state.reviews.set("review-1", {
        id: "review-1",
        kind,
        surveyId: "survey-review-1",
        legacyTuteeId: null,
        requestedByUserId: student.id,
      });

      const resolvedIds = await resolveApprovalProfileLockIds(
        db,
        "studentWorkflow.resolveReview",
        superjson.serialize({ id: "review-1", approve }),
        [],
        reviewer.id,
      );
      expect(resolvedIds).toContain(reviewer.id);
      expect(resolvedIds).toContain(student.id);
      expect(resolvedIds).toContain(tutorUser.id);

      // Simulate resolveStudentReview's STUDENT_WORKFLOW checkpoint profile locking on replay.
      state.replayHandlers.resolveReview.mockImplementation(
        async (input, session) => {
          const tx = databaseScope.getStore();
          if (!tx) throw new Error("Missing transaction scope");
          const { id } = input as { id: string };
          const review = state.reviews.get(id)!;
          const lockIds = await resolveCheckpointProfileLockIds(
            tx,
            "STUDENT_WORKFLOW",
            review.surveyId!,
            undefined,
            session.user.id,
          );
          for (const targetId of lockIds) {
            await lockEntity(tx, `account-profile:${targetId}`);
          }
          const targetSet = new Set(lockIds);
          const rowLockIds = [
            ...new Set([...lockIds, session.user.id]),
          ].sort();
          for (const lockUserId of rowLockIds) {
            if (targetSet.has(lockUserId)) {
              await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${lockUserId} FOR UPDATE`;
            } else {
              await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${lockUserId} FOR SHARE`;
            }
          }
          return { ok: true };
        },
      );

      const req = seedPendingRequest({
        id: `req-review-${kind}-${String(approve)}`,
        operation: "studentWorkflow.resolveReview",
        requesterId: coordinator.id,
        payloadValue: { id: "review-1", approve },
      });

      await createCallerFor(db, reviewer).approval.decide({
        id: req.id,
        approve: true,
        note: `Reviewing ${kind}`,
        ticket: "fresh-reviewer-ticket",
      });
      expect(state.replayHandlers.resolveReview).toHaveBeenCalledTimes(1);
      assertCanonicalApprovalLocks(req.id, [
        student.id,
        reviewer.id,
        tutorUser.id,
      ]);
    },
  );

  it("pre-locks acting reviewer and all withdrawal owners upfront for approved STUDENT_ABORT", async () => {
    const db = makeSyntheticDb();
    const student = addUser({
      id: "a-student-owner",
      role: "STUDENT",
      email: "student@example.test",
      studentId: "tutee-abort-1",
      retainedTuteeIds: ["tutee-abort-retained"],
    });
    const retainedExecOwner = addUser({
      id: "b-exec-owner",
      role: "STUDENT",
      email: "exec-owner@example.test",
      studentId: "tutee-abort-exec",
    });
    const reviewer = addUser({
      id: "m-admin-reviewer",
      role: "ADMIN",
      email: "admin@example.test",
    });
    const coordinator = addUser({
      id: "z-coord-requester",
      role: "COORDINATOR",
      email: "coord@example.test",
    });
    state.tutees.set("tutee-abort-1", {
      id: "tutee-abort-1",
      personId: null,
      historyIdentityRevision: 0,
    });
    state.tutees.set("tutee-abort-retained", {
      id: "tutee-abort-retained",
      personId: null,
      historyIdentityRevision: 0,
    });
    state.tutees.set("tutee-abort-exec", {
      id: "tutee-abort-exec",
      personId: null,
      historyIdentityRevision: 0,
    });
    state.consolidations.set("TUTEE:tutee-abort-retained", {
      targetId: "tutee-abort-exec",
      active: true,
    });
    state.surveys.set("survey-abort-1", {
      id: "survey-abort-1",
      tuteeId: "tutee-abort-1",
    });
    state.reviews.set("review-abort-approve", {
      id: "review-abort-approve",
      kind: "STUDENT_ABORT",
      surveyId: "survey-abort-1",
      legacyTuteeId: null,
      requestedByUserId: student.id,
    });

    const resolvedIds = await resolveApprovalProfileLockIds(
      db,
      "studentWorkflow.resolveReview",
      superjson.serialize({ id: "review-abort-approve", approve: true }),
      [],
      reviewer.id,
    );
    expect(resolvedIds).toEqual(
      [student.id, retainedExecOwner.id, reviewer.id].sort(),
    );

    // Simulate resolveStudentReview's approved STUDENT_ABORT branch.
    state.replayHandlers.resolveReview.mockImplementation(
      async (input, session) => {
        const tx = databaseScope.getStore();
        if (!tx) throw new Error("Missing transaction scope");
        const { id } = input as { id: string };
        const lockIds = await resolveStudentReviewWithdrawalProfileLockIds(
          tx,
          id,
        );
        for (const targetId of lockIds) {
          await lockEntity(tx, `account-profile:${targetId}`);
        }
        const targetSet = new Set(lockIds);
        const rowLockIds = [...new Set([...lockIds, session.user.id])].sort();
        for (const lockUserId of rowLockIds) {
          if (targetSet.has(lockUserId)) {
            await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${lockUserId} FOR UPDATE`;
          } else {
            await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${lockUserId} FOR SHARE`;
          }
        }
        return { ok: true };
      },
    );

    const req = seedPendingRequest({
      id: "req-review-abort-approved",
      operation: "studentWorkflow.resolveReview",
      requesterId: coordinator.id,
      payloadValue: { id: "review-abort-approve", approve: true },
    });

    await createCallerFor(db, reviewer).approval.decide({
      id: req.id,
      approve: true,
      note: "Approving student quarter withdrawal",
      ticket: "fresh-reviewer-ticket",
    });
    expect(state.replayHandlers.resolveReview).toHaveBeenCalledTimes(1);
    assertCanonicalApprovalLocks(req.id, [
      student.id,
      retainedExecOwner.id,
      reviewer.id,
    ]);
  });

  it("pre-locks acting reviewer and legacy tutee owners upfront for legacy non-survey reviews (surveyId: null)", async () => {
    const db = makeSyntheticDb();
    const student = addUser({
      id: "a-legacy-student",
      role: "STUDENT",
      email: "legacy@example.test",
      studentId: "tutee-legacy-1",
    });
    const execOwner = addUser({
      id: "b-legacy-exec-owner",
      role: "STUDENT",
      email: "legacy-exec@example.test",
      studentId: "tutee-legacy-exec",
    });
    const reviewer = addUser({
      id: "m-admin-reviewer",
      role: "ADMIN",
      email: "admin@example.test",
    });
    const tutorUser = addUser({
      id: "t-legacy-tutor",
      role: "TUTOR",
      email: "legacy-tutor@example.test",
      tutorId: "tutor-legacy-1",
    });
    const coordinator = addUser({
      id: "z-coord-requester",
      role: "COORDINATOR",
      email: "coord@example.test",
    });
    state.tutors.set("tutor-legacy-1", {
      id: "tutor-legacy-1",
      email: tutorUser.email,
      personId: null,
      historyIdentityRevision: 0,
    });
    state.tutees.set("tutee-legacy-1", {
      id: "tutee-legacy-1",
      personId: null,
      historyIdentityRevision: 0,
    });
    state.tutees.set("tutee-legacy-exec", {
      id: "tutee-legacy-exec",
      personId: null,
      historyIdentityRevision: 0,
    });
    state.consolidations.set("TUTEE:tutee-legacy-1", {
      targetId: "tutee-legacy-exec",
      active: true,
    });
    state.pairings.push({
      id: "pairing-legacy-1",
      termId: "term-active-1",
      tutorId: "tutor-legacy-1",
      tuteeIds: ["tutee-legacy-1"],
    });
    state.reviews.set("review-legacy-1", {
      id: "review-legacy-1",
      kind: "SCHEDULE_CONFLICT",
      surveyId: null,
      legacyTuteeId: "tutee-legacy-1",
      requestedByUserId: student.id,
    });

    const resolvedIds = await resolveApprovalProfileLockIds(
      db,
      "studentWorkflow.resolveReview",
      superjson.serialize({ id: "review-legacy-1", approve: true }),
      [],
      reviewer.id,
    );
    expect(resolvedIds).toEqual(
      [student.id, execOwner.id, reviewer.id, tutorUser.id].sort(),
    );

    // Simulate resolveStudentReview's legacy non-survey PARTICIPANT_TUTEE checkpoint branch.
    state.replayHandlers.resolveReview.mockImplementation(
      async (input, session) => {
        const tx = databaseScope.getStore();
        if (!tx) throw new Error("Missing transaction scope");
        const { id } = input as { id: string };
        const review = state.reviews.get(id)!;
        const lockIds = await resolveCheckpointProfileLockIds(
          tx,
          "PARTICIPANT_TUTEE",
          review.legacyTuteeId!,
          undefined,
          session.user.id,
        );
        for (const targetId of lockIds) {
          await lockEntity(tx, `account-profile:${targetId}`);
        }
        const targetSet = new Set(lockIds);
        const rowLockIds = [...new Set([...lockIds, session.user.id])].sort();
        for (const lockUserId of rowLockIds) {
          if (targetSet.has(lockUserId)) {
            await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${lockUserId} FOR UPDATE`;
          } else {
            await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${lockUserId} FOR SHARE`;
          }
        }
        return { ok: true };
      },
    );

    const req = seedPendingRequest({
      id: "req-review-legacy",
      operation: "studentWorkflow.resolveReview",
      requesterId: coordinator.id,
      payloadValue: { id: "review-legacy-1", approve: true },
    });

    await createCallerFor(db, reviewer).approval.decide({
      id: req.id,
      approve: true,
      note: "Approving legacy non-survey schedule conflict review",
      ticket: "fresh-reviewer-ticket",
    });
    expect(state.replayHandlers.resolveReview).toHaveBeenCalledTimes(1);
    assertCanonicalApprovalLocks(req.id, [
      student.id,
      execOwner.id,
      reviewer.id,
      tutorUser.id,
    ]);
  });
});

describe("#1195 (Part 1): approval.list requestAuthority parity on missing checkpoints", () => {
  it("fails closed to Head-only (canDecide: false for ADMIN, true for HEAD) when a pending recovery.restoreCheckpoint row is missing", async () => {
    const db = makeSyntheticDb();
    const coordinator = addUser({
      id: "coord-1",
      role: "COORDINATOR",
      email: "coord@example.test",
    });
    const admin = addUser({
      id: "admin-1",
      role: "ADMIN",
      email: "admin@example.test",
    });
    const head = addUser({
      id: "head-1",
      role: "HEAD",
      email: "head@example.test",
    });

    // Pending proposal whose checkpoint row is missing, even though stored targets
    // recorded ADMIN + HEAD reviewAuthority when the proposal was originally queued.
    const missingReq = seedPendingRequest({
      id: "req-missing-cp",
      operation: "recovery.restoreCheckpoint",
      requesterId: coordinator.id,
      payloadValue: {
        checkpointId: "cp-deleted-or-missing",
        expectedFingerprint: "b".repeat(64),
        clientKey: "22222222-2222-4222-8222-222222222222",
        reason: "Restore vanished checkpoint",
      },
      reviewAuthority: {
        category: "REVERSAL",
        directRoles: ["ADMIN", "HEAD"],
        requesterRoles: ["COORDINATOR", "ADMIN", "HEAD"],
        reviewerRoles: ["ADMIN", "HEAD"],
      },
    });

    const adminList = await createCallerFor(db, admin).approval.list({
      requestId: missingReq.id,
    });
    expect(adminList.rows).toHaveLength(1);
    expect(adminList.rows[0]).toMatchObject({
      id: missingReq.id,
      reviewerRoles: ["HEAD"],
      canDecide: false,
    });

    const headList = await createCallerFor(db, head).approval.list({
      requestId: missingReq.id,
    });
    expect(headList.rows).toHaveLength(1);
    expect(headList.rows[0]).toMatchObject({
      id: missingReq.id,
      reviewerRoles: ["HEAD"],
      canDecide: true,
    });

    // Confirm exact parity with approval.decide (both approve and reject fail closed with FORBIDDEN for ADMIN).
    await expect(
      createCallerFor(db, admin).approval.decide({
        id: missingReq.id,
        approve: true,
        note: "Admin attempting approval of missing checkpoint",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await expect(
      createCallerFor(db, admin).approval.decide({
        id: missingReq.id,
        approve: false,
        note: "Admin attempting rejection of missing checkpoint",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("keeps canDecide: true for ADMIN on existing non-PROGRAM_REFRESH checkpoints, false on PROGRAM_REFRESH, and preserves historical decided authority", async () => {
    const db = makeSyntheticDb();
    const coordinator = addUser({
      id: "coord-1",
      role: "COORDINATOR",
      email: "coord@example.test",
    });
    const admin = addUser({
      id: "admin-1",
      role: "ADMIN",
      email: "admin@example.test",
    });
    const head = addUser({
      id: "head-1",
      role: "HEAD",
      email: "head@example.test",
    });

    state.checkpoints.set("cp-tutor", {
      id: "cp-tutor",
      adapter: "PARTICIPANT_TUTOR",
      sourceId: "tutor-1",
      action: { before: {} },
    });
    state.checkpoints.set("cp-refresh", {
      id: "cp-refresh",
      adapter: "PROGRAM_REFRESH",
      sourceId: "term-1",
      action: { before: {} },
    });

    const tutorReq = seedPendingRequest({
      id: "req-existing-tutor",
      operation: "recovery.restoreCheckpoint",
      requesterId: coordinator.id,
      payloadValue: { checkpointId: "cp-tutor" },
      reviewAuthority: {
        category: "REVERSAL",
        directRoles: ["ADMIN", "HEAD"],
        requesterRoles: ["COORDINATOR", "ADMIN", "HEAD"],
        reviewerRoles: ["ADMIN", "HEAD"],
      },
    });
    const refreshReq = seedPendingRequest({
      id: "req-existing-refresh",
      operation: "recovery.restoreCheckpoint",
      requesterId: coordinator.id,
      payloadValue: { checkpointId: "cp-refresh" },
      reviewAuthority: {
        category: "REVERSAL",
        directRoles: ["HEAD"],
        requesterRoles: ["ADMIN", "HEAD"],
        reviewerRoles: ["HEAD"],
      },
    });
    const decidedMissingReq = seedPendingRequest({
      id: "req-decided-missing",
      operation: "recovery.restoreCheckpoint",
      requesterId: coordinator.id,
      state: "APPROVED",
      payloadValue: { checkpointId: "cp-purged-after-approval" },
      reviewAuthority: {
        category: "REVERSAL",
        directRoles: ["ADMIN", "HEAD"],
        requesterRoles: ["COORDINATOR", "ADMIN", "HEAD"],
        reviewerRoles: ["ADMIN", "HEAD"],
      },
    });

    const adminTutor = await createCallerFor(db, admin).approval.list({
      requestId: tutorReq.id,
    });
    expect(adminTutor.rows[0]).toMatchObject({
      reviewerRoles: ["ADMIN", "HEAD"],
      canDecide: true,
    });

    const adminRefresh = await createCallerFor(db, admin).approval.list({
      requestId: refreshReq.id,
    });
    expect(adminRefresh.rows[0]).toMatchObject({
      reviewerRoles: ["HEAD"],
      canDecide: false,
    });

    const headRefresh = await createCallerFor(db, head).approval.list({
      requestId: refreshReq.id,
    });
    expect(headRefresh.rows[0]).toMatchObject({
      reviewerRoles: ["HEAD"],
      canDecide: true,
    });

    // Historical non-PENDING requests preserve their recorded reviewAuthority.
    const adminDecided = await createCallerFor(db, admin).approval.list({
      requestId: decidedMissingReq.id,
    });
    expect(adminDecided.rows[0]).toMatchObject({
      reviewerRoles: ["ADMIN", "HEAD"],
    });
  });
});

async function captureTrpcError(work: () => Promise<unknown>) {
  try {
    await work();
  } catch (error) {
    expect(error).toBeInstanceOf(TRPCError);
    const trpcError = error as TRPCError;
    return { code: trpcError.code, message: trpcError.message };
  }
  throw new Error("Expected procedure to reject with TRPCError");
}

describe("#1459: approval.cancel pre-lock ownership check and existence-oracle hardening", () => {
  it.each(["STUDENT", "VIEWER", "COORDINATOR", "ADMIN"] as const)(
    "returns identical FORBIDDEN error and acquires zero locks for %s probing nonexistent vs. another user's request",
    async (role) => {
      const db = makeSyntheticDb();
      const owner = addUser({
        id: "coord-owner",
        role: "COORDINATOR",
        email: "owner@example.test",
      });
      const prober = addUser({
        id: `prober-${role.toLowerCase()}`,
        role,
        email: `prober-${role.toLowerCase()}@example.test`,
      });
      const pendingReq = seedPendingRequest({
        id: "req-other-pending",
        operation: "admin.createRoom",
        requesterId: owner.id,
        payloadValue: { name: "Pending room" },
      });
      const approvedReq = seedPendingRequest({
        id: "req-other-approved",
        operation: "admin.createRoom",
        requesterId: owner.id,
        payloadValue: { name: "Approved room" },
        state: "APPROVED",
      });

      const caller = createCallerFor(db, prober);

      const missingErr = await captureTrpcError(() =>
        caller.approval.cancel({ id: "req-nonexistent-id" }),
      );
      expect(state.locks).toEqual([]);
      expect(state.txCount).toBe(0);

      const pendingErr = await captureTrpcError(() =>
        caller.approval.cancel({ id: pendingReq.id }),
      );
      expect(state.locks).toEqual([]);
      expect(state.txCount).toBe(0);

      const approvedErr = await captureTrpcError(() =>
        caller.approval.cancel({ id: approvedReq.id }),
      );
      expect(state.locks).toEqual([]);
      expect(state.txCount).toBe(0);

      expect(missingErr.code).toBe("FORBIDDEN");
      expect(pendingErr).toEqual(missingErr);
      expect(approvedErr).toEqual(missingErr);
      expect(state.requests.get(pendingReq.id)?.state).toBe("PENDING");
      expect(state.requests.get(approvedReq.id)?.state).toBe("APPROVED");
    },
  );

  it.each(["COORDINATOR", "STUDENT", "VIEWER"] as const)(
    "cancels own pending request for %s in canonical lock-DAG order (username-namespace -> User FOR SHARE -> approval:<id>)",
    async (role) => {
      const db = makeSyntheticDb();
      const requester = addUser({
        id: `requester-${role.toLowerCase()}`,
        role,
        email: `requester-${role.toLowerCase()}@example.test`,
      });
      const req = seedPendingRequest({
        id: `req-own-${role.toLowerCase()}`,
        operation:
          role === "COORDINATOR" ? "admin.createRoom" : "admin.setMemberships",
        requesterId: requester.id,
        payloadValue:
          role === "COORDINATOR"
            ? { name: "Own room" }
            : { userId: requester.id, membership: { translator: true } },
      });

      const result = await createCallerFor(db, requester).approval.cancel({
        id: req.id,
      });

      expect(result).toEqual({ ok: true });
      expect(state.txCount).toBe(1);
      expect(state.locks).toEqual([
        "advisory:identity:username-namespace",
        "fence:UsernameNamespaceGuard",
        `user-row:FOR SHARE:${requester.id}`,
        `advisory:approval:${req.id}`,
      ]);
      expect(state.requests.get(req.id)?.state).toBe("CANCELLED");
      expect(
        state.auditLogs.filter((entry) => entry.kind === "CANCELLATION"),
      ).toEqual([
        expect.objectContaining({
          userId: requester.id,
          entity: "ApprovalRequest",
          entityId: req.id,
          approvalId: req.id,
          operation: req.operation,
          kind: "CANCELLATION",
        }),
      ]);
    },
  );

  it("handles concurrent deletion after pre-check with the same FORBIDDEN error (never P2025) and no cancellation write", async () => {
    const db = makeSyntheticDb();
    const requester = addUser({
      id: "coord-race-delete",
      role: "COORDINATOR",
      email: "race-delete@example.test",
    });
    const req = seedPendingRequest({
      id: "req-vanishes-before-lock",
      operation: "admin.createRoom",
      requesterId: requester.id,
      payloadValue: { name: "Vanishing room" },
    });

    const missingBaseline = await captureTrpcError(() =>
      createCallerFor(db, requester).approval.cancel({ id: "req-missing" }),
    );
    expect(state.locks).toEqual([]);

    // Simulate concurrent deletion right as approval:<id> is acquired.
    state.onLockEntity = (key) => {
      if (key === `approval:${req.id}`) {
        state.requests.delete(req.id);
      }
    };

    const raceErr = await captureTrpcError(() =>
      createCallerFor(db, requester).approval.cancel({ id: req.id }),
    );
    expect(raceErr).toEqual(missingBaseline);
    expect(
      state.auditLogs.filter((entry) => entry.kind === "CANCELLATION"),
    ).toHaveLength(0);
  });

  it("handles concurrent decision before approval:<id> re-read with CONFLICT", async () => {
    const db = makeSyntheticDb();
    const requester = addUser({
      id: "coord-race-decide",
      role: "COORDINATOR",
      email: "race-decide@example.test",
    });
    const req = seedPendingRequest({
      id: "req-decided-before-lock",
      operation: "admin.createRoom",
      requesterId: requester.id,
      payloadValue: { name: "Decided room" },
    });

    state.onLockEntity = (key) => {
      if (key === `approval:${req.id}`) {
        const current = state.requests.get(req.id);
        if (current) {
          state.requests.set(req.id, { ...current, state: "APPROVED" });
        }
      }
    };

    const raceErr = await captureTrpcError(() =>
      createCallerFor(db, requester).approval.cancel({ id: req.id }),
    );
    expect(raceErr).toEqual({
      code: "CONFLICT",
      message: "This request has already been decided.",
    });
    expect(state.requests.get(req.id)?.state).toBe("APPROVED");
    expect(
      state.auditLogs.filter((entry) => entry.kind === "CANCELLATION"),
    ).toHaveLength(0);
  });

  it("rejects concurrently suspended requester under User FOR SHARE without acquiring approval:<id>", async () => {
    const db = makeSyntheticDb();
    const requester = addUser({
      id: "coord-race-suspend",
      role: "COORDINATOR",
      email: "race-suspend@example.test",
    });
    const req = seedPendingRequest({
      id: "req-suspended-midflight",
      operation: "admin.createRoom",
      requesterId: requester.id,
      payloadValue: { name: "Suspended room" },
    });

    // Simulate suspension committing right before User FOR SHARE is read.
    state.onUserShareLock = (userId) => {
      if (userId === requester.id) {
        const current = state.users.get(requester.id);
        if (current) {
          state.users.set(requester.id, {
            ...current,
            suspendedAt: new Date("2026-04-02T00:00:00Z"),
          });
        }
      }
    };

    const raceErr = await captureTrpcError(() =>
      createCallerFor(db, requester).approval.cancel({ id: req.id }),
    );
    expect(raceErr).toEqual({
      code: "FORBIDDEN",
      message: "Your account can no longer cancel requests.",
    });
    expect(state.locks).toEqual([
      "advisory:identity:username-namespace",
      "fence:UsernameNamespaceGuard",
      `user-row:FOR SHARE:${requester.id}`,
    ]);
    expect(state.locks).not.toContain(`advisory:approval:${req.id}`);
    expect(state.requests.get(req.id)?.state).toBe("PENDING");
  });
});
