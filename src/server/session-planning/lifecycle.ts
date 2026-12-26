import { randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { type AttendanceSubmissionWarning, assignmentRoster, isExtraSourcePlan, plannedWindow, planningWeeks, addPlanningDays } from "~/lib/session-planning";
import { readContinuationPairingIds } from "./publication-continuations";
import { timetableWeekdayMatchesPlan } from "./room-occupancy";
import { sessionRefreshSuppressed, readSessionRefreshSchedules, type SessionRefreshSchedule, sessionExceedsRefresh } from "./refresh-boundary";
import { readPublicationValidationSnapshot } from "./publication-validation";
import { pairingEntries } from "~/lib/pairing-groups";
import { programDateKey, createProgramDateTimeParser, storedCalendarDateKey } from "~/lib/program-time";
import { createSchoolCalendarSnapshot } from "~/lib/school-calendar";
import { isRegularTutoringPaused, tutoringPauseSemanticRanges } from "~/lib/tutoring-policy";
import { type DomainDb, inTransaction, type TransactionDb } from "~/server/transactions";
import { getProgramTimeZone } from "~/server/program/time-zone-reader";
import { readRegularTutoringPausedAt } from "~/server/program/calendar-policy-history";
import { recordDomainAudit } from "~/server/audit/evidence";
import { lockPolicy } from "~/server/policy-acceptance";
import { executionAssignments, pairingEvidenceIds, supersededPairingIds } from "~/server/participant-execution";
import { lockPlanningEntry, planInclude, ids, type Actor, lockSessionPlanning, fail, type Cohort, requestInclude, type PlanningComputation, readRecordedOccurrences, fingerprint, INVALIDATED_SCHEDULE_FINGERPRINT, type ValidationPlan, type Versioned, actorAccount, precheckPlanningReceipt, receipt } from "./core";
import { pauseRanges, tutoringPauseNoticeRange } from "./pause-policy";
import { resolvePlanningTimetableDay, latestContinuationPublications, continuationPublication, regularPublicationRevision, isAutoPublicationWindowEligible, resolveNewScheduleMove } from "./schedule-calc";
import { retainedPauseParticipants, affirmativePauseParticipants, loadOwnedTutorCohort, ensureWritable } from "./loaders";
import { notifyPlanChange } from "./notices";
import { sourceIsCurrent, assignmentSourceMatches, reconcileCohortExcuses } from "./source-currency";
import { validateTarget, type ValidationConflictSnapshot, candidateRoomHasConflict } from "./validation";
import { reconcileCohortPendingRequests, closeRequest } from "./request-settlement";


/** Optional reminders read published commitments through the same source and
 * ownership fences as scheduling. This never publishes, consents or records attendance. */
export async function readCurrentSessionReminderCohort(
  db: DomainDb,
  id: string,
  options?: {
    readOnly?: boolean;
    prelockedUsers?: boolean;
    skipIsolationUpgrade?: boolean;
  },
) {
  const readOnly = options?.readOnly === true;
  return inTransaction(
    db,
    async (tx) => {
      if (!options?.readOnly && !options?.prelockedUsers)
        await lockPlanningEntry(tx);
      const cohort = await tx.sessionPlanCohort.findUnique({
        where: { id },
        include: { plan: { include: planInclude } },
      });
      if (
        cohort?.status !== "SCHEDULED" ||
        cohort.sourceInvalidated ||
        cohort.refreshSuppressed ||
        sessionRefreshSuppressed(cohort, (await readSessionRefreshSchedules(tx)).get(cohort.plan.termId), new Date()) ||
        !(await sourceIsCurrent(tx, cohort.plan, false, undefined, readOnly))
      )
        return null;
      const calendarDay = resolvePlanningTimetableDay(cohort.date, await tx.schoolCalendarDay.findMany());
      const scheduled = cohort.plan.participants.filter((person) => person.cohortId === cohort.id && person.status === "SCHEDULED");
      if (isRegularTutoringPaused(cohort.date, await pauseRanges(tx))) {
        const retained = await retainedPauseParticipants(tx, cohort.plan, cohort);
        if (!scheduled.length || scheduled.some((person) => !retained.has(person.tuteeId))) return null;
      }
      if (!calendarDay.isSchoolDay) {
        const affirmative = await affirmativePauseParticipants(tx, cohort.plan, cohort);
        if (!scheduled.length || scheduled.some((person) => !affirmative.has(person.tuteeId))) return null;
      }
      // Delivery uses the reviewed executor while original assignment identifiers
      // continue to identify publication and legacy reminder receipts.
      const execution = await tx.sessionPlanExecution.findUnique({ where: { planId: cohort.planId } });
      const evidence = { tutorId: cohort.plan.tutorId, tuteeIds: cohort.plan.participants.map((row) => row.tuteeId) };
      if (!execution) return { ...cohort, evidence };
      const mappings = await tx.sessionParticipantExecution.findMany({ where: { participantId: { in: cohort.plan.participants.map((row) => row.id) } } });
      const studentIds = new Map(cohort.plan.participants.map((row) => [row.tuteeId, mappings.find((mapping) => mapping.participantId === row.id)?.tuteeId ?? row.tuteeId]));
      const [tutor, students] = await Promise.all([
        tx.tutor.findUniqueOrThrow({ where: { id: execution.tutorId }, include: { user: true } }),
        tx.tutee.findMany({ where: { id: { in: [...studentIds.values()] } } }),
      ]);
      return { ...cohort, evidence, plan: { ...cohort.plan, tutorId: tutor.id, tutor,
        participants: cohort.plan.participants.map((row) => ({ ...row, tuteeId: studentIds.get(row.tuteeId)!, tutee: students.find((student) => student.id === studentIds.get(row.tuteeId)) ?? row.tutee })),
        assignments: cohort.plan.assignments.map((row) => ({ ...row, tuteeIds: ids(row.tuteeIds).map((id) => studentIds.get(id) ?? id) })),
        continuationMembers: cohort.plan.continuationMembers.map((row) => ({ ...row, tuteeId: studentIds.get(row.tuteeId) ?? row.tuteeId })),
      } };
    },
    readOnly && !options?.skipIsolationUpgrade
      ? { isolationLevel: "RepeatableRead" }
      : undefined,
  );
}


/** Attendance uses the effective dated roster, never the whole recurring assignment roster.
 * Unscheduled sessions and dates before the planned session day are blocked; same-day
 * submissions are allowed without time warnings, while factual/drift anomalies collect warnings. */
export async function sessionAttendanceContext(
  tx: TransactionDb,
  actor: Actor,
  cohortId: string,
  expectedVersion?: number,
  now = new Date(),
  lock = true,
  prelocked = false,
) {
  if (lock && !prelocked) {
    await loadOwnedTutorCohort(tx, actor, cohortId, true);
    await lockPolicy(tx, "tutor-policy");
    await lockSessionPlanning(tx);
  }
  const readOnlySource = !lock || prelocked;
  const cohort = await loadOwnedTutorCohort(tx, actor, cohortId, readOnlySource);
  if (
    cohort.status !== "SCHEDULED" ||
    cohort.refreshSuppressed ||
    sessionRefreshSuppressed(
      cohort,
      (await readSessionRefreshSchedules(tx)).get(cohort.plan.termId),
      now,
    )
  )
    return fail(
      "Attendance cannot be submitted for an unscheduled or cancelled session.",
      "CONFLICT",
    );
  const schoolToday = programDateKey(now, cohort.plan.timeZone);
  if (cohort.date > schoolToday)
    return fail(
      "Attendance is available starting on the planned session date.",
      "CONFLICT",
    );
  if (await tx.session.count({ where: { planningCohortId: cohort.id } }))
    return fail(
      "Attendance already exists for this dated session.",
      "CONFLICT",
    );
  const participants = cohort.plan.participants.filter(
    (person) => person.cohortId === cohort.id && person.status === "SCHEDULED",
  );
  if (!participants.length)
    return fail("This session has no active commitments.", "CONFLICT");
  if (await readRegularTutoringPausedAt(tx, cohort.date, cohort.startsAt)) {
    const retained = await retainedPauseParticipants(tx, cohort.plan, cohort);
    if (participants.some((person) => !retained.has(person.tuteeId)))
      return fail(
        "This tutoring date required explicit agreement before attendance could be recorded.",
        "CONFLICT",
      );
  }
  const warnings: AttendanceSubmissionWarning[] = [];
  if (expectedVersion !== undefined && cohort.version !== expectedVersion)
    warnings.push("stale_cohort_version");
  // When read-only (`!lock`) or pre-locked (`prelocked`, e.g. `tutor.submitAttendance`
  // holding attendance-schedule -> program:period -> username-namespace ->
  // policy:tutor-policy -> planned-room-schedule -> session-planning -> student-survey:*
  // -> tutee:* -> Tutee FOR UPDATE), skip row locks in `sourceIsCurrent` so we never
  // acquire Tutor/Tutee/Pairing/PairingTutee row locks after `tutee:*` or invert
  // ascending `Tutee` row-lock order; the held exclusive schedule/planning fences
  // serialize all source roster/lifecycle writers (only `Pairing.subject` renames
  // under `course-catalogue` can run concurrently when discipline pre-lock is off,
  // which is benign because `sourceIsCurrent` only feeds the advisory `source_changed` warning).
  if (!(await sourceIsCurrent(tx, cohort.plan, true, undefined, readOnlySource)))
    warnings.push("source_changed");
  const assignments = cohort.plan.assignments
    .map((row) => ({
      pairingId: row.pairingId,
      subject: row.subject,
      primary: row.primary,
      tuteeIds: assignmentRoster(cohort.plan, row, cohort.startsAt).filter((id) =>
        participants.some((person) => person.tuteeId === id),
      ),
    }))
    .filter((row) => row.tuteeIds.length);
  if (!assignments.length)
    return fail("This session has no active commitments.", "CONFLICT");
  assignments.sort(
    (a, b) =>
      Number(b.primary) - Number(a.primary) ||
      a.pairingId.localeCompare(b.pairingId),
  );
  const execution = await tx.sessionPlanExecution.findUnique({ where: { planId: cohort.planId } });
  const studentExecutions = execution ? await tx.sessionParticipantExecution.findMany({ where: { participantId: { in: participants.map((person) => person.id) } } }) : [];
  const studentMap = new Map(participants.map((person) => [person.tuteeId, studentExecutions.find((mapping) => mapping.participantId === person.id)?.tuteeId ?? person.tuteeId]));
  if (execution) {
    const pairingMap = new Map(executionAssignments.parse(execution.assignments).map((row) => [row.sourcePairingId, row.targetPairingId]));
    for (const assignment of assignments) {
      assignment.pairingId = pairingMap.get(assignment.pairingId) ?? assignment.pairingId;
      assignment.tuteeIds = assignment.tuteeIds.map((id) => studentMap.get(id) ?? id);
    }
  }
  return {
    cohortId: cohort.id,
    version: cohort.version,
    planId: cohort.planId,
    tutorId: execution?.tutorId ?? cohort.plan.tutorId,
    date: cohort.date,
    startMin: cohort.startMin,
    endMin: cohort.endMin,
    roomId: cohort.roomId,
    online: cohort.online,
    kind: cohort.plan.kind,
    rescheduled:
      cohort.rescheduled ||
      participants.some((person) => person.scheduleOverride),
    tuteeIds: participants.map((person) => studentMap.get(person.tuteeId) ?? person.tuteeId),
    primaryPairingId: assignments[0]!.pairingId,
    pairingIds: assignments.map((row) => row.pairingId),
    assignments,
    warnings,
  };
}


/** Called inside the attendance transaction after actual evidence has been saved.
 * Callers must already hold the canonical planning prerequisites (`program:period` /
 * `username-namespace` or `lockActivePlanningUsers`) before `lockSessionPlanning`,
 * because settling pending requests can insert `SessionNotice` rows referencing `User`. */
export async function markSessionCohortRecorded(
  tx: TransactionDb,
  cohortId: string,
  now = new Date(),
) {
  await lockSessionPlanning(tx);
  await tx.sessionPlanCohort.update({
    where: { id: cohortId },
    data: { status: "RECORDED", version: { increment: 1 } },
  });
  // Recording attendance before the planned start closes open negotiations and
  // unused suggestions on this cohort so stale request/suggestion cards clear.
  if (typeof tx.sessionPlanningRequest?.findMany === "function") {
    await reconcileCohortPendingRequests(tx, cohortId, now);
  }
  if (typeof tx.sessionPlanningSuggestion?.updateMany === "function") {
    await tx.sessionPlanningSuggestion.updateMany({
      where: { cohortId, usedAt: null },
      data: { usedAt: now },
    });
  }
}


/** Continuation enrollment changes only that learner's future commitments. Original
 * publication, peer agreements and completed attendance remain retained evidence. */
export async function syncContinuationPlanMembership(
  tx: TransactionDb,
  rawInput: {
    assignmentId?: string;
    sourceSurveyId?: string;
    legacySourceTuteeId?: string;
    sourceTuteeId?: string;
    pairingId: string;
    tuteeId: string;
    joinedAt: Date;
    releasedAt?: Date;
  },
  now = new Date(),
) {
  const input = rawInput;
  if ([input.assignmentId, input.sourceSurveyId, input.legacySourceTuteeId].filter(Boolean).length !== 1 ||
    (input.legacySourceTuteeId && !input.releasedAt)) fail("Select exactly one original membership authority.");
  await lockSessionPlanning(tx);
  const sourcePairing = !input.releasedAt
    ? await tx.pairing.findUnique({ where: { id: input.pairingId } })
    : null;
  const calendar = !input.releasedAt
    ? await tx.schoolCalendarDay.findMany()
    : [];
  const tutoringPauses = !input.releasedAt ? await pauseRanges(tx) : [];
  const refreshSchedules = !input.releasedAt ? await readSessionRefreshSchedules(tx) : new Map<string, SessionRefreshSchedule>();
  const plans = await tx.sessionPlan.findMany({
    where: { assignments: { some: { pairingId: { in: await pairingEvidenceIds(tx, [input.pairingId]) } } } },
    include: { ...planInclude, cohorts: true },
  });
  const publications = latestContinuationPublications(plans);
  const notifiedRemovalReviewTuteeIds = new Set<string>();
  for (const plan of plans) {
    const execution = await tx.sessionPlanExecution.findUnique({ where: { planId: plan.id } });
    const executedMembers = execution ? await tx.sessionParticipantExecution.findMany({ where: { participantId: { in: plan.participants.map((row) => row.id) }, tuteeId: rawInput.tuteeId } }) : [];
    let originalMember = plan.participants.find((row) => executedMembers.some((mapping) => mapping.participantId === row.id));
    if (rawInput.legacySourceTuteeId) {
      const original = plan.participants.find((row) => row.tuteeId === rawInput.legacySourceTuteeId);
      if (original && (!execution || executedMembers.some((mapping) => mapping.participantId === original.id))) originalMember = original;
      else {
        if (executedMembers.length > 1) fail("The manual publication's original actor needs review.");
        originalMember = plan.participants.find((row) => executedMembers.some((mapping) => mapping.participantId === row.id)) ?? plan.participants.find((row) => row.tuteeId === rawInput.tuteeId);
      }
      if (!originalMember) {
        // On a scope="ONE" EXTRA_SOURCE plan, an uninvited co-tutee has no
        // SessionPlanParticipant row but still appears in assignments; record
        // their continuation release so assignmentSourceMatches stays current
        // for the invited learner's open request.
        const originalPairingForUninvited = execution
          ? executionAssignments
              .parse(execution.assignments)
              .find((row) => row.targetPairingId === rawInput.pairingId)
              ?.sourcePairingId
          : null;
        const targetPairingId =
          originalPairingForUninvited ?? rawInput.pairingId;
        if (
          isExtraSourcePlan(plan) &&
          plan.assignments.some(
            (assignment) =>
              assignment.pairingId === targetPairingId &&
              ids(assignment.tuteeIds).includes(rawInput.tuteeId),
          )
        ) {
          await tx.sessionPlanContinuationMember.upsert({
            where: {
              planId_pairingId_tuteeId: {
                planId: plan.id,
                pairingId: targetPairingId,
                tuteeId: rawInput.tuteeId,
              },
            },
            create: {
              planId: plan.id,
              pairingId: targetPairingId,
              tuteeId: rawInput.tuteeId,
              assignmentId: rawInput.assignmentId,
              sourceSurveyId: rawInput.sourceSurveyId,
              sourceTuteeId: rawInput.legacySourceTuteeId,
              joinedAt: rawInput.joinedAt,
              releasedAt: rawInput.releasedAt,
            },
            update: { releasedAt: rawInput.releasedAt },
          });
        }
        continue;
      }
    }
    if (rawInput.sourceSurveyId) {
      const authority = executedMembers.find((row) => row.sourceSurveyIds.includes(rawInput.sourceSurveyId!));
      if (authority) {
        const otherOwners = await tx.studentRequestExecutionAssignment.findMany({ where: { surveyId: { in: authority.sourceSurveyIds.filter((id) => id !== rawInput.sourceSurveyId) }, pairingId: rawInput.pairingId, tuteeId: rawInput.tuteeId, releasedAt: null }, select: { surveyId: true, sourceTuteeId: true } });
        const open = await tx.studentSurvey.findMany({ where: { id: { in: otherOwners.map((row) => row.surveyId) }, state: "OPEN" }, select: { id: true, tuteeId: true } });
        if (open.some((row) => otherOwners.some((owner) => owner.surveyId === row.id && owner.sourceTuteeId === row.tuteeId))) continue;
        originalMember = plan.participants.find((row) => row.id === authority.participantId);
      } else {
        // Fresh canonical publications and older empty-provenance mappings are
        // released only when the exact current physical membership really ends.
        if (executedMembers.some((row) => row.sourceSurveyIds.length) || await tx.pairingTutee.count({ where: { pairingId: rawInput.pairingId, tuteeId: rawInput.tuteeId } })) continue;
        originalMember ??= plan.participants.find((row) => row.tuteeId === rawInput.tuteeId);
      }
      if (!originalMember) {
        // On a scope="ONE" EXTRA_SOURCE plan, an uninvited co-tutee has no
        // SessionPlanParticipant row but still appears in assignments; record
        // their continuation release so assignmentSourceMatches stays current
        // for the invited learner's open request.
        const originalPairingForUninvited = execution
          ? executionAssignments
              .parse(execution.assignments)
              .find((row) => row.targetPairingId === rawInput.pairingId)
              ?.sourcePairingId
          : null;
        const targetPairingId =
          originalPairingForUninvited ?? rawInput.pairingId;
        if (
          isExtraSourcePlan(plan) &&
          plan.assignments.some(
            (assignment) =>
              assignment.pairingId === targetPairingId &&
              ids(assignment.tuteeIds).includes(rawInput.tuteeId),
          )
        ) {
          await tx.sessionPlanContinuationMember.upsert({
            where: {
              planId_pairingId_tuteeId: {
                planId: plan.id,
                pairingId: targetPairingId,
                tuteeId: rawInput.tuteeId,
              },
            },
            create: {
              planId: plan.id,
              pairingId: targetPairingId,
              tuteeId: rawInput.tuteeId,
              assignmentId: rawInput.assignmentId,
              sourceSurveyId: rawInput.sourceSurveyId,
              sourceTuteeId: rawInput.legacySourceTuteeId,
              joinedAt: rawInput.joinedAt,
              releasedAt: rawInput.releasedAt,
            },
            update: { releasedAt: rawInput.releasedAt },
          });
        }
        continue;
      }
    }
    const originalPairing = execution ? executionAssignments.parse(execution.assignments).find((row) => row.targetPairingId === rawInput.pairingId)?.sourcePairingId : null;
    const input = { ...rawInput, pairingId: originalPairing ?? rawInput.pairingId, tuteeId: originalMember?.tuteeId ?? rawInput.tuteeId };
    if (!input.releasedAt) {
      const publication = continuationPublication(plan);
      if (
        (publication &&
          publications.get(publication.sourceDate)?.id !== plan.id) ||
        !(await assignmentSourceMatches(tx, plan, input))
      )
        continue;
    }
    const existing = plan.participants.find(
      (person) => person.tuteeId === input.tuteeId,
    );
    if (!input.releasedAt && (existing || plan.kind !== "REGULAR")) continue;
    let original = plan.cohorts.find(
      (cohort) =>
        cohort.date === plan.originalDate &&
        !cohort.rescheduled &&
        cohort.status === "SCHEDULED",
    );
    if (!input.releasedAt && original && (original.refreshSuppressed || sessionExceedsRefresh(original, refreshSchedules.get(plan.termId)))) continue;
    const day = resolvePlanningTimetableDay(plan.originalDate, calendar);
    const tutoringPaused = !input.releasedAt && isRegularTutoringPaused(plan.originalDate, tutoringPauses);
    const preCutover = Boolean(
      sourcePairing?.scheduleEffectiveFrom &&
        plan.originalDate < sourcePairing.scheduleEffectiveFrom,
    );
    const suppressed =
      !input.releasedAt &&
      (!day.isSchoolDay ||
        !timetableWeekdayMatchesPlan(
          day.effectiveTimetableWeekday,
          plan.originalDate,
          sourcePairing?.dayOfWeek,
          preCutover,
        ));
    if (!input.releasedAt && !original && sourcePairing) {
      // Peers may already have completed an earlier agreed move. The new
      // learner still receives a future weekly default, never that past move.
      const window = plannedWindow(
        {
          date: plan.originalDate,
          startMin: sourcePairing.startMin,
          roomId: sourcePairing.roomId,
          online: false,
        },
        plan.timeZone,
      );
      if (window.startsAt <= now) continue;
      if (sessionExceedsRefresh(window, refreshSchedules.get(plan.termId))) continue;
      // A same-day attendance submission can precede the default clock.
      // A separate earlier move is still compatible with a future default.
      if (plan.cohorts.some((cohort) =>
        cohort.status === "RECORDED" && cohort.startsAt.getTime() === window.startsAt.getTime()
      )) continue;
      // Returning to the weekly clock does not erase peers' explicit consent.
      // Share only a live physical cohort; cancelled UIDs remain tombstones.
      const shared = plan.cohorts.find(
        (cohort) =>
          cohort.status === "SCHEDULED" &&
          cohort.startsAt.getTime() === window.startsAt.getTime() &&
          cohort.endsAt.getTime() === window.endsAt.getTime() &&
          cohort.roomId === window.roomId &&
          cohort.online === window.online,
      );
      // Calendar suppression remains reversible source state. Prefer any live
      // exact cohort above it; explicit cancellations never qualify here.
      const suppressedSource = plan.cohorts.find(
        (cohort) =>
          cohort.date === plan.originalDate &&
          !cohort.rescheduled &&
          cohort.status === "CANCELLED" &&
          plan.participants.some(
            (person) =>
              person.cohortId === cohort.id && (person.calendarSuppressed || person.tutoringPauseSuppressed),
          ),
      );
      const candidate: Cohort = {
        id: randomUUID(),
        planId: plan.id,
        ...window,
        status: suppressed || tutoringPaused ? "CANCELLED" : "SCHEDULED",
        sourceInvalidated: Boolean(suppressed),
        refreshSuppressed: false,
        rescheduled: false,
        version: 1,
        createdAt: now,
        updatedAt: now,
      };
      if (!shared && !suppressedSource && !suppressed && !tutoringPaused)
        await validateTarget(
          tx,
          plan,
          candidate,
          [input.tuteeId],
          candidate,
          "ALL",
          undefined,
          now,
        );
      original =
        shared ??
        suppressedSource ??
        (await tx.sessionPlanCohort.create({ data: candidate }));
    }
    if (!input.releasedAt && (!original || original.startsAt <= now)) continue;
    if (!input.releasedAt && original && !suppressed && !tutoringPaused)
      await validateTarget(
        tx,
        plan,
        original,
        [input.tuteeId],
        original,
        "ALL",
        undefined,
        now,
        undefined,
        true,
      );
    await tx.sessionPlanContinuationMember.upsert({
      where: {
        planId_pairingId_tuteeId: {
          planId: plan.id,
          pairingId: input.pairingId,
          tuteeId: input.tuteeId,
        },
      },
      create: {
        planId: plan.id,
        pairingId: input.pairingId,
        tuteeId: input.tuteeId,
        assignmentId: input.assignmentId,
        sourceSurveyId: input.sourceSurveyId,
        sourceTuteeId: input.legacySourceTuteeId,
        joinedAt: input.joinedAt,
        releasedAt: input.releasedAt,
      },
      update: input.releasedAt ? { releasedAt: input.releasedAt } : {},
    });
    if (input.releasedAt) {
      if (!existing?.cohortId) continue;
      const cohort = plan.cohorts.find((item) => item.id === existing.cohortId);
      if (
        !cohort ||
        cohort.startsAt <= now ||
        cohort.status === "RECORDED" ||
        (typeof tx.session?.count === "function" &&
          (await tx.session.count({ where: { planningCohortId: cohort.id } })) >
            0)
      )
        continue;
      const alreadyReleased = plan.continuationMembers.some(
        (member) =>
          member.pairingId === input.pairingId &&
          member.tuteeId === input.tuteeId &&
          member.releasedAt !== null,
      );
      const narrowedCohort =
        !alreadyReleased &&
        plan.assignments.some(
          (assignment) =>
            assignment.pairingId === input.pairingId &&
            assignmentRoster(plan, assignment, cohort.startsAt).includes(
              input.tuteeId,
            ),
        );
      const refreshed = await tx.sessionPlan.findUniqueOrThrow({
        where: { id: plan.id },
        include: planInclude,
      });
      const stillAssigned = refreshed.assignments.some((assignment) =>
        assignmentRoster(refreshed, assignment).includes(input.tuteeId),
      );
      const cancellationNoticePlan = {
        ...refreshed,
        continuationMembers: refreshed.continuationMembers.map((member) =>
          member.pairingId === input.pairingId &&
          member.tuteeId === input.tuteeId
            ? { ...member, releasedAt: null }
            : member,
        ),
      };
      const pending = await tx.sessionPlanningRequest.findMany({
        where: {
          planId: plan.id,
          status: { in: ["PENDING", "SPLIT_REQUESTED"] },
        },
        include: requestInclude,
      });
      const survivingCohortRequest = pending.some(
        (request) =>
          request.cohortId === cohort.id &&
          !ids(request.participantIds).includes(input.tuteeId),
      );
      if (!stillAssigned) {
        await tx.sessionPlanParticipant.update({
          where: { id: existing.id },
          data: {
            status: "CANCELLED",
            calendarSuppressed: false,
            tutoringPauseSuppressed: false,
            version: { increment: 1 },
          },
        });
        const remaining = await tx.sessionPlanParticipant.count({
          where: { cohortId: cohort.id, status: "SCHEDULED" },
        });
        const isExtraSource = isExtraSourcePlan(plan);
        const changed = await tx.sessionPlanCohort.update({
          where: { id: cohort.id },
          data: {
            status: remaining ? cohort.status : "CANCELLED",
            version: { increment: 1 },
            ...(isExtraSource
              ? !survivingCohortRequest
                ? { sourceInvalidated: true }
                : {}
              : !remaining
                ? { sourceInvalidated: false }
                : {}),
          },
        });
        if (!isExtraSource) {
          await reconcileCohortExcuses(tx, {
            cohortId: cohort.id,
            tuteeIds: [input.tuteeId],
            reason: "Participant released from scheduled session.",
            now,
            notifiedRemovalReviewTuteeIds,
          });
          await notifyPlanChange(
            tx,
            cancellationNoticePlan,
            changed,
            "cancelled",
            cohort.startsAt,
            [input.tuteeId],
          );
        }
      } else if (
        narrowedCohort &&
        existing.status === "SCHEDULED" &&
        cohort.status === "SCHEDULED"
      ) {
        // Releasing one pairing of a multi-subject cohort narrows the cohort's
        // active pairings/primaryPairingId without cancelling the participant;
        // bump cohort.version so open attendance/scheduling forms detect drift.
        await tx.sessionPlanCohort.update({
          where: { id: cohort.id },
          data: { version: { increment: 1 } },
        });
      }
      for (const request of pending) {
        const requestParticipantIds = ids(request.participantIds);
        if (requestParticipantIds.includes(input.tuteeId)) {
          await closeRequest(
            tx,
            request,
            "STALE",
            "stale",
            now,
            cancellationNoticePlan,
          );
        }
      }
    } else if (original) {
      await tx.sessionPlanParticipant.create({
        data: {
          planId: plan.id,
          tuteeId: input.tuteeId,
          cohortId: original.id,
          status: suppressed || tutoringPaused ? "CANCELLED" : "SCHEDULED",
          scheduleOverride: false,
          calendarSuppressed: Boolean(suppressed),
          tutoringPauseSuppressed: Boolean(tutoringPaused),
        },
      });
      const changed = await tx.sessionPlanCohort.update({
        where: { id: original.id },
        data: {
          ...(!suppressed && !tutoringPaused
            ? { status: "SCHEDULED", sourceInvalidated: false }
            : {}),
          version: { increment: 1 },
        },
      });
      const refreshed = await tx.sessionPlan.findUniqueOrThrow({
        where: { id: plan.id },
        include: planInclude,
      });
      await notifyPlanChange(
        tx,
        refreshed,
        changed,
        suppressed || tutoringPaused ? "cancelled" : "schedule_updated",
        original.startsAt,
        [input.tuteeId],
        tutoringPaused && !suppressed
          ? tutoringPauseNoticeRange(plan.originalDate, tutoringPauses)
          : undefined,
      );
    }
  }
}


/** Release only this original request's published actors. Current shared roster
 * authority belongs to the remaining requests; completed cohorts stay unchanged. */
export async function releaseSessionRequestParticipation(
  tx: TransactionDb,
  input: { surveyId: string; sourceTuteeId: string; assignments: readonly { pairingId: string; tuteeId: string }[] },
  now = new Date(),
) {
  const source = await tx.studentSurvey.findUnique({ where: { id: input.surveyId }, select: { tuteeId: true, submittedAt: true } });
  if (source?.tuteeId !== input.sourceTuteeId) fail("The original request membership changed.");
  for (const assignment of input.assignments) await syncContinuationPlanMembership(tx, {
    sourceSurveyId: input.surveyId, sourceTuteeId: input.sourceTuteeId,
    pairingId: assignment.pairingId, tuteeId: assignment.tuteeId,
    joinedAt: source.submittedAt, releasedAt: now,
  }, now);
}


/** A surveyless current source can release only its own detached physical
 * membership. Exact request/publication authority is never borrowed by legacy
 * deletion, and the shared membership writer preserves peers and past cohorts. */
export async function releaseSessionLegacyParticipation(
  tx: TransactionDb,
  input: { pairingId: string; tuteeId: string; termId: string; sourceTuteeId: string },
  now = new Date(),
) {
  await lockSessionPlanning(tx);
  if (await tx.pairingTutee.count({ where: { pairingId: input.pairingId, tuteeId: input.tuteeId } }) ||
    await tx.studentRequestExecutionAssignment.count({ where: { pairingId: input.pairingId, tuteeId: input.tuteeId, releasedAt: null } }))
    fail("Legacy publication release requires an exact detached manual membership.");
  const pairing = await tx.pairing.findFirst({ where: { id: input.pairingId, termId: input.termId, term: { active: true } }, select: { id: true } });
  if (!pairing) fail("The manual assignment's period changed.");
  const executed = await tx.sessionParticipantExecution.findMany({ where: { tuteeId: input.tuteeId, sourceSurveyIds: { isEmpty: false } }, select: { participantId: true } });
  if (executed.length) {
    const relatedPairingIds = await pairingEvidenceIds(tx, [input.pairingId]);
    const exactFutureMembers = await tx.sessionPlanParticipant.count({
      where: {
        id: { in: executed.map((row) => row.participantId) },
        status: "SCHEDULED",
        cohort: {
          startsAt: { gt: now },
          status: { not: "RECORDED" },
          sessions: { none: {} },
        },
        plan: {
          termId: input.termId,
          assignments: { some: { pairingId: { in: relatedPairingIds } } },
        },
      },
    });
    if (exactFutureMembers)
      fail("This publication has exact request authority. Review its original enrollment before manual withdrawal.");
  }
  const source = await tx.tutee.findUniqueOrThrow({ where: { id: input.sourceTuteeId }, select: { createdAt: true } });
  await syncContinuationPlanMembership(tx, { ...input, legacySourceTuteeId: input.sourceTuteeId, joinedAt: source.createdAt, releasedAt: now }, now);
}


/**
 * Before an already-confirmed pairing moves to a new recurring slot starting at
 * `effectiveFrom`, durably materialize any missing upcoming regular sessions on
 * its current slot before `effectiveFrom` so kept sessions survive the edit and
 * retain live room/participant occupancy until they pass.
 *
 * Caller already holds `program:period` and `planned-room-schedule`; this helper
 * acquires only `session-planning` (preserving canonical lock order, no User locks).
 */
export async function materializePreCutoverPlansForPairings(
  tx: TransactionDb,
  pairingIds: readonly string[],
  effectiveFrom: string,
  now = new Date(),
) {
  if (!pairingIds.length) return;
  await lockSessionPlanning(tx);
  const timeZone = await getProgramTimeZone(tx);
  const weeks = planningWeeks(now, timeZone);
  const lastKeptDate = addPlanningDays(effectiveFrom, -1);
  if (lastKeptDate < weeks.start) return;

  const superseded = await supersededPairingIds(tx);
  const rows = await tx.pairing.findMany({
    where: {
      id: { in: [...pairingIds], notIn: superseded },
      term: { active: true },
      tutor: { status: "ACTIVE" },
      scheduleConfirmed: true,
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
  if (!rows.length) return;

  const overrides = await tx.schoolCalendarDay.findMany();
  const computation: PlanningComputation = {
    calendar: createSchoolCalendarSnapshot(overrides),
    parseDateTime: createProgramDateTimeParser(),
    tutoringPauses: await pauseRanges(tx),
    refreshSchedules: await readSessionRefreshSchedules(tx),
  };
  const semanticPauses = tutoringPauseSemanticRanges(
    computation.tutoringPauses ?? [],
  );
  const evidencePairingIds = await pairingEvidenceIds(
    tx,
    rows.map((row) => row.id),
  );
  const publicationRoster = await readRecordedOccurrences(
    tx, evidencePairingIds, weeks.start, lastKeptDate,
  );
  const continuationPairingIds = await readContinuationPairingIds(
    tx,
    evidencePairingIds,
  );
  const successorRows = await tx.pairingExecutionSuccessor.findMany({
    where: { sourcePairingId: { in: evidencePairingIds } },
  });
  for (;;) {
    const before = continuationPairingIds.size;
    for (const successor of successorRows)
      if (continuationPairingIds.has(successor.sourcePairingId))
        continuationPairingIds.add(successor.targetPairingId);
    if (before === continuationPairingIds.size) break;
  }

  for (const entry of pairingEntries(rows)) {
    const primary = entry.primary;
    if (
      entry.groupStatus === "needsRepair" ||
      entry.groupStatus === "awaiting" ||
      !primary.scheduleConfirmed ||
      !primary.tutees.length ||
      primary.startMin > 1395
    )
      continue;
    const prefix = `regular:${primary.termId}:${entry.id}:`;
    const scheduleHash = fingerprint([
      primary.dayOfWeek,
      primary.startMin,
      primary.roomId,
      ...(primary.scheduleEffectiveFrom ? [primary.scheduleEffectiveFrom] : []),
      timeZone,
      computation.calendar.semanticDays(),
      ...(semanticPauses.length ? [semanticPauses] : []),
    ]);
    const rosterHash = fingerprint(
      entry.pairings.map((row) => [
        row.id,
        row.subject,
        row.tutees.map((item) => item.tuteeId).sort(),
      ]),
    );
    const currentPairingIds = entry.pairings.map((row) => row.id);
    const predecessors = (
      await pairingEvidenceIds(tx, currentPairingIds)
    ).filter((id) => !currentPairingIds.includes(id));
    const inheritedDates = new Set(
      predecessors.length
        ? (
            await tx.sessionPlan.findMany({
              where: {
                assignments: { some: { pairingId: { in: predecessors } } },
                originalDate: { gte: weeks.start, lte: lastKeptDate },
              },
              select: { originalDate: true },
            })
          ).map((row) => row.originalDate)
        : [],
    );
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
            originalDate: { gte: weeks.start, lte: lastKeptDate },
            kind: "REGULAR",
          },
          select: { generationKey: true, sourceScheduleFingerprint: true },
        });
    const candidates: { date: string; generationKey: string }[] = [];
    let termStart: string | undefined;
    let termEnd: string | undefined;
    for (
      let date = weeks.start;
      date <= lastKeptDate;
      date = addPlanningDays(date, 1)
    ) {
      // Never fabricate sessions before an already-pending prior cutover date.
      if (primary.scheduleEffectiveFrom && date < primary.scheduleEffectiveFrom)
        continue;
      if (inheritedDates.has(date)) continue;
      const day = computation.calendar.resolve(date);
      const pausedClosedSource =
        !day.isSchoolDay &&
        isRegularTutoringPaused(date, computation.tutoringPauses ?? []) &&
        (new Date(`${date}T00:00:00Z`).getUTCDay() || 7) === primary.dayOfWeek;
      if (
        !pausedClosedSource &&
        (!day.isSchoolDay || day.effectiveTimetableWeekday !== primary.dayOfWeek)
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
        const continuationKey = `${prefix}${date}:continuation`;
        const previous = publications?.get(continuationKey);
        if (
          previous &&
          previous.sourceScheduleFingerprint !==
            INVALIDATED_SCHEDULE_FINGERPRINT &&
          (await assignmentSourceMatches(tx, previous, undefined, undefined, false, true))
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
        if (latestRevision >= 0 && !latestInvalidated) continue;
        const generationKey =
          latestRevision >= 0 ? `${baseKey}:r${latestRevision + 1}` : baseKey;
        candidates.push({ date, generationKey });
      }
    }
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
        continue;
      }
      if (!isAutoPublicationWindowEligible(window, now)) continue;
      if (
        sessionExceedsRefresh(
          window,
          computation.refreshSchedules?.get(primary.termId),
        )
      )
        continue;
      const planId = randomUUID();
      const cohortId = randomUUID();
      const roster = publicationRoster(entry.pairings, date, window.startsAt);
      if (!roster.length) continue;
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
      const tutoringPaused = isRegularTutoringPaused(
        date,
        computation.tutoringPauses ?? [],
      );
      const schoolSuppressed = !computation.calendar.resolve(date).isSchoolDay;
      let available = !tutoringPaused;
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
          const publication = await readPublicationValidationSnapshot(tx, {
            tutorId: plan.tutorId,
            termId: plan.termId,
            originalDate: plan.originalDate,
            participantIds: roster,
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
        }
      }
      await tx.sessionPlanCohort.create({
        data: {
          id: cohortId,
          planId,
          ...window,
          status: available ? "SCHEDULED" : "CANCELLED",
          sourceInvalidated:
            !available && (!tutoringPaused || schoolSuppressed),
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
    }
  }
}


/**
 * Move an unpassed, unmoved pre-cutover regular session in the kept week onto
 * its pairing's new recurring slot for that same school week.
 * Explicitly agreed reschedules stay protected and are rejected here.
 */
export async function applyNewSessionSchedule(
  db: DomainDb,
  actor: Actor,
  input: Versioned & { cohortId: string },
  now = new Date(),
) {
  return inTransaction(db, async (tx) => {
    await actorAccount(tx, actor, true);
    if (
      !(await precheckPlanningReceipt(tx, actor.id, input.clientKey, [
        "applyNewSchedule",
        input,
      ]))
    ) {
      await loadOwnedTutorCohort(tx, actor, input.cohortId, true);
    }
    await lockPlanningEntry(tx, [actor.id], { policies: ["tutor-policy"] });
    await actorAccount(tx, actor);
    return receipt(tx, actor, input.clientKey, ["applyNewSchedule", input], async () => {
      const cohort = await loadOwnedTutorCohort(tx, actor, input.cohortId);
      await ensureWritable(tx, cohort, input.expectedVersion, now);
      if (
        cohort.plan.kind !== "REGULAR" ||
        cohort.status !== "SCHEDULED" ||
        cohort.rescheduled ||
        cohort.startsAt <= now
      )
        fail(
          "This session cannot be moved to the new schedule.",
          "CONFLICT",
        );
      const cohortParticipants = cohort.plan.participants.filter(
        (person) => person.cohortId === cohort.id && person.status === "SCHEDULED",
      );
      if (
        !cohortParticipants.length ||
        cohortParticipants.some((person) => person.scheduleOverride)
      )
        fail(
          "This session cannot be moved to the new schedule.",
          "CONFLICT",
        );
      const people = cohortParticipants.map((person) => person.tuteeId).sort();
      const pending = await tx.sessionPlanningRequest.findMany({
        where: {
          planId: cohort.planId,
          kind: { not: "EXTRA" },
          status: { in: ["PENDING", "SPLIT_REQUESTED"] },
        },
      });
      if (
        pending.some((row) =>
          ids(row.participantIds).some((id) => people.includes(id)),
        )
      )
        fail(
          "A scheduling request is already open for these learners.",
          "CONFLICT",
        );
      if (!(await sourceIsCurrent(tx, cohort.plan, false)))
        fail(
          "The underlying pairing changed. Reload your schedule before moving this session.",
          "CONFLICT",
        );

      const execution = await tx.sessionPlanExecution.findUnique({
        where: { planId: cohort.planId },
      });
      const mappings = execution
        ? new Map(
            executionAssignments
              .parse(execution.assignments)
              .map((row) => [row.sourcePairingId, row.targetPairingId]),
          )
        : null;
      const sortedAssignments = [...cohort.plan.assignments].sort(
        (a, b) =>
          Number(b.primary) - Number(a.primary) ||
          a.pairingId.localeCompare(b.pairingId),
      );
      const primarySourceId = sortedAssignments[0]?.pairingId;
      const primaryPairingId = primarySourceId
        ? (mappings?.get(primarySourceId) ?? primarySourceId)
        : null;
      const pairing = primaryPairingId
        ? await tx.pairing.findUnique({
            where: { id: primaryPairingId },
            select: {
              dayOfWeek: true,
              startMin: true,
              endMin: true,
              scheduleConfirmed: true,
              roomId: true,
              scheduleEffectiveFrom: true,
            },
          })
        : null;

      const [overrides, tutoringPauses, refreshSchedules, rooms] =
        await Promise.all([
          tx.schoolCalendarDay.findMany(),
          pauseRanges(tx),
          readSessionRefreshSchedules(tx),
          tx.room.findMany({
            orderBy: [{ programOrder: "asc" }, { name: "asc" }, { id: "asc" }],
            select: { id: true, name: true },
          }),
        ]);
      const computation: PlanningComputation = {
        calendar: createSchoolCalendarSnapshot(overrides),
        parseDateTime: createProgramDateTimeParser(),
        tutoringPauses,
        refreshSchedules,
      };
      const roomNameById = new Map(rooms.map((room) => [room.id, room.name]));
      const move = resolveNewScheduleMove(
        {
          ...cohort,
          participants: cohortParticipants,
        },
        pairing ?? undefined,
        computation.calendar,
        tutoringPauses,
        refreshSchedules,
        roomNameById,
        now,
        computation.parseDateTime,
      );
      if (!move)
        fail(
          "This session is no longer eligible to move to the new schedule.",
          "CONFLICT",
        );

      // Validate time, term, refresh cutoff, and participant overlaps once and
      // capture the conflict snapshot so candidate rooms scan in memory in O(1) DB queries.
      const snapshotRef: { current?: ValidationConflictSnapshot } = {};
      await validateTarget(
        tx,
        cohort.plan,
        {
          date: move.date,
          startMin: move.startMin,
          roomId: null,
          online: false,
        },
        people,
        cohort,
        "ALL",
        undefined,
        now,
        computation,
        false,
        undefined,
        "RESCHEDULE",
        false,
        snapshotRef,
      );

      // Resolve non-binding physical room only when the new recurring slot uses a
      // room: prefer the pairing's allocated room, falling back to another free
      // room or null if all classrooms are busy. Roomless pairings stay roomless.
      let resolvedRoomId: string | null = null;
      if (move.roomId !== null) {
        const candidates = [
          ...rooms.filter((room) => room.id === move.roomId),
          ...rooms.filter((room) => room.id !== move.roomId),
        ];
        const conflictSnapshot = snapshotRef.current!;
        for (const room of candidates) {
          if (!candidateRoomHasConflict(conflictSnapshot, room.id)) {
            resolvedRoomId = room.id;
            break;
          }
        }
      }

      const targetWindow = plannedWindow(
        {
          date: move.date,
          startMin: move.startMin,
          roomId: resolvedRoomId,
          online: false,
        },
        cohort.plan.timeZone,
        computation.parseDateTime,
      );
      const sourceRoster = cohort.plan.participants.filter(
        (person) =>
          person.cohortId === cohort.id &&
          (person.status === "SCHEDULED" ||
            person.calendarSuppressed ||
            person.tutoringPauseSuppressed),
      );
      const movesWholeCohort =
        sourceRoster.length > 0 &&
        sourceRoster.every((person) => people.includes(person.tuteeId));
      const shared = await tx.sessionPlanCohort.findFirst({
        where: {
          planId: cohort.planId,
          date: targetWindow.date,
          startMin: targetWindow.startMin,
          endMin: targetWindow.endMin,
          roomId: targetWindow.roomId,
          online: false,
          status: "SCHEDULED",
          id: { not: cohort.id },
        },
      });
      const updated =
        movesWholeCohort && !shared
          ? await tx.sessionPlanCohort.update({
              where: { id: cohort.id },
              data: {
                date: targetWindow.date,
                startMin: targetWindow.startMin,
                endMin: targetWindow.endMin,
                startsAt: targetWindow.startsAt,
                endsAt: targetWindow.endsAt,
                roomId: targetWindow.roomId,
                online: false,
                version: { increment: 1 },
              },
            })
          : shared
            ? await tx.sessionPlanCohort.update({
                where: { id: shared.id },
                data: { version: { increment: 1 } },
              })
            : await tx.sessionPlanCohort.create({
                data: {
                  planId: cohort.planId,
                  date: targetWindow.date,
                  startMin: targetWindow.startMin,
                  endMin: targetWindow.endMin,
                  startsAt: targetWindow.startsAt,
                  endsAt: targetWindow.endsAt,
                  roomId: targetWindow.roomId,
                  online: false,
                  rescheduled: false,
                },
              });
      // Every effective clock/room/cohort change must advance participant.version
      // so tutee calendar subscriptions emit a monotonically increasing SEQUENCE,
      // even when the cohort is updated in place (updated.id === cohort.id).
      for (const tuteeId of people) {
        await tx.sessionPlanParticipant.update({
          where: { planId_tuteeId: { planId: cohort.planId, tuteeId } },
          data: {
            ...(updated.id !== cohort.id ? { cohortId: updated.id } : {}),
            version: { increment: 1 },
          },
        });
      }
      const timeChanged =
        cohort.date !== targetWindow.date ||
        cohort.startMin !== targetWindow.startMin ||
        cohort.endMin !== targetWindow.endMin ||
        cohort.startsAt.getTime() !== targetWindow.startsAt.getTime() ||
        cohort.endsAt.getTime() !== targetWindow.endsAt.getTime();
      if (updated.id !== cohort.id) {
        const remaining = await tx.sessionPlanParticipant.count({
          where: { cohortId: cohort.id, status: "SCHEDULED" },
        });
        if (remaining === 0) {
          await tx.sessionPlanCohort.update({
            where: { id: cohort.id },
            data: { status: "CANCELLED", version: { increment: 1 } },
          });
          await reconcileCohortPendingRequests(tx, cohort.id, now);
        }
        const notifiedRemovalReviewTuteeIds = new Set<string>();
        await reconcileCohortExcuses(tx, {
          cohortId: cohort.id,
          tuteeIds: people,
          reason: "Session moved to the new weekly schedule.",
          now,
          notifiedRemovalReviewTuteeIds,
        });
        if (shared) {
          await reconcileCohortExcuses(tx, {
            cohortId: shared.id,
            tuteeIds: people,
            includeRejected: true,
            reason: "Session moved to a shared cohort on the new weekly schedule.",
            now,
            notifiedRemovalReviewTuteeIds,
          });
        }
      } else {
        if (timeChanged) {
          await reconcileCohortExcuses(tx, {
            cohortId: cohort.id,
            includeRejected: true,
            reason: "Session moved to the new weekly schedule.",
            now,
          });
        }
        if (updated.startsAt.getTime() < cohort.startsAt.getTime()) {
          await reconcileCohortPendingRequests(tx, cohort.id, now);
        }
      }
      const currentPlan = await tx.sessionPlan.findUniqueOrThrow({
        where: { id: cohort.planId },
        include: planInclude,
      });
      await notifyPlanChange(
        tx,
        currentPlan,
        updated,
        "schedule_updated",
        cohort.startsAt,
        people,
      );
      await recordDomainAudit(tx, {
        operation: "sessionPlanning.appliedNewSchedule",
        entity: "SessionPlanCohort",
        entityId: updated.id,
        action: "Session planning: appliedNewSchedule",
      });
      return {
        id: updated.id,
        cohortId: updated.id,
        version: updated.version,
        date: updated.date,
        startMin: updated.startMin,
        endMin: updated.endMin,
        roomId: updated.roomId,
      };
    });
  });
}
