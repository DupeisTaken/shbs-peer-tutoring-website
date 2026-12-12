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
import { readSessionRefreshSchedules, sessionExceedsRefresh, sessionRefreshSuppressed } from "./session-planning/refresh-boundary";

const failure = "Essential session email failed. Check PROGRAM delivery and retry this notice.";
const missingOwner = "The recipient no longer owns a verified delivery address. Staff action is required.";
const unavailable = "PROGRAM email delivery is unavailable. Automatic agreement remains blocked.";
const maxAttempts = 5;

export type SessionNoticeRecipientRole = "tutor" | "tutee";
export type SessionNoticeDestination =
  | "/schedule#sessions"
  | "/student?view=schedule#sessions";

const DEDUPE_ROLE_SUFFIX = /(?:^|:)(tutor|tutee):[^:]+$/;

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
    const match = DEDUPE_ROLE_SUFFIX.exec(input.dedupeKey);
    if (match?.[1] === "tutor" || match?.[1] === "tutee") return match[1];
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
  let refreshCurrent = false;
  if (response) {
    const [schedules, source] = await Promise.all([
      readSessionRefreshSchedules(tx),
      tx.sessionPlanCohort.findUnique({ where: { id: response.offer.request.cohortId }, select: { startsAt: true, endsAt: true, refreshSuppressed: true } }),
    ]);
    const refresh = schedules.get(response.offer.request.plan.termId);
    refreshCurrent = !!source && !source.refreshSuppressed &&
      !sessionRefreshSuppressed(source, refresh, new Date()) && !sessionExceedsRefresh(response.offer, refresh);
  }
  return {
    current: refreshCurrent && !!response && response.state === "PENDING" && response.actorUserId === row.recipientUserId &&
      response.offerId === row.offerId && response.offer.requestId === row.requestId &&
      response.offer.request.status === "PENDING" && response.offer.request.currentOfferId === response.offerId &&
      response.offer.cutoffAt.getTime() > Date.now(),
    response,
  };
}

/** Dispatch authority is current explicit ownership, never an email/name match.
 * Optional information switches are deliberately absent: these are essential PROGRAM notices. */
async function recipientState(tx: TransactionDb, row: SessionNotice, actorKey?: string) {
  const user = await tx.user.findUnique({
    where: { id: row.recipientUserId },
    include: { emails: true, schoolDeparture: true, tutor: { select: { status: true } } },
  });
  const owned = !!user && !user.mergedIntoId && !user.recoveryVoidedAt && user.emails.some(address =>
    address.email === row.recipientEmail && !!address.verifiedAt);
  if (!user || !owned) return null;
  if (actorKey) {
    if (!portalAccess(user).canParticipate) return null;
    if (actorKey.startsWith("tutor:")) {
      if (user.tutorId !== await executionParticipantId(tx, "TUTOR", actorKey.slice(6)) || user.tutor?.status !== "ACTIVE" || user.tutorAccessRevoked) return null;
    } else if (actorKey.startsWith("tutee:")) {
      const tuteeId = await executionParticipantId(tx, "TUTEE", actorKey.slice(6));
      if (!user.tuteeMember || !(await ownedStudentIds(tx, user.id)).includes(tuteeId)) return null;
      const tutee = await tx.tutee.findUnique({ where: { id: tuteeId }, select: { status: true } });
      if (tutee?.status !== "ACTIVE") return null;
      if (user.tutorId && !(await findAccountPolicy(tx, user.id, "tutee-policy"))) return null;
    } else return null;
  }
  return user;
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
    const user = await recipientState(tx, row, actionable ? state.response?.actorKey : undefined);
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
    // Admission changes only the stricter-guidance flag. Keep stored schedule
    // context extensions intact; rendering continues to use its own allowlist.
    const admittedContext = row.context && typeof row.context === "object" && !Array.isArray(row.context)
      ? { ...row.context } : {};
    if (context.requiresExplicitAcceptance === true) admittedContext.requiresExplicitAcceptance = true;
    else delete admittedContext.requiresExplicitAcceptance;
    const admitted = await tx.sessionNotice.update({
      where: { id }, data: { status: "SENDING", attemptId: randomUUID(), attemptStartedAt: new Date(), attempts: { increment: 1 }, lastError: null, context: admittedContext },
    });
    return {
      row: admitted,
      locale: normalizeEmailLocale(user.emailLocale),
      obsolete: context.isActionable === true && !state.current,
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
      if (state.current && row.responseId && sessionNoticeContext(row.context).isActionable &&
          await recipientState(tx, row, state.response?.actorKey)) {
        await markSessionResponseDelivered(tx, row.responseId, acceptedAt,
          sessionNoticeContext(row.context).requiresExplicitAcceptance === true);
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
export async function deliverSessionNotices(limit = 10, database: DomainDb = db) {
  if (deferUntilCommit(() => deliverSessionNotices(limit, afterCommitDatabase(database)))) return;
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
      if (state.sessionPlanningShutdown) break;
      try {
        const admitted = await admitSessionNotice(database, row.id, row.leaseUntil, row.attemptId);
        if (!admitted?.row.attemptId) {
          processed.add(row.id);
          continue;
        }
        processed.add(row.id);
        let acceptedAt: Date | null = null;
        try {
          const copy = sessionPlanningNoticeCopy(admitted.row.event, admitted.row.context, admitted.obsolete, admitted.locale);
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
    const state = context.isActionable === true ? await actionableState(tx, row) : null;
    if (context.isActionable === true && !state?.current) {
      return { queued: false, status: row.status };
    }
    const owner = await tx.user.findUnique({
      where: { id: row.recipientUserId },
      include: { emails: true, schoolDeparture: true },
    });
    const destination =
      !owner ||
      owner.role === "VIEWER" ||
      owner.mergedIntoId ||
      owner.recoveryVoidedAt ||
      owner.schoolDeparture?.reason
        ? null
        : owner.emails.find(address => address.email === owner.email && !!address.verifiedAt);
    if (!destination) {
      await tx.sessionNotice.update({ where: { id }, data: { status: "BLOCKED", leaseUntil: null, lastError: missingOwner } });
      return { queued: false, status: "BLOCKED" };
    }
    if (context.isActionable === true && !(await recipientState(tx, { ...row, recipientEmail: destination.email }, state?.response?.actorKey))) {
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
  sessionPlanningShutdown?: boolean;
  sessionPlanningActiveTick?: Promise<void>;
  sessionPlanningNextIdleProbeAt?: number;
  sessionPlanningNextPrepAt?: number;
  sessionPlanningRunNow?: () => void;
};

const SESSION_PLANNING_IDLE_STEPS_MS = [30_000, 60_000, 120_000] as const;
const SESSION_PLANNING_NOTIFY_SAFETY_CAP_MS = 60 * 60_000;

/** Clear adaptive idle backoff on this instance after a local or PG-notified scheduling write. */
export function wakeSessionPlanningWorker(options?: { immediate?: boolean }) {
  state.sessionPlanningNextIdleProbeAt = 0;
  state.sessionPlanningNextPrepAt = 0;
  recordWorkerNextWake("session-planning", Date.now());
  if (options?.immediate && state.sessionPlanningWorker && !state.sessionPlanningShutdown) {
    state.sessionPlanningRunNow?.();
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
          WHERE r.status IN ('PENDING', 'SPLIT_REQUESTED')
            AND (
              (r.status = 'PENDING' AND (
                o."cutoffAt" <= ${now}
                OR EXISTS (
                  SELECT 1 FROM "SessionPlanningResponse" s
                  WHERE s."offerId" = o.id
                    AND s.state = 'PENDING'
                    AND s."deliveredAt" IS NOT NULL
                    AND s.deadline <= ${now}
                )
              ))
              OR (r.status = 'SPLIT_REQUESTED' AND c."startsAt" <= ${now})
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
          SELECT MIN(o."cutoffAt")
          FROM "SessionPlanningRequest" r
          JOIN "SessionPlanningOffer" o ON o.id = r."currentOfferId"
          WHERE r.status = 'PENDING' AND o."cutoffAt" > ${now}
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

export function startSessionPlanningWorker() {
  if (state.sessionPlanningWorker) return;
  state.sessionPlanningShutdown = false;
  state.sessionPlanningNextIdleProbeAt = 0;
  state.sessionPlanningNextPrepAt = 0;
  recordWorkerStart("session-planning", 30_000);
  let running = false;
  let idleStep = 0;
  const run = async () => {
    if (running || state.sessionPlanningShutdown) return;
    running = true;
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
              state.sessionPlanningNextPrepAt =
                Date.now() +
                (notifyActive ? SESSION_PLANNING_NOTIFY_SAFETY_CAP_MS : 15 * 60_000);
            } catch (error) {
              state.sessionPlanningNextPrepAt = Date.now() + 60_000;
              markFailed(error);
              console.error(
                "[session-planning] Publication catch-up failed; inspect database and source plans.",
                safeErrorMeta(error),
              );
            }
          }
          if (state.sessionPlanningShutdown) return;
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
                  if (!notifyActive) {
                    idleStep = Math.min(
                      idleStep + 1,
                      SESSION_PLANNING_IDLE_STEPS_MS.length - 1,
                    );
                  }
                  const untilDeadline = probe.nextWakeAt
                    ? Math.max(30_000, probe.nextWakeAt.getTime() - nowMs)
                    : maxSleep;
                  const untilPrep = Math.max(
                    30_000,
                    (state.sessionPlanningNextPrepAt ?? nowMs + maxSleep) - nowMs,
                  );
                  state.sessionPlanningNextIdleProbeAt =
                    nowMs + Math.min(maxSleep, untilDeadline, untilPrep);
                  recordWorkerNextWake(
                    "session-planning",
                    state.sessionPlanningNextIdleProbeAt,
                  );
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
          if (state.sessionPlanningShutdown) return;
          if (runNotices) {
            try {
              await deliverSessionNotices();
            } catch (error) {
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
      } finally {
        running = false;
        state.sessionPlanningActiveTick = undefined;
      }
    })();
    state.sessionPlanningActiveTick = tick;
    await tick;
  };
  state.sessionPlanningRunNow = () => void run();
  state.sessionPlanningWorker = setInterval(() => void run(), 30_000);
  state.sessionPlanningWorker.unref();
  void run();
}

export function stopSessionPlanningWorker(): Promise<void> {
  state.sessionPlanningShutdown = true;
  state.sessionPlanningRunNow = undefined;
  recordWorkerStop("session-planning");
  if (state.sessionPlanningWorker) {
    clearInterval(state.sessionPlanningWorker);
    state.sessionPlanningWorker = undefined;
  }
  return state.sessionPlanningActiveTick ?? Promise.resolve();
}
