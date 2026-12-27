import { randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { Prisma } from "../../../generated/prisma";
import { planningWeeks, addPlanningDays, plannedWindow } from "~/lib/session-planning";
import { readContinuationPairingIds } from "./publication-continuations";
import { readSessionRefreshSchedules, sessionExceedsRefresh } from "./refresh-boundary";
import { readPublicationValidationSnapshot } from "./publication-validation";
import { type PublicationNotice, capturePublicationNotice, queuePublicationNotices } from "./publication-notices";
import { pairingEntries } from "~/lib/pairing-groups";
import { createProgramDateTimeParser, storedCalendarDateKey } from "~/lib/program-time";
import { createSchoolCalendarSnapshot } from "~/lib/school-calendar";
import { isRegularTutoringPaused } from "~/lib/tutoring-policy";
import type { DomainDb, TransactionDb } from "~/server/transactions";
import { getProgramTimeZone } from "~/server/program/time-zone-reader";
import { lockPolicy } from "~/server/policy-acceptance";
import { DEFAULT_TIME_ZONE } from "~/i18n/config";
import { SCHEDULING_MAINTENANCE_VERSION, inSchedulingMaintenanceTransaction, readSchedulingMaintenance, acknowledgeSchedulingPublication, completeSchedulingInvalidation, retrySchedulingInvalidation, prepareSchedulingInvalidationBatch, finishSchedulingInvalidationBatch } from "./maintenance";
import { supersededPairingIds, pairingEvidenceIds } from "~/server/participant-execution";
import { lockPlanningPrerequisites, type Actor, fail, requireTutor, lockSessionPlanning, type PlanningComputation, readRecordedOccurrences, fingerprint, planInclude, INVALIDATED_SCHEDULE_FINGERPRINT, type ValidationPlan, lockPlanningEntry } from "./core";
import { pauseRanges, tutoringPauseNoticeRange } from "./pause-policy";
import { latestContinuationPublications, continuationPublication, regularPublicationRevision, isAutoPublicationWindowEligible } from "./schedule-calc";
import { reloadRequest } from "./loaders";
import { assignmentSourceMatches } from "./source-currency";
import { validateTarget } from "./validation";
import { invalidateSessionPlansForPairings } from "./invalidation";
import { settleRequest } from "./request-settlement";
import { reconcileTutoringPauses, reconcileSessionRefreshBoundaries, reconcileOrdinaryPlans } from "./reconciliation";
import { sqlDueRequestPredicate, sqlPendingSweepExists, sqlSchedulingMetadataClean } from "./sql-predicates";


/** Idempotent publication only inserts new dates; no weekly refresh rewrites an exception. */
export async function ensureSessionPlanningWindow(
  db: DomainDb,
  now = new Date(),
  options: { force?: boolean; prelockedUsers?: boolean; skipLocksWhenClean?: boolean } = {},
) {
  if (options.skipLocksWhenClean && !options.force && !options.prelockedUsers) {
    const [probe] = await db.$queryRaw<{
      valid: boolean;
      id: string | null;
      publicationVersion: number | null;
      windowStart: string | null;
      prepareEnd: string | null;
      timeZone: string | null;
      unavailable: number | null;
      normalized: number | null;
      programTimeZone: string | null;
      hasDirty: boolean;
    }[]>`
      SELECT
        public.scheduling_verify_maintenance_triggers() AS valid,
        s.id,
        s."publicationVersion",
        s."windowStart",
        s."prepareEnd",
        s."timeZone",
        s.unavailable,
        s.normalized,
        ps."timeZone" AS "programTimeZone",
        EXISTS (
          SELECT 1 FROM public."SchedulingDirtyEvent" e
          WHERE e."publicationPending"
        ) AS "hasDirty"
      FROM (SELECT 1) seed
      LEFT JOIN public."SchedulingMaintenanceState" s ON s.id = 'program'
      LEFT JOIN public."ProgramSettings" ps ON ps.id = 'program'`;
    if (probe?.valid && probe.id !== null && !probe.hasDirty) {
      const timeZone = probe.programTimeZone ?? DEFAULT_TIME_ZONE;
      const weeks = planningWeeks(now, timeZone);
      if (
        probe.publicationVersion === SCHEDULING_MAINTENANCE_VERSION &&
        probe.windowStart === weeks.start &&
        probe.prepareEnd === weeks.prepareEnd &&
        probe.timeZone === timeZone
      ) {
        return {
          ...weeks,
          timeZone,
          unavailable: probe.unavailable ?? 0,
          normalized: probe.normalized ?? 0,
        };
      }
    }
  }
  return inSchedulingMaintenanceTransaction(db, async (tx) => {
    if (!options.prelockedUsers) {
      await lockPlanningPrerequisites(tx);
    }
    return runSessionPlanningWindow(tx, now, options.force === true);
  });
}


/** Active tutors can explicitly reconcile dated sessions from current pairings
 * without exposing program-wide publisher counters. */
export async function refreshTutorSessionPlanning(
  db: DomainDb,
  actor: Actor,
  now = new Date(),
) {
  if (!actor.tutorId)
    fail("An active tutor account is required.", "FORBIDDEN");
  return inSchedulingMaintenanceTransaction(db, async (tx) => {
    await lockPlanningPrerequisites(tx, [actor.id]);
    await lockPolicy(tx, "tutor-policy");
    await requireTutor(tx, actor, actor.tutorId!);
    const publication = await runSessionPlanningWindow(tx, now, true);
    return {
      refreshedAt: now,
      windowStart: publication.start,
      windowEnd: publication.end,
      preparedThrough: publication.prepareEnd,
    };
  });
}


async function runSessionPlanningWindow(
  tx: TransactionDb,
  now: Date,
  force: boolean,
) {
  await lockSessionPlanning(tx);
  const timeZone = await getProgramTimeZone(tx);
  const weeks = planningWeeks(now, timeZone);
  const maintenance = await readSchedulingMaintenance(tx, {
    ...weeks,
    timeZone,
  });
  if (maintenance.current && !force)
    return {
      ...weeks,
      timeZone,
      unavailable: maintenance.unavailable,
      normalized: maintenance.normalized,
    };
  const affected = await tx.sessionPlanAssignment.findMany({
    where: {
      plan: {
        OR: [
          {
            cohorts: {
              some: {
                startsAt: { gt: now },
                status: { not: "RECORDED" },
                sessions: { none: {} },
                OR: [
                  { status: "SCHEDULED" },
                  { participants: { some: { OR: [{ calendarSuppressed: true }, { tutoringPauseSuppressed: true }] } } },
                ],
              },
            },
          },
          {
            requests: {
              some: { status: { in: ["PENDING", "SPLIT_REQUESTED"] } },
            },
          },
        ],
      },
    },
    select: { pairingId: true },
    distinct: ["pairingId"],
  });
  if (affected.length)
    await invalidateSessionPlansForPairings(
      tx,
      affected.map((row) => row.pairingId),
      now,
      { prelockedUsers: true },
    );
  // Only publish for tutors who satisfy `sourceIsCurrent`'s live-account
  // authority check; otherwise a newly inserted plan is immediately invalidated
  // on the next pass and re-minted as :r1/:r2/... in an unbounded dirty loop.
  const rows = await tx.pairing.findMany({
    where: {
      id: { notIn: await supersededPairingIds(tx) },
      term: { active: true },
      tutor: {
        status: "ACTIVE",
        user: {
          is: {
            role: { not: "VIEWER" },
            suspendedAt: null,
            tutorAccessRevoked: false,
            mergedIntoId: null,
            recoveryVoidedAt: null,
            OR: [
              { schoolDeparture: { is: null } },
              { schoolDeparture: { is: { reason: null } } },
            ],
          },
        },
      },
    },
    include: {
      group: { select: { primaryPairingId: true } },
      term: true,
      tutees: {
        where: { tutee: { status: { not: "INACTIVE" } } },
        select: { tuteeId: true },
      },
    },
    orderBy: { id: "asc" },
  });
  let unavailable = 0;
  let warmUnavailable = 0;
  let normalized = 0;
  const overrides = await tx.schoolCalendarDay.findMany();
  // Reuse immutable calculations within publication. Keep live conflict and
  // authority reads outside these caches, including the validation calendar.
  const computation: PlanningComputation = {
    calendar: createSchoolCalendarSnapshot(overrides),
    parseDateTime: createProgramDateTimeParser(),
    tutoringPauses: await pauseRanges(tx),
    refreshSchedules: await readSessionRefreshSchedules(tx),
  };
  await reconcileTutoringPauses(tx, computation.tutoringPauses ?? [], now);
  await reconcileSessionRefreshBoundaries(tx, computation.refreshSchedules!, now);
  const publicationNotices: PublicationNotice[] = [];
  const evidencePairingIds = await pairingEvidenceIds(tx, rows.map((row) => row.id));
  const publicationRoster = await readRecordedOccurrences(
    tx, evidencePairingIds, weeks.start, weeks.prepareEnd,
  );
  const continuationPairingIds = await readContinuationPairingIds(tx, evidencePairingIds);
  const successorRows = await tx.pairingExecutionSuccessor.findMany({ where: { sourcePairingId: { in: evidencePairingIds } } });
  for (;;) {
    const before = continuationPairingIds.size;
    for (const successor of successorRows) if (continuationPairingIds.has(successor.sourcePairingId)) continuationPairingIds.add(successor.targetPairingId);
    if (before === continuationPairingIds.size) break;
  }
  for (const entry of pairingEntries(rows)) {
    const primary = entry.primary;
    const prefix = `regular:${primary.termId}:${entry.id}:`;
    const awaitingSchedule =
      entry.groupStatus === "awaiting" ||
      (!entry.groupId && !primary.scheduleConfirmed);
    if (awaitingSchedule) {
      // Unconfirmed schedules suppress ordinary future lessons while preserving
      // explicitly agreed exceptions, without treating awaiting work as broken.
      await reconcileOrdinaryPlans(tx, prefix, null, timeZone, computation, now);
      continue;
    }
    if (entry.groupStatus === "needsRepair") {
      await reconcileOrdinaryPlans(tx, prefix, null, timeZone, computation, now);
      unavailable++;
      warmUnavailable++;
      continue;
    }
    const currentPairingIds = entry.pairings.map((row) => row.id);
    const predecessors = (await pairingEvidenceIds(tx, currentPairingIds)).filter((id) => !currentPairingIds.includes(id));
    const inheritedDates = new Set(predecessors.length ? (await tx.sessionPlan.findMany({ where: { assignments: { some: { pairingId: { in: predecessors } } }, originalDate: { gte: weeks.start, lte: weeks.prepareEnd } }, select: { originalDate: true } })).map((row) => row.originalDate) : []);
    if (!primary.tutees.length || primary.startMin > 1395) {
      unavailable++;
      warmUnavailable++;
      continue;
    }
    if (primary.endMin - primary.startMin !== 45) normalized++;
    const scheduleHash = await reconcileOrdinaryPlans(
      tx,
      prefix,
      primary,
      timeZone,
      computation,
      now,
    );
    const rosterHash = fingerprint(
      entry.pairings.map((row) => [
        row.id,
        row.subject,
        row.tutees.map((item) => item.tuteeId).sort(),
      ]),
    );
    const candidates: { date: string; generationKey: string }[] = [];
    let termStart: string | undefined;
    let termEnd: string | undefined;
    const continuing = entry.pairings.every((pairing) =>
      continuationPairingIds.has(pairing.id),
    );
    const publications = continuing
      ? latestContinuationPublications(
          await tx.sessionPlan.findMany({
            where: { generationKey: { startsWith: prefix }, kind: "REGULAR" },
            include: planInclude,
          }),
        )
      : null;
    const regularPlans = continuing
      ? []
      : await tx.sessionPlan.findMany({
          where: {
            generationKey: { startsWith: prefix },
            originalDate: { gte: weeks.start, lte: weeks.prepareEnd },
            kind: "REGULAR",
          },
          select: { generationKey: true, sourceScheduleFingerprint: true },
        });
    for (
      let date = weeks.start;
      date <= weeks.prepareEnd;
      date = addPlanningDays(date, 1)
    ) {
      // Do not publish new regular sessions before the recurring slot's effective Monday.
      if (primary.scheduleEffectiveFrom && date < primary.scheduleEffectiveFrom)
        continue;
      // The original publication/event identity survives execution transfer,
      // including cancelled or moved commitments. Only later dates publish anew.
      if (inheritedDates.has(date)) continue;
      const day = computation.calendar.resolve(date);
      const pausedClosedSource = !day.isSchoolDay &&
        isRegularTutoringPaused(date, computation.tutoringPauses ?? []) &&
        (new Date(`${date}T00:00:00Z`).getUTCDay() || 7) === primary.dayOfWeek;
      if (
        !pausedClosedSource && (!day.isSchoolDay ||
        day.effectiveTimetableWeekday !== primary.dayOfWeek)
      )
        continue;
      if (
        (primary.term.startDate &&
          date <
            (termStart ??= storedCalendarDateKey(primary.term.startDate))) ||
        (primary.term.endDate &&
          date > (termEnd ??= storedCalendarDateKey(primary.term.endDate)))
      )
        continue;
      if (continuing) {
        // Only explicit consent deltas retain the current publication. Manual
        // roster or grouping edits replace cancelled future plans with a new revision.
        const continuationKey = `${prefix}${date}:continuation`;
        const previous = publications?.get(continuationKey);
        if (
          previous &&
          previous.sourceScheduleFingerprint !== INVALIDATED_SCHEDULE_FINGERPRINT &&
          (await assignmentSourceMatches(tx, previous))
        )
          continue;
        const generationKey = `${continuationKey}:${previous ? continuationPublication(previous)!.revision + 1 : 0}`;
        candidates.push({ date, generationKey });
      } else {
        const baseKey = `${prefix}${date}:${rosterHash}`;
        let latestRevision = -1;
        let latestInvalidated = false;
        for (const existingPlan of regularPlans) {
          const revision = regularPublicationRevision(
            existingPlan.generationKey,
            baseKey,
          );
          if (revision !== null && revision > latestRevision) {
            latestRevision = revision;
            latestInvalidated =
              existingPlan.sourceScheduleFingerprint ===
              INVALIDATED_SCHEDULE_FINGERPRINT;
          }
        }
        // Active, moved, paused and participant-cancelled plans suppress
        // regeneration; only source-invalidated shapes mint a fresh revision.
        if (latestRevision >= 0 && !latestInvalidated) continue;
        const generationKey =
          latestRevision >= 0 ? `${baseKey}:r${latestRevision + 1}` : baseKey;
        candidates.push({ date, generationKey });
      }
    }
    // At most 21 keys per entry. Cancelled/moved plans also suppress regeneration.
    const existing = new Set(
      candidates.length
        ? (
            await tx.sessionPlan.findMany({
              where: {
                generationKey: {
                  in: candidates.map((row) => row.generationKey),
                },
              },
              select: { generationKey: true },
            })
          ).map((row) => row.generationKey)
        : [],
    );
    for (const { date, generationKey } of candidates) {
      if (existing.has(generationKey)) continue;
      let window: ReturnType<typeof plannedWindow>;
      try {
        window = plannedWindow(
          {
            date,
            startMin: primary.startMin,
            roomId: primary.roomId,
            online: false,
          },
          timeZone,
          computation.parseDateTime,
        );
      } catch {
        unavailable++;
        warmUnavailable++;
        continue;
      }
      // Launch/catch-up never fabricates already-started or past appointments,
      // avoiding permanent CANCELLED tombstones when validateTarget requires startsAt > now.
      if (!isAutoPublicationWindowEligible(window, now)) continue;
      // A reviewed future refresh bounds automatic commitments without turning
      // an expected period boundary into a publication failure/tombstone.
      if (sessionExceedsRefresh(window, computation.refreshSchedules?.get(primary.termId))) continue;
      const planId = randomUUID(),
        cohortId = randomUUID();
      const roster = publicationRoster(entry.pairings, date, window.startsAt);
      if (!roster.length) continue;
      // Both inserts keep database defaults and recovery triggers. No returned
      // plan row is needed: validation uses these immutable publication facts.
      await tx.sessionPlan.createMany({
        data: {
          id: planId,
          generationKey,
          tutorId: primary.tutorId,
          termId: primary.termId,
          originalDate: date,
          timeZone,
          sourceScheduleFingerprint: scheduleHash,
          sourceFingerprint: rosterHash,
        },
      });
      await tx.sessionPlanAssignment.createMany({
        data: entry.pairings.map((row, index) => ({
          planId,
          pairingId: row.id,
          subject: row.subject,
          tuteeIds: row.tutees.map((item) => item.tuteeId),
          primary: index === 0,
        })),
      });
      existing.add(generationKey);
      const tutoringPaused = isRegularTutoringPaused(date, computation.tutoringPauses ?? []);
      const schoolSuppressed = !computation.calendar.resolve(date).isSchoolDay;
      let available = !tutoringPaused;
      // Validation needs only immutable publication facts; don't hydrate the
      // complete plan/roster/account graph twice for each newly inserted date.
      const plan: ValidationPlan = {
        id: planId,
        tutorId: primary.tutorId,
        termId: primary.termId,
        originalDate: date,
        timeZone,
        term: primary.term,
        assignments: entry.pairings.map((row) => ({ pairingId: row.id })),
      };
      const candidate = {
        id: cohortId,
        planId,
        ...window,
        rescheduled: false,
        sourceInvalidated: false,
        refreshSuppressed: false,
        status: "SCHEDULED",
        version: 1,
        createdAt: now,
        updatedAt: now,
      };
      if (!tutoringPaused) {
        try {
          // Read a fresh coherent context after this plan's assignment and all
          // preceding reservations. Never preinsert later candidate assignments:
          // their existence would hide unmaterialized recurring commitments.
          const publication = await readPublicationValidationSnapshot(tx, {
            tutorId: plan.tutorId,
            termId: plan.termId,
            originalDate: plan.originalDate,
            participantIds: roster,
            // A narrowing hint only: the statement rereads the calendar and
            // falls back to an unfiltered snapshot if the hint is no longer true.
            weekdayHint:
              computation.calendar.resolve(date).effectiveTimetableWeekday ?? 0,
            now,
            ...window,
          });
          await validateTarget(
            tx,
            plan,
            window,
            roster,
            candidate,
            "ALL",
            undefined,
            now,
            computation,
            false,
            publication,
          );
        } catch (error) {
          if (!(error instanceof TRPCError)) throw error;
          available = false;
          unavailable++;
        }
      }
      const published = await tx.sessionPlanCohort.create({
        data: {
          id: cohortId,
          planId,
          ...window,
          status: available ? "SCHEDULED" : "CANCELLED",
          sourceInvalidated: !available && (!tutoringPaused || schoolSuppressed),
        },
      });
      await tx.sessionPlanParticipant.createMany({
        data: roster.map((tuteeId) => ({
          planId,
          tuteeId,
          cohortId,
          status: available ? "SCHEDULED" : "CANCELLED",
          calendarSuppressed: (!available && !tutoringPaused) || schoolSuppressed,
          tutoringPauseSuppressed: tutoringPaused,
        })),
      });
      publicationNotices.push(
        capturePublicationNotice({
          tutorId: primary.tutorId,
          timeZone,
          subjects: entry.pairings.map((row) => row.subject),
          assignments: entry.pairings.map((row) => ({
            pairingId: row.id,
            subject: row.subject,
            tuteeIds: row.tutees.map((item) => item.tuteeId),
          })),
          tuteeIds: roster,
          cohort: published,
          event: available ? "schedule_updated" : "cancelled",
          ...(tutoringPaused && !schoolSuppressed ? {
            tutoringPause: tutoringPauseNoticeRange(date, computation.tutoringPauses ?? []),
          } : {}),
        }),
      );
    }
  }
  // Only non-actionable new-publication notices are deferred. Resolve current
  // contact destinations once at finalization; delivery rechecks admission.
  // Any failure still rolls back the complete publication transaction.
  await queuePublicationNotices(tx, publicationNotices);
  // Preserve the old next-call counters: a newly published cancellation is
  // counted on this call only; invalid unmaterialized groups/clocks recur.
  // Only pre-pass IDs are acknowledged. Our own dated writes remain dirty for
  // one further pass; concurrently committed or late-ID events cannot be lost.
  await acknowledgeSchedulingPublication(tx, {
    eventIds: maintenance.eventIds,
    stateRevision: maintenance.stateRevision,
    ...weeks,
    timeZone,
    unavailable: warmUnavailable,
    normalized,
  });
  return { ...weeks, timeZone, unavailable, normalized };
}


export type SessionPlanningSweepResult = {
  settled?: number;
  failed: number;
  lastError?: unknown;
};

export type SessionPlanningSweepOptions = {
  onlyDueOrDirty?: boolean;
  shouldStop?: () => boolean;
  result?: SessionPlanningSweepResult;
};

export async function sweepSessionPlanning(
  db: DomainDb,
  now = new Date(),
  options: SessionPlanningSweepOptions = {},
) {
  return runSessionPlanningSweep(db, now, options);
}


async function settleSweepCandidates(
  db: DomainDb,
  candidates: readonly { id: string }[],
  now: Date,
  maintainRequestMetadata: boolean,
  options: Pick<SessionPlanningSweepOptions, "shouldStop" | "result"> = {},
) {
  let settled = 0;
  for (const candidate of candidates) {
    if (options.shouldStop?.()) break;
    try {
      await inSchedulingMaintenanceTransaction(db, async (tx) => {
        await lockPlanningEntry(tx);
        const request = await reloadRequest(tx, candidate.id);
        await settleRequest(tx, request, now);
        await tx.sessionPlanningRequest.updateMany({
          where: {
            id: candidate.id,
            status: { in: ["PENDING", "SPLIT_REQUESTED"] },
          },
          data: {
            updatedAt: new Date(
              Math.max(now.getTime(), request.updatedAt.getTime() + 1),
            ),
          },
        });
        // Dirty metadata tracks completed checks; it never chooses visitors or
        // skips current-source settlement, fairness touches or recovery evidence.
        if (maintainRequestMetadata)
          await completeSchedulingInvalidation(tx, candidate.id);
      });
      settled++;
    } catch (error) {
      if (options.result) {
        options.result.failed += 1;
        options.result.lastError = error;
      }
      console.error(
        "[session-planning] One request could not settle; remaining deadlines continue.",
      );
      if (options.shouldStop?.()) break;
      await inSchedulingMaintenanceTransaction(db, async (tx) => {
        await lockPlanningEntry(tx);
        const current = await tx.sessionPlanningRequest.findUnique({
          where: { id: candidate.id },
          select: { updatedAt: true, status: true },
        });
        if (current) {
          await tx.sessionPlanningRequest.updateMany({
            where: {
              id: candidate.id,
              status: { in: ["PENDING", "SPLIT_REQUESTED"] },
            },
            data: {
              updatedAt: new Date(
                Math.max(now.getTime(), current.updatedAt.getTime() + 1),
              ),
            },
          });
          if (["PENDING", "SPLIT_REQUESTED"].includes(current.status))
            await retrySchedulingInvalidation(tx, candidate.id);
          else await completeSchedulingInvalidation(tx, candidate.id);
        } else await completeSchedulingInvalidation(tx, candidate.id);
      });
    }
  }
  if (options.result?.settled !== undefined) {
    options.result.settled += settled;
  }
}


async function runSessionPlanningSweep(
  db: DomainDb,
  now: Date,
  options: SessionPlanningSweepOptions = {},
) {
  if (options.shouldStop?.()) return 0;
  if (options.onlyDueOrDirty) {
    const [probe] = await db.$queryRaw<{
      metadataClean: boolean;
      hasDueRequest: boolean;
    }[]>(Prisma.sql`
      SELECT
        (${sqlSchedulingMetadataClean()}) AS "metadataClean",
        ${sqlPendingSweepExists(now)} AS "hasDueRequest"`);
    if (probe?.metadataClean) {
      if (!probe.hasDueRequest || options.shouldStop?.()) return 0;
      const dueCandidates = await db.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT r.id FROM "SessionPlanningRequest" r
        LEFT JOIN "SessionPlanningOffer" o ON o.id=r."currentOfferId"
        LEFT JOIN "SessionPlanCohort" c ON c.id=r."cohortId"
        LEFT JOIN "SessionPlan" p ON p.id=c."planId"
        WHERE r.status IN ('PENDING','SPLIT_REQUESTED')
          AND (${sqlDueRequestPredicate(now)})
        ORDER BY r."updatedAt",r.id LIMIT 200`);
      await settleSweepCandidates(db, dueCandidates, now, false, options);
      return dueCandidates.length;
    }
  }
  if (options.shouldStop?.()) return 0;
  const maintainRequestMetadata = await inSchedulingMaintenanceTransaction(db, async (tx) => {
    await lockPlanningEntry(tx);
    return prepareSchedulingInvalidationBatch(tx);
  });
  if (options.shouldStop?.()) return 0;
  // Due work wins over undelivered future offers. Each request has its own atomic
  // decision so one broken lifecycle row cannot roll back the whole deadline sweep.
  const candidates = await db.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT r.id FROM "SessionPlanningRequest" r
    LEFT JOIN "SessionPlanningOffer" o ON o.id=r."currentOfferId"
    LEFT JOIN "SessionPlanCohort" c ON c.id=r."cohortId"
    LEFT JOIN "SessionPlan" p ON p.id=c."planId"
    WHERE r.status IN ('PENDING','SPLIT_REQUESTED')
    ORDER BY CASE WHEN (${sqlDueRequestPredicate(now)}) THEN 0 ELSE 1 END,
      r."updatedAt",r.id LIMIT 200`);
  await settleSweepCandidates(db, candidates, now, maintainRequestMetadata, options);
  if (candidates.length && maintainRequestMetadata && !options.shouldStop?.())
    await inSchedulingMaintenanceTransaction(db, async (tx) => {
      await lockPlanningEntry(tx);
      await finishSchedulingInvalidationBatch(tx);
    });
  return candidates.length;
}
