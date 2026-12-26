import { randomUUID } from "node:crypto";
import { normalizeEmailLocale } from "~/lib/email-locale";
import { TRPCError } from "@trpc/server";
import type { SessionNotice } from "../../generated/prisma";
import { db } from "~/server/db";
import { afterCommitDatabase, deferUntilCommit } from "~/server/db-scope";
import { inTransaction, safeErrorMeta, type DomainDb, type TransactionDb } from "~/server/transactions";
import { emailSender, isEmailConfigured } from "~/server/email/sender";
import { emailUrl } from "~/server/email/urls";
import { rateLimit } from "~/server/rate-limit";
import { ownedStudentIds } from "~/server/student-ownership";
import { findAccountPolicy } from "~/server/policy-acceptance";
import { portalAccess } from "~/lib/portal-access";
import { isExtraSourcePlan } from "~/lib/session-planning";
import { ensureSessionPlanningWindow, lockSessionPlanning, markSessionResponseDelivered, sweepSessionPlanning } from "~/server/session-planning";
import { SCHEDULING_MAINTENANCE_VERSION } from "./session-planning/maintenance";
import { isPgListenerConnected } from "./realtime/notify-bus";
import {
  recordWorkerNextWake,
  recordWorkerProbeFallback,
  recordWorkerStart,
  recordWorkerStop,
  recordWorkerTick,
} from "./observability/worker-monitor";
import { sessionNoticeContext, sessionPlanningNoticeCopy } from "./session-planning-notice-copy";
import { executionParticipantId, executionResponseActor } from "./participant-execution";
import { getProgramTimingSettings } from "./program/timing-settings-reader";
import { readSessionRefreshSchedules, sessionExceedsRefresh, sessionRefreshSuppressed } from "./session-planning/refresh-boundary";

const failure = "Essential session email failed. Check PROGRAM delivery and retry this notice.";
const missingOwner = "The recipient no longer owns a verified delivery address. Staff action is required.";
const unavailable = "PROGRAM email delivery is unavailable. Automatic agreement remains blocked.";
const maxAttempts = 5;

export type SessionNoticeRecipientRole = "tutor" | "tutee";
export type SessionNoticeDestination =
  | "/schedule#sessions"
  | "/student?view=schedule#sessions";

const DEDUPE_ACTOR_KEY_SUFFIX =
  /(?:^|:)((tutor|tutee):[^:]+)(?::transfer:[^:]+)*$/;

function extractActorKeyFromDedupeKey(
  dedupeKey: string | null | undefined,
): string | null {
  if (typeof dedupeKey !== "string") return null;
  const match = DEDUPE_ACTOR_KEY_SUFFIX.exec(dedupeKey);
  return match?.[1] ?? null;
}

/**
 * Derive a session notice's intended recipient role from notice evidence rather
 * than `user.tutorId`, so dual-role and former tutors receiving tutee notices
 * never misroute to the tutor portal.
 */
export function resolveSessionNoticeRecipientRole(input: {
  responseActorKey?: string | null;
  context?: unknown;
  dedupeKey?: string | null;
}): SessionNoticeRecipientRole | null {
  if (input.responseActorKey?.startsWith("tutor:")) return "tutor";
  if (input.responseActorKey?.startsWith("tutee:")) return "tutee";

  if (
    input.context &&
    typeof input.context === "object" &&
    !Array.isArray(input.context)
  ) {
    const role = (input.context as Record<string, unknown>).recipientRole;
    if (role === "tutor" || role === "tutee") return role;
  }

  if (typeof input.dedupeKey === "string") {
    const match = DEDUPE_ACTOR_KEY_SUFFIX.exec(input.dedupeKey);
    if (match?.[2] === "tutor" || match?.[2] === "tutee") return match[2];
  }

  return null;
}

/** Map a session notice to its role-scoped portal destination. */
export function resolveSessionNoticeDestination(input: {
  responseActorKey?: string | null;
  context?: unknown;
  dedupeKey?: string | null;
}): SessionNoticeDestination {
  return resolveSessionNoticeRecipientRole(input) === "tutor"
    ? "/schedule#sessions"
    : "/student?view=schedule#sessions";
}

async function actionableState(tx: TransactionDb, row: SessionNotice) {
  if (!row.responseId) return { current: false, response: null };
  const original = await tx.sessionPlanningResponse.findUnique({
    where: { id: row.responseId }, include: { offer: { include: { request: { include: { plan: { select: { termId: true } } } } } } },
  });
  const authority = original ? await executionResponseActor(tx, original) : null;
  const response = original && authority ? { ...original, actorUserId: authority.userId, actorKey: authority.actorKey } : null;
  const now = new Date();
  let sourceCurrent = false;
  if (response) {
    const [schedules, source] = await Promise.all([
      readSessionRefreshSchedules(tx),
      tx.sessionPlanCohort.findUnique({
        where: { id: response.offer.request.cohortId },
        select: {
          startsAt: true,
          endsAt: true,
          status: true,
          sourceInvalidated: true,
          refreshSuppressed: true,
          rescheduled: true,
          plan: { select: { kind: true, generationKey: true } },
          participants: {
            where: {
              OR: [{ calendarSuppressed: true }, { tutoringPauseSuppressed: true }],
            },
            select: {
              id: true,
              calendarSuppressed: true,
              tutoringPauseSuppressed: true,
            },
          },
        },
      }),
    ]);
    const refresh = schedules.get(response.offer.request.plan.termId);
    const hasTutoringPauseSuppressed = (source?.participants ?? []).some(
      (person) => person.tutoringPauseSuppressed,
    );
    const hasCalendarSuppressed =
      !!source &&
      !source.rescheduled &&
      source.plan?.kind === "REGULAR" &&
      (source.sourceInvalidated ||
        (source.participants ?? []).some((person) => person.calendarSuppressed));
    const isExtraSourceAnchor =
      !!source &&
      response.offer.request.kind === "EXTRA" &&
      isExtraSourcePlan(source.plan) &&
      !source.sourceInvalidated;
    const statusAllowed =
      !!source &&
      (source.status === "SCHEDULED" ||
        (response.offer.request.kind !== "CANCEL" &&
          (hasTutoringPauseSuppressed || hasCalendarSuppressed || isExtraSourceAnchor)));
    sourceCurrent =
      statusAllowed &&
      !source.refreshSuppressed &&
      !sessionRefreshSuppressed(source, refresh, now) &&
      !sessionExceedsRefresh(response.offer, refresh) &&
      source.startsAt.getTime() > now.getTime();
  }
  return {
    current:
      sourceCurrent &&
      !!response &&
      response.state === "PENDING" &&
      response.actorUserId === row.recipientUserId &&
      response.offerId === row.offerId &&
      response.offer.requestId === row.requestId &&
      response.offer.request.status === "PENDING" &&
      response.offer.request.currentOfferId === response.offerId &&
      response.offer.cutoffAt.getTime() > now.getTime() &&
      response.offer.startsAt.getTime() > now.getTime(),
    response,
  };
}

type RecipientAccountSnapshot = {
  id: string;
  email: string;
  emailLocale: string | null;
  role: string;
  suspendedAt: Date | null;
  mergedIntoId: string | null;
  recoveryVoidedAt: Date | null;
  tutorAccessRevoked: boolean;
  tutorId: string | null;
  tuteeMember: boolean;
  tutor: { status: string } | null;
  schoolDeparture: {
    reason: string | null;
    observerRevoked?: boolean;
    tutorDerived?: boolean;
  } | null;
  emails: readonly { email: string; verifiedAt: Date | null }[];
};

/**
 * Pure participation and consent eligibility check for non-actionable and
 * obsolete `SessionNotice` delivery. Actionable notices layer exact actor
 * ownership and active-profile checks on top of this invariant.
 */
export function canDeliverSessionNoticeToAccount(input: {
  account: {
    role: string;
    suspendedAt?: Date | null;
    mergedIntoId?: string | null;
    recoveryVoidedAt?: Date | null;
    tutorAccessRevoked?: boolean;
    tutorId?: string | null;
    tutor?: { status: string } | null;
    tuteeMember?: boolean;
    schoolDeparture?: {
      reason: string | null;
      observerRevoked?: boolean;
      tutorDerived?: boolean;
    } | null;
  };
  role: SessionNoticeRecipientRole | null;
  hasTuteePolicy: boolean;
}): boolean {
  const departure = input.account.schoolDeparture
    ? {
        reason: input.account.schoolDeparture.reason,
        observerRevoked: input.account.schoolDeparture.observerRevoked ?? false,
        tutorDerived: input.account.schoolDeparture.tutorDerived ?? false,
      }
    : null;
  if (!portalAccess({ ...input.account, schoolDeparture: departure }).canParticipate) {
    return false;
  }
  const canActAsTutor =
    !!input.account.tutorId &&
    input.account.tutor?.status === "ACTIVE" &&
    !input.account.tutorAccessRevoked;
  const canActAsTutee =
    Boolean(input.account.tuteeMember) &&
    (!input.account.tutorId || input.hasTuteePolicy);
  if (input.role === "tutor") return canActAsTutor;
  if (input.role === "tutee") return canActAsTutee;
  return canActAsTutor || canActAsTutee;
}

async function evaluateRecipientState<T extends RecipientAccountSnapshot>(
  tx: TransactionDb,
  user: T | null,
  row: SessionNotice,
  options: {
    actorKey?: string;
    canonicalActorKey?: string | null;
    responseActorUserId?: string | null;
    role?: SessionNoticeRecipientRole | null;
  } = {},
): Promise<T | null> {
  if (!user) return null;
  if (
    options.responseActorUserId &&
    options.responseActorUserId !== row.recipientUserId
  ) {
    return null;
  }
  const departure = user.schoolDeparture
    ? {
        reason: user.schoolDeparture.reason,
        observerRevoked: user.schoolDeparture.observerRevoked ?? false,
        tutorDerived: user.schoolDeparture.tutorDerived ?? false,
      }
    : null;
  const owned =
    !user.suspendedAt &&
    !user.mergedIntoId &&
    !user.recoveryVoidedAt &&
    portalAccess({ ...user, schoolDeparture: departure }).canParticipate &&
    user.emails.some(
      (address) => address.email === row.recipientEmail && !!address.verifiedAt,
    );
  if (!owned) return null;

  const { actorKey } = options;
  if (actorKey) {
    if (actorKey.startsWith("tutor:")) {
      if (
        user.tutorId !== (await executionParticipantId(tx, "TUTOR", actorKey.slice(6))) ||
        user.tutor?.status !== "ACTIVE" ||
        user.tutorAccessRevoked
      ) {
        return null;
      }
    } else if (actorKey.startsWith("tutee:")) {
      const tuteeId = await executionParticipantId(tx, "TUTEE", actorKey.slice(6));
      if (!user.tuteeMember || !(await ownedStudentIds(tx, user.id)).includes(tuteeId)) {
        return null;
      }
      const tutee = await tx.tutee.findUnique({ where: { id: tuteeId }, select: { status: true } });
      if (tutee?.status !== "ACTIVE") return null;
      if (user.tutorId && !(await findAccountPolicy(tx, user.id, "tutee-policy"))) return null;
    } else {
      return null;
    }
    return user;
  }

  const role =
    options.role !== undefined
      ? options.role
      : resolveSessionNoticeRecipientRole({
          context: row.context,
          dedupeKey: row.dedupeKey,
        });
  const canActAsTutor =
    !!user.tutorId && user.tutor?.status === "ACTIVE" && !user.tutorAccessRevoked;
  const needsTuteePolicyCheck =
    !!user.tutorId &&
    user.tuteeMember &&
    (role === "tutee" || (role === null && !canActAsTutor));
  const hasTuteePolicy = needsTuteePolicyCheck
    ? !!(await findAccountPolicy(tx, user.id, "tutee-policy"))
    : true;
  if (!canDeliverSessionNoticeToAccount({ account: user, role, hasTuteePolicy })) {
    return null;
  }
  const canonicalActorKey =
    options.canonicalActorKey !== undefined
      ? options.canonicalActorKey
      : extractActorKeyFromDedupeKey(row.dedupeKey);
  if (canonicalActorKey) {
    if (canonicalActorKey.startsWith("tutor:") && role === "tutor") {
      if (
        user.tutorId !==
        (await executionParticipantId(tx, "TUTOR", canonicalActorKey.slice(6)))
      ) {
        return null;
      }
    } else if (canonicalActorKey.startsWith("tutee:") && role === "tutee") {
      const tuteeId = await executionParticipantId(
        tx,
        "TUTEE",
        canonicalActorKey.slice(6),
      );
      if (!(await ownedStudentIds(tx, user.id)).includes(tuteeId)) {
        return null;
      }
    }
  }
  return user;
}

/** Dispatch authority is current explicit ownership, never an email/name match.
 * Optional information switches are deliberately absent: these are essential PROGRAM notices. */
async function recipientState(
  tx: TransactionDb,
  row: SessionNotice,
  options: {
    actorKey?: string;
    canonicalActorKey?: string | null;
    responseActorUserId?: string | null;
    role?: SessionNoticeRecipientRole | null;
  } = {},
) {
  const user = await tx.user.findUnique({
    where: { id: row.recipientUserId },
    include: { emails: true, schoolDeparture: true, tutor: { select: { status: true } } },
  });
  return evaluateRecipientState(tx, user, row, options);
}

/** Claiming is not sending. Admission rechecks the exact lease and current offer under
 * the same domain fence as decisions, then releases all database locks before SMTP. */
export async function admitSessionNotice(
  database: DomainDb, id: string, leaseUntil: Date, expectedAttemptId: string | null,
) {
  return inTransaction(database, async tx => {
    await lockSessionPlanning(tx);
    await tx.$queryRaw`SELECT id FROM "SessionNotice" WHERE id = ${id} FOR UPDATE`;
    const row = await tx.sessionNotice.findUnique({ where: { id } });
    if (!row || !["PENDING", "SENDING"].includes(row.status) || row.attemptId !== expectedAttemptId ||
        row.leaseUntil?.getTime() !== leaseUntil.getTime() || leaseUntil.getTime() <= Date.now()) return null;
    if (row.attempts >= maxAttempts) {
      await tx.sessionNotice.update({ where: { id }, data: { status: "FAILED", completedAt: new Date(), leaseUntil: null, lastError: failure } });
      return null;
    }
    const state = await actionableState(tx, row);
    const context = sessionNoticeContext(row.context);
    // Re-read policy when dispatching retained notices; a pause may have been
    // activated after the proposal was queued, before transport admission.
    const alreadyAdmittedExplicit = context.requiresExplicitAcceptance === true && row.attemptStartedAt !== null;
    const offerAdmittedExplicit = alreadyAdmittedExplicit || !!(state.response && await tx.sessionNotice.count({
      where: { offerId: state.response.offerId, attemptStartedAt: { not: null }, context: { path: ["requiresExplicitAcceptance"], equals: true } },
    }));
    if (state.response) context.requiresExplicitAcceptance = offerAdmittedExplicit || !!(await tx.programCalendarDay.count({
      where: { active: true, schedulingEffect: "PAUSE_REGULAR", date: { lte: state.response.offer.date }, endDate: { gte: state.response.offer.date } },
    }));
    if (context.requiresExplicitAcceptance !== true) delete context.requiresExplicitAcceptance;
    const actionable = context.isActionable === true && state.current;
    const recipientRole = resolveSessionNoticeRecipientRole({
      responseActorKey: state.response?.actorKey,
      context: row.context,
      dedupeKey: row.dedupeKey,
    });
    const canonicalActorKey =
      state.response?.actorKey ?? extractActorKeyFromDedupeKey(row.dedupeKey);
    const user = await recipientState(tx, row, {
      actorKey: actionable ? state.response?.actorKey : undefined,
      canonicalActorKey,
      responseActorUserId: state.response?.actorUserId ?? null,
      role: recipientRole,
    });
    if (!user) {
      await tx.sessionNotice.update({ where: { id }, data: { status: "BLOCKED", completedAt: new Date(), leaseUntil: null, lastError: missingOwner } });
      return null;
    }
    // Development console capture is useful for previews, but is not SMTP acceptance
    // and must never create automatic consent when a transport is missing.
    if (!isEmailConfigured("PROGRAM")) {
      await tx.sessionNotice.update({ where: { id }, data: { leaseUntil: null, availableAt: new Date(Date.now() + 60_000), lastError: unavailable } });
      return null;
    }
    const responseWindowHours =
      context.responseWindowHours ??
      (await getProgramTimingSettings(tx)).sessionResponseWindowHours;
    // Admission pins only the stricter-guidance flag and the admitted response
    // window for actionable offers so retries and deadline clocks honor the exact
    // terms emailed. Keep stored schedule context extensions intact.
    const admittedContext = row.context && typeof row.context === "object" && !Array.isArray(row.context)
      ? { ...row.context } : {};
    if (context.requiresExplicitAcceptance === true) admittedContext.requiresExplicitAcceptance = true;
    else delete admittedContext.requiresExplicitAcceptance;
    if (actionable) admittedContext.responseWindowHours = responseWindowHours;
    const admitted = await tx.sessionNotice.update({
      where: { id }, data: { status: "SENDING", attemptId: randomUUID(), attemptStartedAt: new Date(), attempts: { increment: 1 }, lastError: null, context: admittedContext },
    });
    return {
      row: admitted,
      locale: normalizeEmailLocale(user.emailLocale),
      obsolete: context.isActionable === true && !state.current,
      responseWindowHours,
      destination: resolveSessionNoticeDestination({
        responseActorKey: state.response?.actorKey,
        context: admitted.context,
        dedupeKey: admitted.dedupeKey,
      }),
    };
  });
}

/** A provider acceptance may be recorded after an offer changed. Preserve transport
 * evidence, but only the current response hook can start a deadline. Old completions
 * cannot overwrite newer attempts; failure never replays a schedule mutation. */
export async function finishSessionNotice(database: DomainDb, id: string, attemptId: string, acceptedAt: Date | null) {
  return inTransaction(database, async tx => {
    await lockSessionPlanning(tx);
    await tx.$queryRaw`SELECT id FROM "SessionNotice" WHERE id = ${id} FOR UPDATE`;
    const row = await tx.sessionNotice.findUnique({ where: { id } });
    if (row?.status !== "SENDING" || row.attemptId !== attemptId) return;
    if (acceptedAt) {
      await tx.sessionNotice.update({ where: { id }, data: { status: "SENT", acceptedAt, completedAt: new Date(), leaseUntil: null, lastError: null } });
      const state = await actionableState(tx, row);
      const finishedContext = sessionNoticeContext(row.context);
      if (state.current && row.responseId && finishedContext.isActionable &&
          await recipientState(tx, row, {
            actorKey: state.response?.actorKey,
            responseActorUserId: state.response?.actorUserId ?? null,
          })) {
        await markSessionResponseDelivered(
          tx,
          row.responseId,
          acceptedAt,
          finishedContext.requiresExplicitAcceptance === true,
          finishedContext.responseWindowHours,
        );
      }
    } else {
      await tx.sessionNotice.update({ where: { id }, data: {
        status: row.attempts >= maxAttempts ? "FAILED" : "PENDING",
        completedAt: row.attempts >= maxAttempts ? new Date() : null, leaseUntil: null,
        availableAt: new Date(Date.now() + 60_000 * 2 ** row.attempts), lastError: failure,
      } });
    }
  });
}

/** Dedicated bounded high-priority queue; optional mail backlog cannot starve consent.
 * SMTP is at-least-once after crashes. Stable Message-ID identifies retries; it cannot
 * prove inbox receipt or promise provider-side deduplication. */
export async function deliverSessionNotices(
  limit = 10,
  database: DomainDb = db,
  deadline?: number,
  clock: () => number = () => performance.now(),
): Promise<number> {
  if (
    deferUntilCommit(async () => {
      await deliverSessionNotices(limit, afterCommitDatabase(database));
    })
  ) {
    return 0;
  }
  // Short-circuit before claiming rows or acquiring per-row global planning locks
  // when PROGRAM mail transport is unconfigured, while preserving visible recovery
  // status (`unavailable`) and 60s defer backoff on due unleased rows.
  if (!isEmailConfigured("PROGRAM")) {
    const now = new Date();
    await database.sessionNotice.updateMany({
      where: {
        status: { in: ["PENDING", "SENDING"] },
        availableAt: { lte: now },
        OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }],
      },
      data: {
        leaseUntil: null,
        availableAt: new Date(now.getTime() + 60_000),
        lastError: unavailable,
      },
    });
    return 0;
  }
  const bounded = Math.max(1, Math.min(50, Math.floor(limit) || 10));
  const rows = await database.$queryRaw<{ id: string; leaseUntil: Date; attemptId: string | null }[]>`
    WITH candidates AS MATERIALIZED (
      SELECT id FROM "SessionNotice"
      WHERE status IN ('PENDING', 'SENDING') AND "availableAt" <= NOW()
        AND ("leaseUntil" IS NULL OR "leaseUntil" <= NOW())
      ORDER BY priority DESC, "createdAt", id LIMIT ${bounded} FOR UPDATE SKIP LOCKED
    ) UPDATE "SessionNotice" notice SET "leaseUntil" = NOW() + INTERVAL '5 minutes'
      FROM candidates WHERE notice.id = candidates.id
      RETURNING notice.id, notice."leaseUntil", notice."attemptId"
  `;
  const processed = new Set<string>();
  try {
    for (const row of rows) {
      if (
        state.sessionPlanningShutdown ||
        (deadline !== undefined && clock() >= deadline)
      ) {
        break;
      }
      try {
        const admitted = await admitSessionNotice(database, row.id, row.leaseUntil, row.attemptId);
        if (!admitted?.row.attemptId) {
          processed.add(row.id);
          continue;
        }
        processed.add(row.id);
        let acceptedAt: Date | null = null;
        try {
          const copy = sessionPlanningNoticeCopy(
            admitted.row.event,
            admitted.row.context,
            admitted.obsolete,
            admitted.locale,
            admitted.responseWindowHours,
          );
          const link = emailUrl(admitted.destination);
          await emailSender.send({
            category: "PROGRAM", to: admitted.row.recipientEmail,
            messageId: `<session-notice-${admitted.row.id}@shbs-notifications>`,
            ...copy, text: `${copy.text}\n\n${link}`,
            presentation: { ...copy.presentation, action: { ...copy.presentation.action, url: link } },
          });
          acceptedAt = new Date();
        } catch (error) {
          /* Keep only a fixed diagnostic in DB; log only non-PII error metadata. */
          console.error("[session-planning] Session notice SMTP send failed.", safeErrorMeta(error));
        }
        // A database completion failure leaves SENDING evidence for lease recovery.
        await finishSessionNotice(database, admitted.row.id, admitted.row.attemptId, acceptedAt);
      } catch (error) {
        console.error(
          "[session-planning] Failed processing claimed session notice; continuing batch.",
          safeErrorMeta(error),
        );
      }
    }
  } finally {
    const unprocessed = rows.filter((row) => !processed.has(row.id));
    for (const row of unprocessed) {
      try {
        await database.sessionNotice.updateMany({
          where: { id: row.id, leaseUntil: row.leaseUntil, attemptId: row.attemptId },
          data: { leaseUntil: null },
        });
      } catch {
        /* Best-effort lease release; the 5-minute lease remains the fallback bound. */
      }
    }
  }
  return processed.size;
}

const SESSION_NOTICE_DRAIN_BUDGET_MS = 20_000;
const SESSION_NOTICE_DRAIN_BATCH_SIZE = 10;
const SESSION_NOTICE_DRAIN_MAX_BATCHES = 100;

/** Drain bursts serially in priority order within a bounded wall-clock and batch budget.
 * An SMTP attempt already in flight may finish after the 20-second admission budget. */
export async function drainSessionNoticeQueue(
  sendBatch: (
    limit: number,
    database: DomainDb,
    deadline?: number,
    clock?: () => number,
  ) => Promise<number> = deliverSessionNotices,
  database: DomainDb = db,
  clock: () => number = () => performance.now(),
): Promise<number> {
  const deadline = clock() + SESSION_NOTICE_DRAIN_BUDGET_MS;
  let processed = 0;
  for (
    let batch = 0;
    batch < SESSION_NOTICE_DRAIN_MAX_BATCHES &&
    clock() < deadline &&
    !state.sessionPlanningShutdown;
    batch++
  ) {
    const count = await sendBatch(
      SESSION_NOTICE_DRAIN_BATCH_SIZE,
      database,
      deadline,
      clock,
    );
    processed += count;
    // Empty/unconfigured transport and a partially drained final batch stop here.
    if (count < SESSION_NOTICE_DRAIN_BATCH_SIZE) break;
  }
  return processed;
}

/** Recovery requeues one retained receipt. It never replays the originating action,
 * clears an accepted deadline or lets a second caller reset an active attempt. */
export async function retrySessionNotice(database: DomainDb, id: string, actorId: string) {
  if (
    !rateLimit(`session-notice-retry:${actorId}:${id}`, { max: 5, windowMs: 15 * 60_000 }).ok ||
    !rateLimit(`session-notice-retry:${actorId}`, { max: 20, windowMs: 15 * 60_000 }).ok
  ) {
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: "Please wait before retrying this notice again.",
    });
  }
  return inTransaction(database, async tx => {
    await lockSessionPlanning(tx);
    await tx.$queryRaw`SELECT id FROM "SessionNotice" WHERE id = ${id} FOR UPDATE`;
    const [row, actor] = await Promise.all([
      tx.sessionNotice.findUnique({ where: { id } }),
      tx.user.findUnique({
        where: { id: actorId },
        select: {
          id: true,
          role: true,
          suspendedAt: true,
          mergedIntoId: true,
          recoveryVoidedAt: true,
          schoolDeparture: true,
        },
      }),
    ]);
    if (
      !row ||
      !actor ||
      actor.role === "VIEWER" ||
      actor.suspendedAt ||
      actor.mergedIntoId ||
      actor.recoveryVoidedAt ||
      actor.schoolDeparture?.reason ||
      (row.recipientUserId !== actorId && !["ADMIN", "HEAD"].includes(actor.role))
    ) {
      throw new TRPCError({ code: "FORBIDDEN", message: "Only the recipient or an administrator can retry this notice." });
    }
    if (row.acceptedAt || !["PENDING", "FAILED", "BLOCKED"].includes(row.status) ||
        (row.leaseUntil && row.leaseUntil.getTime() > Date.now()) ||
        (row.status === "PENDING" && !row.lastError && row.attempts === 0)) {
      return { queued: false, status: row.status };
    }
    const context = sessionNoticeContext(row.context);
    const state = row.responseId ? await actionableState(tx, row) : null;
    if (context.isActionable === true && !state?.current) {
      return { queued: false, status: row.status };
    }
    const owner = await tx.user.findUnique({
      where: { id: row.recipientUserId },
      include: { emails: true, schoolDeparture: true, tutor: { select: { status: true } } },
    });
    const destination =
      !owner || !portalAccess(owner).canParticipate
        ? null
        : owner.emails.find(address => address.email === owner.email && !!address.verifiedAt);
    if (!destination) {
      await tx.sessionNotice.update({ where: { id }, data: { status: "BLOCKED", leaseUntil: null, lastError: missingOwner } });
      return { queued: false, status: "BLOCKED" };
    }
    const recipientRole = resolveSessionNoticeRecipientRole({
      responseActorKey: state?.response?.actorKey,
      context: row.context,
      dedupeKey: row.dedupeKey,
    });
    const canonicalActorKey =
      state?.response?.actorKey ?? extractActorKeyFromDedupeKey(row.dedupeKey);
    if (
      !(await evaluateRecipientState(
        tx,
        owner,
        { ...row, recipientEmail: destination.email },
        {
          actorKey: context.isActionable === true ? state?.response?.actorKey : undefined,
          canonicalActorKey,
          responseActorUserId: state?.response?.actorUserId ?? null,
          role: recipientRole,
        },
      ))
    ) {
      await tx.sessionNotice.update({ where: { id }, data: { status: "BLOCKED", leaseUntil: null, lastError: missingOwner } });
      return { queued: false, status: "BLOCKED" };
    }
    if (!isEmailConfigured("PROGRAM")) {
      await tx.sessionNotice.update({ where: { id }, data: { lastError: unavailable } });
      return { queued: false, status: row.status };
    }
    await tx.sessionNotice.update({ where: { id }, data: {
      recipientEmail: destination.email, status: "PENDING", attempts: 0, availableAt: new Date(),
      // Retain the last real admission as guidance evidence across manual retry;
      // the next admission replaces it. Attempt identity and lease still reset.
      leaseUntil: null, attemptId: null, completedAt: null, lastError: null,
    } });
    await tx.auditLog.create({ data: {
      userId: actorId, operation: "sessionPlanning.retryNotice", entity: "SessionNotice", entityId: id,
      action: "Queued essential session notice for retry", details: { queued: true },
    } });
    return { queued: true, status: "PENDING" };
  });
}

const state = globalThis as typeof globalThis & {
  sessionPlanningWorker?: ReturnType<typeof setInterval>;
  sessionPlanningWorkerToken?: symbol;
  sessionPlanningShutdown?: boolean;
  sessionPlanningActiveTick?: Promise<void>;
  sessionPlanningRunning?: boolean;
  sessionPlanningNextIdleProbeAt?: number;
  sessionPlanningNextPrepAt?: number;
  sessionPlanningWakeGeneration?: number;
  sessionPlanningPrepWakeGeneration?: number;
  sessionPlanningWakePending?: boolean;
  sessionPlanningFollowUpTimer?: ReturnType<typeof setTimeout>;
  sessionPlanningInitialTimer?: ReturnType<typeof setTimeout>;
  sessionPlanningRunNow?: () => void;
};

const SESSION_PLANNING_IDLE_STEPS_MS = [30_000, 60_000, 120_000] as const;
const SESSION_PLANNING_NOTIFY_SAFETY_CAP_MS = 60 * 60_000;

export type SessionPlanningWakeAfterTickInput = {
  tickWakeGeneration: number;
  currentWakeGeneration: number;
  wakePending: boolean;
  shutdown: boolean;
  hasWorker: boolean;
  tickFailed: boolean;
  computedNextIdleProbeAt: number;
};

export type SessionPlanningWakeAfterTickResolution = {
  wokeDuringTick: boolean;
  applyComputedBackoff: boolean;
  nextIdleProbeAt: number;
  scheduleFollowUp: boolean;
};

/** Pure wake/backoff arbitration so concurrent wakeups cannot be overwritten by stale tick snapshots. */
export function resolveSessionPlanningWakeAfterTick(
  input: SessionPlanningWakeAfterTickInput,
): SessionPlanningWakeAfterTickResolution {
  const wokeDuringTick =
    input.currentWakeGeneration !== input.tickWakeGeneration;
  const applyComputedBackoff = !input.tickFailed && !wokeDuringTick;
  return {
    wokeDuringTick,
    applyComputedBackoff,
    nextIdleProbeAt: applyComputedBackoff ? input.computedNextIdleProbeAt : 0,
    scheduleFollowUp:
      !input.tickFailed &&
      !input.shutdown &&
      input.hasWorker &&
      input.wakePending,
  };
}

/** Clear adaptive idle backoff on this instance after a local or PG-notified scheduling write.
 * Pass `prep: false` for notice-delivery wakeups that do not need `ensureSessionPlanningWindow`. */
export function wakeSessionPlanningWorker(options?: {
  immediate?: boolean;
  prep?: boolean;
}) {
  state.sessionPlanningWakeGeneration =
    (state.sessionPlanningWakeGeneration ?? 0) + 1;
  state.sessionPlanningNextIdleProbeAt = 0;
  if (options?.prep !== false) {
    state.sessionPlanningPrepWakeGeneration =
      (state.sessionPlanningPrepWakeGeneration ?? 0) + 1;
    state.sessionPlanningNextPrepAt = 0;
  }
  recordWorkerNextWake("session-planning", Date.now());
  if (
    options?.immediate &&
    (state.sessionPlanningWorker || state.sessionPlanningInitialTimer) &&
    !state.sessionPlanningShutdown
  ) {
    if (state.sessionPlanningRunning) {
      state.sessionPlanningWakePending = true;
    } else {
      state.sessionPlanningRunNow?.();
    }
  }
}

async function probeSessionPlanningWork(now: Date) {
  const [probe] = await db.$queryRaw<
    {
      sweepNeeded: boolean;
      noticesDue: boolean;
      nextWakeAt: Date | null;
    }[]
  >`
    SELECT
      NOT (
        public.scheduling_verify_maintenance_triggers()
        AND EXISTS (
          SELECT 1 FROM public."SchedulingMaintenanceState" s
          WHERE s.id = 'program'
            AND s."settlementVersion" = ${SCHEDULING_MAINTENANCE_VERSION}
            AND NOT s."settlementBatchActive"
        )
        AND NOT EXISTS (
          SELECT 1 FROM public."SchedulingDirtyEvent" e
          WHERE e."settlementPending"
        )
        AND NOT EXISTS (
          SELECT 1
          FROM "SessionPlanningRequest" r
          LEFT JOIN "SessionPlanningOffer" o ON o.id = r."currentOfferId"
          LEFT JOIN "SessionPlanCohort" c ON c.id = r."cohortId"
          LEFT JOIN "SessionPlan" p ON p.id = c."planId"
          WHERE r.status IN ('PENDING', 'SPLIT_REQUESTED')
            AND (
              (r.status = 'PENDING' AND (
                o."cutoffAt" <= ${now}
                OR o."startsAt" <= ${now}
                OR c."startsAt" <= ${now}
                OR (
                  c.status <> 'SCHEDULED'
                  AND NOT (
                    r.kind <> 'CANCEL'
                    AND (
                      EXISTS (
                        SELECT 1 FROM "SessionPlanParticipant" sp
                        WHERE sp."cohortId" = c.id
                          AND sp."tutoringPauseSuppressed"
                      )
                      OR (
                        r.kind = 'EXTRA'
                        AND p."generationKey" LIKE 'extra-source:%'
                        AND NOT c."sourceInvalidated"
                      )
                      OR (
                        NOT c.rescheduled
                        AND p.kind = 'REGULAR'
                        AND (
                          c."sourceInvalidated"
                          OR EXISTS (
                            SELECT 1 FROM "SessionPlanParticipant" sp
                            WHERE sp."cohortId" = c.id
                              AND sp."calendarSuppressed"
                          )
                        )
                      )
                    )
                  )
                )
                OR EXISTS (
                  SELECT 1 FROM "SessionPlanningResponse" s
                  WHERE s."offerId" = o.id
                    AND s.state = 'PENDING'
                    AND s."deliveredAt" IS NOT NULL
                    AND s.deadline <= ${now}
                )
              ))
              OR (r.status = 'SPLIT_REQUESTED' AND (
                c."startsAt" <= ${now}
                OR (
                  c.status <> 'SCHEDULED'
                  AND NOT (
                    r.kind <> 'CANCEL'
                    AND (
                      EXISTS (
                        SELECT 1 FROM "SessionPlanParticipant" sp
                        WHERE sp."cohortId" = c.id
                          AND sp."tutoringPauseSuppressed"
                      )
                      OR (
                        r.kind = 'EXTRA'
                        AND p."generationKey" LIKE 'extra-source:%'
                        AND NOT c."sourceInvalidated"
                      )
                      OR (
                        NOT c.rescheduled
                        AND p.kind = 'REGULAR'
                        AND (
                          c."sourceInvalidated"
                          OR EXISTS (
                            SELECT 1 FROM "SessionPlanParticipant" sp
                            WHERE sp."cohortId" = c.id
                              AND sp."calendarSuppressed"
                          )
                        )
                      )
                    )
                  )
                )
              ))
            )
        )
      ) AS "sweepNeeded",
      EXISTS (
        SELECT 1 FROM "SessionNotice"
        WHERE status IN ('PENDING', 'SENDING')
          AND "availableAt" <= ${now}
          AND ("leaseUntil" IS NULL OR "leaseUntil" <= ${now})
      ) AS "noticesDue",
      LEAST(
        (
          SELECT MIN(LEAST(o."cutoffAt", o."startsAt", c."startsAt"))
          FROM "SessionPlanningRequest" r
          JOIN "SessionPlanningOffer" o ON o.id = r."currentOfferId"
          LEFT JOIN "SessionPlanCohort" c ON c.id = r."cohortId"
          WHERE r.status = 'PENDING'
            AND LEAST(o."cutoffAt", o."startsAt", c."startsAt") > ${now}
        ),
        (
          SELECT MIN(s.deadline)
          FROM "SessionPlanningRequest" r
          JOIN "SessionPlanningOffer" o ON o.id = r."currentOfferId"
          JOIN "SessionPlanningResponse" s ON s."offerId" = o.id
          WHERE r.status = 'PENDING'
            AND s.state = 'PENDING'
            AND s."deliveredAt" IS NOT NULL
            AND s.deadline > ${now}
        ),
        (
          SELECT MIN(c."startsAt")
          FROM "SessionPlanningRequest" r
          JOIN "SessionPlanCohort" c ON c.id = r."cohortId"
          WHERE r.status = 'SPLIT_REQUESTED' AND c."startsAt" > ${now}
        ),
        (
          SELECT MIN("availableAt")
          FROM "SessionNotice"
          WHERE status IN ('PENDING', 'SENDING') AND "availableAt" > ${now}
        ),
        (
          SELECT MIN("leaseUntil")
          FROM "SessionNotice"
          WHERE status IN ('PENDING', 'SENDING') AND "leaseUntil" > ${now}
        )
      ) AS "nextWakeAt"`;
  return probe ?? null;
}

export function startSessionPlanningWorker(options?: {
  initialDelayMs?: number;
}) {
  if (state.sessionPlanningWorker || state.sessionPlanningInitialTimer) return;
  const workerToken = Symbol("session-planning-worker");
  state.sessionPlanningWorkerToken = workerToken;
  state.sessionPlanningShutdown = false;
  state.sessionPlanningRunning = false;
  state.sessionPlanningNextIdleProbeAt = 0;
  state.sessionPlanningNextPrepAt = 0;
  state.sessionPlanningWakeGeneration =
    state.sessionPlanningWakeGeneration ?? 0;
  state.sessionPlanningPrepWakeGeneration =
    state.sessionPlanningPrepWakeGeneration ?? 0;
  state.sessionPlanningWakePending = false;
  if (state.sessionPlanningFollowUpTimer) {
    clearTimeout(state.sessionPlanningFollowUpTimer);
    state.sessionPlanningFollowUpTimer = undefined;
  }
  if (state.sessionPlanningInitialTimer) {
    clearTimeout(state.sessionPlanningInitialTimer);
    state.sessionPlanningInitialTimer = undefined;
  }
  recordWorkerStart("session-planning", 30_000);
  let running = false;
  let idleStep = 0;
  const isCurrentWorker = () =>
    state.sessionPlanningWorkerToken === workerToken &&
    !state.sessionPlanningShutdown;
  const ensureRecurringInterval = () => {
    if (state.sessionPlanningWorker || !isCurrentWorker()) return;
    const worker = setInterval(() => void run(), 30_000);
    state.sessionPlanningWorker = worker;
    worker.unref();
  };
  const run = async () => {
    if (running || !isCurrentWorker()) return;
    if (state.sessionPlanningInitialTimer) {
      clearTimeout(state.sessionPlanningInitialTimer);
      state.sessionPlanningInitialTimer = undefined;
    }
    ensureRecurringInterval();
    running = true;
    state.sessionPlanningRunning = true;
    const tickWakeGeneration = state.sessionPlanningWakeGeneration ?? 0;
    const tickPrepWakeGeneration = state.sessionPlanningPrepWakeGeneration ?? 0;
    state.sessionPlanningWakePending = false;
    if (state.sessionPlanningFollowUpTimer) {
      clearTimeout(state.sessionPlanningFollowUpTimer);
      state.sessionPlanningFollowUpTimer = undefined;
    }
    let tickFailed = false;
    let tickCompletedCleanly = false;
    const tickRef: { current?: Promise<void> } = {};
    const tick = (async () => {
      try {
        await recordWorkerTick("session-planning", async ({ markFailed }) => {
          const canCombinedProbe =
            typeof (db as { sessionNotice?: { findFirst?: unknown } })
              .sessionNotice?.findFirst === "function" &&
            typeof db.$queryRaw === "function";
          const notifyActive = canCombinedProbe && isPgListenerConnected();
          // Sunday preparation also catches a server that was offline on Sunday. The
          // idempotent publisher is bounded in frequency; response timers wake on exact deadlines.
          if (Date.now() >= (state.sessionPlanningNextPrepAt ?? 0)) {
            try {
              await ensureSessionPlanningWindow(db, undefined, { skipLocksWhenClean: true });
              if (
                (state.sessionPlanningPrepWakeGeneration ?? 0) ===
                  tickPrepWakeGeneration &&
                isCurrentWorker()
              ) {
                state.sessionPlanningNextPrepAt =
                  Date.now() +
                  (notifyActive ? SESSION_PLANNING_NOTIFY_SAFETY_CAP_MS : 15 * 60_000);
              }
            } catch (error) {
              tickFailed = true;
              if (isCurrentWorker()) {
                state.sessionPlanningNextPrepAt = Date.now() + 60_000;
              }
              markFailed(error);
              console.error(
                "[session-planning] Publication catch-up failed; inspect database and source plans.",
                safeErrorMeta(error),
              );
            }
          }
          if (!isCurrentWorker()) return;
          let runSweep = true;
          let runNotices = true;
          if (canCombinedProbe) {
            const nowMs = Date.now();
            if (nowMs < (state.sessionPlanningNextIdleProbeAt ?? 0)) {
              return;
            }
            try {
              const probe = await probeSessionPlanningWork(new Date(nowMs));
              if (probe) {
                runSweep = probe.sweepNeeded;
                runNotices = probe.noticesDue;
                if (!runSweep && !runNotices) {
                  const maxSleep = notifyActive
                    ? SESSION_PLANNING_NOTIFY_SAFETY_CAP_MS
                    : SESSION_PLANNING_IDLE_STEPS_MS[
                        Math.min(idleStep, SESSION_PLANNING_IDLE_STEPS_MS.length - 1)
                      ]!;
                  const untilDeadline = probe.nextWakeAt
                    ? Math.max(0, probe.nextWakeAt.getTime() - nowMs)
                    : maxSleep;
                  const untilPrep = Math.max(
                    0,
                    (state.sessionPlanningNextPrepAt ?? nowMs + maxSleep) - nowMs,
                  );
                  const computedNextIdleProbeAt =
                    nowMs + Math.min(maxSleep, untilDeadline, untilPrep);
                  const wakeResolution = resolveSessionPlanningWakeAfterTick({
                    tickWakeGeneration,
                    currentWakeGeneration:
                      state.sessionPlanningWakeGeneration ?? 0,
                    wakePending: Boolean(state.sessionPlanningWakePending),
                    shutdown: Boolean(state.sessionPlanningShutdown),
                    hasWorker: state.sessionPlanningWorkerToken === workerToken,
                    tickFailed,
                    computedNextIdleProbeAt,
                  });
                  if (wakeResolution.applyComputedBackoff && isCurrentWorker()) {
                    if (!notifyActive) {
                      idleStep = Math.min(
                        idleStep + 1,
                        SESSION_PLANNING_IDLE_STEPS_MS.length - 1,
                      );
                    }
                    state.sessionPlanningNextIdleProbeAt =
                      wakeResolution.nextIdleProbeAt;
                    recordWorkerNextWake(
                      "session-planning",
                      state.sessionPlanningNextIdleProbeAt,
                    );
                  } else if (isCurrentWorker()) {
                    idleStep = 0;
                    state.sessionPlanningNextIdleProbeAt = 0;
                    recordWorkerNextWake("session-planning", null);
                  }
                  return;
                }
                idleStep = 0;
                state.sessionPlanningNextIdleProbeAt = 0;
                recordWorkerNextWake("session-planning", null);
              }
            } catch (error) {
              idleStep = 0;
              state.sessionPlanningNextIdleProbeAt = 0;
              recordWorkerNextWake("session-planning", null);
              recordWorkerProbeFallback("session-planning", error);
            }
          }
          // Deadline/cutoff catch-up precedes admission, so expired offers never solicit consent.
          if (runSweep) {
            try {
              await sweepSessionPlanning(db, undefined, { onlyDueOrDirty: true });
            } catch (error) {
              tickFailed = true;
              idleStep = 0;
              state.sessionPlanningNextIdleProbeAt = 0;
              recordWorkerNextWake("session-planning", null);
              markFailed(error);
              console.error(
                "[session-planning] Deadline sweep failed; inspect database and request state.",
                safeErrorMeta(error),
              );
            }
          }
          if (!isCurrentWorker()) return;
          if (runNotices) {
            try {
              await drainSessionNoticeQueue(deliverSessionNotices, db);
            } catch (error) {
              tickFailed = true;
              idleStep = 0;
              state.sessionPlanningNextIdleProbeAt = 0;
              recordWorkerNextWake("session-planning", null);
              markFailed(error);
              console.error(
                "[session-planning] Delivery sweep failed; inspect session delivery and database status.",
                safeErrorMeta(error),
              );
            }
          }
        });
        tickCompletedCleanly = !tickFailed;
      } finally {
        running = false;
        if (state.sessionPlanningActiveTick === tickRef.current) {
          state.sessionPlanningRunning = false;
          state.sessionPlanningActiveTick = undefined;
        }
        if (state.sessionPlanningWorkerToken === workerToken) {
          const wakeResolution = resolveSessionPlanningWakeAfterTick({
            tickWakeGeneration,
            currentWakeGeneration: state.sessionPlanningWakeGeneration ?? 0,
            wakePending: Boolean(state.sessionPlanningWakePending),
            shutdown: Boolean(state.sessionPlanningShutdown),
            hasWorker: true,
            tickFailed: !tickCompletedCleanly,
            computedNextIdleProbeAt: 0,
          });
          state.sessionPlanningWakePending = false;
          if (
            wakeResolution.scheduleFollowUp &&
            !state.sessionPlanningFollowUpTimer
          ) {
            state.sessionPlanningFollowUpTimer = setTimeout(() => {
              state.sessionPlanningFollowUpTimer = undefined;
              void run();
            }, 0);
            state.sessionPlanningFollowUpTimer.unref?.();
          }
        }
      }
    })();
    tickRef.current = tick;
    state.sessionPlanningActiveTick = tick;
    await tick;
  };
  state.sessionPlanningRunNow = () => void run();
  const initialDelayMs =
    typeof options?.initialDelayMs === "number" &&
    Number.isFinite(options.initialDelayMs) &&
    options.initialDelayMs > 0
      ? options.initialDelayMs
      : 0;
  if (initialDelayMs > 0) {
    const initialTimer = setTimeout(() => {
      if (state.sessionPlanningInitialTimer === initialTimer) {
        state.sessionPlanningInitialTimer = undefined;
      }
      void run();
    }, initialDelayMs);
    state.sessionPlanningInitialTimer = initialTimer;
    initialTimer.unref?.();
  } else {
    ensureRecurringInterval();
    void run();
  }
}

export function stopSessionPlanningWorker(): Promise<void> {
  state.sessionPlanningShutdown = true;
  state.sessionPlanningWorkerToken = undefined;
  state.sessionPlanningWakePending = false;
  state.sessionPlanningRunNow = undefined;
  if (state.sessionPlanningInitialTimer) {
    clearTimeout(state.sessionPlanningInitialTimer);
    state.sessionPlanningInitialTimer = undefined;
  }
  if (state.sessionPlanningFollowUpTimer) {
    clearTimeout(state.sessionPlanningFollowUpTimer);
    state.sessionPlanningFollowUpTimer = undefined;
  }
  recordWorkerStop("session-planning");
  if (state.sessionPlanningWorker) {
    clearInterval(state.sessionPlanningWorker);
    state.sessionPlanningWorker = undefined;
  }
  return state.sessionPlanningActiveTick ?? Promise.resolve();
}
