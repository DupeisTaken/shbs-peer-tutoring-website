import { portalAccess } from "~/lib/portal-access";
import { assertHistoryAccessGeneration } from "~/server/history-access-generation";
import { projectManagementRead } from "~/server/management-read-models";
import { SignupRetry } from "~/server/signup-admission";
import { EmailDeliveryError } from "~/server/email/sender";
import { accountPolicyIds } from "~/server/policy-acceptance";
import {
  ApprovalQueued,
  CATALOGUE_AUTHORITY_OPERATIONS,
  canRequestProposal,
  queueProposal,
  queueProposalPrelocked,
  proposalAuthority,
} from "~/server/approvals";
import {
  lockAccountAppealDecisionReview,
  parseAccountAppealDecisionReview,
} from "~/server/account-appeals";
import {
  lockTranslationReviewDecision,
  parseTranslationReviewDecision,
} from "~/server/translation-review-preflight";
import {
  captureTranslationReviewAuthority,
  lockTranslationReviewAuthority,
} from "~/server/translation-review-authority";
import {
  inTransaction,
  isSerializationOrSnapshotConflict,
  safeErrorMeta,
  SERIALIZATION_CONFLICT_MESSAGE,
  serializationConflictError,
} from "~/server/transactions";
import { withTranslationWrite } from "~/server/translation-destination";
import {
  approvalScope,
  auditActorScope,
  databaseScope,
  isTranslationPublication,
  translationPublicationScope,
} from "~/server/db-scope";
import { runAuditedMutation, recordAuditAttempt, auditAttemptRecorded } from "~/server/audit/evidence";
import {
  APPROVAL_OPERATIONS,
  COORDINATOR_DIRECT_OPERATIONS,
} from "~/lib/approval-policy";
/**
 * YOU PROBABLY DON'T NEED TO EDIT THIS FILE, UNLESS:
 * 1. You want to modify request context (see Part 1).
 * 2. You want to create a new middleware or type of procedure (see Part 3).
 *
 * TL;DR - This is where all the tRPC server stuff is created and plugged in. The pieces you will
 * need to use are documented accordingly near the end.
 */

import { initTRPC, TRPCError } from "@trpc/server";
import superjson from "superjson";
import { ZodError } from "zod";

import { env } from "~/env";
import { auth } from "~/server/auth";
import { db } from "~/server/db";
import { getFeatures } from "~/server/program/features";
import { logWarn } from "~/server/observability/logger";
import { recordTrpcRequest } from "~/server/observability/metrics";

/**
 * Translate raw Zod v4 default developer messages into concise, plain-language phrases so
 * validation summaries never expose internal regexes, enum option lists, `cuid`/`UUID`, or JS types.
 * Custom domain messages remain untouched.
 */
function humanizeValidationIssue(raw: string): string {
  const message = raw.trim();
  if (!message) return "";
  if (
    /^Invalid (?:cuid|cuid2|uuid|ulid)$/i.test(message) ||
    /^Invalid string: must be a valid (?:cuid|cuid2|uuid|ulid)/i.test(message)
  ) {
    return "Invalid selection";
  }
  if (/^Invalid string: must match pattern\b/i.test(message)) {
    return "Invalid format";
  }
  if (/^Invalid ISO datetime$/i.test(message)) {
    return "Enter a valid date and time";
  }
  if (/^Invalid ISO date$/i.test(message)) {
    return "Enter a valid date";
  }
  if (/^Invalid ISO time$/i.test(message)) {
    return "Enter a valid time";
  }
  if (/^Invalid option: expected one of\b/i.test(message)) {
    return "Choose a valid option";
  }
  const tooSmallString = /^Too small: expected string to have >=(\d+) characters?$/i.exec(
    message,
  );
  if (tooSmallString) {
    const min = Number.parseInt(tooSmallString[1] ?? "0", 10);
    return min <= 1 ? "Required" : `Enter at least ${min} characters`;
  }
  const tooBigString = /^Too big: expected string to have <=(\d+) characters?$/i.exec(
    message,
  );
  if (tooBigString) {
    return `Enter at most ${tooBigString[1]} characters`;
  }
  const tooSmallArray = /^Too small: expected array to have >=(\d+) items?$/i.exec(
    message,
  );
  if (tooSmallArray) {
    const min = Number.parseInt(tooSmallArray[1] ?? "0", 10);
    return min <= 1 ? "Select at least one item" : `Select at least ${min} items`;
  }
  const tooBigArray = /^Too big: expected array to have <=(\d+) items?$/i.exec(
    message,
  );
  if (tooBigArray) {
    return `Select at most ${tooBigArray[1]} items`;
  }
  const tooSmallNumber = /^Too small: expected number to be (>=|>)([+-]?\d+(?:\.\d+)?)$/i.exec(
    message,
  );
  if (tooSmallNumber) {
    return tooSmallNumber[1] === ">"
      ? `Enter a value greater than ${tooSmallNumber[2]}`
      : `Enter a value of at least ${tooSmallNumber[2]}`;
  }
  const tooBigNumber = /^Too big: expected number to be (<=|<)([+-]?\d+(?:\.\d+)?)$/i.exec(
    message,
  );
  if (tooBigNumber) {
    return tooBigNumber[1] === "<"
      ? `Enter a value less than ${tooBigNumber[2]}`
      : `Enter a value of at most ${tooBigNumber[2]}`;
  }
  const invalidExpected = /^Invalid input: expected ([^,]+)(?:, received (.+))?$/i.exec(
    message,
  );
  if (invalidExpected) {
    const expected = (invalidExpected[1] ?? "").trim().toLowerCase();
    const received = (invalidExpected[2] ?? "").trim().toLowerCase();
    if (received === "undefined" || received === "null") return "Required";
    if (expected === "int" || expected === "integer") return "Enter a whole number";
    if (expected === "number") return "Enter a valid number";
    if (expected === "date") return "Enter a valid date";
    return "Invalid input";
  }
  return message;
}

/**
 * Turn Zod's verbose transport payload into a short form-level message. The flattened field
 * errors remain in `data.zodError` for controls that can render field-level detail; this summary
 * deliberately omits paths and submitted values so it is safe to show beside a form.
 */
export function validationSummary(error: ZodError): string {
  const flattened = error.flatten();
  const messages = [
    ...flattened.formErrors,
    ...Object.values(flattened.fieldErrors).flatMap((items) => items ?? []),
  ];
  // Zod 4 leaves a generic field-error map unknown. Only message strings belong
  // in the public summary; never stringify a field object or submitted value.
  const unique = [
    ...new Set(
      messages
        .filter((message): message is string => typeof message === "string")
        .map(humanizeValidationIssue)
        .filter((message) => message.length > 0),
    ),
  ];
  if (!unique.length) return "Please review the submitted values.";
  // Preserve a shared translation key for name validation instead of embedding a raw
  // server code inside Zod's English summary. Field details remain available below.
  if (unique.length === 1 && unique[0] === "PROFILE_LATIN_NAME_REQUIRED")
    return unique[0];

  const shown = unique.slice(0, 3).join("; ");
  const omitted = unique.length - 3;
  const suffix = omitted > 0 ? `; ${omitted} more issue(s).` : ".";
  return `${
    unique.length === 1
      ? "Please correct the highlighted field: "
      : "Please correct the highlighted fields: "
  }${shown}${suffix}`;
}

/** Apply the transport additions in one testable step before tRPC serializes the error shape. */
export function formatTRPCErrorShape<
  TShape extends { message: string; data: object },
>(shape: TShape, error: { code?: string; cause?: unknown }) {
  const zodError = error.cause instanceof ZodError ? error.cause : null;
  const summary = zodError ? validationSummary(zodError) : null;
  const serializationConflict =
    error.code === "INTERNAL_SERVER_ERROR" &&
    isSerializationOrSnapshotConflict(error.cause);
  const redactInternal =
    !serializationConflict &&
    error.code === "INTERNAL_SERVER_ERROR" &&
    env.NODE_ENV === "production";
  return {
    ...shape,
    ...(serializationConflict && typeof (shape as { code?: unknown }).code === "number"
      ? { code: -32009 }
      : {}),
    message: serializationConflict
      ? SERIALIZATION_CONFLICT_MESSAGE
      : redactInternal
        ? "An unexpected error occurred."
        : (summary ?? shape.message),
    data: {
      ...shape.data,
      ...(serializationConflict
        ? {
            code: "CONFLICT",
            ...("httpStatus" in shape.data ? { httpStatus: 409 } : {}),
          }
        : {}),
      approvalId:
        error.cause instanceof ApprovalQueued ? error.cause.approvalId : null,
      zodError: zodError ? zodError.flatten() : null,
      validationSummary: summary,
      retryAfterSeconds: error.cause instanceof SignupRetry ? error.cause.retryAfterSeconds : null,
      emailDeliveryFailed: error.cause instanceof EmailDeliveryError,
    },
  };
}

/**
 * 1. CONTEXT
 *
 * This section defines the "contexts" that are available in the backend API.
 *
 * These allow you to access things when processing a request, like the database, the session, etc.
 *
 * This helper generates the "internals" for a tRPC context. The API handler and RSC clients each
 * wrap this and provides the required context.
 *
 * @see https://trpc.io/docs/server/context
 */
const REQUEST_ACCOUNT_CACHE = Symbol("trpcRequestAccountCache");

const PROTECTED_ACCOUNT_SELECT = {
  role: true,
  mergedIntoId: true,
  recoveryVoidedAt: true,
  emailVerifiedAt: true,
  mustChangePassword: true,
  sessionVersion: true,
  historyAccessRevision: true,
  tutorId: true,
  tutorAccessRevoked: true,
  schoolDeparture: true,
  canTranslate: true,
  crewStatus: true,
  tuteeMember: true,
  studentId: true,
  suspendedAt: true,
  name: true,
  username: true,
} as const;

type ProtectedAccountRow = Awaited<ReturnType<typeof fetchProtectedAccount>>;

function fetchProtectedAccount(client: typeof db, userId: string) {
  return client.user.findUnique({
    where: { id: userId },
    select: PROTECTED_ACCOUNT_SELECT,
  });
}

type RequestAccountCache = {
  db: typeof db;
  accounts: Map<string, Promise<ProtectedAccountRow>>;
  tutors: Map<string, Promise<{ status: string } | null>>;
};

function createRequestAccountCache(client: typeof db): RequestAccountCache {
  return {
    db: client,
    accounts: new Map(),
    tutors: new Map(),
  };
}

function getRequestAccountCache(ctx: object): RequestAccountCache | undefined {
  return (ctx as { [REQUEST_ACCOUNT_CACHE]?: RequestAccountCache })[
    REQUEST_ACCOUNT_CACHE
  ];
}

function readProtectedAccount(
  ctx: { db: typeof db },
  type: "query" | "mutation" | "subscription",
  userId: string,
): Promise<ProtectedAccountRow> {
  const cache = getRequestAccountCache(ctx);
  if (type === "mutation" && cache) {
    cache.accounts.clear();
    cache.tutors.clear();
  }
  if (
    type !== "query" ||
    databaseScope.getStore() ||
    cache?.db !== ctx.db
  ) {
    return fetchProtectedAccount(ctx.db, userId);
  }
  const existing = cache.accounts.get(userId);
  if (existing) return existing;
  const pending = fetchProtectedAccount(ctx.db, userId).catch((error) => {
    cache.accounts.delete(userId);
    throw error;
  });
  cache.accounts.set(userId, pending);
  return pending;
}

function readActiveTutorStatus(
  ctx: { db: typeof db },
  type: "query" | "mutation" | "subscription",
  tutorId: string,
): Promise<{ status: string } | null> {
  const cache = getRequestAccountCache(ctx);
  if (
    type !== "query" ||
    databaseScope.getStore() ||
    cache?.db !== ctx.db
  ) {
    return ctx.db.tutor.findUnique({
      where: { id: tutorId },
      select: { status: true },
    });
  }
  const existing = cache.tutors.get(tutorId);
  if (existing) return existing;
  const pending = ctx.db.tutor
    .findUnique({
      where: { id: tutorId },
      select: { status: true },
    })
    .catch((error) => {
      cache.tutors.delete(tutorId);
      throw error;
    });
  cache.tutors.set(tutorId, pending);
  return pending;
}

export const createTRPCContext = async (opts: { headers: Headers }) => {
  const session = await auth();
  const context = {
    db,
    session,
    ...opts,
  };
  Object.defineProperty(context, REQUEST_ACCOUNT_CACHE, {
    value: createRequestAccountCache(db),
    enumerable: true,
  });
  return context;
};

/**
 * 2. INITIALIZATION
 *
 * This is where the tRPC API is initialized, connecting the context and transformer. We also parse
 * ZodErrors so that you get typesafety on the frontend if your procedure fails due to validation
 * errors on the backend.
 */
const t = initTRPC.context<typeof createTRPCContext>().create({
  transformer: superjson,
  errorFormatter({ shape, error }) {
    return formatTRPCErrorShape(shape, {
      code: error.code,
      cause: error.cause,
    });
  },
});

/**
 * Create a server-side caller.
 *
 * @see https://trpc.io/docs/server/server-side-calls
 */
export const createCallerFactory = t.createCallerFactory;

/**
 * 3. ROUTER & PROCEDURE (THE IMPORTANT BIT)
 *
 * These are the pieces you use to build your tRPC API. You should import these a lot in the
 * "/src/server/api/routers" directory.
 */

/**
 * This is how you create new routers and sub-routers in your tRPC API.
 *
 * @see https://trpc.io/docs/router
 */
export const createTRPCRouter = t.router;

/**
 * Middleware that times procedure execution. The measurement starts *after* the optional
 * artificial dev delay, so the logged number is the procedure's real handler cost (DB +
 * compute) — what you'd see in production — not network/waterfall simulation.
 *
 * The artificial delay (the T3 starter's waterfall-detector) is opt-in via `TRPC_DEV_DELAY=true`;
 * it's off by default so local dev isn't slowed by 100–500ms on every call.
 */
const timingMiddleware = t.middleware(async ({ next, path, type }) => {
  if (t._config.isDev && env.TRPC_DEV_DELAY) {
    const waitMs = Math.floor(Math.random() * 400) + 100;
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }

  const start = Date.now();
  let result: Awaited<ReturnType<typeof next>>;
  try {
    result = await next();
  } catch (error) {
    const errMs = Date.now() - start;
    if (path !== "health") {
      recordTrpcRequest(path, type, false, errMs / 1000);
    }
    if (
      !t._config.isDev &&
      process.env.NODE_ENV !== "test" &&
      !process.env.VITEST &&
      errMs >= 1_000
    ) {
      logWarn("trpc", "slow_procedure", {
        path,
        type,
        ok: false,
        durationMs: errMs,
      });
    }
    if (
      !databaseScope.getStore() &&
      !(error instanceof TRPCError) &&
      isSerializationOrSnapshotConflict(error)
    ) {
      throw serializationConflictError(error);
    }
    throw error;
  }
  const ms = Date.now() - start;

  if (
    !result.ok &&
    !databaseScope.getStore() &&
    result.error.code === "INTERNAL_SERVER_ERROR" &&
    isSerializationOrSnapshotConflict(result.error.cause)
  ) {
    result = {
      ...result,
      error: serializationConflictError(result.error.cause),
    };
  }

  if (path !== "health") {
    recordTrpcRequest(path, type, result.ok, ms / 1000);
  }

  if (t._config.isDev) {
    console.log(
      `[trpc] ${type.padEnd(8)} ${path} ${result.ok ? "ok " : "ERR"} ${ms}ms`,
    );
  } else if (
    process.env.NODE_ENV !== "test" &&
    !process.env.VITEST &&
    ms >= 1_000
  ) {
    logWarn("trpc", "slow_procedure", {
      path,
      type,
      ok: result.ok,
      durationMs: ms,
    });
  }

  return result;
});

/**
 * Public (unauthenticated) procedure
 *
 * This is the base piece you use to build new queries and mutations on your tRPC API. It does not
 * guarantee that a user querying is authorized, but you can still access user session data if they
 * are logged in.
 */
export const publicProcedure = t.procedure.use(timingMiddleware);

export type ProcedurePolicyTier =
  | "public"
  | "protected"
  | "tutor"
  | "activeTutor"
  | "crew"
  | "translator"
  | "translationReviewer"
  | "viewer"
  | "admin"
  | "adminOnly"
  | "head";

const PROCEDURE_POLICY_PRIORITY: Record<ProcedurePolicyTier, number> = {
  public: 0,
  protected: 1,
  tutor: 2,
  activeTutor: 3,
  crew: 3,
  translator: 3,
  translationReviewer: 3,
  viewer: 3,
  admin: 4,
  adminOnly: 5,
  head: 6,
};

const middlewarePolicyTiers = new Map<unknown, ProcedurePolicyTier>();

function tagPolicyMiddleware<T>(middleware: T, tier: ProcedurePolicyTier): T {
  middlewarePolicyTiers.set(middleware, tier);
  const inner = (middleware as { _middlewares?: readonly unknown[] } | null)
    ?._middlewares;
  if (Array.isArray(inner)) {
    for (const fn of inner) {
      middlewarePolicyTiers.set(fn, tier);
    }
  }
  return middleware;
}

/**
 * Inspect a compiled tRPC procedure's middleware stack and return the highest
 * registered authentication/authorization policy tier enforced by `trpc.ts`.
 * Used by the bidirectional tRPC policy registry meta-test to ensure no
 * procedure is accidentally left on `publicProcedure` or downgraded.
 */
export function getProcedurePolicyTier(procedure: unknown): ProcedurePolicyTier {
  const def = (
    procedure as { _def?: { middlewares?: readonly unknown[] } } | null
  )?._def;
  const middlewares = def?.middlewares;
  if (!Array.isArray(middlewares)) return "public";
  let highest: ProcedurePolicyTier = "public";
  for (const mw of middlewares) {
    const tier = middlewarePolicyTiers.get(mw);
    if (
      tier &&
      PROCEDURE_POLICY_PRIORITY[tier] > PROCEDURE_POLICY_PRIORITY[highest]
    ) {
      highest = tier;
    }
  }
  return highest;
}

const protectedAuditAttemptMiddleware = t.middleware(
  async ({ ctx, next, path, type }) => {
    // Authorization failures happen before the application transaction. Attribute only
    // signed-in accounts that still exist, and never report a queued request as a failure.
    const capture = async (error: unknown) => {
      if (type !== "mutation" || !ctx.session?.user || databaseScope.getStore() || auditAttemptRecorded(error) ||
          (error instanceof TRPCError && error.cause instanceof ApprovalQueued)) return;
      try {
        const account = await ctx.db.user.findUnique({ where: { id: ctx.session.user.id }, select: { role: true, name: true, username: true } });
        if (!account) return;
        await recordAuditAttempt(ctx.db, { id: ctx.session.user.id,
          name: account.name ?? account.username ?? null, role: account.role }, path, error);
      } catch (auditError) {
        console.error(
          "[trpc] failed to record audit attempt",
          safeErrorMeta(auditError),
        );
      }
    };
    const normalizeConflict = (error: unknown): TRPCError | null => {
      if (databaseScope.getStore()) return null;
      if (
        error instanceof TRPCError &&
        error.code === "INTERNAL_SERVER_ERROR" &&
        isSerializationOrSnapshotConflict(error.cause)
      ) {
        return serializationConflictError(error.cause);
      }
      if (
        !(error instanceof TRPCError) &&
        isSerializationOrSnapshotConflict(error)
      ) {
        return serializationConflictError(error);
      }
      return null;
    };
    try {
      const result = await next();
      if (!result.ok) {
        const normalized = normalizeConflict(result.error);
        if (normalized) {
          await capture(normalized);
          return { ...result, error: normalized };
        }
        await capture(result.error);
      }
      return result;
    } catch (error) {
      const normalized = normalizeConflict(error);
      if (normalized) {
        await capture(normalized);
        throw normalized;
      }
      await capture(error);
      throw error;
    }
  },
);

const protectedAuthMiddleware = tagPolicyMiddleware(
  t.middleware(async ({ ctx, next, path, type, getRawInput }) => {
    if (!ctx.session?.user) {
      throw new TRPCError({ code: "UNAUTHORIZED" });
    }
    // Preserve the narrowed full session inside the later audit callback closure.
    const session = ctx.session;
    // Session cookies prove identity, not current privileges. Read current account state on
    // every API request so demotion, unlinking, suspension and deletion take effect immediately.
    // Within one batched HTTP query request, deduplicate the pre-read lookup across siblings.
    const account = await readProtectedAccount(ctx, type, ctx.session.user.id);
    if (!account || account.mergedIntoId || account.recoveryVoidedAt) throw new TRPCError({ code: "UNAUTHORIZED" });
    if (
      session.sessionVersion !== undefined &&
      account.sessionVersion !== session.sessionVersion
    ) {
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message: "Your session has expired. Sign in again before continuing.",
      });
    }
    if ((session.historyAccessRevision ?? 0) !== account.historyAccessRevision)
      throw new TRPCError({ code: "UNAUTHORIZED", message: "History access changed. Sign in again before continuing." });
    // Legacy undo payloads lack causal closure. Refuse before approval queuing,
    // including replay of an old queued undo; the CLI inspector retains evidence.
    if (type === "mutation" && path === "admin.undoAudit")
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Legacy undo has no complete consequence history. Use recovery preview or the database inspector for operator review." });
    if (
      account.suspendedAt &&
      !["account.me", "account.suspension", "account.submitAppeal"].includes(
        path,
      )
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Your account is suspended.",
      });
    }
    if (
      (account.mustChangePassword === true || account.emailVerifiedAt === null) &&
      !(
        account.suspendedAt &&
        ["account.me", "account.suspension", "account.submitAppeal"].includes(
          path,
        )
      )
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message:
          "Confirm your email address and password before making account changes.",
      });
    }
    const access = portalAccess(account);
    if (
      type === "mutation" &&
      access.departed &&
      [
        "tutor.activateAccount",
        "tutor.requestReentry",
        "tutor.setAvailability",
        "tutor.setInterviewTime",
        "tutor.recallTuteeRemoval",
        "studentWorkflow.editAvailability",
        "studentWorkflow.editSignup",
        "studentWorkflow.appealOwnedSignup",
        "studentWorkflow.recall",
        "studentWorkflow.applyAbort",
        "studentWorkflow.applyLegacyWithdrawal",
        "studentWorkflow.applySubjectDrop",
        "studentWorkflow.reopenDroppedSubject",
        "studentWorkflow.joinContinuation",
        "crew.requestOptOut",
        "crew.recallOptOut",
        "crew.requestReentry",
        "student.acceptPolicy",
        "studentWorkflow.acceptPolicy",
        "sessionPlanning.excuseTuteeSession",
        "sessionPlanning.cancelTuteeSessionExcuse",
        "sessionPlanning.reviewTuteeSessionExcuse",
      ].includes(path)
    )
      throw new TRPCError({ code: "FORBIDDEN", message: "School departure is confirmed. Ask Admin or Head to review your return." });
    // Participant reads and writes share the same consent boundary as the tutee page.
    // Policy/onboarding and staff inspection remain available before participation is granted.
    const tuteeOperations = new Set([
      "student.me",
      "student.feedback",
      "student.appeal",
      "studentWorkflow.mine",
      "studentWorkflow.signup",
      "studentWorkflow.signupRestriction",
      "studentWorkflow.legacyParticipation",
      "studentWorkflow.continuationStatus",
      "studentWorkflow.continuationReceipt",
      "studentWorkflow.joinContinuation",
      "studentWorkflow.applyLegacyWithdrawal",
      "studentWorkflow.editAvailability",
      "studentWorkflow.editSignup",
      "studentWorkflow.appealOwnedSignup",
      "studentWorkflow.recall",
      "studentWorkflow.applyAbort",
      "studentWorkflow.abortReceipt",
      "studentWorkflow.applySubjectDrop",
      "studentWorkflow.reopenDroppedSubject",
      "sessionPlanning.tuteeExcuseSummary",
      "sessionPlanning.excuseTuteeSession",
      "sessionPlanning.cancelTuteeSessionExcuse",
    ]);
    if (tuteeOperations.has(path)) {
      if (account.role === "VIEWER" || (!account.tuteeMember && !access.departed))
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Accept the tutee policy before entering the tutee area.",
        });
      if (
        account.tutorId && !access.departed &&
        !(await ctx.db.policyAcceptance.findFirst({
          where: { userId: { in: await accountPolicyIds(ctx.db, ctx.session.user.id) }, slug: "tutee-policy" },
          select: { id: true },
        }))
      )
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Accept the tutee policy before participating.",
        });
    }
    // An internal publication must retain its matching management authority.
    // Never reinterpret a stale/mismatched scope as an ordinary Translator draft.
    if (
      translationPublicationScope.getStore() &&
      !isTranslationPublication(session.user.id, account.role, path)
    )
      throw new TRPCError({
        code: "FORBIDDEN",
        message:
          "Translation publication authority changed. Reload the current review.",
      });
    // A rank never substitutes for an explicit translator assignment, including queued writes.
    if (
      (path.startsWith("localization.") ||
        path === "i18n.addLanguage" ||
        (path.startsWith("home.") &&
          [
            "home.setContent",
            "home.setNewsTranslation",
            "home.setSectionTranslation",
            "home.setPageTitle",
          ].includes(path))) &&
      !account.canTranslate &&
      !isTranslationPublication(ctx.session.user.id, account.role, path)
    )
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Translation access required.",
      });
    // Central classification covers legacy entry points as well as profile editing.
    // Participant requests cannot execute mutations; their eventual reviewer is Admin/Head.
    // Check additional requests before legacy membership/coordinator proposal middleware.
    // A coordinator must not turn a prohibited decision into an approval replay loophole.
    if (type === "mutation" && ["admin.assignInterviewers", "admin.setApplicationStatus", "admin.deleteApplication", "tutor.decideInterview"].includes(path)) {
      const allowedRoles =
        path === "tutor.decideInterview"
          ? ["TUTOR", "COORDINATOR", "ADMIN", "HEAD"]
          : ["COORDINATOR", "ADMIN", "HEAD"];
      if (!allowedRoles.includes(account.role))
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Your current role cannot submit this change.",
        });
      const raw = await getRawInput();
      if (
        path === "tutor.decideInterview" &&
        !["ADMIN", "HEAD"].includes(account.role)
      ) {
        if (
          !(
            raw &&
            typeof raw === "object" &&
            "accept" in raw &&
            raw.accept === false
          )
        )
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Your current role cannot submit this change.",
          });
        const id =
          raw && typeof raw === "object" && "applicationId" in raw
            ? raw.applicationId
            : null;
        const chair =
          account.tutorId &&
          !account.tutorAccessRevoked &&
          typeof id === "string"
            ? await ctx.db.interviewAssignment.findUnique({
                where: {
                  applicationId_tutorId: {
                    applicationId: id,
                    tutorId: account.tutorId,
                  },
                },
                select: { isHead: true },
              })
            : null;
        if (!chair?.isHead)
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Your current role cannot submit this change.",
          });
      }
      if (raw && typeof raw === "object") {
        const id = "applicationId" in raw ? raw.applicationId : "id" in raw ? raw.id : null;
        const app = typeof id === "string" ? await ctx.db.tutorApplication.findUnique({ where: { id }, select: { type: true, status: true } }) : null;
        if (app && app.type !== "INITIAL") {
          if (!["ADMIN", "HEAD"].includes(account.role))
            throw new TRPCError({ code: "FORBIDDEN", message: "Only Admin or Head may review qualification requests." });
          if (path !== "admin.assignInterviewers")
            throw new TRPCError({ code: "FORBIDDEN", message: "Use the qualification request decision controls. Request history cannot be deleted." });
          // Open panels have an explicit, reasoned repair in the resolver. Final
          // decisions and recalls remain immutable, including legacy entry points.
          if (!["PENDING", "INTERVIEW"].includes(app.status))
            throw new TRPCError({ code: "CONFLICT", message: "This request already has a review or final decision; its panel history must be retained." });
        }
      }
    }
    // Preserve management authorization before source-aware and catalogue authority
    // checks: forbidden callers must not inspect source ownership or touch locks/state.
    if (
      type === "mutation" &&
      (["interviewManagement.complete", "admin.deleteAdjustment"].includes(
        path,
      ) ||
        CATALOGUE_AUTHORITY_OPERATIONS.has(path)) &&
      !["HEAD", "ADMIN", "COORDINATOR"].includes(account.role)
    )
      throw new TRPCError({ code: "FORBIDDEN", message: "Admin access required." });
    // Text-only translator mutations validate and create destination-bound drafts in
    // their resolvers. Other coordinator website changes use the general approval queue.
    const translationDraftWrite = [
      "localization.setString",
      "home.setContent",
      "home.setNewsTranslation",
      "home.setSectionTranslation",
      "home.setPageTitle",
    ].includes(path);
    if (type === "mutation" && !translationDraftWrite && Object.hasOwn(APPROVAL_OPERATIONS, path)) {
      const raw = await getRawInput();
      const authority = await proposalAuthority(ctx.db, path, raw, {
        lock: false,
      });
      if (authority && !authority.directRoles.includes(account.role)) {
        // This check precedes queuing and resolver-specific gates, so a forbidden role
        // cannot turn an inaccessible management mutation into a request/replay loophole.
        if (
          !authority.requesterRoles.includes(account.role) ||
          !canRequestProposal(authority, account.role, session.user.id, path, raw)
        )
          throw new TRPCError({ code: "FORBIDDEN", message: "Your current role cannot submit this change." });
        const appealReview =
          path === "admin.decideAppeal"
            ? parseAccountAppealDecisionReview(raw)
            : null;
        const translationReview =
          path === "translationReview.decide"
            ? {
                input: parseTranslationReviewDecision(raw),
                authority: captureTranslationReviewAuthority(session),
              }
            : null;
        const request = appealReview
          ? await inTransaction(ctx.db, (tx) =>
              databaseScope.run(tx, async () => {
                // Queue the original reviewed evidence while its source fences are
                // held. Throw ApprovalQueued only after this transaction commits.
                await lockAccountAppealDecisionReview(
                  tx,
                  appealReview,
                  session.user.id,
                );
                return queueProposalPrelocked(
                  tx,
                  { ...session, role: account.role },
                  "admin.decideAppeal",
                  raw,
                );
              }),
            )
          : translationReview
            ? await withTranslationWrite(ctx.db, (tx) =>
                databaseScope.run(tx, async () => {
                  // Approval requests capture valid, current intent under the same
                  // source locks as publication; queue writes share this transaction.
                  const requester = await lockTranslationReviewAuthority(
                    tx,
                    translationReview.authority,
                    "PROPOSE",
                    translationReview.input,
                  );
                  await lockTranslationReviewDecision(
                    tx,
                    translationReview.input,
                  );
                  return queueProposalPrelocked(
                    tx,
                    { ...session, role: requester.role },
                    "translationReview.decide",
                    raw,
                  );
                }),
              )
            : await queueProposal({ ...ctx.session, role: account.role }, path, raw);
        throw new TRPCError({ code: "PRECONDITION_FAILED",
          message: authority.reviewerRoles.includes("HEAD") && !authority.reviewerRoles.includes("ADMIN")
            ? "Submitted for Head approval. No live changes have been applied."
            : "Submitted for management approval. No live changes have been applied.",
          cause: new ApprovalQueued(request.id) });
      }
    }
    if (
      account.role === "COORDINATOR" &&
      type === "mutation" &&
      !translationDraftWrite &&
      (path.startsWith("home.") ||
        path.startsWith("localization.") ||
        path === "tutor.decideInterview")
    ) {
      if (!Object.hasOwn(APPROVAL_OPERATIONS, path))
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "This action requires an administrator.",
        });
      const request = await queueProposal(
        { ...ctx.session, role: account.role },
        path,
        await getRawInput(),
      );
      const cause = new ApprovalQueued(request.id);
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: cause.message,
        cause,
      });
    }
    const run = async (auditedDb: typeof ctx.db) => {
      if (type === "mutation") await assertHistoryAccessGeneration(auditedDb, { userId: session.user.id, historyAccessRevision: account.historyAccessRevision });
      if (type === "mutation" && path === "interviewManagement.complete") {
        const raw = await getRawInput();
        if (
          raw &&
          typeof raw === "object" &&
          "applicationId" in raw &&
          typeof raw.applicationId === "string"
        ) {
          // A receipt classification can authorize only a no-op. Hold the source
          // lock through the authoritative recheck and resolver so a concurrent
          // correction cannot turn a Coordinator retry into a new hours write.
          const { lockApplicationReview } =
            await import("~/server/request-invalidity");
          const { lockUsernameNamespace } =
            await import("~/server/auth/username");
          // Completion's live actor check follows the same namespace-before-
          // application order as panel repair and lifecycle writers.
          try {
            await lockUsernameNamespace(auditedDb);
          } catch (cause) {
            const { isSerializationFailure } =
              await import("~/server/auth/username-snapshot");
            // The namespace fence rejects a pre-wait Serializable snapshot.
            // Surface that refusal as a stale review; never retry its write.
            if (isSerializationFailure(cause))
              throw new TRPCError({
                code: "CONFLICT",
                message:
                  "Interview service changed while this review waited. Reload the current evidence.",
                cause,
              });
            throw cause;
          }
          await auditedDb.$queryRaw`SELECT id FROM "User" WHERE id = ${session.user.id} FOR SHARE`;
          const { lockCatalogue } = await import("~/server/qualifications");
          await lockCatalogue(auditedDb);
          await lockApplicationReview(auditedDb, raw.applicationId);
        }
      }
      if (type === "mutation" && path === "admin.updateTimeSlot") {
        // A slot correction must observe attendance committed while waiting for the
        // schedule barrier. READ COMMITTED plus the same role/slot locks as approval
        // retains authority without a pre-wait Serializable snapshot hiding that work.
        const { lockAttendanceApproval, lockAttendanceApprovalTarget } = await import("~/server/attendance-approval");
        await lockAttendanceApproval(auditedDb, path, [session.user.id]);
        await lockAttendanceApprovalTarget(auditedDb, path, await getRawInput());
        const currentActor = await auditedDb.user.findUnique({ where: { id: session.user.id },
          select: { role: true, suspendedAt: true, mergedIntoId: true, recoveryVoidedAt: true } });
        if (!currentActor || currentActor.suspendedAt || currentActor.mergedIntoId || currentActor.recoveryVoidedAt || currentActor.role !== account.role)
          throw new TRPCError({ code: "CONFLICT", message: "Your current authority changed. Reload before editing this slot." });
      }
      let effectiveRole = account.role;
      let catalogueActorPrelocked = false;
      if (type === "mutation" && !translationDraftWrite && Object.hasOwn(APPROVAL_OPERATIONS, path)) {
        // Canonical lock order: acquire username-namespace -> User FOR SHARE BEFORE
        // proposalAuthority takes course-catalogue so direct catalogue mutations never
        // invert course-catalogue -> username-namespace / User FOR SHARE.
        if (CATALOGUE_AUTHORITY_OPERATIONS.has(path)) {
          if (!approvalScope.getStore()) {
            const { lockUsernameNamespace } =
              await import("~/server/auth/username");
            await lockUsernameNamespace(auditedDb);
            await auditedDb.$queryRaw`SELECT id FROM "User" WHERE id = ${session.user.id} FOR SHARE`;
          }
          const liveActor = await auditedDb.user.findUnique({
            where: { id: session.user.id },
            select: {
              role: true,
              suspendedAt: true,
              mergedIntoId: true,
              recoveryVoidedAt: true,
            },
          });
          if (
            !liveActor ||
            liveActor.suspendedAt ||
            liveActor.mergedIntoId ||
            liveActor.recoveryVoidedAt ||
            !["ADMIN", "HEAD"].includes(liveActor.role)
          ) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message: "Admin access required.",
            });
          }
          effectiveRole = liveActor.role;
          catalogueActorPrelocked = true;
        }
        // Conditional direct authority is re-read inside the application transaction.
        // Its Serializable boundary rejects a concurrent first decision/correction too.
        const currentAuthority = await proposalAuthority(
          auditedDb,
          path,
          await getRawInput(),
          CATALOGUE_AUTHORITY_OPERATIONS.has(path)
            ? { prelockedNamespace: true }
            : undefined,
        );
        if (!currentAuthority?.directRoles.includes(effectiveRole))
          throw new TRPCError({ code: "CONFLICT", message: "The action now requires review. Reload and submit a fresh request." });
      }
      return next({
      ctx: {
        db: auditedDb,
        catalogueActorPrelocked,
        portalAccess: access,
        account: {
          canTranslate: account.canTranslate,
          crewStatus: account.crewStatus,
        },
        // infers the `session` as non-nullable
        session: {
          ...session,
          role: effectiveRole,
          tutorId:
            account.role === "VIEWER" || account.tutorAccessRevoked
              ? null
              : account.tutorId,
          user: {
            ...session.user,
            name:
              account.name !== undefined || account.username !== undefined
                ? (account.name ?? account.username ?? null)
                : (session.user.name ?? null),
          },
        },
      },
      });
    };
    // Run eager student-request deadline expiry BEFORE opening the outer audited
    // mutation transaction so it never checks out a second pooled DB connection
    // while holding an active transaction.
    if (
      type === "mutation" &&
      !databaseScope.getStore() &&
      !approvalScope.getStore() &&
      (path === "tutee.submitSignedInSurvey" ||
        path === "studentWorkflow.joinContinuation" ||
        path === "studentWorkflow.editAvailability" ||
        path === "studentWorkflow.recall" ||
        path === "studentWorkflow.applyAbort" ||
        path === "studentWorkflow.applySubjectDrop" ||
        path === "studentWorkflow.reopenDroppedSubject" ||
        (path === "studentWorkflow.rejectSchedule" &&
          !!account.tutorId &&
          !account.tutorAccessRevoked) ||
        (["studentWorkflow.assign", "studentWorkflow.resolveReview", "studentWorkflow.resend"].includes(
          path,
        ) &&
          isElevated(account.role)))
    ) {
      const { expireStudentRequests } =
        await import("~/server/student-request-state");
      await auditActorScope.run(
        {
          id: ctx.session.user.id,
          name: account.name ?? account.username ?? null,
          role: account.role,
        },
        () => expireStudentRequests(ctx.db),
      );
    }
    // Successful changes and safe before/after evidence share a transaction. Queued
    // proposals have already stopped above, so their durable submission is retained.
    if (type === "mutation") return runAuditedMutation(ctx.db, { id: ctx.session.user.id,
      name: account.name ?? account.username ?? null, role: account.role }, path, run);
    const result = await run(ctx.db);
    if (result.ok) await assertHistoryAccessGeneration(ctx.db, { userId: session.user.id, historyAccessRevision: account.historyAccessRevision });
    return result;
  }),
  "protected",
);

/**
 * Protected (authenticated) procedure
 *
 * If you want a query or mutation to ONLY be accessible to logged in users, use this. It verifies
 * the session is valid and guarantees `ctx.session.user` is not null.
 *
 * @see https://trpc.io/docs/procedures
 */
export const protectedProcedure = t.procedure
  .use(timingMiddleware)
  .use(protectedAuditAttemptMiddleware)
  .use(protectedAuthMiddleware);

/**
 * Role hierarchy: HEAD > ADMIN > COORDINATOR > TUTOR > VIEWER.
 * - "Elevated" = admin-area access (HEAD, ADMIN, COORDINATOR).
 * - "Admin tier" = management application/review powers (HEAD, ADMIN), including non-Head ranks.
 *   HEAD additionally activates program refresh and transfers leadership.
 */
const ELEVATED_ROLES = ["HEAD", "ADMIN", "COORDINATOR"] as const;
const ADMIN_TIER_ROLES = ["HEAD", "ADMIN"] as const;

function isElevated(role: string): boolean {
  return (ELEVATED_ROLES as readonly string[]).includes(role);
}

function isAdminTier(role: string): boolean {
  return (ADMIN_TIER_ROLES as readonly string[]).includes(role);
}

/**
 * Tutor procedure: requires the caller to be linked to a Tutor. Narrows `tutorId` to a
 * non-null string so downstream queries can safely scope by `ctx.session.tutorId`.
 *
 * THE CRITICAL RULE: every tutor-facing query MUST filter by `ctx.session.tutorId`.
 */
export const tutorProcedure = protectedProcedure.use(
  tagPolicyMiddleware(({ ctx, next }) => {
    if (!ctx.session.tutorId) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "This action requires a tutor account.",
      });
    }
    return next({
      ctx: {
        session: { ...ctx.session, tutorId: ctx.session.tutorId },
      },
    });
  }, "tutor"),
);

/** Coordinators can inspect management data and submit sensitive changes for review.
 * Requests stop before the resolver: no live mutation is presented as a successful save. */
export const adminProcedure = protectedProcedure.use(
  tagPolicyMiddleware(async ({ ctx, next, path, type, getRawInput }) => {
    if (!isElevated(ctx.session.role)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Admin access required.",
      });
    }
    if (
      ctx.session.role === "COORDINATOR" &&
      type === "mutation" &&
      !COORDINATOR_DIRECT_OPERATIONS.has(path)
    ) {
      if (!Object.hasOwn(APPROVAL_OPERATIONS, path))
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "This action requires an administrator.",
        });
      const raw = await getRawInput();
      if (path === "interviewManagement.complete") {
        const authority = await proposalAuthority(ctx.db, path, raw);
        // protectedProcedure already rechecked this under the retained source
        // lock; other Coordinator management mutations keep their normal queue.
        if (authority?.directRoles.includes("COORDINATOR")) return next();
      }
      if (
        path === "admin.setUserCanTutor" &&
        (!raw ||
          typeof raw !== "object" ||
          !("userId" in raw) ||
          raw.userId !== ctx.session.user.id)
      )
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "You can only request changes to your own tutoring access.",
        });
      const request = await queueProposal(ctx.session, path, raw);
      const cause = new ApprovalQueued(request.id);
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: cause.message,
        cause,
      });
    }
    return next();
  }, "admin"),
);

/**
 * Admin-tier procedure: ADMIN or HEAD (not coordinators). For powers above a coordinator —
 * managing non-Head roles, preparation/settings, hour adjustments, etc. Refresh activation
 * is separately classified as Head-only before a resolver can run.
 */
export const adminOnlyProcedure = protectedProcedure.use(
  tagPolicyMiddleware(({ ctx, next }) => {
    if (!isAdminTier(ctx.session.role)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Administrator access required.",
      });
    }
    return next();
  }, "adminOnly"),
);

/**
 * Head procedure: strictly HEAD (the singleton admin leader). Gates the powers only the head
 * holds — transferring leadership. Refresh activation is centrally classified. See the head transfer in
 * the admin router; the head can never demote themselves except via that transfer.
 */
export const headProcedure = protectedProcedure.use(
  tagPolicyMiddleware(({ ctx, next }) => {
    if (ctx.session.role !== "HEAD") {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Head access required.",
      });
    }
    return next();
  }, "head"),
);

/**
 * Active-tutor procedure: a tutor procedure that additionally requires the linked Tutor to be
 * ACTIVE. Inactive tutors (graduated / opted-out / archived) keep read-only access to their own
 * history but may not perform tutoring actions (attendance, slot picks, etc.). Mutations that
 * only an active tutor may run go on this; read-only tutor queries stay on `tutorProcedure`
 * (or read-only active views like `personalSchedule.*` / `checkAttendanceWarnings`).
 *
 * Policy consent (`lockPolicy(tx, "tutor-policy")` + `requirePolicy`) is enforced inside each
 * participation mutation's transaction in canonical lock order (after Tier 1–4 account/period
 * locks and before Tier 6–8 resource locks), rather than here, so read queries and opt-out/recall
 * mutations stay usable and middleware never acquires `policy:tutor-policy` ahead of account locks.
 */
export const activeTutorProcedure = tutorProcedure.use(
  tagPolicyMiddleware(async ({ ctx, next, type }) => {
    const tutor = await readActiveTutorStatus(ctx, type, ctx.session.tutorId);
    if (tutor?.status !== "ACTIVE" || !ctx.portalAccess.canParticipate) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "This action requires an active tutor account.",
      });
    }
    return next();
  }, "activeTutor"),
);

/**
 * Translator procedure: an explicit Admin/Head-approved `canTranslate` assignment.
 * Gates the in-app localization editor (assigned tutors can help translate without admin rights).
 */
export const translatorProcedure = protectedProcedure.use(
  tagPolicyMiddleware(async ({ ctx, next, path }) => {
    if (translationPublicationScope.getStore()) {
      if (isTranslationPublication(ctx.session.user.id, ctx.session.role, path))
        return next();
      throw new TRPCError({
        code: "FORBIDDEN",
        message:
          "Translation publication authority changed. Reload the current review.",
      });
    }
    if (!ctx.account.canTranslate || ctx.session.role === "VIEWER") {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Translation access required.",
      });
    }
    return next();
  }, "translator"),
);

/** Management may inspect/review submitted drafts without acquiring editing permission. */
export const translationReviewerProcedure = protectedProcedure.use(
  tagPolicyMiddleware(async ({ ctx, next }) => {
    if (ctx.session.role === "VIEWER") {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Translation access required.",
      });
    }
    if (["HEAD", "ADMIN", "COORDINATOR"].includes(ctx.session.role))
      return next();
    if (!ctx.account.canTranslate)
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Translation access required.",
      });
    return next();
  }, "translationReviewer"),
);

/**
 * Crew procedure: an ACTIVE crew member (`crewStatus === "ACTIVE"`; a tutor can also be crew).
 * Gates patrol submission. Admins/coordinators are also allowed (they oversee the crew). Opted-out
 * or soft-removed crew are NOT active and cannot patrol (read-only portal only).
 */
export const crewProcedure = protectedProcedure.use(
  tagPolicyMiddleware(async ({ ctx, next }) => {
    const features = await getFeatures(ctx.db);
    if (!features.CREW) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "The crew module is disabled.",
      });
    }
    if (!ctx.portalAccess.canParticipate) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message:
          "School departure is confirmed. Ask Admin or Head to review your return.",
      });
    }
    if (isElevated(ctx.session.role)) return next();
    if (ctx.account.crewStatus !== "ACTIVE") {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Active crew access required.",
      });
    }
    return next();
  }, "crew"),
);

/**
 * Management queries share an explicit observer response boundary. Viewer and
 * departure-based observer access use the same per-procedure safe read model;
 * authorized staff keep their full responses. Own-account/participant reads use
 * their separate ownership guards and are deliberately outside this boundary.
 */
export const viewerProcedure = protectedProcedure.use(
  tagPolicyMiddleware(async ({ ctx, next, path, type }) => {
    if (!ctx.portalAccess.canReadManagement || type !== "query") {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Admin access required.",
      });
    }
    const result = await next();
    if (ctx.portalAccess.maskManagementData && result.ok) {
      return { ...result, data: projectManagementRead(path, result.data) };
    }
    return result;
  }, "viewer"),
);

/**
 * Guard for any procedure that accepts a `tutorId` argument: callers may only act on their
 * own tutor record unless they have an elevated (admin/coordinator) role. Throws FORBIDDEN
 * otherwise. Use this so a tutor can never read another tutor's data by changing an input.
 */
export function requireSelfOrAdmin(
  session: { role: string; tutorId: string | null },
  tutorId: string,
): void {
  if (isElevated(session.role)) return;
  if (session.tutorId !== tutorId) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "You may only access your own data.",
    });
  }
}
