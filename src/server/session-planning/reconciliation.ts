import type { Prisma } from "../../../generated/prisma";
import { plannedWindow } from "~/lib/session-planning";
import { type SessionRefreshSchedule, sessionRefreshSuppressed } from "./refresh-boundary";
import { createProgramDateTimeParser, storedCalendarDateKey } from "~/lib/program-time";
import { createSchoolCalendarSnapshot } from "~/lib/school-calendar";
import { type TutoringPauseRange, isRegularTutoringPaused, tutoringPauseSemanticRanges } from "~/lib/tutoring-policy";
import { type TransactionDb, type DomainDb, inTransaction } from "~/server/transactions";
import { executionPairingId } from "~/server/participant-execution";
import { planInclude, audit, requestInclude, type PlanningComputation, type Plan, lockSessionPlanning, fingerprint, INVALIDATED_SCHEDULE_FINGERPRINT, fail, type Cohort } from "./core";
import { tutoringPauseNoticeRange } from "./pause-policy";
import { cohortTimetableWeekdayMatchesPlan } from "./schedule-calc";
import { retainedPauseParticipants } from "./loaders";
import { notifyPlanChange } from "./notices";
import { sourceIsCurrent, reconcileCohortExcuses } from "./source-currency";
import { validateTarget } from "./validation";
import { invalidateSessionPlansForPairings } from "./invalidation";
import { settleRequest } from "./request-settlement";


/** Refresh suppression is independent of cancellation, calendar policy and
 * negotiated consent. Keep those sources intact and restore only a safe future
 * booking, using the same event identities and increasing calendar revisions. */
export async function reconcileSessionRefreshBoundaries(
  tx: TransactionDb,
  schedules: ReadonlyMap<string, SessionRefreshSchedule>,
  now: Date,
) {
  const rows = await tx.sessionPlanCohort.findMany({
    where: {
      status: { not: "RECORDED" },
      sessions: { none: {} },
      OR: [
        ...[...schedules.values()].filter((row) => row.state === "SCHEDULED").map((row) => ({
          plan: { termId: row.sourceTermId },
          endsAt: { gt: row.executeAt },
          OR: [{ startsAt: { gt: now } }, { startsAt: { gt: row.updatedAt } }],
        })),
        { refreshSuppressed: true, startsAt: { gt: now } },
      ],
    },
    include: { plan: { include: planInclude } },
    orderBy: [{ startsAt: "asc" }, { id: "asc" }],
  });
  const notifiedRemovalReviewTuteeIds = new Set<string>();
  for (const cohort of rows) {
    const suppressed = sessionRefreshSuppressed(cohort, schedules.get(cohort.plan.termId), now);
    if (suppressed === cohort.refreshSuppressed) continue;
    if (!suppressed && cohort.status === "SCHEDULED") {
      const roster = cohort.plan.participants.filter((person) => person.cohortId === cohort.id && person.status === "SCHEDULED");
      if (roster.length) {
        try {
          if (!(await sourceIsCurrent(tx, cohort.plan))) continue;
          await validateTarget(tx, cohort.plan, cohort, roster.map((person) => person.tuteeId), cohort, "ALL", undefined, now);
        } catch {
          // A room/participant conflict after cancellation must not resurrect an
          // overlapping commitment. A later source change retries restoration.
          continue;
        }
      }
    }
    const changed = await tx.sessionPlanCohort.update({
      where: { id: cohort.id },
      data: { refreshSuppressed: suppressed, version: { increment: 1 } },
    });
    await tx.sessionPlanParticipant.updateMany({
      where: { cohortId: cohort.id },
      data: { version: { increment: 1 } },
    });
    if (suppressed) {
      await reconcileCohortExcuses(tx, {
        cohortId: cohort.id,
        reason: "Session suppressed by scheduled term refresh.",
        now,
        notifiedRemovalReviewTuteeIds,
      });
    }
    if (cohort.status === "SCHEDULED")
      await notifyPlanChange(tx, cohort.plan, changed, suppressed ? "cancelled" : "schedule_updated");
  }
}


/** Policy changes reconcile every future publication, including moved/extra
 * cohorts outside the visible two-week window. Separate tombstones preserve
 * user cancellations and school-calendar suppression across overlapping resets. */
export async function reconcileTutoringPauses(tx: TransactionDb, ranges: readonly TutoringPauseRange[], now: Date) {
  const rows = await tx.sessionPlanCohort.findMany({
    where: { startsAt: { gt: now }, status: { in: ["SCHEDULED", "CANCELLED"] }, sessions: { none: {} },
      OR: [...ranges.map((range) => ({ date: { gte: range.date, lte: range.endDate } })),
        { participants: { some: { tutoringPauseSuppressed: true } } }],
    },
    include: { plan: { include: planInclude } },
    orderBy: [{ startsAt: "asc" }, { id: "asc" }],
  });
  if (!rows.length && !ranges.length) return;
  const calendar = createSchoolCalendarSnapshot(await tx.schoolCalendarDay.findMany());
  const notifiedRemovalReviewTuteeIds = new Set<string>();
  for (const cohort of rows) {
    const plan = cohort.plan;
    const people = plan.participants.filter((person) => person.cohortId === cohort.id &&
      (person.status === "SCHEDULED" || person.tutoringPauseSuppressed || person.calendarSuppressed));
    if (!people.length || !(await sourceIsCurrent(tx, plan))) continue;
    const paused = isRegularTutoringPaused(cohort.date, ranges);
    const retained = paused ? await retainedPauseParticipants(tx, plan, cohort) : new Set<string>();
    const suppress = people.filter((person) => paused && !retained.has(person.tuteeId) && !person.tutoringPauseSuppressed);
    const restore = people.filter((person) => person.tutoringPauseSuppressed && (!paused || retained.has(person.tuteeId)));
    if (!suppress.length && !restore.length) continue;
    const changedIds: string[] = [];
    const restoredIds: string[] = [];
    if (suppress.length) {
      await tx.sessionPlanParticipant.updateMany({
        where: { id: { in: suppress.map((person) => person.id) } },
        data: { status: "CANCELLED", tutoringPauseSuppressed: true, version: { increment: 1 } },
      });
      changedIds.push(...suppress.map((person) => person.tuteeId));
    }
    for (const person of restore) {
      if (!paused && plan.kind === "REGULAR" && !person.scheduleOverride &&
          cohort.date === plan.originalDate && !cohort.rescheduled) {
        // The weekly clock may have changed during the pause. Hand ordinary
        // restoration to its owner, which safely splits/coalesces current clocks
        // around retained exceptions and retries conflicts on later dirty events.
        await tx.sessionPlanParticipant.update({ where: { id: person.id }, data: {
          tutoringPauseSuppressed: false, calendarSuppressed: true, status: "CANCELLED", version: { increment: 1 },
        } });
        continue;
      }
      const day = calendar.resolve(cohort.date);
      const primary = plan.assignments.find((assignment) => assignment.primary) ?? plan.assignments[0];
      const pairing = primary ? await tx.pairing.findUnique({ where: { id: await executionPairingId(tx, primary.pairingId) }, select: { dayOfWeek: true, scheduleConfirmed: true, scheduleEffectiveFrom: true } }) : null;
      const preCutover = Boolean(
        pairing?.scheduleEffectiveFrom &&
          plan.originalDate < pairing.scheduleEffectiveFrom &&
          cohort.date < pairing.scheduleEffectiveFrom,
      );
      const calendarBlocked = plan.kind === "REGULAR" && !person.scheduleOverride
        ? !pairing?.scheduleConfirmed ||
          !day.isSchoolDay ||
          !cohortTimetableWeekdayMatchesPlan(
            day.effectiveTimetableWeekday,
            cohort.date,
            plan.originalDate,
            pairing.dayOfWeek,
            preCutover,
          )
        : person.calendarSuppressed;
      let available = !calendarBlocked;
      if (available) {
        try {
          await validateTarget(tx, plan, cohort, [person.tuteeId], cohort, "ALL", undefined, now, undefined, true);
        } catch { available = false; }
      }
      // A conflict stays a reversible pause tombstone and retries when dirtied.
      if (!available && !calendarBlocked) continue;
      await tx.sessionPlanParticipant.update({
        where: { id: person.id },
        data: { status: available ? "SCHEDULED" : "CANCELLED", tutoringPauseSuppressed: false,
          calendarSuppressed: calendarBlocked, version: { increment: 1 } },
      });
      changedIds.push(person.tuteeId);
      restoredIds.push(person.tuteeId);
    }
    if (!changedIds.length) continue;
    const remaining = await tx.sessionPlanParticipant.count({ where: { cohortId: cohort.id, status: "SCHEDULED" } });
    const changed = await tx.sessionPlanCohort.update({
      where: { id: cohort.id }, data: { status: remaining ? "SCHEDULED" : "CANCELLED", version: { increment: 1 } },
    });
    if (suppress.length) {
      await reconcileCohortExcuses(tx, {
        cohortId: cohort.id,
        tuteeIds: suppress.map((person) => person.tuteeId),
        reason: "Session cancelled due to tutoring pause.",
        now,
        notifiedRemovalReviewTuteeIds,
      });
    }
    const currentPlan = await tx.sessionPlan.findUniqueOrThrow({ where: { id: plan.id }, include: planInclude });
    const newlyCancelled = suppress.filter((person) => person.status === "SCHEDULED");
    if (newlyCancelled.length) {
      // A school-closed participant may acquire an independent pause marker,
      // but only an active commitment actually cancelled by this pause gets mail.
      await notifyPlanChange(tx, currentPlan, changed, "cancelled", cohort.startsAt,
        newlyCancelled.map((person) => person.tuteeId), tutoringPauseNoticeRange(cohort.date, ranges));
    }
    if (restoredIds.length)
      await notifyPlanChange(tx, currentPlan, changed, remaining ? "schedule_updated" : "cancelled", cohort.startsAt, restoredIds);
    await audit(tx, plan.id, "tutoringPauseUpdated", true);
  }
  // A newly added pause invalidates silence-based acceptance even when some
  // recipients previously timed out on the still-pending exact offer.
  const pending = await tx.sessionPlanningRequest.findMany({ where: { status: { in: ["PENDING", "SPLIT_REQUESTED"] } }, include: requestInclude });
  for (const request of pending) await settleRequest(tx, request, now);
}


export async function previewProgramCalendarImpact(
  db: DomainDb,
  input: { date: string; endDate: string; schedulingEffect?: string; remove?: boolean },
  now = new Date(),
) {
  return inTransaction(db, async (tx) => {
    const existing = await tx.programCalendarDay.findMany();
    const current = existing.find((row) => row.date === input.date);
    const next = existing.filter((row) => row.date !== input.date);
    if (!input.remove) next.push({ ...current, date: input.date, endDate: input.endDate,
      schedulingEffect: input.schedulingEffect ?? current?.schedulingEffect ?? "PAUSE_REGULAR", active: true } as typeof existing[number]);
    const start = current && current.date < input.date ? current.date : input.date;
    const end = current && current.endDate > input.endDate ? current.endDate : input.endDate;
    const cohorts = await tx.sessionPlanCohort.findMany({
      where: { date: { gte: start, lte: end }, startsAt: { gt: now }, sessions: { none: {} }, status: { in: ["SCHEDULED", "CANCELLED"] } },
      include: { plan: { include: planInclude } },
    });
    const counts = { scope: "publishedFutureParticipants" as const, pauseCount: 0, retainedExceptionCount: 0, confirmationCount: 0, restorationCount: 0 };
    const computation: PlanningComputation = {
      calendar: createSchoolCalendarSnapshot(await tx.schoolCalendarDay.findMany()),
      parseDateTime: createProgramDateTimeParser(), tutoringPauses: next,
    };
    for (const cohort of cohorts) {
      if (!(await sourceIsCurrent(tx, cohort.plan, false, undefined, true))) continue;
      const retained = await retainedPauseParticipants(tx, cohort.plan, cohort);
      for (const person of cohort.plan.participants.filter((row) => row.cohortId === cohort.id && (row.status === "SCHEDULED" || row.tutoringPauseSuppressed || row.calendarSuppressed))) {
        if (isRegularTutoringPaused(cohort.date, next)) {
          if (retained.has(person.tuteeId)) counts.retainedExceptionCount++;
          else if (person.scheduleOverride || cohort.plan.kind === "EXTRA" || cohort.rescheduled) counts.confirmationCount++;
          else counts.pauseCount++;
        } else if (person.tutoringPauseSuppressed) {
          const day = computation.calendar.resolve(cohort.date);
          const primary = cohort.plan.assignments.find((assignment) => assignment.primary) ?? cohort.plan.assignments[0];
          const pairing = primary ? await tx.pairing.findUnique({ where: { id: await executionPairingId(tx, primary.pairingId) }, select: { scheduleConfirmed: true, dayOfWeek: true, startMin: true, roomId: true, scheduleEffectiveFrom: true } }) : null;
          const ordinary = cohort.plan.kind === "REGULAR" && !person.scheduleOverride;
          const preCutover = Boolean(
            pairing?.scheduleEffectiveFrom &&
              cohort.plan.originalDate < pairing.scheduleEffectiveFrom &&
              cohort.date < pairing.scheduleEffectiveFrom,
          );
          const blocked = ordinary
            ? !pairing?.scheduleConfirmed ||
              !day.isSchoolDay ||
              !cohortTimetableWeekdayMatchesPlan(
                day.effectiveTimetableWeekday,
                cohort.date,
                cohort.plan.originalDate,
                pairing.dayOfWeek,
                preCutover,
              )
            : person.calendarSuppressed;
          if (!blocked) try {
            const target = ordinary && pairing
              ? plannedWindow(
                  {
                    date: preCutover ? cohort.date : cohort.plan.originalDate,
                    startMin: preCutover ? cohort.startMin : pairing.startMin,
                    roomId: preCutover ? cohort.roomId : pairing.roomId,
                    online: false,
                  },
                  cohort.plan.timeZone,
                  computation.parseDateTime,
                )
              : cohort;
            await validateTarget(tx, cohort.plan, target, [person.tuteeId], cohort, "ALL", undefined, now, computation, true);
            counts.restorationCount++;
          } catch { /* Conflicted restoration is not promised by the preview. */ }
        }
      }
    }
    return counts;
  }, { isolationLevel: "RepeatableRead" });
}


export async function reconcileOrdinaryPlans(
  tx: TransactionDb,
  prefix: string,
  schedule: {
    term: Pick<Plan["term"], "startDate" | "endDate">;
    dayOfWeek: number;
    startMin: number;
    roomId: string | null;
    scheduleEffectiveFrom?: string | null;
  } | null,
  timeZone: string,
  computation: PlanningComputation,
  now: Date,
) {
  await lockSessionPlanning(tx);
  const { calendar, parseDateTime } = computation;
  const semanticPauses = tutoringPauseSemanticRanges(computation.tutoringPauses ?? []);
  const scheduleHash = fingerprint([
    ...(schedule
      ? [
          schedule.dayOfWeek,
          schedule.startMin,
          schedule.roomId,
          ...(schedule.scheduleEffectiveFrom ? [schedule.scheduleEffectiveFrom] : []),
        ]
      : ["unconfirmed"]),
    timeZone,
    calendar.semanticDays(),
    // Keep the ordinary five-element publication identity byte-for-byte stable.
    ...(semanticPauses.length ? [semanticPauses] : []),
  ]);
  // A previous publisher could have scheduled the day before a western
  // term's start under an otherwise current schedule fingerprint.
  const termStart = schedule?.term.startDate && storedCalendarDateKey(schedule.term.startDate);
  const termEnd = schedule?.term.endDate && storedCalendarDateKey(schedule.term.endDate);
  const candidateWhere: Prisma.SessionPlanWhereInput = {
    generationKey: { startsWith: prefix },
    kind: "REGULAR",
    sourceScheduleFingerprint: { not: INVALIDATED_SCHEDULE_FINGERPRINT },
    OR: [
      { sourceScheduleFingerprint: { not: scheduleHash } },
      ...(termStart ? [{ originalDate: { lt: termStart } }] : []),
      ...(termEnd ? [{ originalDate: { gt: termEnd } }] : []),
      { cohorts: { some: { sourceInvalidated: true } } },
      { participants: { some: { calendarSuppressed: true } } },
    ],
  };
  // Capture candidates under the planning fence before hydrating relations: an
  // empty include still issues relation queries. Source authority is re-read
  // below after its own locks, just as for the original reconciliation query.
  const candidates = await tx.sessionPlan.findMany({
    where: candidateWhere,
    select: { id: true },
  });
  if (!candidates.length) return scheduleHash;
  const plans: Plan[] = [];
  for (let offset = 0; offset < candidates.length; offset += 500)
    plans.push(
      ...(await tx.sessionPlan.findMany({
        where: {
          ...candidateWhere,
          id: {
            in: candidates.slice(offset, offset + 500).map((row) => row.id),
          },
        },
        include: planInclude,
      })),
    );
  const notifiedRemovalReviewTuteeIds = new Set<string>();
  for (const plan of plans) {
    if (!(await sourceIsCurrent(tx, plan))) {
      await invalidateSessionPlansForPairings(
        tx,
        plan.assignments.map((row) => row.pairingId),
        now,
        { prelockedUsers: true },
      );
      continue;
    }
    const hasPending = Boolean(
      await tx.sessionPlanningRequest.count({
        where: {
          planId: plan.id,
          status: { in: ["PENDING", "SPLIT_REQUESTED"] },
        },
      }),
    );
    let deferred = false;
    const cohorts = await tx.sessionPlanCohort.findMany({
      where: {
        planId: plan.id,
        OR: [{ date: plan.originalDate }, { rescheduled: false }],
        startsAt: { gt: now },
        status: { in: ["SCHEDULED", "CANCELLED"] },
        sessions: { none: {} },
      },
    });
    const hasProtectedParticipant = plan.participants.some(
      (person) => person.scheduleOverride || person.tutoringPauseSuppressed,
    );
    const otherCohortsCount =
      plan.timeZone !== timeZone &&
      !hasPending &&
      !hasProtectedParticipant &&
      cohorts.length > 0
        ? await tx.sessionPlanCohort.count({
            where: {
              planId: plan.id,
              id: { notIn: cohorts.map((row) => row.id) },
            },
          })
        : 1;
    // Migrate SessionPlan.timeZone only for unstarted, unrecorded, ordinary plans
    // with no override/paused participants, pending negotiations, or sibling cohorts
    // outside this reconciliation pass so historical/agreed timestamps stay consistent.
    const canMigrateTimeZone =
      plan.timeZone !== timeZone &&
      !hasPending &&
      !hasProtectedParticipant &&
      cohorts.length > 0 &&
      !cohorts.some((row) => row.rescheduled) &&
      otherCohortsCount === 0;
    const effectiveTimeZone = canMigrateTimeZone ? timeZone : plan.timeZone;
    let migratedTimeZone = false;
    let allCohortsMatchedEffectiveTimeZone = canMigrateTimeZone;
    for (const original of cohorts) {
      const people = await tx.sessionPlanParticipant.findMany({
        where: { cohortId: original.id },
      });
      const ordinary = people.filter(
        (person) =>
          !person.scheduleOverride && !person.tutoringPauseSuppressed &&
          (person.status === "SCHEDULED" || person.calendarSuppressed),
      );
      const protectedPeople = people.filter(
        (person) => person.scheduleOverride && !person.tutoringPauseSuppressed && person.status === "SCHEDULED",
      );
      // Older automatic tombstones kept participant status SCHEDULED. Accepted
      // request evidence backfills each learner's override; revive only that
      // future agreement, never a user/lifecycle cancellation or past lesson.
      if (
        original.sourceInvalidated &&
        original.status === "CANCELLED" &&
        protectedPeople.length
      ) {
        try {
          await validateTarget(
            tx,
            plan,
            original,
            protectedPeople.map((person) => person.tuteeId),
            original,
            "ALL",
            undefined,
            now,
            computation,
          );
          // Legacy repair is deliberately conservative: an existing exact
          // sibling needs explicit coalescing, never a second physical event.
          if (
            await tx.sessionPlanCohort.findFirst({
              where: {
                planId: plan.id,
                id: { not: original.id },
                status: "SCHEDULED",
                startsAt: original.startsAt,
                endsAt: original.endsAt,
                roomId: original.roomId,
                online: original.online,
              },
              select: { id: true },
            })
          )
            fail(
              "An existing physical lesson requires review before restoring this commitment.",
              "CONFLICT",
            );
        } catch {
          // Keep the unavailable tombstone visible and retry after conflicts are
          // resolved; neither historical consent nor a reset overrides new work.
          deferred = true;
          continue;
        }
        await tx.sessionPlanParticipant.updateMany({
          where: { id: { in: protectedPeople.map((person) => person.id) } },
          data: { calendarSuppressed: false, version: { increment: 1 } },
        });
        const restored = await tx.sessionPlanCohort.update({
          where: { id: original.id },
          data: {
            status: "SCHEDULED",
            sourceInvalidated: false,
            version: { increment: 1 },
          },
        });
        const currentPlan = await tx.sessionPlan.findUniqueOrThrow({
          where: { id: plan.id },
          include: planInclude,
        });
        await notifyPlanChange(
          tx,
          currentPlan,
          restored,
          "schedule_updated",
          original.startsAt,
          protectedPeople.map((person) => person.tuteeId),
        );
      }
      if (!ordinary.length) {
        allCohortsMatchedEffectiveTimeZone = false;
        continue;
      }
      const ordinaryIds = ordinary.map((person) => person.id);
      const ordinaryTuteeIds = ordinary.map((person) => person.tuteeId);
      const effectiveDate = original.date;
      const day = calendar.resolve(effectiveDate);
      // Sessions scheduled before a pairing's scheduleEffectiveFrom remain on
      // their kept slot/room, unless the school day closes, a timetable-swap
      // override changes the day away from the original weekday, or tutoring pauses.
      const preCutover = Boolean(
        schedule?.scheduleEffectiveFrom &&
        plan.originalDate < schedule.scheduleEffectiveFrom &&
        effectiveDate < schedule.scheduleEffectiveFrom,
      );
      const applies =
        schedule !== null &&
        (!termStart || effectiveDate >= termStart) &&
        (!termEnd || effectiveDate <= termEnd) &&
        day.isSchoolDay &&
        cohortTimetableWeekdayMatchesPlan(
          day.effectiveTimetableWeekday,
          effectiveDate,
          plan.originalDate,
          schedule.dayOfWeek,
          preCutover,
        ) &&
        !isRegularTutoringPaused(effectiveDate, computation.tutoringPauses ?? []);
      if (
        hasPending &&
        applies &&
        !ordinary.some((person) => person.calendarSuppressed)
      ) {
        deferred = true;
        continue;
      }
      let window: ReturnType<typeof plannedWindow> | null = null;
      if (applies && schedule) {
        try {
          const target = plannedWindow(
            {
              date: effectiveDate,
              startMin: preCutover ? original.startMin : schedule.startMin,
              roomId: preCutover ? original.roomId : schedule.roomId,
              online: false,
            },
            effectiveTimeZone,
            parseDateTime,
          );
          const samePhysicalWindow =
            original.startsAt.getTime() === target.startsAt.getTime() &&
            original.endsAt.getTime() === target.endsAt.getTime() &&
            original.roomId === target.roomId &&
            original.online === target.online;
          const validationPlan =
            effectiveTimeZone === plan.timeZone
              ? plan
              : { ...plan, timeZone: effectiveTimeZone };
          window = await validateTarget(
            tx,
            validationPlan,
            target,
            ordinaryTuteeIds,
            original,
            protectedPeople.length && !samePhysicalWindow ? "ONE" : "ALL",
            undefined,
            now,
            computation,
            samePhysicalWindow,
          );
        } catch {
          /* Surface unavailable plans rather than double-book a dated exception. */
        }
      }
      if (!window) allCohortsMatchedEffectiveTimeZone = false;
      const timeChanged = Boolean(
        window &&
        (original.date !== window.date ||
          original.startsAt.getTime() !== window.startsAt.getTime() ||
          original.endsAt.getTime() !== window.endsAt.getTime() ||
          original.startMin !== window.startMin ||
          original.endMin !== window.endMin),
      );
      const clockChanged = Boolean(
        window &&
        (timeChanged ||
          original.roomId !== window.roomId ||
          original.online !== window.online),
      );
      const changed = !window
        ? ordinary.some(
            (person) =>
              person.status !== "CANCELLED" || !person.calendarSuppressed,
          )
        : original.status !== "SCHEDULED" ||
          clockChanged ||
          ordinary.some(
            (person) =>
              person.status !== "SCHEDULED" || person.calendarSuppressed,
          );
      if (!changed) continue;
      let cohort: Cohort;
      const shared =
        window
          ? await tx.sessionPlanCohort.findFirst({
              where: {
                planId: plan.id,
                date: window.date,
                startMin: window.startMin,
                endMin: window.endMin,
                roomId: window.roomId,
                online: window.online,
                status: "SCHEDULED",
                id: { not: original.id },
              },
            })
          : null;
      if (window && (shared || (clockChanged && protectedPeople.length))) {
        // A shared clock does not transfer one learner's explicit agreement to peers.
        // Restoration can rejoin an exact agreed sibling without changing the
        // weekly clock. Keep that lesson's UID and retire the emptied source.
        cohort = shared
          ? await tx.sessionPlanCohort.update({
              where: { id: shared.id },
              data: { version: { increment: 1 } },
            })
          : await tx.sessionPlanCohort.create({
              data: { planId: plan.id, ...window },
            });
        await tx.sessionPlanParticipant.updateMany({
          where: { id: { in: ordinaryIds } },
          data: {
            cohortId: cohort.id,
            status: "SCHEDULED",
            calendarSuppressed: false,
            version: { increment: 1 },
          },
        });
        await tx.sessionPlanCohort.update({
          where: { id: original.id },
          data: {
            status: protectedPeople.length ? "SCHEDULED" : "CANCELLED",
            sourceInvalidated: false,
            version: { increment: 1 },
          },
        });
        await reconcileCohortExcuses(tx, {
          cohortId: original.id,
          tuteeIds: ordinaryTuteeIds,
          reason: timeChanged
            ? "Session rescheduled to a different date or time."
            : "Session moved to another cohort.",
          now,
          notifiedRemovalReviewTuteeIds,
        });
        if (shared) {
          await reconcileCohortExcuses(tx, {
            cohortId: shared.id,
            tuteeIds: ordinaryTuteeIds,
            includeRejected: true,
            reason: timeChanged
              ? "Session rescheduled to a shared cohort."
              : "Session moved to a shared cohort.",
            now,
            notifiedRemovalReviewTuteeIds,
          });
        }
      } else {
        cohort = await tx.sessionPlanCohort.update({
          where: { id: original.id },
          data: {
            ...(window ?? {}),
            status:
              window || protectedPeople.length ? "SCHEDULED" : "CANCELLED",
            sourceInvalidated: !window && !protectedPeople.length,
            version: { increment: 1 },
          },
        });
        await tx.sessionPlanParticipant.updateMany({
          where: { id: { in: ordinaryIds } },
          data: {
            status: window ? "SCHEDULED" : "CANCELLED",
            calendarSuppressed: !window,
            version: { increment: 1 },
          },
        });
        if (!window) {
          await reconcileCohortExcuses(tx, {
            cohortId: original.id,
            tuteeIds: ordinaryTuteeIds,
            reason: "Session cancelled due to schedule or calendar update.",
            now,
            notifiedRemovalReviewTuteeIds,
          });
        } else if (timeChanged) {
          await reconcileCohortExcuses(tx, {
            cohortId: original.id,
            tuteeIds: ordinaryTuteeIds,
            includeRejected: true,
            reason: "Session rescheduled to a different date or time.",
            now,
            notifiedRemovalReviewTuteeIds,
          });
        }
      }
      if (canMigrateTimeZone && window && !migratedTimeZone) {
        await tx.sessionPlan.update({
          where: { id: plan.id },
          data: { timeZone: effectiveTimeZone },
        });
        plan.timeZone = effectiveTimeZone;
        migratedTimeZone = true;
      }
      const currentPlan = await tx.sessionPlan.findUniqueOrThrow({
        where: { id: plan.id },
        include: planInclude,
      });
      await notifyPlanChange(
        tx,
        currentPlan,
        cohort,
        window ? "schedule_updated" : "cancelled",
        original.startsAt,
        ordinaryTuteeIds,
      );
      await audit(tx, plan.id, "weeklyPlanUpdated", true);
    }
    if (!deferred && plan.sourceScheduleFingerprint !== scheduleHash)
      await tx.sessionPlan.update({
        where: { id: plan.id },
        data: {
          sourceScheduleFingerprint: scheduleHash,
          ...(canMigrateTimeZone &&
          allCohortsMatchedEffectiveTimeZone &&
          !migratedTimeZone
            ? { timeZone: effectiveTimeZone }
            : {}),
        },
      });
  }
  return scheduleHash;
}
