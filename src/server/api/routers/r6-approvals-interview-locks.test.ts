import { createHash } from "node:crypto";
import type { Session } from "next-auth";
import superjson from "superjson";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { PrismaClient } from "../../../../generated/prisma";
import type * as AuditLogModule from "~/server/audit/log";
import type * as InterviewHoursModule from "~/server/interview-hours";
import type * as RecoveryCaptureModule from "~/server/recovery/capture";
import { databaseScope } from "~/server/db-scope";
import { lockCorrectionAssignments } from "~/server/recovery/adapters/correction-state";
import { lockParticipantDomain } from "~/server/recovery/adapters/participant";
import {
  lockTuteeReviewsInOrder,
  resolveActivePairingCoTuteeIds,
} from "~/server/request-review";
import type { TransactionDb } from "~/server/transactions";
import type * as ApplicationStatusModule from "~/server/tutors/application-status";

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

type SyntheticTranslationDraft = {
  id: string;
  authorId: string;
  authorName: string;
  operation: string;
  payload: Record<string, unknown>;
  state: "PENDING" | "APPROVED" | "REJECTED";
  updatedAt: Date;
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
      status: "ACTIVE" | "INACTIVE" | "ARCHIVED";
      email: string;
      userId?: string;
      personId?: string | null;
      historyIdentityRevision?: number;
    }
  >(),
  tutees: new Map<
    string,
    {
      id: string;
      status: "PENDING" | "ACTIVE" | "INACTIVE" | "OPTED_OUT";
      updatedAt: Date;
      personId?: string | null;
      historyIdentityRevision?: number;
    }
  >(),
  surveys: new Map<string, { id: string; tuteeId: string; email: string }>(),
  pairings: [] as Array<{
    id: string;
    termId: string;
    tutorId: string;
    tuteeIds: string[];
  }>,
  studentAppeals: new Map<
    string,
    {
      id: string;
      studentId: string;
      cardId: string;
      state: "PENDING" | "UPHELD" | "OVERTURNED";
      updatedAt: Date;
    }
  >(),
  disciplinaryCards: new Map<
    string,
    { id: string; tuteeId: string; reviewStatus: string }
  >(),
  applications: new Map<string, SyntheticApplication>(),
  registrationCodes: [] as Array<{
    applicationId: string;
    tutorId: string | null;
    code?: string;
  }>,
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
  languages: new Map<
    string,
    {
      code: string;
      label: string;
      sortOrder: number;
      builtIn: boolean;
      enabled: boolean;
      createdAt: Date;
    }
  >(),
  customPages: new Map<
    string,
    { id: string; slug: string; title: Record<string, string>; updatedAt: Date }
  >(),
  pageLayouts: new Map<
    string,
    { ownerKey: string; blocks: unknown; updatedAt: Date }
  >(),
  homeImages: new Set<string>(),
  translationDrafts: new Map<string, SyntheticTranslationDraft>(),
  requests: new Map<string, SyntheticApprovalRequest>(),
  requestCounter: 0,
  reconcileCalls: [] as Array<{
    applicationId: string;
    prelockedProfileIds: readonly string[];
  }>,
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
vi.mock("~/server/audit/log", async (importOriginal) => {
  const actual = await importOriginal<typeof AuditLogModule>();
  return {
    ...actual,
    recordAudit: vi.fn(async () => undefined),
  };
});
vi.mock("~/server/recovery/capture", async (importOriginal) => {
  const actual = await importOriginal<typeof RecoveryCaptureModule>();
  return {
    ...actual,
    beginAdmissionRecoveryCapture: vi.fn(async () => null),
    finishAdmissionRecoveryCapture: vi.fn(async () => undefined),
  };
});
vi.mock("~/server/interview-hours", async (importOriginal) => {
  const actual = await importOriginal<typeof InterviewHoursModule>();
  return {
    ...actual,
    interviewHourRows: vi.fn(async () => []),
    recordInterviewApprovalService: vi.fn(async () => undefined),
    sameInterviewCompletionEvidence: vi.fn(() => false),
  };
});
vi.mock("~/server/notifications/create", () => ({
  managementReviewers: vi.fn(async () => []),
  notifyTutors: vi.fn(async () => undefined),
  notifyAdmins: vi.fn(async () => undefined),
  notifyUsers: vi.fn(async () => undefined),
}));
vi.mock("~/server/tutors/application-status", async (importOriginal) => {
  const actual = await importOriginal<typeof ApplicationStatusModule>();
  return {
    ...actual,
    reconcileApplicationPrelocked: vi.fn(
      async (
        _tx: unknown,
        applicationId: string,
        prelockedProfileIds: readonly string[],
      ) => {
        state.reconcileCalls.push({
          applicationId,
          prelockedProfileIds: [...prelockedProfileIds],
        });
        const app = state.applications.get(applicationId);
        if (app?.status === "ACCEPTED" && !app.promotedTutorId) {
          app.promotedTutorId = "tutor-newly-promoted";
        }
      },
    ),
  };
});

import {
  isTranslationDestinationApprovalOperation,
  proposalTargets,
  queueProposal,
  TRANSLATION_DESTINATION_APPROVAL_OPERATIONS,
} from "~/server/approvals";
import {
  registerAppRouterDispatch,
  type RegisteredAppRouter,
} from "~/server/api/dispatch";
import { createTRPCRouter, protectedProcedure } from "~/server/api/trpc";
import {
  approvalRouter,
  isIdentityApprovalOperation,
  isPeriodIdentityApprovalOperation,
  resolveApprovalProfileLockIds,
} from "./approval";
import { homeRouter } from "./home";
import { i18nRouter } from "./i18n";
import { localizationRouter } from "./localization";
import { translationReviewRouter } from "./translation-review";
import { tutorRouter } from "./tutor";

const stubAdminRouter = createTRPCRouter({
  setTuteeStatus: protectedProcedure
    .input(
      z.object({
        id: z.string(),
        status: z.enum(["PENDING", "ACTIVE", "INACTIVE", "OPTED_OUT"]),
        expectedUpdatedAt: z.coerce.date(),
        reason: z.string().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const tx = databaseScope.getStore();
      if (!tx) throw new Error("Missing transaction scope during replay");
      await lockParticipantDomain(tx, "TUTEE", input.id);
      return { ok: true };
    }),
});

const stubStudentRouter = createTRPCRouter({
  decideAppeal: protectedProcedure
    .input(
      z.object({
        id: z.string(),
        overturn: z.boolean(),
        reason: z.string(),
        expectedUpdatedAt: z.coerce.date(),
      }),
    )
    .mutation(async ({ input }) => {
      const tx = databaseScope.getStore();
      if (!tx) throw new Error("Missing transaction scope during replay");
      const appeal = state.studentAppeals.get(input.id);
      if (!appeal) throw new Error(`Missing appeal ${input.id}`);
      await lockCorrectionAssignments(tx);
      const coTuteeIds = await resolveActivePairingCoTuteeIds(tx, [
        appeal.studentId,
      ]);
      await lockTuteeReviewsInOrder(tx, [appeal.studentId, ...coTuteeIds]);
      await tx.$queryRaw`SELECT id FROM "DisciplinaryCard" WHERE id = ${appeal.cardId} FOR UPDATE`;
      return { ok: true };
    }),
});

const testRouter = createTRPCRouter({
  admin: stubAdminRouter,
  approval: approvalRouter,
  home: homeRouter,
  i18n: i18nRouter,
  localization: localizationRouter,
  student: stubStudentRouter,
  translationReview: translationReviewRouter,
  tutor: tutorRouter,
});

registerAppRouterDispatch({
  appRouter: testRouter as unknown as RegisteredAppRouter,
  createCaller: (ctx: { session: Session; db: PrismaClient }) => {
    const inner = testRouter.createCaller({
      db: ctx.db,
      session: ctx.session,
      headers: new Headers(),
    });
    const wrap =
      <TInput, TResult>(
        op: string,
        fn: (input: TInput) => Promise<TResult>,
      ) =>
      (input: TInput) => {
        state.events.push(`phase:replay:${op}`);
        return fn(input);
      };
    return {
      admin: {
        setTuteeStatus: wrap(
          "admin.setTuteeStatus",
          inner.admin.setTuteeStatus,
        ),
      },
      home: {
        createNews: wrap("home.createNews", inner.home.createNews),
        removeNewsTranslation: wrap(
          "home.removeNewsTranslation",
          inner.home.removeNewsTranslation,
        ),
        deleteNews: wrap("home.deleteNews", inner.home.deleteNews),
        deleteImage: wrap("home.deleteImage", inner.home.deleteImage),
        createSection: wrap("home.createSection", inner.home.createSection),
        removeSectionTranslation: wrap(
          "home.removeSectionTranslation",
          inner.home.removeSectionTranslation,
        ),
        deleteSection: wrap("home.deleteSection", inner.home.deleteSection),
        setLayout: wrap("home.setLayout", inner.home.setLayout),
        deletePage: wrap("home.deletePage", inner.home.deletePage),
        setContent: wrap("home.setContent", inner.home.setContent),
        setNewsTranslation: wrap(
          "home.setNewsTranslation",
          inner.home.setNewsTranslation,
        ),
        setSectionTranslation: wrap(
          "home.setSectionTranslation",
          inner.home.setSectionTranslation,
        ),
        setPageTitle: wrap("home.setPageTitle", inner.home.setPageTitle),
      },
      localization: {
        setString: wrap("localization.setString", inner.localization.setString),
      },
      student: {
        decideAppeal: wrap("student.decideAppeal", inner.student.decideAppeal),
      },
      i18n: {
        addLanguage: wrap("i18n.addLanguage", inner.i18n.addLanguage),
        setLanguageEnabled: wrap(
          "i18n.setLanguageEnabled",
          inner.i18n.setLanguageEnabled,
        ),
        reorderLanguages: wrap(
          "i18n.reorderLanguages",
          inner.i18n.reorderLanguages,
        ),
        deleteLanguage: wrap("i18n.deleteLanguage", inner.i18n.deleteLanguage),
      },
      translationReview: {
        decide: wrap(
          "translationReview.decide",
          inner.translationReview.decide,
        ),
      },
      tutor: {
        decideInterview: wrap(
          "tutor.decideInterview",
          inner.tutor.decideInterview,
        ),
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

function resetEvents() {
  state.events = [];
  state.firstAcquisitions = [];
  state.heldLocks.clear();
  state.reconcileCalls = [];
}

function normalizeProposalLock(entry: string): string {
  if (!entry.startsWith("lock:proposal:")) return entry;
  return entry.slice(0, entry.lastIndexOf(":"));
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
    canTranslate: true,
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
  if ("retainedTutorProfiles" in where) {
    const some = (
      where.retainedTutorProfiles as { some?: { tutorId?: string } } | undefined
    )?.some;
    if (!some?.tutorId || !(user.retainedTutorIds ?? []).includes(some.tutorId))
      return false;
  }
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
        if (sql.includes('"TutorApplication"') && sql.includes("FOR UPDATE")) {
          recordLock(`application:FOR_UPDATE:${id}`);
          return [{ id }];
        }
        if (sql.includes('"StudentSurvey"') && sql.includes("FOR UPDATE")) {
          recordLock(`survey:FOR_UPDATE:${id}`);
          return [{ id }];
        }
        if (sql.includes('"Tutee"') && sql.includes("FOR UPDATE")) {
          recordLock(`tutee:FOR_UPDATE:${id}`);
          return [{ id }];
        }
        if (sql.includes('"DisciplinaryCard"') && sql.includes("FOR UPDATE")) {
          recordLock(`card:FOR_UPDATE:${id}`);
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
          [...state.users.values()]
            .filter((user) => matchesUserWhere(user, where))
            .sort((a, b) => a.id.localeCompare(b.id)),
      ),
      count: vi.fn(
        async ({ where }: { where?: Record<string, unknown> } = {}) =>
          [...state.users.values()].filter((user) =>
            matchesUserWhere(user, where),
          ).length,
      ),
    },
    tutor: {
      findUnique: vi.fn(
        async ({ where }: { where: { id?: string; email?: string } }) => {
          if (where.id) {
            const tutor = state.tutors.get(where.id);
            if (!tutor) return null;
            return {
              ...tutor,
              personId: tutor.personId ?? null,
              historyIdentityRevision: tutor.historyIdentityRevision ?? 0,
              user: tutor.userId
                ? (state.users.get(tutor.userId) ?? null)
                : null,
            };
          }
          if (where.email) {
            for (const tutor of state.tutors.values()) {
              if (tutor.email.toLowerCase() === where.email.toLowerCase()) {
                return {
                  ...tutor,
                  personId: tutor.personId ?? null,
                  historyIdentityRevision: tutor.historyIdentityRevision ?? 0,
                };
              }
            }
          }
          return null;
        },
      ),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const tutor = state.tutors.get(where.id);
        if (!tutor) throw new Error(`Missing tutor ${where.id}`);
        return {
          ...tutor,
          personId: tutor.personId ?? null,
          historyIdentityRevision: tutor.historyIdentityRevision ?? 0,
          user: tutor.userId ? (state.users.get(tutor.userId) ?? null) : null,
        };
      }),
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
        async ({ where }: { where?: { id?: string; status?: string } } = {}) =>
          [...state.tutors.values()].filter((tutor) => {
            if (where?.id && tutor.id !== where.id) return false;
            if (where?.status && tutor.status !== where.status) return false;
            return true;
          }).length,
      ),
    },
    tutee: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const tutee = state.tutees.get(where.id);
        if (!tutee) return null;
        return {
          ...tutee,
          personId: tutee.personId ?? null,
          historyIdentityRevision: tutee.historyIdentityRevision ?? 0,
        };
      }),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const tutee = state.tutees.get(where.id);
        if (!tutee) throw new Error(`Missing tutee ${where.id}`);
        return {
          ...tutee,
          personId: tutee.personId ?? null,
          historyIdentityRevision: tutee.historyIdentityRevision ?? 0,
        };
      }),
    },
    studentSurvey: {
      findUnique: vi.fn(
        async ({ where }: { where: { tuteeId?: string; id?: string } }) => {
          if (where.tuteeId) {
            return state.surveys.get(where.tuteeId) ?? null;
          }
          if (where.id) {
            return (
              [...state.surveys.values()].find((s) => s.id === where.id) ?? null
            );
          }
          return null;
        },
      ),
      findMany: vi.fn(
        async ({
          where,
        }: {
          where?: {
            tuteeId?: { in?: string[] };
            invalidityVersion?: { gt?: number };
          };
        } = {}) => {
          if (where?.invalidityVersion?.gt !== undefined) return [];
          const ids = where?.tuteeId?.in;
          if (!ids) return [...state.surveys.values()];
          return ids
            .map((id) => state.surveys.get(id))
            .filter(
              (row): row is { id: string; tuteeId: string; email: string } =>
                !!row,
            );
        },
      ),
    },
    pairing: {
      findMany: vi.fn(
        async ({
          where,
        }: {
          where?: {
            termId?: string;
            tutorId?: string;
            tutees?: { some?: { tuteeId?: string } };
          };
        } = {}) =>
          state.pairings
            .filter((row) => {
              if (where?.termId && row.termId !== where.termId) return false;
              if (where?.tutorId && row.tutorId !== where.tutorId) return false;
              if (
                where?.tutees?.some?.tuteeId &&
                !row.tuteeIds.includes(where.tutees.some.tuteeId)
              )
                return false;
              return true;
            })
            .map((row) => ({
              id: row.id,
              termId: row.termId,
              tutorId: row.tutorId,
              subject: "Math",
              dayOfWeek: 1,
              startMin: 540,
              endMin: 600,
              timeSlotId: null,
              roomId: null,
              roomMode: "LEGACY",
              roomVersion: 0,
              tutor: {
                status: state.tutors.get(row.tutorId)?.status ?? "ACTIVE",
              },
              tutees: row.tuteeIds.map((tuteeId) => ({ tuteeId })),
            })),
      ),
    },
    pairingTutee: {
      findMany: vi.fn(
        async ({
          where,
        }: {
          where?: {
            tuteeId?: { in?: string[] };
            pairingId?: { in?: string[] };
          };
        } = {}) => {
          const rows: Array<{ pairingId: string; tuteeId: string }> = [];
          for (const pairing of state.pairings) {
            for (const tuteeId of pairing.tuteeIds) {
              if (
                where?.tuteeId?.in &&
                !where.tuteeId.in.includes(tuteeId)
              )
                continue;
              if (
                where?.pairingId?.in &&
                !where.pairingId.in.includes(pairing.id)
              )
                continue;
              rows.push({ pairingId: pairing.id, tuteeId });
            }
          }
          return rows;
        },
      ),
    },
    studentAppeal: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        state.studentAppeals.get(where.id) ?? null,
      ),
    },
    participantConsolidation: {
      findUnique: vi.fn(async () => null),
    },
    disciplinaryCard: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        state.disciplinaryCards.get(where.id) ?? null,
      ),
      findMany: vi.fn(
        async ({ where }: { where?: { id?: { in?: string[] } } } = {}) => {
          const ids = where?.id?.in;
          if (!ids) return [...state.disciplinaryCards.values()];
          return ids
            .map((id) => state.disciplinaryCards.get(id))
            .filter(
              (
                row,
              ): row is { id: string; tuteeId: string; reviewStatus: string } =>
                !!row,
            );
        },
      ),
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
      findUnique: vi.fn(async ({ where }: { where: { tutorId: string } }) => {
        for (const user of state.users.values()) {
          if ((user.retainedTutorIds ?? []).includes(where.tutorId)) {
            return { userId: user.id, tutorId: where.tutorId, revision: 1 };
          }
        }
        return null;
      }),
      findMany: vi.fn(
        async ({ where }: { where?: { tutorId?: { in?: string[] } } } = {}) => {
          const ids = where?.tutorId?.in ?? [];
          const rows: Array<{ userId: string; tutorId: string }> = [];
          for (const user of state.users.values()) {
            for (const tutorId of user.retainedTutorIds ?? []) {
              if (ids.length === 0 || ids.includes(tutorId)) {
                rows.push({ userId: user.id, tutorId });
              }
            }
          }
          return rows;
        },
      ),
    },
    studentProfileOwnership: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    retiredHistoryOwnership: {
      findUnique: vi.fn(async () => null),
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
    registrationCode: {
      findMany: vi.fn(
        async ({ where }: { where?: { applicationId?: string } } = {}) =>
          state.registrationCodes.filter(
            (row) =>
              !where?.applicationId ||
              row.applicationId === where.applicationId,
          ),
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
          return state.interviewAssignments.filter((row) =>
            matchesFilter(row.applicationId, filter),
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
      upsert: vi.fn(
        async ({ create }: { create: Record<string, unknown> }) => ({
          id: "qual-1",
          ...create,
        }),
      ),
    },
    qualificationGrant: {
      count: vi.fn(async () => 1),
      findMany: vi.fn(async () => []),
      deleteMany: vi.fn(async () => ({ count: 0 })),
      createMany: vi.fn(async () => ({ count: 1 })),
    },
    language: {
      findUnique: vi.fn(async ({ where }: { where: { code: string } }) =>
        state.languages.get(where.code) ?? null,
      ),
      findMany: vi.fn(
        async ({ where }: { where?: { code?: { in?: string[] } } } = {}) => {
          const all = [...state.languages.values()];
          const codes = where?.code?.in;
          return codes ? all.filter((row) => codes.includes(row.code)) : all;
        },
      ),
      upsert: vi.fn(async ({ where }: { where: { code: string } }) => ({
        code: where.code,
      })),
      update: vi.fn(async ({ where }: { where: { code: string } }) => ({
        code: where.code,
      })),
      deleteMany: vi.fn(async () => ({ count: 1 })),
    },
    pageLayout: {
      findUnique: vi.fn(async ({ where }: { where: { ownerKey: string } }) =>
        state.pageLayouts.get(where.ownerKey) ?? null,
      ),
      findMany: vi.fn(
        async ({ where }: { where?: { ownerKey?: string } } = {}) => {
          if (where?.ownerKey) {
            const row = state.pageLayouts.get(where.ownerKey);
            return row ? [row] : [];
          }
          return [...state.pageLayouts.values()];
        },
      ),
      upsert: vi.fn(
        async ({ where }: { where: { ownerKey: string } }) => ({
          ownerKey: where.ownerKey,
          updatedAt: new Date("2026-09-02T00:00:00Z"),
        }),
      ),
      update: vi.fn(async ({ where }: { where: { ownerKey: string } }) => ({
        ownerKey: where.ownerKey,
      })),
      deleteMany: vi.fn(async () => ({ count: 1 })),
    },
    homeImage: {
      findMany: vi.fn(
        async ({ where }: { where?: { id?: { in?: string[] } } } = {}) => {
          const ids = where?.id?.in ?? [...state.homeImages];
          return ids
            .filter((id) => state.homeImages.has(id))
            .map((id) => ({ id }));
        },
      ),
    },
    customPage: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        state.customPages.get(where.id) ?? null,
      ),
      findMany: vi.fn(async () => [...state.customPages.values()]),
      update: vi.fn(async ({ where }: { where: { id: string } }) => ({
        id: where.id,
      })),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => ({
        id: where.id,
      })),
    },
    homeContent: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      upsert: vi.fn(async () => ({ key: "tagline", locale: "en" })),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    newsPost: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({
        id: where.id,
      })),
      create: vi.fn(async () => ({ id: "news-created-1" })),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => ({
        id: where.id,
      })),
    },
    newsTranslation: {
      findUnique: vi.fn(async () => null),
      upsert: vi.fn(async () => ({ postId: "news-1", locale: "zh" })),
      deleteMany: vi.fn(async () => ({ count: 1 })),
    },
    landingSection: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({
        id: where.id,
      })),
      aggregate: vi.fn(async () => ({ _max: { sortOrder: 1 } })),
      create: vi.fn(async () => ({ id: "section-created-1" })),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => ({
        id: where.id,
      })),
    },
    landingSectionTranslation: {
      findUnique: vi.fn(async () => null),
      upsert: vi.fn(async () => ({ sectionId: "sec-1", locale: "zh" })),
      deleteMany: vi.fn(async () => ({ count: 1 })),
    },
    messageOverride: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      upsert: vi.fn(async () => ({ locale: "en", key: "helpNav.title" })),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    translationDraft: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        state.translationDrafts.get(where.id) ?? null,
      ),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const draft = state.translationDrafts.get(where.id);
        if (!draft) throw new Error(`Missing translationDraft ${where.id}`);
        return draft;
      }),
      update: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: Partial<SyntheticTranslationDraft>;
        }) => {
          const draft = state.translationDrafts.get(where.id);
          if (!draft) throw new Error(`Missing translationDraft ${where.id}`);
          const next = { ...draft, ...data };
          state.translationDrafts.set(where.id, next);
          return next;
        },
      ),
    },
    policyDocument: {
      findMany: vi.fn(
        async ({
          where,
        }: { where?: { slug?: string; locale?: string } } = {}) =>
          POLICY_DOCUMENTS.filter(
            (doc) =>
              (!where?.slug || doc.slug === where.slug) &&
              (!where?.locale || doc.locale === where.locale),
          ),
      ),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    policyArchive: {
      createMany: vi.fn(async () => ({ count: 0 })),
    },
    policyAcceptance: {
      findFirst: vi.fn(async () => ({
        id: "policy-acc-1",
        revision: POLICY_REVISION,
      })),
    },
    programSettings: {
      findUnique: vi.fn(async () => ({ id: "program" })),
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
        schoolYear: "2026-2027",
        quarter: "Q1",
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

function createCallerFor(db: PrismaClient, actor: SyntheticUser) {
  return testRouter.createCaller({
    db,
    session: makeSession(actor),
    headers: new Headers(),
  });
}

beforeEach(() => {
  resetEvents();
  state.users.clear();
  state.tutors.clear();
  state.tutees.clear();
  state.surveys.clear();
  state.pairings = [];
  state.studentAppeals.clear();
  state.disciplinaryCards.clear();
  state.applications.clear();
  state.registrationCodes = [];
  state.interviewAssignments = [];
  state.interviewVotes = [];
  state.subjectIntents = [];
  state.subjects.clear();
  state.languages.clear();
  state.customPages.clear();
  state.pageLayouts.clear();
  state.homeImages.clear();
  state.translationDrafts.clear();
  state.requests.clear();
  state.requestCounter = 0;
});

describe("#1424: canonical translation:destinations and home:images -> home:layout:* lock ordering", () => {
  const ALL_TRANSLATION_DESTINATION_OPS = [
    "home.createNews",
    "home.removeNewsTranslation",
    "home.deleteNews",
    "home.deleteImage",
    "home.createSection",
    "home.removeSectionTranslation",
    "home.deleteSection",
    "home.setLayout",
    "home.deletePage",
    "home.setContent",
    "home.setNewsTranslation",
    "home.setSectionTranslation",
    "home.setPageTitle",
    "localization.setString",
    "i18n.addLanguage",
    "i18n.setLanguageEnabled",
    "i18n.reorderLanguages",
    "i18n.deleteLanguage",
    "translationReview.decide",
  ] as const;

  it("registers all 19 translation-destination operations in both TRANSLATION_DESTINATION_APPROVAL_OPERATIONS and IDENTITY_APPROVAL_OPERATIONS", () => {
    expect([...TRANSLATION_DESTINATION_APPROVAL_OPERATIONS].sort()).toEqual(
      [...ALL_TRANSLATION_DESTINATION_OPS].sort(),
    );
    for (const op of ALL_TRANSLATION_DESTINATION_OPS) {
      expect(isTranslationDestinationApprovalOperation(op)).toBe(true);
      expect(isIdentityApprovalOperation(op)).toBe(true);
    }
    expect(isTranslationDestinationApprovalOperation("home.updateNews")).toBe(
      false,
    );
    expect(isTranslationDestinationApprovalOperation("home.setImageAlt")).toBe(
      false,
    );
  });

  it("home.setLayout acquires username-namespace -> translation:destinations -> [User/proposal|approval] -> home:images -> home:layout:<owner> across proposalTargets, queueProposal, and approval.decide replay", async () => {
    const db = makeSyntheticDb();
    const reviewer = addUser({ id: "a-admin-reviewer", role: "ADMIN" });
    const requester = addUser({ id: "z-coord-requester", role: "COORDINATOR" });
    const layoutUpdatedAt = new Date("2026-09-01T10:00:00Z");
    state.pageLayouts.set("landing", {
      ownerKey: "landing",
      blocks: [],
      updatedAt: layoutUpdatedAt,
    });
    const input = {
      owner: "landing",
      blocks: [{ id: "b-1", type: "RICH_TEXT", text: { en: "Hello" } }],
      expectedUpdatedAt: layoutUpdatedAt,
    };

    // 1. Standalone proposalTargets (prelockedScope: false)
    await proposalTargets(
      db,
      "home.setLayout",
      superjson.serialize(input),
      false,
      false,
      undefined,
      false,
      false,
      { prelockedScope: false },
    );
    expect(state.firstAcquisitions).toEqual([
      "lock:identity:username-namespace",
      "lock:translation:destinations",
      "lock:home:images",
      "lock:home:layout:landing",
    ]);

    // 2. queueProposal("home.setLayout")
    resetEvents();
    const queued = await queueProposal(
      makeSession(requester),
      "home.setLayout",
      input,
    );
    expect(queued.state).toBe("PENDING");
    expect(state.firstAcquisitions.map(normalizeProposalLock)).toEqual([
      "lock:identity:username-namespace",
      "lock:translation:destinations",
      `user:FOR_SHARE:${requester.id}`,
      `lock:proposal:${requester.id}:home.setLayout`,
      "lock:home:images",
      "lock:home:layout:landing",
    ]);
    // proposalTargets(prelockedScope: true) must not re-enter namespace or translation:destinations
    expect(
      state.events.filter((e) => e === "lock:identity:username-namespace"),
    ).toHaveLength(1);
    expect(
      state.events.filter((e) => e === "lock:translation:destinations"),
    ).toHaveLength(1);

    // 3. approval.decide(approve: true) replay of home.setLayout
    resetEvents();
    const decided = await createCallerFor(db, reviewer).approval.decide({
      id: queued.id,
      approve: true,
      note: "Apply landing layout update",
    });
    expect(decided.state).toBe("APPROVED");
    expect(state.firstAcquisitions).toEqual([
      "lock:identity:username-namespace",
      "lock:translation:destinations",
      `user:FOR_SHARE:${reviewer.id}`,
      `user:FOR_SHARE:${requester.id}`,
      `lock:approval:${queued.id}`,
      "lock:home:images",
      "lock:home:layout:landing",
    ]);

    const approvalIdx = state.events.indexOf(`lock:approval:${queued.id}`);
    const replayIdx = state.events.indexOf("phase:replay:home.setLayout");
    expect(replayIdx).toBeGreaterThan(approvalIdx);
    // Pre-replay proposalTargets acquires home:images BEFORE home:layout:landing without re-entering N or D
    expect(state.events.slice(approvalIdx + 1, replayIdx)).toEqual([
      "lock:home:images",
      "lock:home:layout:landing",
    ]);
  });

  it.each([
    {
      operation: "i18n.setLanguageEnabled" as const,
      input: { code: "pt-br", enabled: true, expectedEnabled: false },
      expectedDomainLocks: ["lock:i18n:languages"],
    },
    {
      operation: "i18n.reorderLanguages" as const,
      input: {
        codes: ["zh", "en", "es", "ja", "ko", "el", "de", "fr", "pt-br"],
      },
      expectedDomainLocks: ["lock:i18n:languages"],
    },
    {
      operation: "i18n.deleteLanguage" as const,
      input: { code: "pt-br" },
      expectedDomainLocks: ["lock:i18n:languages"],
      expectedReplayOnlyLocks: [
        "lock:policy:tutee-policy",
        "lock:policy:tutor-policy",
      ],
    },
    {
      operation: "home.createNews" as const,
      input: { title: "Launch", body: "Body text" },
      expectedDomainLocks: [],
    },
    {
      operation: "home.removeNewsTranslation" as const,
      input: { postId: "news-1", locale: "zh" },
      expectedDomainLocks: [],
    },
    {
      operation: "home.deleteNews" as const,
      input: { id: "news-1" },
      expectedDomainLocks: [],
      expectedReplayOnlyLocks: ["lock:home:news:news-1"],
    },
    {
      operation: "home.createSection" as const,
      input: { title: "About", body: "Section text" },
      expectedDomainLocks: [],
      expectedReplayOnlyLocks: ["lock:home:sections"],
    },
    {
      operation: "home.removeSectionTranslation" as const,
      input: { sectionId: "sec-1", locale: "zh" },
      expectedDomainLocks: [],
    },
    {
      operation: "home.deleteSection" as const,
      input: { id: "sec-1" },
      expectedDomainLocks: [],
      expectedReplayOnlyLocks: ["lock:home:sections"],
    },
    {
      operation: "home.deletePage" as const,
      input: { id: "page-1" },
      expectedDomainLocks: [],
      expectedReplayOnlyLocks: [
        "lock:home:page-slugs",
        "lock:home:layout:page:page-1",
      ],
    },
  ])(
    "acquires username-namespace -> translation:destinations -> User FOR SHARE before proposal/approval/domain locks for $operation",
    async ({
      operation,
      input,
      expectedDomainLocks,
      expectedReplayOnlyLocks = [],
    }) => {
      const db = makeSyntheticDb();
      const reviewer = addUser({ id: "a-admin-reviewer", role: "ADMIN" });
      const requester = addUser({
        id: "z-coord-requester",
        role: "COORDINATOR",
      });
      state.languages.set("pt-br", {
        code: "pt-br",
        label: "Português (Brasil)",
        sortOrder: 101,
        builtIn: false,
        enabled: false,
        createdAt: new Date("2026-08-01T00:00:00Z"),
      });
      state.customPages.set("page-1", {
        id: "page-1",
        slug: "faq",
        title: { en: "FAQ" },
        updatedAt: new Date("2026-08-01T00:00:00Z"),
      });

      const queued = await queueProposal(
        makeSession(requester),
        operation,
        input,
      );
      expect(queued.state).toBe("PENDING");
      expect(state.firstAcquisitions.map(normalizeProposalLock)).toEqual([
        "lock:identity:username-namespace",
        "lock:translation:destinations",
        `user:FOR_SHARE:${requester.id}`,
        `lock:proposal:${requester.id}:${operation}`,
        ...expectedDomainLocks,
      ]);

      resetEvents();
      const decided = await createCallerFor(db, reviewer).approval.decide({
        id: queued.id,
        approve: true,
        note: `Approve ${operation}`,
      });
      expect(decided.state).toBe("APPROVED");
      expect(state.firstAcquisitions).toEqual([
        "lock:identity:username-namespace",
        "lock:translation:destinations",
        `user:FOR_SHARE:${reviewer.id}`,
        `user:FOR_SHARE:${requester.id}`,
        `lock:approval:${queued.id}`,
        ...expectedDomainLocks,
        ...expectedReplayOnlyLocks,
      ]);
    },
  );

  it.each([
    {
      operation: "home.setContent" as const,
      input: { locale: "en", key: "tagline", value: "Updated tagline" },
    },
    {
      operation: "home.setNewsTranslation" as const,
      input: {
        postId: "news-1",
        locale: "zh",
        title: "新闻",
        body: "内容",
      },
    },
    {
      operation: "home.setSectionTranslation" as const,
      input: {
        sectionId: "sec-1",
        locale: "zh",
        title: "章节",
        body: "正文",
      },
    },
    {
      operation: "home.setPageTitle" as const,
      input: { id: "page-1", locale: "zh", value: "常见问题" },
    },
    {
      operation: "localization.setString" as const,
      input: { locale: "en", key: "helpNav.title", value: "Help Hub" },
    },
  ])(
    "acquires username-namespace -> translation:destinations before account-profile:* and User row locks across queueProposal and approval.decide for $operation",
    async ({ operation, input }) => {
      const db = makeSyntheticDb();
      const reviewer = addUser({
        id: "a-admin-reviewer",
        role: "ADMIN",
        canTranslate: true,
      });
      const requester = addUser({
        id: "z-coord-requester",
        role: "COORDINATOR",
        canTranslate: true,
      });
      state.customPages.set("page-1", {
        id: "page-1",
        slug: "faq",
        title: { en: "FAQ" },
        updatedAt: new Date("2026-08-01T00:00:00Z"),
      });

      const queued = await queueProposal(
        makeSession(requester),
        operation,
        input,
      );
      expect(queued.state).toBe("PENDING");
      expect(state.firstAcquisitions.map(normalizeProposalLock)).toEqual([
        "lock:identity:username-namespace",
        "lock:translation:destinations",
        `user:FOR_SHARE:${requester.id}`,
        `lock:proposal:${requester.id}:${operation}`,
      ]);

      resetEvents();
      const decided = await createCallerFor(db, reviewer).approval.decide({
        id: queued.id,
        approve: true,
        note: `Approve ${operation}`,
      });
      expect(decided.state).toBe("APPROVED");
      expect(state.firstAcquisitions).toEqual([
        "lock:identity:username-namespace",
        "lock:translation:destinations",
        `lock:account-profile:${reviewer.id}`,
        `user:FOR_UPDATE:${reviewer.id}`,
        `user:FOR_SHARE:${requester.id}`,
        `lock:approval:${queued.id}`,
      ]);
    },
  );

  it("translationReview.decide acquires username-namespace -> translation:destinations before account-profile:*, User locks, proposal/approval, and translation:<draftId>", async () => {
    const db = makeSyntheticDb();
    const reviewer = addUser({ id: "a-admin-reviewer", role: "ADMIN" });
    const requester = addUser({ id: "z-coord-requester", role: "COORDINATOR" });
    const draftUpdatedAt = new Date("2026-09-01T12:00:00Z");
    state.translationDrafts.set("draft-1", {
      id: "draft-1",
      authorId: "translator-1",
      authorName: "Translator One",
      operation: "localization.setString",
      payload: { locale: "en", key: "helpNav.title", value: "Updated Help" },
      state: "PENDING",
      updatedAt: draftUpdatedAt,
    });

    const input = {
      id: "draft-1",
      approve: false,
      expectedUpdatedAt: draftUpdatedAt,
    };

    const queued = await queueProposal(
      makeSession(requester),
      "translationReview.decide",
      input,
    );
    expect(queued.state).toBe("PENDING");
    expect(state.firstAcquisitions.map(normalizeProposalLock)).toEqual([
      "lock:identity:username-namespace",
      "lock:translation:destinations",
      `user:FOR_SHARE:${requester.id}`,
      `lock:proposal:${requester.id}:translationReview.decide`,
      "lock:translation:draft-1",
    ]);

    resetEvents();
    const decided = await createCallerFor(db, reviewer).approval.decide({
      id: queued.id,
      approve: true,
      note: "Approve draft rejection",
    });
    expect(decided.state).toBe("APPROVED");
    // Replay's lockTranslationReviewAuthority acquires User FOR SHARE on reviewer & requester
    // which are already locked FOR UPDATE before approval:<id> (safe downgrade; no FOR SHARE -> FOR UPDATE upgrade).
    const replayIdx = state.events.indexOf(
      "phase:replay:translationReview.decide",
    );
    expect(replayIdx).toBeGreaterThan(-1);
    const preReplayFirstAcquisitions: string[] = [];
    const seen = new Set<string>();
    for (const ev of state.events.slice(0, replayIdx)) {
      if (ev.startsWith("guard:")) continue;
      if (!seen.has(ev)) {
        seen.add(ev);
        preReplayFirstAcquisitions.push(ev);
      }
    }
    expect(preReplayFirstAcquisitions).toEqual([
      "lock:identity:username-namespace",
      "lock:translation:destinations",
      `lock:account-profile:${reviewer.id}`,
      `lock:account-profile:${requester.id}`,
      `user:FOR_UPDATE:${reviewer.id}`,
      `user:FOR_UPDATE:${requester.id}`,
      `lock:approval:${queued.id}`,
      "lock:translation:draft-1",
    ]);
  });
});

describe("#1462: tutor.decideInterview full reconcileApplicationPrelocked fence", () => {
  function seedPreviouslyPromotedInterviewFixture(options: {
    accept: boolean;
    chairRole?: "ADMIN" | "COORDINATOR";
    reviewerOverlapsPromotedOwner?: boolean;
  }) {
    const updatedAt = new Date("2026-09-01T10:00:00.000Z");
    const appId = "app-r6-1462";
    const chairUser = addUser({
      id: "c-chair",
      role: options.chairRole ?? "ADMIN",
      tutorId: "tutor-chair",
    });
    const reviewer = options.reviewerOverlapsPromotedOwner
      ? addUser({
          id: "b-promoted-owner",
          role: "ADMIN",
          email: "renamed-promoted@example.test",
          tutorId: "tutor-promoted-prior",
        })
      : addUser({
          id: "b-admin-reviewer",
          role: "ADMIN",
        });
    const promotedOwner = options.reviewerOverlapsPromotedOwner
      ? reviewer
      : addUser({
          id: "d-promoted-owner",
          role: "TUTOR",
          email: "renamed-promoted@example.test",
          tutorId: "tutor-promoted-prior",
        });
    const grantOwner = addUser({
      id: "a-grant-owner",
      role: "TUTOR",
      email: "grant-redeemer@example.test",
      tutorId: "tutor-grant-prior",
    });
    const applicantUser = addUser({
      id: "e-applicant-email",
      role: "VIEWER",
      email: "applicant-orig@example.test",
    });
    const panel2User = addUser({
      id: "p2-panelist",
      role: "TUTOR",
      tutorId: "tutor-panel-2",
    });
    const panel3User = addUser({
      id: "p3-panelist",
      role: "TUTOR",
      tutorId: "tutor-panel-3",
    });

    state.tutors.set("tutor-chair", {
      id: "tutor-chair",
      status: "ACTIVE",
      email: chairUser.email,
      userId: chairUser.id,
    });
    state.tutors.set("tutor-panel-2", {
      id: "tutor-panel-2",
      status: "ACTIVE",
      email: panel2User.email,
      userId: panel2User.id,
    });
    state.tutors.set("tutor-panel-3", {
      id: "tutor-panel-3",
      status: "ACTIVE",
      email: panel3User.email,
      userId: panel3User.id,
    });
    state.tutors.set("tutor-promoted-prior", {
      id: "tutor-promoted-prior",
      status: "ACTIVE",
      email: promotedOwner.email,
      userId: promotedOwner.id,
    });
    state.tutors.set("tutor-grant-prior", {
      id: "tutor-grant-prior",
      status: "ACTIVE",
      email: grantOwner.email,
      userId: grantOwner.id,
    });

    state.applications.set(appId, {
      id: appId,
      type: "INITIAL",
      status: "INTERVIEW",
      name: "Prior Promoted Applicant",
      email: applicantUser.email,
      updatedAt,
      invalidatedAt: null,
      promotedTutorId: "tutor-promoted-prior",
      decidedAt: null,
      decidedByTutorId: null,
      decisionComment: null,
    });
    state.registrationCodes.push({
      applicationId: appId,
      tutorId: "tutor-grant-prior",
      code: "AB12C",
    });

    state.interviewAssignments.push(
      { applicationId: appId, tutorId: "tutor-chair", isHead: true },
      { applicationId: appId, tutorId: "tutor-panel-2", isHead: false },
      { applicationId: appId, tutorId: "tutor-panel-3", isHead: false },
    );
    state.interviewVotes.push(
      { applicationId: appId, tutorId: "tutor-chair", accept: options.accept },
      {
        applicationId: appId,
        tutorId: "tutor-panel-2",
        accept: options.accept,
      },
      {
        applicationId: appId,
        tutorId: "tutor-panel-3",
        accept: options.accept,
      },
    );
    state.subjects.set("subj-math", {
      id: "subj-math",
      name: "Calculus",
      active: true,
      groupId: "grp-math",
      level: { id: "lvl-1", name: "Standard", rank: 1, active: true },
    });
    state.subjectIntents.push({
      id: "intent-1",
      applicationId: appId,
      subjectId: "subj-math",
    });

    return {
      appId,
      updatedAt,
      chairUser,
      reviewer,
      promotedOwner,
      grantOwner,
      applicantUser,
    };
  }

  it("classifies tutor.decideInterview in PERIOD_IDENTITY_APPROVAL_OPERATIONS and resolves both promotion candidates and promoted/grant tutor owners via resolveApprovalProfileLockIds", async () => {
    const db = makeSyntheticDb();
    const { appId, updatedAt, promotedOwner, grantOwner, applicantUser } =
      seedPreviouslyPromotedInterviewFixture({ accept: false });

    expect(isPeriodIdentityApprovalOperation("tutor.decideInterview")).toBe(
      true,
    );

    const payload = superjson.serialize({
      applicationId: appId,
      accept: false,
      comment: "Revoke prior promotion",
      expectedUpdatedAt: updatedAt,
    });
    const resolved = await resolveApprovalProfileLockIds(
      db,
      "tutor.decideInterview",
      payload,
      [],
    );
    expect(resolved).toEqual(
      [grantOwner.id, promotedOwner.id, applicantUser.id].sort(),
    );
  });

  it("direct tutor.decideInterview (accept: false) on a previously-promoted initial application acquires the full canonical fence including program:period, promoted/grant tutor profiles, and course-catalogue before session-planning", async () => {
    const db = makeSyntheticDb();
    const {
      appId,
      updatedAt,
      chairUser,
      promotedOwner,
      grantOwner,
      applicantUser,
    } = seedPreviouslyPromotedInterviewFixture({ accept: false });

    await createCallerFor(db, chairUser).tutor.decideInterview({
      applicationId: appId,
      accept: false,
      comment: "Declining after re-evaluation",
      expectedUpdatedAt: updatedAt,
    });

    const expectedProfiles = [
      grantOwner.id,
      promotedOwner.id,
      applicantUser.id,
    ].sort();
    const expectedProfileSet = new Set(expectedProfiles);
    const expectedUsers = [...expectedProfiles, chairUser.id]
      .sort()
      .map((id) =>
        expectedProfileSet.has(id)
          ? `user:FOR_UPDATE:${id}`
          : `user:FOR_SHARE:${id}`,
      );

    expect(state.firstAcquisitions).toEqual([
      "lock:program:period",
      "lock:identity:username-namespace",
      ...expectedProfiles.map((id) => `lock:account-profile:${id}`),
      ...expectedUsers,
      "lock:policy:tutor-policy",
      "lock:course-catalogue",
      "lock:planned-room-schedule",
      "lock:session-planning",
      `lock:interview:${appId}`,
      `application:FOR_UPDATE:${appId}`,
    ]);
    expect(state.reconcileCalls).toEqual([
      {
        applicationId: appId,
        prelockedProfileIds: expectedProfiles,
      },
    ]);
  });

  it.each([
    { label: "empty approvedSubjectIds", approvedSubjectIds: [] as string[] },
    { label: "omitted approvedSubjectIds", approvedSubjectIds: undefined },
    {
      label: "non-empty approvedSubjectIds",
      approvedSubjectIds: ["subj-math"] as string[],
    },
  ])(
    "direct tutor.decideInterview (accept: true, $label) acquires program:period -> username-namespace -> reconcile profiles -> User -> policy:tutor-policy -> course-catalogue -> planned-room-schedule -> session-planning -> application-review",
    async ({ approvedSubjectIds }) => {
      const db = makeSyntheticDb();
      const {
        appId,
        updatedAt,
        chairUser,
        promotedOwner,
        grantOwner,
        applicantUser,
      } = seedPreviouslyPromotedInterviewFixture({ accept: true });

      await createCallerFor(db, chairUser).tutor.decideInterview({
        applicationId: appId,
        accept: true,
        comment: "Approved after interview",
        expectedUpdatedAt: updatedAt,
        completion: {
          completedAt: new Date("2026-09-01T09:00:00Z"),
          durationMin: 30,
          attendedTutorIds: ["tutor-chair", "tutor-panel-2", "tutor-panel-3"],
        },
        ...(approvedSubjectIds !== undefined ? { approvedSubjectIds } : {}),
      });

      const expectedProfiles = [
        grantOwner.id,
        promotedOwner.id,
        applicantUser.id,
      ].sort();
      const expectedProfileSet = new Set(expectedProfiles);
      const expectedUsers = [...expectedProfiles, chairUser.id]
        .sort()
        .map((id) =>
          expectedProfileSet.has(id)
            ? `user:FOR_UPDATE:${id}`
            : `user:FOR_SHARE:${id}`,
        );

      expect(state.firstAcquisitions).toEqual([
        "lock:program:period",
        "lock:identity:username-namespace",
        ...expectedProfiles.map((id) => `lock:account-profile:${id}`),
        ...expectedUsers,
        "lock:policy:tutor-policy",
        "lock:course-catalogue",
        "lock:planned-room-schedule",
        "lock:session-planning",
        `lock:interview:${appId}`,
        `application:FOR_UPDATE:${appId}`,
      ]);
      // Confirm upfront lockCatalogue ran BEFORE lockPlannedRoomSchedule / lockSessionPlanning
      expect(state.events.indexOf("lock:course-catalogue")).toBeLessThan(
        state.events.indexOf("lock:planned-room-schedule"),
      );
      expect(state.events.indexOf("lock:planned-room-schedule")).toBeLessThan(
        state.events.indexOf("lock:session-planning"),
      );
    },
  );

  it("queueProposal + approval.decide replay for rejecting a previously-promoted initial application holds program:period and promoted/grant tutor profiles FOR UPDATE (even when overlapping reviewer) before approval:<id> and replay", async () => {
    const db = makeSyntheticDb();
    const {
      appId,
      updatedAt,
      chairUser,
      reviewer,
      promotedOwner,
      grantOwner,
      applicantUser,
    } = seedPreviouslyPromotedInterviewFixture({
      accept: false,
      chairRole: "COORDINATOR",
      reviewerOverlapsPromotedOwner: true,
    });

    const input = {
      applicationId: appId,
      accept: false,
      comment: "Rejecting previously promoted candidate",
      expectedUpdatedAt: updatedAt,
    };

    // 1. Coordinator queues rejection proposal
    const queued = await queueProposal(
      makeSession(chairUser),
      "tutor.decideInterview",
      input,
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
      `lock:proposal:${chairUser.id}:tutor.decideInterview`,
    ]);

    // 2. Admin reviewer (who also owns the previously promoted tutor profile) approves replay
    resetEvents();
    const decided = await createCallerFor(db, reviewer).approval.decide({
      id: queued.id,
      approve: true,
      note: "Confirming rejection and revocation",
    });
    expect(decided.state).toBe("APPROVED");

    const expectedProfiles = [
      grantOwner.id,
      promotedOwner.id,
      applicantUser.id,
    ].sort();
    const expectedProfileSet = new Set(expectedProfiles);
    const expectedUsers = [
      ...new Set([...expectedProfiles, reviewer.id, chairUser.id]),
    ]
      .sort()
      .map((id) =>
        expectedProfileSet.has(id)
          ? `user:FOR_UPDATE:${id}`
          : `user:FOR_SHARE:${id}`,
      );

    expect(state.firstAcquisitions).toEqual([
      "lock:program:period",
      "lock:identity:username-namespace",
      ...expectedProfiles.map((id) => `lock:account-profile:${id}`),
      ...expectedUsers,
      `lock:approval:${queued.id}`,
      "lock:policy:tutor-policy",
      "lock:course-catalogue",
      "lock:planned-room-schedule",
      "lock:session-planning",
      `lock:interview:${appId}`,
      `application:FOR_UPDATE:${appId}`,
    ]);
    // Reviewer overlaps promotedOwner: must be locked FOR UPDATE upfront, never FOR SHARE -> FOR UPDATE
    expect(state.events).not.toContain(`user:FOR_SHARE:${reviewer.id}`);
    expect(state.reconcileCalls).toEqual([
      {
        applicationId: appId,
        prelockedProfileIds: expectedProfiles,
      },
    ]);
  });
});

describe("#1460 / R2 Finding #2: approval.decide('admin.setTuteeStatus') pre-locks active-pairing co-tutees in canonical two-phase order", () => {
  it("locks student-survey:a -> student-survey:z -> tutee:tutee-a -> tutee:tutee-z before lockParticipantDomain replay when tutee-z shares an active pairing with tutee-a", async () => {
    const db = makeSyntheticDb();
    const updatedAt = new Date("2026-09-01T10:00:00.000Z");
    const reviewer = addUser({ id: "b-admin-reviewer", role: "ADMIN" });
    const requester = addUser({ id: "y-coord-requester", role: "COORDINATOR" });
    const ownerA = addUser({
      id: "a-student-owner",
      role: "STUDENT",
      studentId: "tutee-a",
    });
    const ownerZ = addUser({
      id: "z-student-owner",
      role: "STUDENT",
      studentId: "tutee-z",
    });
    const tutorOwner = addUser({
      id: "m-tutor-owner",
      role: "TUTOR",
      tutorId: "tutor-shared",
    });

    state.tutors.set("tutor-shared", {
      id: "tutor-shared",
      status: "ACTIVE",
      email: tutorOwner.email,
      userId: tutorOwner.id,
    });
    state.tutees.set("tutee-a", {
      id: "tutee-a",
      status: "ACTIVE",
      updatedAt,
    });
    state.tutees.set("tutee-z", {
      id: "tutee-z",
      status: "ACTIVE",
      updatedAt,
    });
    state.surveys.set("tutee-a", {
      id: "survey-a",
      tuteeId: "tutee-a",
      email: "a@example.test",
    });
    state.surveys.set("tutee-z", {
      id: "survey-z",
      tuteeId: "tutee-z",
      email: "z@example.test",
    });
    state.pairings.push({
      id: "pairing-shared-1",
      termId: "term-active",
      tutorId: "tutor-shared",
      tuteeIds: ["tutee-a", "tutee-z"],
    });

    const input = {
      id: "tutee-z",
      status: "INACTIVE" as const,
      expectedUpdatedAt: updatedAt,
      reason: "Deactivating tutee-z while paired with tutee-a",
    };

    const queued = await queueProposal(
      makeSession(requester),
      "admin.setTuteeStatus",
      input,
    );
    expect(queued.state).toBe("PENDING");
    expect(state.firstAcquisitions.map(normalizeProposalLock)).toEqual([
      "lock:program:period",
      "lock:identity:username-namespace",
      `user:FOR_SHARE:${requester.id}`,
      `lock:proposal:${requester.id}:admin.setTuteeStatus`,
      "lock:course-catalogue",
      "lock:planned-room-schedule",
      "lock:session-planning",
      "lock:student-survey:a@example.test",
      "survey:FOR_UPDATE:survey-a",
      "lock:student-survey:z@example.test",
      "survey:FOR_UPDATE:survey-z",
      "lock:tutee:tutee-a",
      "lock:tutee:tutee-z",
      "tutee:FOR_UPDATE:tutee-a",
      "tutee:FOR_UPDATE:tutee-z",
    ]);

    resetEvents();
    const decided = await createCallerFor(db, reviewer).approval.decide({
      id: queued.id,
      approve: true,
      note: "Approve tutee status change",
    });
    expect(decided.state).toBe("APPROVED");

    const expectedProfiles = [ownerA.id, tutorOwner.id, ownerZ.id].sort();
    const expectedProfileSet = new Set(expectedProfiles);
    const expectedUsers = [
      ...new Set([...expectedProfiles, reviewer.id, requester.id]),
    ]
      .sort()
      .map((id) =>
        expectedProfileSet.has(id)
          ? `user:FOR_UPDATE:${id}`
          : `user:FOR_SHARE:${id}`,
      );

    expect(state.firstAcquisitions).toEqual([
      "lock:program:period",
      "lock:identity:username-namespace",
      ...expectedProfiles.map((id) => `lock:account-profile:${id}`),
      ...expectedUsers,
      `lock:approval:${queued.id}`,
      "lock:course-catalogue",
      "lock:planned-room-schedule",
      "lock:session-planning",
      "lock:student-survey:a@example.test",
      "survey:FOR_UPDATE:survey-a",
      "lock:student-survey:z@example.test",
      "survey:FOR_UPDATE:survey-z",
      "lock:tutee:tutee-a",
      "lock:tutee:tutee-z",
      "tutee:FOR_UPDATE:tutee-a",
      "tutee:FOR_UPDATE:tutee-z",
    ]);

    // Confirm proposalTargets(prelockedScope: true) acquired all co-tutee survey + tutee locks
    // in strictly ascending two-phase order BEFORE replay entered lockParticipantDomain, and
    // did not re-enter program:period or username-namespace.
    const approvalIdx = state.events.indexOf(`lock:approval:${queued.id}`);
    const replayIdx = state.events.indexOf("phase:replay:admin.setTuteeStatus");
    expect(replayIdx).toBeGreaterThan(approvalIdx);
    const preReplayLocks = state.events.slice(approvalIdx + 1, replayIdx);
    expect(preReplayLocks).not.toContain("lock:program:period");
    expect(preReplayLocks).not.toContain("lock:identity:username-namespace");
    expect(preReplayLocks.indexOf("lock:student-survey:a@example.test")).toBeLessThan(
      preReplayLocks.indexOf("lock:student-survey:z@example.test"),
    );
    expect(preReplayLocks.indexOf("lock:student-survey:z@example.test")).toBeLessThan(
      preReplayLocks.indexOf("lock:tutee:tutee-a"),
    );
    expect(preReplayLocks.indexOf("lock:tutee:tutee-a")).toBeLessThan(
      preReplayLocks.indexOf("lock:tutee:tutee-z"),
    );
  });

  it("queueProposal, standalone proposalTargets, and approval.decide('student.decideAppeal', overturn: true) acquire course-catalogue -> planned-room-schedule -> session-planning before canonical two-phase co-tutee locks and DisciplinaryCard FOR UPDATE", async () => {
    const db = makeSyntheticDb();
    const updatedAt = new Date("2026-09-01T10:00:00.000Z");
    const reviewer = addUser({ id: "b-admin-reviewer", role: "ADMIN" });
    const requester = addUser({ id: "y-coord-requester", role: "COORDINATOR" });
    const ownerA = addUser({
      id: "a-student-owner",
      role: "STUDENT",
      studentId: "tutee-a",
    });
    const ownerZ = addUser({
      id: "z-student-owner",
      role: "STUDENT",
      studentId: "tutee-z",
    });
    const tutorOwner = addUser({
      id: "m-tutor-owner",
      role: "TUTOR",
      tutorId: "tutor-shared",
    });

    state.tutors.set("tutor-shared", {
      id: "tutor-shared",
      status: "ACTIVE",
      email: tutorOwner.email,
      userId: tutorOwner.id,
    });
    state.tutees.set("tutee-a", {
      id: "tutee-a",
      status: "ACTIVE",
      updatedAt,
    });
    state.tutees.set("tutee-z", {
      id: "tutee-z",
      status: "ACTIVE",
      updatedAt,
    });
    state.surveys.set("tutee-a", {
      id: "survey-a",
      tuteeId: "tutee-a",
      email: "a@example.test",
    });
    state.surveys.set("tutee-z", {
      id: "survey-z",
      tuteeId: "tutee-z",
      email: "z@example.test",
    });
    state.pairings.push({
      id: "pairing-shared-appeal",
      termId: "term-active",
      tutorId: "tutor-shared",
      tuteeIds: ["tutee-a", "tutee-z"],
    });
    state.disciplinaryCards.set("card-1", {
      id: "card-1",
      tuteeId: "tutee-z",
      reviewStatus: "VALID",
    });
    state.studentAppeals.set("appeal-1", {
      id: "appeal-1",
      studentId: "tutee-z",
      cardId: "card-1",
      state: "PENDING",
      updatedAt,
    });

    const input = {
      id: "appeal-1",
      overturn: true,
      reason: "Overturning disciplinary card on appeal",
      expectedUpdatedAt: updatedAt,
    };

    // 1. Standalone proposalTargets(prelockedScope: false)
    await proposalTargets(
      db,
      "student.decideAppeal",
      superjson.serialize(input),
      false,
      false,
      undefined,
      false,
      false,
      { prelockedScope: false },
    );
    expect(state.firstAcquisitions).toEqual([
      "lock:program:period",
      "lock:identity:username-namespace",
      "lock:course-catalogue",
      "lock:planned-room-schedule",
      "lock:session-planning",
      "lock:student-survey:a@example.test",
      "survey:FOR_UPDATE:survey-a",
      "lock:student-survey:z@example.test",
      "survey:FOR_UPDATE:survey-z",
      "lock:tutee:tutee-a",
      "lock:tutee:tutee-z",
      "tutee:FOR_UPDATE:tutee-a",
      "tutee:FOR_UPDATE:tutee-z",
    ]);

    // 2. queueProposal("student.decideAppeal")
    resetEvents();
    const queued = await queueProposal(
      makeSession(requester),
      "student.decideAppeal",
      input,
    );
    expect(queued.state).toBe("PENDING");
    expect(state.firstAcquisitions.map(normalizeProposalLock)).toEqual([
      "lock:program:period",
      "lock:identity:username-namespace",
      `user:FOR_SHARE:${requester.id}`,
      `lock:proposal:${requester.id}:student.decideAppeal`,
      "lock:course-catalogue",
      "lock:planned-room-schedule",
      "lock:session-planning",
      "lock:student-survey:a@example.test",
      "survey:FOR_UPDATE:survey-a",
      "lock:student-survey:z@example.test",
      "survey:FOR_UPDATE:survey-z",
      "lock:tutee:tutee-a",
      "lock:tutee:tutee-z",
      "tutee:FOR_UPDATE:tutee-a",
      "tutee:FOR_UPDATE:tutee-z",
    ]);

    // 3. approval.decide("student.decideAppeal", approve: true) replay
    resetEvents();
    const decided = await createCallerFor(db, reviewer).approval.decide({
      id: queued.id,
      approve: true,
      note: "Approve appeal overturn",
    });
    expect(decided.state).toBe("APPROVED");

    const expectedProfiles = [ownerA.id, tutorOwner.id, ownerZ.id].sort();
    const expectedProfileSet = new Set(expectedProfiles);
    const expectedUsers = [
      ...new Set([...expectedProfiles, reviewer.id, requester.id]),
    ]
      .sort()
      .map((id) =>
        expectedProfileSet.has(id)
          ? `user:FOR_UPDATE:${id}`
          : `user:FOR_SHARE:${id}`,
      );

    expect(state.firstAcquisitions).toEqual([
      "lock:program:period",
      "lock:identity:username-namespace",
      ...expectedProfiles.map((id) => `lock:account-profile:${id}`),
      ...expectedUsers,
      `lock:approval:${queued.id}`,
      "lock:course-catalogue",
      "lock:planned-room-schedule",
      "lock:session-planning",
      "lock:student-survey:a@example.test",
      "survey:FOR_UPDATE:survey-a",
      "lock:student-survey:z@example.test",
      "survey:FOR_UPDATE:survey-z",
      "lock:tutee:tutee-a",
      "lock:tutee:tutee-z",
      "tutee:FOR_UPDATE:tutee-a",
      "tutee:FOR_UPDATE:tutee-z",
      "card:FOR_UPDATE:card-1",
    ]);

    // Verify replay acquired ZERO new locks before DisciplinaryCard FOR UPDATE
    const replayIdx = state.events.indexOf("phase:replay:student.decideAppeal");
    const cardLockIdx = state.events.indexOf("card:FOR_UPDATE:card-1");
    expect(replayIdx).toBeGreaterThan(-1);
    expect(cardLockIdx).toBeGreaterThan(replayIdx);
    const heldBeforeReplay = new Set(state.events.slice(0, replayIdx));
    for (const lock of state.events.slice(replayIdx + 1, cardLockIdx)) {
      expect(heldBeforeReplay.has(lock)).toBe(true);
    }
  });
});
