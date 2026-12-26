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

import {
  APPROVAL_OPERATIONS,
  COORDINATOR_DIRECT_OPERATIONS,
} from "~/lib/approval-policy";
import { portalAccess } from "~/lib/portal-access";
import { ApprovalQueued, queueProposal } from "~/server/approvals";
import {
  auditAttemptRecorded,
  recordAuditAttempt,
  runAuditedMutation,
} from "~/server/audit/evidence";
import { auth } from "~/server/auth";
import { runWithRequestUserCapture } from "~/server/auth/request-user";
import { db } from "~/server/db";
import {
  approvalScope,
  auditActorScope,
  databaseScope,
  isTranslationPublication,
  translationPublicationScope,
} from "~/server/db-scope";
import { assertHistoryAccessGeneration } from "~/server/history-access-generation";
import { projectManagementRead } from "~/server/management-read-models";
import { getFeatures } from "~/server/program/features";
import {
  isSerializationOrSnapshotConflict,
  safeErrorMeta,
  serializationConflictError,
} from "~/server/transactions";
import { formatTRPCErrorShape } from "./error-formatter";
import {
  DEPARTED_BLOCKED_MUTATIONS,
  enforceApprovalAdmission,
  enforceInTxOperationLocks,
  enforceInterviewApplicationGate,
  shouldEagerExpireStudentRequests,
  SUSPENDED_ALLOWED_PATHS,
  TRANSLATION_HOME_WRITES,
  TUTEE_CONSENT_OPERATIONS,
} from "./middleware/policy-gates";
import { timingMiddleware } from "./middleware/timing";
import {
  attachRequestAccountCache,
  clearRequestAccountCache,
  readActiveTutorStatus,
  readDualRoleTuteePolicyAccepted,
  readProtectedAccount,
} from "./request-cache";

export { formatTRPCErrorShape, validationSummary } from "./error-formatter";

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
export const createTRPCContext = async (opts: { headers: Headers }) => {
  const { result: session, getVerifiedUser } = await runWithRequestUserCapture(
    () => auth(),
  );
  const verified =
    session?.user.id && !databaseScope.getStore()
      ? getVerifiedUser(session.user.id)
      : undefined;
  const context = {
    db,
    session,
    ...opts,
  };
  return attachRequestAccountCache(
    context,
    db,
    verified?.id === session?.user.id ? verified : undefined,
  );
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

const timed = t.middleware(({ next, path, type }) =>
  timingMiddleware({ next, path, type, isDev: t._config.isDev }),
);

/**
 * Public (unauthenticated) procedure
 *
 * This is the base piece you use to build new queries and mutations on your tRPC API. It does not
 * guarantee that a user querying is authorized, but you can still access user session data if they
 * are logged in.
 */
const mutationCacheReset = t.middleware(({ ctx, next, type }) => {
  // Every mutation — including public mutations such as invitation redemption —
  // must clear any request-scoped account/tutor/policy cache so subsequent
  // queries on the same caller never observe stale pre-mutation state.
  if (type === "mutation") {
    clearRequestAccountCache(ctx);
  }
  return next();
});

export const publicProcedure = t.procedure.use(timed).use(mutationCacheReset);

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

const protectedAuditAttemptMiddleware = t.middleware(
  async ({ ctx, next, path, type }) => {
    // Authorization failures happen before the application transaction. Attribute only
    // signed-in accounts that still exist, and never report a queued request as a failure.
    const capture = async (error: unknown) => {
      if (
        type !== "mutation" ||
        !ctx.session?.user ||
        databaseScope.getStore() ||
        auditAttemptRecorded(error) ||
        (error instanceof TRPCError && error.cause instanceof ApprovalQueued)
      )
        return;
      try {
        const account = await ctx.db.user.findUnique({
          where: { id: ctx.session.user.id },
          select: { role: true, name: true, username: true },
        });
        if (!account) return;
        await recordAuditAttempt(
          ctx.db,
          {
            id: ctx.session.user.id,
            name: account.name ?? account.username ?? null,
            role: account.role,
          },
          path,
          error,
        );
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
    if (!account || account.mergedIntoId || account.recoveryVoidedAt) {
      throw new TRPCError({ code: "UNAUTHORIZED" });
    }
    if (
      session.sessionVersion !== undefined &&
      account.sessionVersion !== session.sessionVersion
    ) {
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message: "Your session has expired. Sign in again before continuing.",
      });
    }
    if ((session.historyAccessRevision ?? 0) !== account.historyAccessRevision) {
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message: "History access changed. Sign in again before continuing.",
      });
    }
    // Legacy undo payloads lack causal closure. Refuse before approval queuing,
    // including replay of an old queued undo; the CLI inspector retains evidence.
    if (type === "mutation" && path === "admin.undoAudit") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "Legacy undo has no complete consequence history. Use recovery preview or the database inspector for operator review.",
      });
    }
    if (account.suspendedAt && !SUSPENDED_ALLOWED_PATHS.has(path)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Your account is suspended.",
      });
    }
    if (
      (account.mustChangePassword === true ||
        account.emailVerifiedAt === null) &&
      !(account.suspendedAt && SUSPENDED_ALLOWED_PATHS.has(path))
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
      DEPARTED_BLOCKED_MUTATIONS.has(path)
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message:
          "School departure is confirmed. Ask Admin or Head to review your return.",
      });
    }
    // Participant reads and writes share the same consent boundary as the tutee page.
    // Policy/onboarding and staff inspection remain available before participation is granted.
    if (TUTEE_CONSENT_OPERATIONS.has(path)) {
      if (
        account.role === "VIEWER" ||
        (!account.tuteeMember && !access.departed)
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Accept the tutee policy before entering the tutee area.",
        });
      }
      if (
        account.tutorId &&
        !access.departed &&
        !(await readDualRoleTuteePolicyAccepted(
          ctx,
          type,
          ctx.session.user.id,
        ))
      ) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Accept the tutee policy before participating.",
        });
      }
    }
    // An internal publication must retain its matching management authority.
    // Never reinterpret a stale/mismatched scope as an ordinary Translator draft.
    if (
      translationPublicationScope.getStore() &&
      !isTranslationPublication(session.user.id, account.role, path)
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message:
          "Translation publication authority changed. Reload the current review.",
      });
    }
    // A rank never substitutes for an explicit translator assignment, including queued writes.
    if (
      (path.startsWith("localization.") ||
        path === "i18n.addLanguage" ||
        TRANSLATION_HOME_WRITES.has(path)) &&
      !account.canTranslate &&
      !isTranslationPublication(ctx.session.user.id, account.role, path)
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Translation access required.",
      });
    }
    if (type === "mutation") {
      await enforceInterviewApplicationGate(ctx.db, account, path, getRawInput);
      await enforceApprovalAdmission(
        ctx.db,
        session,
        account,
        path,
        getRawInput,
      );
    }

    const run = async (auditedDb: typeof ctx.db) => {
      let effectiveRole = account.role;
      let catalogueActorPrelocked = false;
      let interviewReceiptVerified = false;
      if (type === "mutation") {
        await assertHistoryAccessGeneration(auditedDb, {
          userId: session.user.id,
          historyAccessRevision: account.historyAccessRevision,
        });
        ({
          effectiveRole,
          catalogueActorPrelocked,
          interviewReceiptVerified,
        } = await enforceInTxOperationLocks(
          auditedDb,
          session,
          account,
          path,
          getRawInput,
        ));
      }
      return next({
        ctx: {
          db: auditedDb,
          catalogueActorPrelocked,
          interviewReceiptVerified,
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
      shouldEagerExpireStudentRequests(path, account, isElevated)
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
    if (type === "mutation") {
      return runAuditedMutation(
        ctx.db,
        {
          id: ctx.session.user.id,
          name: account.name ?? account.username ?? null,
          role: account.role,
        },
        path,
        run,
      );
    }
    const result = await run(ctx.db);
    if (result.ok) {
      await assertHistoryAccessGeneration(ctx.db, {
        userId: session.user.id,
        historyAccessRevision: account.historyAccessRevision,
      });
    }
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
  .use(timed)
  .use(protectedAuditAttemptMiddleware)
  .use(protectedAuthMiddleware);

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
      if (!Object.hasOwn(APPROVAL_OPERATIONS, path)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "This action requires an administrator.",
        });
      }
      if (
        path === "interviewManagement.complete" &&
        ctx.interviewReceiptVerified
      ) {
        // protectedProcedure already rechecked this under the retained source
        // lock; other Coordinator management mutations keep their normal queue.
        return next();
      }
      const raw = await getRawInput();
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
