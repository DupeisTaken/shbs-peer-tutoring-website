import { createHash } from "node:crypto";
import type { Session } from "next-auth";
import superjson from "superjson";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../../generated/prisma";
import type * as AuditLogModule from "./audit/log";
import type * as StudentSignupAppealsModule from "./student-signup-appeals";
import type { TransactionDb } from "./transactions";
import type * as ApplicationStatusModule from "./tutors/application-status";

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
};

type SyntheticSurvey = {
  id: string;
  intakeTermId: string;
  tuteeId: string | null;
  email: string;
  state: "OPEN" | "ASSIGNED" | "CLOSED";
  invalidatedAt: Date | null;
  invalidReason: string | null;
  invalidatedById: string | null;
  invalidatedByName: string | null;
  invalidityVersion: number;
  submittedAt: Date;
};

type SyntheticApplication = {
  id: string;
  type: "INITIAL" | "ADDITIONAL";
  status: "PENDING" | "INTERVIEW" | "ACCEPTED" | "REJECTED" | "RECALLED";
  name: string;
  email: string;
  updatedAt: Date;
  invalidatedAt: Date | null;
  promotedTutorId: string | null;
  decidedAt: Date | null;
  decidedByTutorId: string | null;
  decisionComment: string | null;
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

const POLICY_DOCUMENTS = [
  {
    slug: "tutor-policy",
    locale: "en",
    title: "Tutor Policy",
    body: "Follow all tutoring expectations.",
    version: "1",
  },
];

const POLICY_REVISION = createHash("sha256")
  .update(
    JSON.stringify(
      POLICY_DOCUMENTS.map(({ locale, title, body, version }) => ({
        locale,
        title,
        body,
        version,
      })),
    ),
  )
  .digest("hex");

const state = vi.hoisted(() => ({
  events: [] as string[],
  firstAcquisitions: [] as string[],
  heldLocks: new Set<string>(),
  dbRef: { current: null as unknown as PrismaClient },
  users: new Map<string, SyntheticUser>(),
  tutors: new Map<
    string,
    {
      id: string;
      status: "ACTIVE" | "INACTIVE";
      email: string;
      userId?: string;
    }
  >(),
  surveys: new Map<string, SyntheticSurvey>(),
  applications: new Map<string, SyntheticApplication>(),
  interviewAssignments: [] as Array<{
    applicationId: string;
    tutorId: string;
    isHead: boolean;
  }>,
  interviewVotes: [] as Array<{
    applicationId: string;
    tutorId: string;
    accept: boolean;
  }>,
  subjectIntents: [] as Array<{
    id: string;
    applicationId: string;
    subjectId: string;
  }>,
  subjects: new Map<
    string,
    {
      id: string;
      name: string;
      active: boolean;
      groupId: string | null;
      level: { id: string; name: string; rank: number; active: boolean } | null;
    }
  >(),
  requests: new Map<string, SyntheticApprovalRequest>(),
  requestCounter: 0,
}));

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/db", () => ({
  db: new Proxy(
    {},
    {
      get(_target, prop) {
        return (state.dbRef.current as unknown as Record<PropertyKey, unknown>)[
          prop
        ];
      },
    },
  ),
}));

// Keep every lock helper, precondition check, and mutation handler real;
// stub only post-lock side-effect sinks (email queuing, audit writer, admission capture).
vi.mock("~/server/email/request-notice", () => ({
  queueRequestNotice: vi.fn(async () => undefined),
}));
vi.mock("~/server/student-signup-appeals", async (importOriginal) => {
  const actual = await importOriginal<typeof StudentSignupAppealsModule>();
  return {
    ...actual,
    enqueueSignupNotice: vi.fn(async () => null),
    deliverSignupNotice: vi.fn(async () => undefined),
  };
});
vi.mock("~/server/audit/log", async (importOriginal) => {
  const actual = await importOriginal<typeof AuditLogModule>();
  return {
    ...actual,
    recordAudit: vi.fn(async () => undefined),
  };
});
vi.mock("~/server/audit/record", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    recordAudit: vi.fn(async () => undefined),
  };
});
vi.mock("~/server/recovery/capture", () => ({
  beginAdmissionRecoveryCapture: vi.fn(async () => null),
  finishAdmissionRecoveryCapture: vi.fn(async () => undefined),
}));
vi.mock("~/server/tutors/application-status", async (importOriginal) => {
  const actual = await importOriginal<typeof ApplicationStatusModule>();
  return {
    ...actual,
    reconcileApplicationPrelocked: vi.fn(
      async (_tx: unknown, applicationId: string) => {
        const app = state.applications.get(applicationId);
        if (app?.status === "ACCEPTED" && !app.promotedTutorId) {
          app.promotedTutorId = "tutor-promoted";
        }
      },
    ),
  };
});

import { fingerprint, proposalTargets, queueProposal } from "./approvals";
import { approvalRouter } from "./api/routers/approval";
import { programRouter } from "./api/routers/program";
import { studentWorkflowRouter } from "./api/routers/student-workflow";
import { tutorRouter } from "./api/routers/tutor";
import {
  registerAppRouterDispatch,
  type RegisteredAppRouter,
} from "./api/dispatch";
import { createTRPCRouter } from "./api/trpc";

const replayTestRouter = createTRPCRouter({
  approval: approvalRouter,
  program: programRouter,
  studentWorkflow: studentWorkflowRouter,
  tutor: tutorRouter,
});

// Wire approval dispatch directly to the REAL studentWorkflow and tutor
// routers so both parseProposal and replay execute actual schemas and handlers.
registerAppRouterDispatch({
  appRouter: replayTestRouter as unknown as RegisteredAppRouter,
  createCaller: (ctx: { session: Session; db: PrismaClient }) => {
    const inner = replayTestRouter.createCaller({
      db: ctx.db,
      session: ctx.session,
      headers: new Headers(),
    });
    return {
      studentWorkflow: {
        setRequestInvalidity: (input: unknown) => {
          state.events.push("phase:replay:studentWorkflow.setRequestInvalidity");
          return inner.studentWorkflow.setRequestInvalidity(
            input as Parameters<
              typeof inner.studentWorkflow.setRequestInvalidity
            >[0],
          );
        },
      },
      tutor: {
        decideInterview: (input: unknown) => {
          state.events.push("phase:replay:tutor.decideInterview");
          return inner.tutor.decideInterview(
            input as Parameters<typeof inner.tutor.decideInterview>[0],
          );
        },
      },
      program: {
        setCaptcha: (input: unknown) => {
          state.events.push("phase:replay:program.setCaptcha");
          return inner.program.setCaptcha(
            input as Parameters<typeof inner.program.setCaptcha>[0],
          );
        },
        setSignupField: (input: unknown) => {
          state.events.push("phase:replay:program.setSignupField");
          return inner.program.setSignupField(
            input as Parameters<typeof inner.program.setSignupField>[0],
          );
        },
        setSignupContactOptions: (input: unknown) => {
          state.events.push("phase:replay:program.setSignupContactOptions");
          return inner.program.setSignupContactOptions(
            input as Parameters<
              typeof inner.program.setSignupContactOptions
            >[0],
          );
        },
      },
    };
  },
});

function recordLock(label: string) {
  state.events.push(label);
  if (!state.heldLocks.has(label)) {
    state.heldLocks.add(label);
    state.firstAcquisitions.push(label);
  }
}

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

function matchesFilter(actual: string | null | undefined, filter: unknown) {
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
  if ("id" in where && !matchesFilter(user.id, where.id)) return false;
  if ("email" in where && !matchesFilter(user.email, where.email)) return false;
  if ("tutorId" in where && !matchesFilter(user.tutorId, where.tutorId))
    return false;
  if ("studentId" in where && !matchesFilter(user.studentId, where.studentId))
    return false;
  if ("role" in where && !matchesFilter(user.role, where.role)) return false;
  if (where.suspendedAt === null && user.suspendedAt !== null) return false;
  if (where.mergedIntoId === null && user.mergedIntoId !== null) return false;
  if (where.recoveryVoidedAt === null && user.recoveryVoidedAt !== null)
    return false;
  if ("emails" in where) return false;
  if ("retainedTutorProfiles" in where) return false;
  if ("OR" in where && Array.isArray(where.OR)) {
    const clauses = where.OR as Array<Record<string, unknown>>;
    if (!clauses.some((clause) => matchesUserWhere(user, clause))) return false;
  }
  return true;
}

function isSqlObject(
  input: unknown,
): input is { strings: readonly string[]; values: readonly unknown[] } {
  return (
    typeof input === "object" &&
    input !== null &&
    "strings" in input &&
    Array.isArray((input as { strings?: unknown }).strings)
  );
}

function normalizeProposalLock(entry: string): string {
  if (!entry.startsWith("lock:proposal:")) return entry;
  return entry.slice(0, entry.lastIndexOf(":"));
}

function makeSyntheticDb(): PrismaClient {
  const tx = {
    $executeRaw: vi.fn(
      async (parts: TemplateStringsArray, ...values: unknown[]) => {
        const sql = parts.join("?");
        if (sql.includes("pg_advisory_xact_lock")) {
          const key = typeof values[0] === "string" ? values[0] : "";
          recordLock(`lock:${key}`);
        } else if (sql.includes("UsernameNamespaceGuard")) {
          state.events.push("guard:username-namespace");
        }
        return 1;
      },
    ),
    $queryRaw: vi.fn(
      async (
        parts:
          | TemplateStringsArray
          | { strings: readonly string[]; values: readonly unknown[] },
        ...values: unknown[]
      ) => {
        const sql = isSqlObject(parts)
          ? parts.strings.join("?")
          : parts.join("?");
        const params = isSqlObject(parts) ? parts.values : values;
        const id = typeof params[0] === "string" ? params[0] : "";
        if (sql.includes('"User"') && sql.includes("FOR UPDATE")) {
          recordLock(`user:FOR_UPDATE:${id}`);
          return [{ id }];
        }
        if (sql.includes('"User"') && sql.includes("FOR SHARE")) {
          recordLock(`user:FOR_SHARE:${id}`);
          return [{ id }];
        }
        if (sql.includes('"StudentSurvey"') && sql.includes("FOR UPDATE")) {
          recordLock(`survey:FOR_UPDATE:${id}`);
          return [{ id }];
        }
        if (sql.includes('"TutorApplication"') && sql.includes("FOR UPDATE")) {
          recordLock(`application:FOR_UPDATE:${id}`);
          return [{ id }];
        }
        return [];
      },
    ),
    user: {
      findUnique: vi.fn(
        async ({ where }: { where: Record<string, unknown> }) => {
          const found = [...state.users.values()].find((user) =>
            matchesUserWhere(user, where),
          );
          if (!found) return null;
          const tutor = found.tutorId ? state.tutors.get(found.tutorId) : null;
          return {
            ...found,
            tutor: tutor ? { status: tutor.status } : null,
          };
        },
      ),
      findUniqueOrThrow: vi.fn(
        async ({ where }: { where: Record<string, unknown> }) => {
          const found = [...state.users.values()].find((user) =>
            matchesUserWhere(user, where),
          );
          if (!found) throw new Error(`Missing user ${JSON.stringify(where)}`);
          const tutor = found.tutorId ? state.tutors.get(found.tutorId) : null;
          return {
            ...found,
            tutor: tutor ? { status: tutor.status } : null,
          };
        },
      ),
      findMany: vi.fn(
        async ({ where }: { where?: Record<string, unknown> } = {}) =>
          [...state.users.values()].filter((user) =>
            matchesUserWhere(user, where),
          ),
      ),
      count: vi.fn(
        async ({ where }: { where?: Record<string, unknown> } = {}) =>
          [...state.users.values()].filter((user) =>
            matchesUserWhere(user, where),
          ).length,
      ),
    },
    studentSurvey: {
      findUnique: vi.fn(async ({ where }: { where: { id?: string } }) =>
        where.id ? (state.surveys.get(where.id) ?? null) : null,
      ),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const found = state.surveys.get(where.id);
        if (!found) throw new Error(`Missing survey ${where.id}`);
        return found;
      }),
      findMany: vi.fn(
        async ({ where }: { where?: { id?: { in?: string[] } } } = {}) => {
          const ids = where?.id?.in;
          if (!ids) return [...state.surveys.values()];
          return ids
            .map((id) => state.surveys.get(id))
            .filter((row): row is SyntheticSurvey => !!row);
        },
      ),
      update: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: Partial<SyntheticSurvey>;
        }) => {
          const current = state.surveys.get(where.id);
          if (!current) throw new Error(`Missing survey ${where.id}`);
          const next = { ...current, ...data };
          state.surveys.set(where.id, next);
          return next;
        },
      ),
    },
    studentRequestReview: {
      findMany: vi.fn(async () => []),
    },
    tutorApplication: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const app = state.applications.get(where.id);
        if (!app) return null;
        return {
          ...app,
          interviewers: state.interviewAssignments.filter(
            (row) => row.applicationId === app.id,
          ),
          votes: state.interviewVotes.filter(
            (row) => row.applicationId === app.id,
          ),
          subjectIntents: state.subjectIntents.filter(
            (row) => row.applicationId === app.id,
          ),
        };
      }),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const app = state.applications.get(where.id);
        if (!app) throw new Error(`Missing application ${where.id}`);
        return {
          ...app,
          interviewers: state.interviewAssignments.filter(
            (row) => row.applicationId === app.id,
          ),
          votes: state.interviewVotes.filter(
            (row) => row.applicationId === app.id,
          ),
          subjectIntents: state.subjectIntents.filter(
            (row) => row.applicationId === app.id,
          ),
        };
      }),
      findMany: vi.fn(
        async ({ where }: { where?: { id?: { in?: string[] } } } = {}) => {
          const ids = where?.id?.in;
          if (!ids) return [...state.applications.values()];
          return ids
            .map((id) => state.applications.get(id))
            .filter((row): row is SyntheticApplication => !!row);
        },
      ),
      update: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: Partial<SyntheticApplication>;
        }) => {
          const app = state.applications.get(where.id);
          if (!app) throw new Error(`Missing application ${where.id}`);
          const next = { ...app, ...data };
          state.applications.set(where.id, next);
          return next;
        },
      ),
    },
    interviewAssignment: {
      findMany: vi.fn(
        async ({
          where,
        }: {
          where?: { applicationId?: string | { in?: string[] } };
        } = {}) => {
          const filter = where?.applicationId;
          if (!filter) return state.interviewAssignments;
          if (typeof filter === "string") {
            return state.interviewAssignments.filter(
              (row) => row.applicationId === filter,
            );
          }
          const ids = filter.in ?? [];
          return state.interviewAssignments.filter((row) =>
            ids.includes(row.applicationId),
          );
        },
      ),
      findUnique: vi.fn(
        async ({
          where,
        }: {
          where: {
            applicationId_tutorId: { applicationId: string; tutorId: string };
          };
        }) => {
          const { applicationId, tutorId } = where.applicationId_tutorId;
          return (
            state.interviewAssignments.find(
              (row) =>
                row.applicationId === applicationId && row.tutorId === tutorId,
            ) ?? null
          );
        },
      ),
    },
    interviewVote: {
      findMany: vi.fn(
        async ({
          where,
        }: {
          where?: {
            applicationId?: string | { in?: string[] };
            tutorId?: { in?: string[] };
          };
        } = {}) =>
          state.interviewVotes.filter((row) => {
            if (
              where?.applicationId &&
              !matchesFilter(row.applicationId, where.applicationId)
            )
              return false;
            if (
              where?.tutorId?.in &&
              !where.tutorId.in.includes(row.tutorId)
            )
              return false;
            return true;
          }),
      ),
    },
    applicationSubjectIntent: {
      findMany: vi.fn(
        async ({
          where,
        }: {
          where?: { applicationId?: string | { in?: string[] } };
        } = {}) => {
          const filter = where?.applicationId;
          if (!filter) return state.subjectIntents;
          return state.subjectIntents.filter((row) =>
            matchesFilter(row.applicationId, filter),
          );
        },
      ),
    },
    tutor: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const tutor = state.tutors.get(where.id);
        if (!tutor) return null;
        return {
          ...tutor,
          user: tutor.userId ? (state.users.get(tutor.userId) ?? null) : null,
        };
      }),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const tutor = state.tutors.get(where.id);
        if (!tutor) throw new Error(`Missing tutor ${where.id}`);
        return {
          ...tutor,
          user: tutor.userId ? (state.users.get(tutor.userId) ?? null) : null,
        };
      }),
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(
        async ({
          where,
        }: {
          where?: { id?: { in?: string[] }; status?: string };
        } = {}) =>
          [...state.tutors.values()]
            .filter((tutor) => {
              if (where?.id?.in && !where.id.in.includes(tutor.id))
                return false;
              if (where?.status && tutor.status !== where.status) return false;
              return true;
            })
            .map((tutor) => ({
              ...tutor,
              user: tutor.userId
                ? (state.users.get(tutor.userId) ?? null)
                : null,
            })),
      ),
      count: vi.fn(
        async ({
          where,
        }: {
          where?: { id?: string; status?: string };
        } = {}) =>
          [...state.tutors.values()].filter((tutor) => {
            if (where?.id && tutor.id !== where.id) return false;
            if (where?.status && tutor.status !== where.status) return false;
            return true;
          }).length,
      ),
    },
    subject: {
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const subject = state.subjects.get(where.id);
        if (!subject) throw new Error(`Missing subject ${where.id}`);
        return subject;
      }),
      findMany: vi.fn(
        async ({ where }: { where?: { id?: { in?: string[] } } } = {}) => {
          const ids = where?.id?.in;
          if (!ids) return [...state.subjects.values()];
          return ids
            .map((id) => state.subjects.get(id))
            .filter((row): row is NonNullable<typeof row> => !!row);
        },
      ),
    },
    tutorQualification: {
      findUnique: vi.fn(async () => null),
      upsert: vi.fn(async ({ create }: { create: Record<string, unknown> }) => ({
        id: "qual-1",
        ...create,
      })),
    },
    qualificationGrant: {
      count: vi.fn(async () => 1),
      deleteMany: vi.fn(async () => ({ count: 0 })),
      createMany: vi.fn(async () => ({ count: 1 })),
    },
    historyRowOwnership: {
      findUnique: vi.fn(async () => null),
    },
    personCombineReceipt: {
      findMany: vi.fn(async () => []),
    },
    policyDocument: {
      findMany: vi.fn(async ({ where }: { where?: { slug?: string } } = {}) =>
        POLICY_DOCUMENTS.filter(
          (doc) => !where?.slug || doc.slug === where.slug,
        ),
      ),
    },
    policyAcceptance: {
      findFirst: vi.fn(async () => ({
        id: "policy-acc-1",
        revision: POLICY_REVISION,
      })),
    },
    programSettings: {
      findUnique: vi.fn(async () => ({
        id: "program",
        captchaEnabled: false,
        captchaVersion: 0,
        signupFields: null,
      })),
      upsert: vi.fn(async ({ update }: { update?: Record<string, unknown> }) => ({
        id: "program",
        ...update,
      })),
    },
    programFeature: {
      findUnique: vi.fn(async ({ where }: { where: { key: string } }) => ({
        key: where.key,
        enabled: true,
        pendingEnabled: null,
      })),
      findMany: vi.fn(async () => [
        { key: "INTERVIEWS", enabled: true, pendingEnabled: null },
      ]),
    },
    term: {
      findFirst: vi.fn(async () => ({
        id: "term-active",
        name: "Fall 2026",
        schoolYear: "2026-2027",
        active: true,
        createdAt: new Date("2026-08-01T00:00:00Z"),
      })),
    },
    approvalRequest: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        state.requests.get(where.id) ?? null,
      ),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const req = state.requests.get(where.id);
        if (!req) throw new Error(`Missing approval request ${where.id}`);
        return req;
      }),
      findFirst: vi.fn(async () => null),
      create: vi.fn(
        async ({
          data,
        }: {
          data: Omit<SyntheticApprovalRequest, "id" | "state" | "createdAt">;
        }) => {
          state.requestCounter += 1;
          const created: SyntheticApprovalRequest = {
            id: `req-created-${state.requestCounter}`,
            state: "PENDING",
            createdAt: new Date("2026-09-02T00:00:00Z"),
            ...data,
          };
          state.requests.set(created.id, created);
          return created;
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
          if (!req) throw new Error(`Missing approval request ${where.id}`);
          const next = { ...req, ...data };
          state.requests.set(where.id, next);
          return next;
        },
      ),
    },
    auditLog: {
      create: vi.fn(async () => ({ id: "audit-1" })),
      findMany: vi.fn(async () => []),
    },
    notification: {
      create: vi.fn(async () => ({ id: "notif-1" })),
      createMany: vi.fn(async () => ({ count: 0 })),
    },
    registrationCode: {
      findMany: vi.fn(async () => []),
    },
    tutorProfileOwnership: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    studentProfileOwnership: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    retiredHistoryOwnership: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
  };

  const client = {
    ...tx,
    $transaction: vi.fn(
      async (callback: (innerTx: TransactionDb) => Promise<unknown>) =>
        callback(tx as unknown as TransactionDb),
    ),
  } as unknown as PrismaClient;

  state.dbRef.current = client;
  return client;
}

function resetEvents() {
  state.events = [];
  state.firstAcquisitions = [];
  state.heldLocks.clear();
}

function createApprovalCaller(db: PrismaClient, actor: SyntheticUser) {
  return replayTestRouter.createCaller({
    db,
    session: makeSession(actor),
    headers: new Headers(),
  });
}

function seedInterviewFixture(options: {
  accept: boolean;
  chairRole?: "ADMIN" | "COORDINATOR";
}) {
  const updatedAt = new Date("2026-09-01T10:00:00.000Z");
  const appId = "app-interview-1";
  const reviewer = addUser({
    id: "user-admin-reviewer",
    role: "ADMIN",
    email: "reviewer@example.test",
  });
  const chairUser = addUser({
    id: "user-chair",
    role: options.chairRole ?? "ADMIN",
    tutorId: "tutor-chair",
    email: "chair@example.test",
  });
  const panelist2 = addUser({
    id: "user-panel-2",
    role: "TUTOR",
    tutorId: "tutor-2",
    email: "panel2@example.test",
  });
  const panelist3 = addUser({
    id: "user-panel-3",
    role: "TUTOR",
    tutorId: "tutor-3",
    email: "panel3@example.test",
  });
  const applicantUser = addUser({
    id: "user-applicant",
    role: "STUDENT",
    email: "applicant@example.test",
  });

  state.tutors.set("tutor-chair", {
    id: "tutor-chair",
    status: "ACTIVE",
    email: chairUser.email,
    userId: chairUser.id,
  });
  state.tutors.set("tutor-2", {
    id: "tutor-2",
    status: "ACTIVE",
    email: panelist2.email,
    userId: panelist2.id,
  });
  state.tutors.set("tutor-3", {
    id: "tutor-3",
    status: "ACTIVE",
    email: panelist3.email,
    userId: panelist3.id,
  });
  state.tutors.set("tutor-promoted", {
    id: "tutor-promoted",
    status: "ACTIVE",
    email: applicantUser.email,
  });

  state.applications.set(appId, {
    id: appId,
    type: "INITIAL",
    status: "INTERVIEW",
    name: "Applicant One",
    email: applicantUser.email,
    updatedAt,
    invalidatedAt: null,
    promotedTutorId: null,
    decidedAt: null,
    decidedByTutorId: null,
    decisionComment: null,
  });

  state.interviewAssignments = [
    { applicationId: appId, tutorId: "tutor-chair", isHead: true },
    { applicationId: appId, tutorId: "tutor-2", isHead: false },
    { applicationId: appId, tutorId: "tutor-3", isHead: false },
  ];
  state.interviewVotes = [
    { applicationId: appId, tutorId: "tutor-chair", accept: options.accept },
    { applicationId: appId, tutorId: "tutor-2", accept: options.accept },
    { applicationId: appId, tutorId: "tutor-3", accept: options.accept },
  ];
  state.subjectIntents = [
    { id: "intent-1", applicationId: appId, subjectId: "subj-calc" },
  ];
  state.subjects.set("subj-calc", {
    id: "subj-calc",
    name: "AP Calculus BC",
    active: true,
    groupId: null,
    level: { id: "lvl-ap", name: "AP", rank: 3, active: true },
  });

  return { appId, updatedAt, reviewer, chairUser, applicantUser };
}

beforeEach(() => {
  resetEvents();
  state.users.clear();
  state.tutors.clear();
  state.surveys.clear();
  state.applications.clear();
  state.interviewAssignments = [];
  state.interviewVotes = [];
  state.subjectIntents = [];
  state.subjects.clear();
  state.requests.clear();
  state.requestCounter = 0;
});

describe("#1310: studentWorkflow.setRequestInvalidity precondition & replay lock order", () => {
  it("proposalTargets acquires program:period -> username-namespace -> course-catalogue -> student-survey when prelockedScope is false", async () => {
    const db = makeSyntheticDb();
    state.surveys.set("survey-1", {
      id: "survey-1",
      intakeTermId: "term-active",
      tuteeId: null,
      email: "student@example.test",
      state: "OPEN",
      invalidatedAt: null,
      invalidReason: null,
      invalidatedById: null,
      invalidatedByName: null,
      invalidityVersion: 0,
      submittedAt: new Date("2026-09-01T00:00:00Z"),
    });

    const payload = superjson.serialize({
      id: "survey-1",
      invalid: true,
      reason: "Duplicate signup request",
      expectedInvalidityVersion: 0,
    });

    await proposalTargets(
      db,
      "studentWorkflow.setRequestInvalidity",
      payload,
      false,
      false,
      undefined,
      false,
      false,
      { prelockedScope: false },
    );

    expect(state.events).toEqual([
      "lock:program:period",
      "lock:identity:username-namespace",
      "guard:username-namespace",
      "lock:course-catalogue",
      "lock:student-survey:student@example.test",
      "survey:FOR_UPDATE:survey-1",
    ]);
  });

  it("proposalTargets omits program:period/username-namespace and locks course-catalogue before student-survey when prelockedScope is true", async () => {
    const db = makeSyntheticDb();
    state.surveys.set("survey-2", {
      id: "survey-2",
      intakeTermId: "term-active",
      tuteeId: null,
      email: "clear-me@example.test",
      state: "OPEN",
      invalidatedAt: new Date("2026-09-01T01:00:00Z"),
      invalidReason: "Flagged earlier",
      invalidatedById: "admin-1",
      invalidatedByName: "Admin",
      invalidityVersion: 1,
      submittedAt: new Date("2026-09-01T00:00:00Z"),
    });

    const payload = superjson.serialize({
      id: "survey-2",
      invalid: false,
      reason: "Confirmed legitimate request",
      expectedInvalidityVersion: 1,
    });

    await proposalTargets(
      db,
      "studentWorkflow.setRequestInvalidity",
      payload,
      false,
      false,
      undefined,
      false,
      false,
      { prelockedScope: true },
    );

    expect(state.events).toEqual([
      "lock:course-catalogue",
      "lock:student-survey:clear-me@example.test",
      "survey:FOR_UPDATE:survey-2",
    ]);
  });

  it("rejects stale expectedInvalidityVersion only after acquiring course-catalogue -> student-survey -> StudentSurvey FOR UPDATE", async () => {
    const db = makeSyntheticDb();
    state.surveys.set("survey-stale", {
      id: "survey-stale",
      intakeTermId: "term-active",
      tuteeId: null,
      email: "stale@example.test",
      state: "OPEN",
      invalidatedAt: null,
      invalidReason: null,
      invalidatedById: null,
      invalidatedByName: null,
      invalidityVersion: 2,
      submittedAt: new Date("2026-09-01T00:00:00Z"),
    });

    const payload = superjson.serialize({
      id: "survey-stale",
      invalid: true,
      reason: "Stale client version",
      expectedInvalidityVersion: 1,
    });

    await expect(
      proposalTargets(
        db,
        "studentWorkflow.setRequestInvalidity",
        payload,
        false,
        false,
        undefined,
        false,
        false,
        { prelockedScope: true },
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    expect(state.events).toEqual([
      "lock:course-catalogue",
      "lock:student-survey:stale@example.test",
      "survey:FOR_UPDATE:survey-stale",
    ]);
  });

  it.each([
    {
      label: "flagging as invalid",
      invalid: true,
      initialInvalidatedAt: null,
      version: 0,
    },
    {
      label: "clearing invalid flag",
      invalid: false,
      initialInvalidatedAt: new Date("2026-09-01T01:00:00Z"),
      version: 1,
    },
  ])(
    "queueProposal -> approval.decide replay ($label) preserves canonical program:period -> username-namespace -> User -> approval/proposal -> course-catalogue -> student-survey order",
    async ({ invalid, initialInvalidatedAt, version }) => {
      const db = makeSyntheticDb();
      const coordinator = addUser({
        id: "user-coord-1",
        role: "COORDINATOR",
        email: "coord@example.test",
      });
      const reviewer = addUser({
        id: "user-admin-1",
        role: "ADMIN",
        email: "admin@example.test",
      });
      state.surveys.set("survey-replay", {
        id: "survey-replay",
        intakeTermId: "term-active",
        tuteeId: null,
        email: "replay-student@example.test",
        state: "OPEN",
        invalidatedAt: initialInvalidatedAt,
        invalidReason: initialInvalidatedAt ? "Earlier flag" : null,
        invalidatedById: initialInvalidatedAt ? reviewer.id : null,
        invalidatedByName: initialInvalidatedAt ? reviewer.name : null,
        invalidityVersion: version,
        submittedAt: new Date("2026-09-01T00:00:00Z"),
      });

      const input = {
        id: "survey-replay",
        invalid,
        reason: invalid ? "Invalid duplicate entry" : "Verified valid request",
        expectedInvalidityVersion: version,
      };

      // Step 1: queueProposal as Coordinator
      const queued = await queueProposal(
        makeSession(coordinator),
        "studentWorkflow.setRequestInvalidity",
        input,
      );

      expect(state.firstAcquisitions.map(normalizeProposalLock)).toEqual([
        "lock:program:period",
        "lock:identity:username-namespace",
        `user:FOR_SHARE:${coordinator.id}`,
        "lock:proposal:user-coord-1:studentWorkflow.setRequestInvalidity",
        "lock:course-catalogue",
        "lock:student-survey:replay-student@example.test",
        "survey:FOR_UPDATE:survey-replay",
      ]);
      // proposalTargets ran with prelockedScope: true, so program:period and
      // username-namespace were acquired exactly once (before User FOR SHARE).
      expect(
        state.events.filter((e) => e === "lock:program:period"),
      ).toHaveLength(1);
      expect(
        state.events.filter((e) => e === "lock:identity:username-namespace"),
      ).toHaveLength(1);

      // Step 2: approval.decide replay as Admin
      resetEvents();
      const decided = await createApprovalCaller(db, reviewer).approval.decide({
        id: queued.id,
        approve: true,
        note: "Confirmed in review",
      });
      expect(decided.state).toBe("APPROVED");

      const sortedActors = [reviewer.id, coordinator.id].sort();
      expect(state.firstAcquisitions).toEqual([
        "lock:program:period",
        "lock:identity:username-namespace",
        `user:FOR_SHARE:${sortedActors[0]}`,
        `user:FOR_SHARE:${sortedActors[1]}`,
        `lock:approval:${queued.id}`,
        "lock:course-catalogue",
        "lock:student-survey:replay-student@example.test",
        "survey:FOR_UPDATE:survey-replay",
      ]);

      // Verify exact precondition phase (after approval:<id>, before replay):
      // no re-entry of program:period or username-namespace, and course-catalogue
      // precedes student-survey + StudentSurvey FOR UPDATE.
      const approvalIdx = state.events.indexOf(`lock:approval:${queued.id}`);
      const replayIdx = state.events.indexOf(
        "phase:replay:studentWorkflow.setRequestInvalidity",
      );
      expect(approvalIdx).toBeGreaterThan(-1);
      expect(replayIdx).toBeGreaterThan(approvalIdx);
      const preconditionEvents = state.events.slice(approvalIdx + 1, replayIdx);
      expect(preconditionEvents).toEqual([
        "lock:course-catalogue",
        "lock:student-survey:replay-student@example.test",
        "survey:FOR_UPDATE:survey-replay",
      ]);
    },
  );
});

describe("#1328: tutor.decideInterview precondition & replay lock order", () => {
  it("proposalTargets acquires program:period -> username-namespace -> policy:tutor-policy -> course-catalogue -> planned-room-schedule -> session-planning -> interview:<id> -> TutorApplication FOR UPDATE when prelockedScope is false", async () => {
    const db = makeSyntheticDb();
    const { appId, updatedAt } = seedInterviewFixture({ accept: true });

    const payload = superjson.serialize({
      applicationId: appId,
      accept: true,
      comment: "Strong interview",
      expectedUpdatedAt: updatedAt,
      approvedSubjectIds: ["subj-calc"],
    });

    await proposalTargets(
      db,
      "tutor.decideInterview",
      payload,
      false,
      false,
      undefined,
      false,
      false,
      { prelockedScope: false },
    );

    expect(state.events).toEqual([
      "lock:program:period",
      "lock:identity:username-namespace",
      "guard:username-namespace",
      "lock:policy:tutor-policy",
      "lock:course-catalogue",
      "lock:planned-room-schedule",
      "lock:session-planning",
      `lock:interview:${appId}`,
      `application:FOR_UPDATE:${appId}`,
    ]);
  });

  it.each([
    {
      label: "accept: true with non-empty approvedSubjectIds",
      accept: true,
      approvedSubjectIds: ["subj-calc"] as string[] | undefined,
    },
    {
      label: "accept: true with empty approvedSubjectIds",
      accept: true,
      approvedSubjectIds: [] as string[] | undefined,
    },
    {
      label: "accept: true with omitted approvedSubjectIds",
      accept: true,
      approvedSubjectIds: undefined,
    },
    {
      label: "accept: false rejection",
      accept: false,
      approvedSubjectIds: undefined,
    },
  ])(
    "proposalTargets with prelockedScope: true ($label) omits username-namespace and acquires policy:tutor-policy -> course-catalogue -> interview:<id> -> TutorApplication FOR UPDATE",
    async ({ accept, approvedSubjectIds }) => {
      const db = makeSyntheticDb();
      const { appId, updatedAt } = seedInterviewFixture({ accept });

      const payload = superjson.serialize({
        applicationId: appId,
        accept,
        comment: accept ? "Approve tutor" : "Reject candidate",
        expectedUpdatedAt: updatedAt,
        ...(approvedSubjectIds !== undefined ? { approvedSubjectIds } : {}),
      });

      await proposalTargets(
        db,
        "tutor.decideInterview",
        payload,
        false,
        false,
        undefined,
        false,
        false,
        { prelockedScope: true },
      );

      expect(state.events).toEqual([
        "lock:policy:tutor-policy",
        "lock:course-catalogue",
        "lock:planned-room-schedule",
        "lock:session-planning",
        `lock:interview:${appId}`,
        `application:FOR_UPDATE:${appId}`,
      ]);
    },
  );

  it("admin.assignInterviewers respects prelockedScope and acquires course-catalogue -> planned-room-schedule -> session-planning before interview:<id> without tutor-policy (#1403)", async () => {
    const db = makeSyntheticDb();
    const { appId, updatedAt } = seedInterviewFixture({ accept: true });

    const payload = superjson.serialize({
      applicationId: appId,
      tutorIds: ["tutor-chair", "tutor-2", "tutor-3"],
      headTutorId: "tutor-chair",
      expectedUpdatedAt: updatedAt,
    });

    await proposalTargets(
      db,
      "admin.assignInterviewers",
      payload,
      false,
      false,
      undefined,
      false,
      false,
      { prelockedScope: false },
    );
    expect(state.events).toEqual([
      "lock:program:period",
      "lock:identity:username-namespace",
      "guard:username-namespace",
      "lock:course-catalogue",
      "lock:planned-room-schedule",
      "lock:planned-room-schedule",
      "lock:session-planning",
      `lock:interview:${appId}`,
      `application:FOR_UPDATE:${appId}`,
    ]);

    resetEvents();
    await proposalTargets(
      db,
      "admin.assignInterviewers",
      payload,
      false,
      false,
      undefined,
      false,
      false,
      { prelockedScope: true },
    );
    expect(state.events).toEqual([
      "lock:course-catalogue",
      "lock:planned-room-schedule",
      "lock:planned-room-schedule",
      "lock:session-planning",
      `lock:interview:${appId}`,
      `application:FOR_UPDATE:${appId}`,
    ]);
  });

  it("queueProposal for tutor.decideInterview acquires program:period -> username-namespace -> User FOR SHARE -> policy:tutor-policy -> course-catalogue -> planned-room-schedule -> session-planning -> interview:<id> -> TutorApplication FOR UPDATE -> proposal:* with no username-namespace re-entry", async () => {
    makeSyntheticDb();
    const { appId, updatedAt, chairUser } = seedInterviewFixture({
      accept: false,
      chairRole: "COORDINATOR",
    });

    const queued = await queueProposal(
      makeSession(chairUser),
      "tutor.decideInterview",
      {
        applicationId: appId,
        accept: false,
        comment: "Needs more preparation",
        expectedUpdatedAt: updatedAt,
      },
    );
    expect(queued.state).toBe("PENDING");

    expect(state.firstAcquisitions.map(normalizeProposalLock)).toEqual([
      "lock:program:period",
      "lock:identity:username-namespace",
      `user:FOR_SHARE:${chairUser.id}`,
      "lock:policy:tutor-policy",
      "lock:course-catalogue",
      "lock:planned-room-schedule",
      "lock:session-planning",
      `lock:interview:${appId}`,
      `application:FOR_UPDATE:${appId}`,
      "lock:proposal:user-chair:tutor.decideInterview",
    ]);
    expect(
      state.events.filter((e) => e === "lock:identity:username-namespace"),
    ).toHaveLength(1);
  });

  it.each([
    {
      label: "accept: true with non-empty approvedSubjectIds",
      accept: true,
      chairRole: "ADMIN" as const,
      approvedSubjectIds: ["subj-calc"] as string[] | undefined,
    },
    {
      label: "accept: true with empty approvedSubjectIds",
      accept: true,
      chairRole: "ADMIN" as const,
      approvedSubjectIds: [] as string[] | undefined,
    },
    {
      label: "accept: false rejection proposed by Coordinator chair",
      accept: false,
      chairRole: "COORDINATOR" as const,
      approvedSubjectIds: undefined,
    },
  ])(
    "approval.decide replay of tutor.decideInterview ($label) acquires policy:tutor-policy -> course-catalogue -> interview:<id> -> TutorApplication FOR UPDATE before replay enters tutor.decideInterview",
    async ({ accept, chairRole, approvedSubjectIds }) => {
      const db = makeSyntheticDb();
      const { appId, updatedAt, reviewer, chairUser, applicantUser } =
        seedInterviewFixture({ accept, chairRole });

      const input = {
        applicationId: appId,
        accept,
        comment: accept ? "Recommended for admission" : "Not ready yet",
        expectedUpdatedAt: updatedAt,
        ...(approvedSubjectIds !== undefined ? { approvedSubjectIds } : {}),
      };
      const payload = superjson.serialize(input);

      // Capture canonical targets snapshot & fingerprint matching a pending proposal
      const capturedTargets = await proposalTargets(
        db,
        "tutor.decideInterview",
        payload,
        true,
        true,
        chairUser.id,
        true,
        true,
        { prelockedScope: true },
      );
      const targetsWithPolicy = {
        ...capturedTargets,
        reviewPolicyVersion: 2,
      };
      const requestId = `req-interview-${accept ? (approvedSubjectIds?.length ?? 0) : "reject"}`;
      state.requests.set(requestId, {
        id: requestId,
        operation: "tutor.decideInterview",
        requesterId: chairUser.id,
        requesterName: chairUser.name,
        payload,
        targets: targetsWithPolicy,
        fingerprint: fingerprint(targetsWithPolicy),
        state: "PENDING",
        createdAt: new Date("2026-09-02T00:00:00Z"),
      });

      resetEvents();
      const decided = await createApprovalCaller(db, reviewer).approval.decide({
        id: requestId,
        approve: true,
        note: "Reviewed interview outcome",
      });
      expect(decided.state).toBe("APPROVED");

      // Exact first-acquisition lock order across the entire approval.decide +
      // proposalTargets + replayed tutor.decideInterview (including validatePanel
      // and approveQualification) transaction:
      const sortedUsers = [
        applicantUser.id,
        reviewer.id,
        chairUser.id,
      ].sort();
      const expectedUserRowLocks = sortedUsers.map((id) =>
        id === applicantUser.id
          ? `user:FOR_UPDATE:${id}`
          : `user:FOR_SHARE:${id}`,
      );
      expect(state.firstAcquisitions).toEqual([
        "lock:program:period",
        "lock:identity:username-namespace",
        `lock:account-profile:${applicantUser.id}`,
        ...expectedUserRowLocks,
        `lock:approval:${requestId}`,
        "lock:policy:tutor-policy",
        "lock:course-catalogue",
        "lock:planned-room-schedule",
        "lock:session-planning",
        `lock:interview:${appId}`,
        `application:FOR_UPDATE:${appId}`,
      ]);

      // Verify exact precondition phase (after approval:<id>, before replay):
      // username-namespace is not re-acquired, and policy:tutor-policy ->
      // course-catalogue -> planned-room-schedule -> session-planning ->
      // interview:<id> -> TutorApplication FOR UPDATE holds.
      const approvalIdx = state.events.indexOf(`lock:approval:${requestId}`);
      const replayIdx = state.events.indexOf(
        "phase:replay:tutor.decideInterview",
      );
      expect(approvalIdx).toBeGreaterThan(-1);
      expect(replayIdx).toBeGreaterThan(approvalIdx);
      expect(state.events.slice(approvalIdx + 1, replayIdx)).toEqual([
        "lock:policy:tutor-policy",
        "lock:course-catalogue",
        "lock:planned-room-schedule",
        "lock:session-planning",
        `lock:interview:${appId}`,
        `application:FOR_UPDATE:${appId}`,
      ]);

      // Confirm replay actually executed tutor.decideInterview through its
      // upfront lockCatalogue + validateInterviewDecision -> validatePanel
      // (and approveQualification when approvedSubjectIds is non-empty), all
      // hitting an already-held course-catalogue lock after precondition capture.
      const replayEvents = state.events.slice(replayIdx + 1);
      const replayCatalogueCalls = replayEvents.filter(
        (e) => e === "lock:course-catalogue",
      ).length;
      expect(replayCatalogueCalls).toBe(
        accept && (approvedSubjectIds?.length ?? 0) > 0 ? 3 : 2,
      );
      expect(state.applications.get(appId)?.status).toBe(
        accept ? "ACCEPTED" : "REJECTED",
      );
    },
  );
});

describe("#1327 sibling: program setting queueProposal & proposalTargets lock order", () => {
  const PROGRAM_SETTING_CASES = [
    {
      operation: "program.setCaptcha" as const,
      settingLock: "lock:program:captcha",
      input: { enabled: false, expectedVersion: 0 },
    },
    {
      operation: "program.setSignupField" as const,
      settingLock: "lock:signup-fields",
      input: {
        form: "tutee" as const,
        field: "phone",
        state: "required" as const,
        expectedState: "optional" as const,
      },
    },
    {
      operation: "program.setSignupContactOptions" as const,
      settingLock: "lock:signup-fields",
      input: {
        methods: [
          { id: "email", label: "Email", requiresPhone: false, sample: "" },
        ],
        phoneSample: "",
        contactSample: "",
        expectedVersion: 0,
      },
    },
  ] as const;

  it.each(PROGRAM_SETTING_CASES)(
    "proposalTargets for $operation acquires $settingLock when prelockedScope is false and skips it when prelockedScope is true",
    async ({ operation, settingLock, input }) => {
      const db = makeSyntheticDb();
      const payload = superjson.serialize(input);

      await proposalTargets(
        db,
        operation,
        payload,
        false,
        false,
        undefined,
        false,
        false,
        { prelockedScope: false },
      );
      expect(state.events).toEqual([settingLock]);

      resetEvents();
      await proposalTargets(
        db,
        operation,
        payload,
        false,
        false,
        undefined,
        false,
        false,
        { prelockedScope: true },
      );
      expect(state.events).toEqual([]);
    },
  );

  it("proposalTargets for program.setSignupField still rejects locked or nonexistent fields when prelockedScope is true", async () => {
    const db = makeSyntheticDb();
    for (const field of ["email", "nonexistent_field"]) {
      resetEvents();
      const payload = superjson.serialize({
        form: "tutee",
        field,
        state: "optional",
        expectedState: "required",
      });
      await expect(
        proposalTargets(
          db,
          "program.setSignupField",
          payload,
          false,
          false,
          undefined,
          false,
          false,
          { prelockedScope: true },
        ),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(state.events).toEqual([]);
    }
  });

  it.each(PROGRAM_SETTING_CASES)(
    "queueProposal -> approval.decide replay for $operation preserves username-namespace -> $settingLock -> User FOR SHARE -> proposal/approval order with zero post-proposal setting re-entry",
    async ({ operation, settingLock, input }) => {
      const db = makeSyntheticDb();
      const coordinator = addUser({
        id: "user-coord-setting",
        role: "COORDINATOR",
        email: "coord-setting@example.test",
      });
      const reviewer = addUser({
        id: "user-admin-setting",
        role: "ADMIN",
        email: "admin-setting@example.test",
      });

      // Step 1: queueProposal acquires setting lock BEFORE User FOR SHARE and proposal:*
      const queued = await queueProposal(
        makeSession(coordinator),
        operation,
        input,
      );
      expect(queued.state).toBe("PENDING");
      expect(state.firstAcquisitions.map(normalizeProposalLock)).toEqual([
        "lock:identity:username-namespace",
        settingLock,
        `user:FOR_SHARE:${coordinator.id}`,
        `lock:proposal:${coordinator.id}:${operation}`,
      ]);
      // proposalTargets ran with prelockedScope: true, so the setting lock was
      // acquired exactly once (before User FOR SHARE and proposal:*).
      expect(state.events.filter((e) => e === settingLock)).toHaveLength(1);

      // Step 2: approval.decide replay acquires setting lock BEFORE User FOR SHARE
      // and approval:<id>, with zero setting lock calls during proposalTargets.
      resetEvents();
      const decided = await createApprovalCaller(db, reviewer).approval.decide({
        id: queued.id,
        approve: true,
        note: "Approved program setting change",
      });
      expect(decided.state).toBe("APPROVED");

      const sortedActors = [reviewer.id, coordinator.id].sort();
      expect(state.firstAcquisitions).toEqual([
        "lock:identity:username-namespace",
        settingLock,
        `user:FOR_SHARE:${sortedActors[0]}`,
        `user:FOR_SHARE:${sortedActors[1]}`,
        `lock:approval:${queued.id}`,
      ]);

      const approvalIdx = state.events.indexOf(`lock:approval:${queued.id}`);
      const replayIdx = state.events.indexOf(`phase:replay:${operation}`);
      expect(approvalIdx).toBeGreaterThan(-1);
      expect(replayIdx).toBeGreaterThan(approvalIdx);
      expect(state.events.slice(approvalIdx + 1, replayIdx)).toEqual([]);
    },
  );
});

describe("#1384: admin.updateTutor proposalTargets canonical lock order", () => {
  it("acquires course-catalogue -> planned-room-schedule -> session-planning strictly before tutor:<id>", async () => {
    const db = makeSyntheticDb();
    const tutorId = "tutor-update-lock";
    state.tutors.set(tutorId, {
      id: tutorId,
      status: "ACTIVE",
      email: "linked-tutor@example.test",
    });
    const payload = superjson.serialize({
      id: tutorId,
      status: "OPTED_OUT",
    });

    await proposalTargets(
      db,
      "admin.updateTutor",
      payload,
      false,
      false,
      undefined,
      false,
      false,
      { prelockedScope: false },
    );

    expect(state.events).toEqual([
      "lock:program:period",
      "lock:identity:username-namespace",
      "guard:username-namespace",
      "lock:course-catalogue",
      "lock:planned-room-schedule",
      "lock:planned-room-schedule",
      "lock:session-planning",
      `lock:tutor:${tutorId}`,
    ]);

    resetEvents();
    await proposalTargets(
      db,
      "admin.updateTutor",
      payload,
      false,
      false,
      undefined,
      false,
      false,
      { prelockedScope: true },
    );

    expect(state.events).toEqual([
      "lock:course-catalogue",
      "lock:planned-room-schedule",
      "lock:planned-room-schedule",
      "lock:session-planning",
      `lock:tutor:${tutorId}`,
    ]);
  });
});
