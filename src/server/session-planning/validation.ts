import { plannedWindow, type PlanningTime, SESSION_REFRESH_BOUNDARY_ERROR } from "~/lib/session-planning";
import { participantKeys, createParticipantOverlapChecker, participantsOverlap } from "./participants";
import { readOverlappingCohorts, readOverlappingHolds } from "./conflict-reads";
import { evaluateOrdinaryCohorts } from "./room-occupancy";
import { readSessionRefreshSchedules, sessionExceedsRefresh, sessionRefreshSuppressed, readSessionRequestSources, isPendingOfferHoldLive } from "./refresh-boundary";
import type { PublicationValidationSnapshot } from "./publication-validation";
import { storedCalendarDateKey } from "~/lib/program-time";
import { createSchoolCalendarSnapshot } from "~/lib/school-calendar";
import { isRegularTutoringPaused } from "~/lib/tutoring-policy";
import type { TransactionDb } from "~/server/transactions";
import { getProgramTimeZone } from "~/server/program/time-zone-reader";
import { supersededPairingIds, executionAssignments, pairingEvidenceIds } from "~/server/participant-execution";
import { fail, type ValidationPlan, type Cohort, type PlanningComputation, ids, INVALIDATED_SCHEDULE_FINGERPRINT, lockSessionPlanning } from "./core";
import { pauseRanges } from "./pause-policy";
import { resolvePlanningTimetableDay } from "./schedule-calc";


async function resolveExecutionPairingIds(
  tx: TransactionDb,
  sourcePairingIds: readonly string[],
): Promise<Map<string, string>> {
  const uniqueSources = [...new Set(sourcePairingIds)];
  const resolved = new Map<string, string>();
  if (!uniqueSources.length) return resolved;
  const successorBySource = new Map<string, string>();
  let frontier = uniqueSources;
  const queried = new Set<string>();
  while (frontier.length) {
    const batch = frontier.filter((id) => !queried.has(id));
    if (!batch.length) break;
    for (const id of batch) queried.add(id);
    const rows = await tx.pairingExecutionSuccessor.findMany({
      where: { sourcePairingId: { in: batch } },
      select: { sourcePairingId: true, targetPairingId: true },
    });
    const next: string[] = [];
    for (const row of rows) {
      successorBySource.set(row.sourcePairingId, row.targetPairingId);
      if (!queried.has(row.targetPairingId)) next.push(row.targetPairingId);
    }
    frontier = next;
  }
  for (const sourceId of uniqueSources) {
    const seen = new Set<string>();
    let current = sourceId;
    for (;;) {
      if (seen.has(current))
        fail("Assignment execution needs review.", "CONFLICT");
      seen.add(current);
      const next = successorBySource.get(current);
      if (!next) {
        resolved.set(sourceId, current);
        break;
      }
      current = next;
    }
  }
  return resolved;
}


export type ValidationConflictSnapshot = {
  window: ReturnType<typeof plannedWindow>;
  reusablePlanId: string | undefined;
  sourceId: string;
  currentParentRequestId: string | null;
  currentRequestKind: string | null;
  cohorts: {
    id: string;
    planId: string;
    startsAt: Date;
    endsAt: Date;
    roomId: string | null;
    online: boolean;
  }[];
  holds: {
    parentRequestId: string | null;
    kind: string;
    offerStartsAt: Date;
    offerEndsAt: Date;
    offerRoomId: string | null;
    offerOnline: boolean;
  }[];
  recurringRoomIds: Set<string>;
};


export function candidateRoomHasConflict(
  snapshot: ValidationConflictSnapshot,
  candidateRoomId: string,
): boolean {
  for (const cohort of snapshot.cohorts) {
    if (
      cohort.planId === snapshot.reusablePlanId &&
      cohort.id !== snapshot.sourceId &&
      cohort.startsAt.getTime() === snapshot.window.startsAt.getTime() &&
      cohort.endsAt.getTime() === snapshot.window.endsAt.getTime() &&
      cohort.roomId === candidateRoomId &&
      cohort.online === snapshot.window.online
    )
      continue;
    if (cohort.roomId === candidateRoomId) return true;
  }
  for (const hold of snapshot.holds) {
    if (
      snapshot.currentParentRequestId &&
      snapshot.currentParentRequestId === hold.parentRequestId &&
      snapshot.currentRequestKind === hold.kind &&
      hold.offerStartsAt.getTime() === snapshot.window.startsAt.getTime() &&
      hold.offerEndsAt.getTime() === snapshot.window.endsAt.getTime() &&
      hold.offerRoomId === candidateRoomId &&
      hold.offerOnline === snapshot.window.online
    )
      continue;
    if (hold.offerRoomId === candidateRoomId) return true;
  }
  return snapshot.recurringRoomIds.has(candidateRoomId);
}


export async function validateTarget(
  tx: TransactionDb,
  plan: ValidationPlan,
  time: PlanningTime,
  participantIds: string[],
  source: Cohort,
  scope: string,
  excludeRequestId?: string,
  now = new Date(),
  computation?: PlanningComputation,
  sharingSource = false,
  publication?: PublicationValidationSnapshot,
  previewKind?: "RESCHEDULE" | "EXTRA",
  checkRoomOccupancy = false,
  captureSnapshot?: { current?: ValidationConflictSnapshot },
  previewParentRequestId?: string,
) {
  let window: ReturnType<typeof plannedWindow>;
  try {
    window = plannedWindow(time, plan.timeZone, computation?.parseDateTime);
  } catch {
    return fail("Choose a valid 45-minute time in the program timezone.");
  }
  if (window.startsAt <= now)
    fail("The proposed lesson must start in the future.");
  const refreshSchedules = computation?.refreshSchedules ?? await readSessionRefreshSchedules(tx);
  if (sessionExceedsRefresh(window, refreshSchedules.get(plan.termId)))
    fail(SESSION_REFRESH_BOUNDARY_ERROR, "CONFLICT");
  if (
    (plan.term.startDate &&
      time.date < storedCalendarDateKey(plan.term.startDate)) ||
    (plan.term.endDate &&
      time.date > storedCalendarDateKey(plan.term.endDate))
  )
    fail("Choose a date within this program period.");
  if (
    window.roomId &&
    !(publication
      ? publication.roomExists
      : await tx.room.findUnique({ where: { id: window.roomId } }))
  ) {
    // Room assignments are non-binding: a removed room falls back to an unassigned space
    // rather than blocking scheduling, while room-preference previews skip missing rooms.
    if (checkRoomOccupancy) fail("That room no longer exists.", "CONFLICT");
    window = { ...window, roomId: null };
  }
  const currentRequest = excludeRequestId
    ? await tx.sessionPlanningRequest.findUnique({
        where: { id: excludeRequestId },
      })
    : null;
  const effectiveKind = currentRequest?.kind ?? previewKind;
  const effectiveParentRequestId =
    currentRequest?.parentRequestId ?? previewParentRequestId ?? null;
  // Only children of one explicit split-extra request share an extra root. An
  // ordinary sibling cohort is never spare capacity for a new extra lesson.
  const sharedExtra =
    effectiveKind === "EXTRA" && effectiveParentRequestId
      ? await tx.sessionPlan.findUnique({
          where: { generationKey: `extra:${effectiveParentRequestId}` },
          select: { id: true },
        })
      : null;
  const reusablePlanId =
    effectiveKind === "EXTRA" ? sharedExtra?.id : plan.id;
  // Only initial publication supplies a snapshot: its new cohort UUID has not
  // been inserted, so it cannot already own participants or a pending request.
  // Pairing-backed extra previews also pass an empty synthetic source ID.
  const sourceRoster =
    publication || !source.id
      ? []
      : await tx.sessionPlanParticipant.findMany({
          where: { cohortId: source.id, status: "SCHEDULED" },
          select: { tuteeId: true },
        });
  const mayReleaseSource =
    effectiveKind !== "EXTRA" &&
    // ALL captures its request's original audience. A later continuation can
    // leave someone at the source, so only actual roster coverage vacates it.
    // Initial publication validates a synthetic source without participants.
    (sourceRoster.length
      ? sourceRoster.every((person) => participantIds.includes(person.tuteeId))
      : scope === "ALL");
  // Enrollment/default reconciliation can share the unchanged physical lesson
  // without acquiring a request's authority to vacate its existing roster.
  const mayShareSource =
    sharingSource &&
    source.startsAt.getTime() === window.startsAt.getTime() &&
    source.endsAt.getTime() === window.endsAt.getTime() &&
    source.roomId === window.roomId &&
    source.online === window.online;
  const cohorts =
    publication?.cohorts ??
    (await readOverlappingCohorts(tx, window.startsAt, window.endsAt));
  const holds =
    publication?.holds ??
    (await readOverlappingHolds(
      tx,
      window.startsAt,
      window.endsAt,
      excludeRequestId,
      now,
    ));
  // Retain the authoritative calendar read here; publication's earlier snapshot
  // is only reused for enumeration and reconciliation calculations.
  const timetable =
    publication?.timetable ??
    resolvePlanningTimetableDay(
      time.date,
      await tx.schoolCalendarDay.findMany(),
    );
  const weekday = new Date(`${time.date}T00:00:00Z`).getUTCDay() || 7;
  const recurring = isRegularTutoringPaused(time.date, computation?.tutoringPauses ?? await pauseRanges(tx)) ? [] :
    publication?.recurring ??
    (!timetable.isSchoolDay
      ? []
      : await tx.pairing.findMany({
          where: {
            id: { notIn: await supersededPairingIds(tx) },
            termId: plan.termId,
            scheduleConfirmed: true,
            OR: [
              { scheduleEffectiveFrom: null },
              { scheduleEffectiveFrom: { lte: time.date } },
            ],
            dayOfWeek: timetable.effectiveTimetableWeekday ?? weekday,
            startMin: { lt: window.endMin },
          },
          include: { tutees: { select: { tuteeId: true } } },
        }));
  const execution =
    publication || !plan.id
      ? null
      : await tx.sessionPlanExecution.findUnique({ where: { planId: plan.id } });
  const originalPeople = execution ? await tx.sessionPlanParticipant.findMany({ where: { planId: plan.id, tuteeId: { in: participantIds } }, select: { id: true, tuteeId: true } }) : [];
  const peopleExecution = execution ? await tx.sessionParticipantExecution.findMany({ where: { participantId: { in: originalPeople.map((row) => row.id) } } }) : [];
  const actorTutorId = execution?.tutorId ?? plan.tutorId;
  const actorStudentIds = participantIds.map((id) => peopleExecution.find((mapping) => originalPeople.some((person) => person.id === mapping.participantId && person.tuteeId === id))?.tuteeId ?? id);
  const actorPairingIds = execution ? executionAssignments.parse(execution.assignments).map((row) => row.targetPairingId) : plan.assignments.map((row) => row.pairingId);
  const keys =
    publication?.keys ??
    (await participantKeys(
      tx,
      [
        ...new Set([
          actorTutorId,
          ...cohorts.map((row) => row.plan.tutorId),
          ...holds.map((row) => row.plan.tutorId),
          ...recurring.map((row) => row.tutorId),
        ]),
      ],
      [
        ...new Set([
          ...actorStudentIds,
          ...cohorts.flatMap((row) =>
            row.participants.map((person) => person.tuteeId),
          ),
          ...holds.flatMap((row) => ids(row.participantIds)),
          ...recurring.flatMap((row) =>
            row.tutees.map((person) => person.tuteeId),
          ),
        ]),
      ],
    ));
  // Reuse this operation's current execution party, not its immutable original
  // evidence actors, when comparing all freshly read commitments.
  const participantsOverlap = createParticipantOverlapChecker(
    keys,
    actorTutorId,
    actorStudentIds,
  );
  for (const cohort of cohorts) {
    if (
      !cohort.participants.length ||
      (cohort.id === source.id && (mayReleaseSource || mayShareSource))
    )
      continue;
    if (
      cohort.planId === reusablePlanId &&
      cohort.id !== source.id &&
      cohort.startsAt.getTime() === window.startsAt.getTime() &&
      cohort.endsAt.getTime() === window.endsAt.getTime() &&
      cohort.roomId === window.roomId &&
      cohort.online === window.online
    )
      continue;
    if (
      (checkRoomOccupancy && window.roomId && cohort.roomId === window.roomId) ||
      participantsOverlap(
        cohort.plan.tutorId,
        cohort.participants.map((row) => row.tuteeId),
      )
    )
      fail(
        "That time conflicts with another tutor, learner or room commitment.",
        "CONFLICT",
      );
  }
  // An original booking remains real when only part of its cohort may move.
  if (
    !mayReleaseSource &&
    !mayShareSource &&
    source.status === "SCHEDULED" &&
    sourceRoster.length > 0 &&
    source.startsAt < window.endsAt &&
    source.endsAt > window.startsAt
  )
    fail(
      "The tutor still needs the original session window. Choose a nonoverlapping time.",
      "CONFLICT",
    );
  for (const hold of holds) {
    const offer = hold.offers.find((row) => row.id === hold.currentOfferId);
    if (
      effectiveParentRequestId &&
      effectiveParentRequestId === hold.parentRequestId &&
      effectiveKind === hold.kind &&
      offer?.startsAt.getTime() === window.startsAt.getTime() &&
      offer.endsAt.getTime() === window.endsAt.getTime() &&
      offer.roomId === window.roomId &&
      offer.online === window.online
    )
      continue;
    if (
      offer?.startsAt &&
      offer.startsAt < window.endsAt &&
      offer.endsAt > window.startsAt &&
      ((checkRoomOccupancy && window.roomId && offer.roomId === window.roomId) ||
        participantsOverlap(
          hold.plan.tutorId,
          ids(hold.participantIds),
        ))
    )
      fail(
        "That time is held by another pending scheduling request.",
        "CONFLICT",
      );
  }
  // Recurring room bans and allowed-slot restrictions govern weekly pairing
  // scheduling only; one-off dated sessions and reschedules treat room assignments as non-binding.
  const recurringCandidates = recurring.filter((pairing) => {
    if (pairing.startMin + 45 <= window.startMin) return false;
    const own =
      actorPairingIds.includes(pairing.id) &&
      time.date === plan.originalDate;
    return !(own && (mayReleaseSource || mayShareSource));
  });
  // Keep all regular exceptions, including cancellations/moves, but exclude
  // source-invalidated plans awaiting :r1 regeneration so live recurring slots
  // still participate in conflict detection. Bound SQL parameters without one
  // round trip per recurring candidate; the scheduling fence is still held.
  const materialized = publication?.materialized ?? new Set<string>();
  for (
    let offset = 0;
    !publication && offset < recurringCandidates.length;
    offset += 500
  ) {
    const assignments = await tx.sessionPlanAssignment.findMany({
      where: {
        pairingId: {
          in: await pairingEvidenceIds(tx, recurringCandidates.slice(offset, offset + 500).map((row) => row.id)),
        },
        plan: {
          originalDate: time.date,
          kind: "REGULAR",
          sourceScheduleFingerprint: { not: INVALIDATED_SCHEDULE_FINGERPRINT },
        },
      },
      select: { pairingId: true },
    });
    const resolvedAssignments = await resolveExecutionPairingIds(
      tx,
      assignments.map((assignment) => assignment.pairingId),
    );
    for (const assignment of assignments) {
      const targetId = resolvedAssignments.get(assignment.pairingId);
      if (targetId) materialized.add(targetId);
    }
  }
  // Unmaterialized recurrence must participate too; a dated exception replaces its own default.
  const recurringRoomIds = new Set<string>();
  for (const pairing of recurringCandidates) {
    if (materialized.has(pairing.id)) continue;
    if (pairing.roomId) recurringRoomIds.add(pairing.roomId);
    if (
      (checkRoomOccupancy && window.roomId && pairing.roomId === window.roomId) ||
      participantsOverlap(
        pairing.tutorId,
        pairing.tutees.map((row) => row.tuteeId),
      )
    )
      fail("That time conflicts with a recurring assignment.", "CONFLICT");
  }
  if (captureSnapshot) {
    captureSnapshot.current = {
      window,
      reusablePlanId,
      sourceId: source.id,
      currentParentRequestId: effectiveParentRequestId,
      currentRequestKind: effectiveKind ?? null,
      cohorts: cohorts
        .filter(
          (cohort) =>
            cohort.participants.length > 0 &&
            !(cohort.id === source.id && (mayReleaseSource || mayShareSource)),
        )
        .map((cohort) => ({
          id: cohort.id,
          planId: cohort.planId,
          startsAt: cohort.startsAt,
          endsAt: cohort.endsAt,
          roomId: cohort.roomId,
          online: cohort.online,
        })),
      holds: holds.flatMap((hold) => {
        const offer = hold.offers.find((row) => row.id === hold.currentOfferId);
        if (!offer?.startsAt || !(offer.startsAt < window.endsAt && offer.endsAt > window.startsAt))
          return [];
        return [{
          parentRequestId: hold.parentRequestId,
          kind: hold.kind,
          offerStartsAt: offer.startsAt,
          offerEndsAt: offer.endsAt,
          offerRoomId: offer.roomId,
          offerOnline: offer.online,
        }];
      }),
      recurringRoomIds,
    };
  }
  return window;
}


/** Extend the existing recurring allocator with dated exceptions/holds. The caller
 * still owns ordinary weekly conflict checks and must hold this shared fence. */
export async function assertSessionPlanningWeeklyAvailable(
  tx: TransactionDb,
  schedule: {
    tutorId: string;
    termId: string;
    dayOfWeek: number;
    startMin: number;
    roomId?: string | null;
    excludePairingIds?: readonly string[];
    tuteeIds?: readonly string[];
    preservedPlanIds?: readonly string[];
    effectiveFrom?: string | null;
  },
  now = new Date(),
) {
  await lockSessionPlanning(tx);
  if (schedule.startMin < 0 || schedule.startMin > 1395)
    return fail("Choose a 45-minute planned session within one school date.");
  const overrides = await tx.schoolCalendarDay.findMany();
  const timeZone = await getProgramTimeZone(tx);
  const excluded = new Set(await pairingEvidenceIds(tx, schedule.excludePairingIds ?? []));
  const term = await tx.term.findUniqueOrThrow({
    where: { id: schedule.termId },
  });
  // Inactive historical periods never publish future weekly sessions and must
  // not collide with live dated commitments from a newer active period.
  if (term.active === false) return;
  const calendar = createSchoolCalendarSnapshot(overrides);
  const tutoringPauses = await pauseRanges(tx);
  const refreshSchedules = await readSessionRefreshSchedules(tx);
  const scheduledRefresh = refreshSchedules.get(schedule.termId);
  let termStart: string | undefined;
  let termEnd: string | undefined;
  const applies = (date: string) => {
    const day = calendar.resolve(date);
    if (
      !(
        day.isSchoolDay &&
        !isRegularTutoringPaused(date, tutoringPauses) &&
        day.effectiveTimetableWeekday === schedule.dayOfWeek &&
        (!schedule.effectiveFrom || date >= schedule.effectiveFrom) &&
        (!term.startDate ||
          date >= (termStart ??= storedCalendarDateKey(term.startDate))) &&
        (!term.endDate ||
          date <= (termEnd ??= storedCalendarDateKey(term.endDate)))
      )
    )
      return false;
    if (scheduledRefresh?.state !== "SCHEDULED") return true;
    try {
      return !sessionRefreshSuppressed(
        plannedWindow(
          { date, startMin: schedule.startMin, online: false },
          timeZone,
        ),
        scheduledRefresh,
        now,
      );
    } catch {
      return false;
    }
  };
  const cohorts = await tx.sessionPlanCohort.findMany({
    where: { status: "SCHEDULED", startsAt: { gt: now } },
    include: {
      plan: { include: { assignments: true } },
      participants: {
        where: { status: "SCHEDULED" },
        select: { tuteeId: true, scheduleOverride: true },
      },
    },
    take: 5001,
  });
  if (cohorts.length > 5000)
    return fail(
      "Too many dated commitments to safely review this weekly change.",
      "CONFLICT",
    );
  const requests = await tx.sessionPlanningRequest.findMany({
    where: { status: "PENDING", kind: { not: "CANCEL" } },
    include: { plan: true, offers: true },
    take: 5001,
  });
  if (requests.length > 5000)
    return fail(
      "Too many pending offers to safely review this weekly change.",
      "CONFLICT",
    );
  const requestSources = await readSessionRequestSources(tx, requests);
  const planIds = [...new Set([...cohorts.map((row) => row.planId), ...requests.map((row) => row.planId)])];
  const executions = await tx.sessionPlanExecution.findMany({ where: { planId: { in: planIds } } });
  const originalPeople = executions.length ? await tx.sessionPlanParticipant.findMany({ where: { planId: { in: executions.map((row) => row.planId) } }, select: { id: true, planId: true, tuteeId: true } }) : [];
  const learnerExecutions = originalPeople.length ? await tx.sessionParticipantExecution.findMany({ where: { participantId: { in: originalPeople.map((row) => row.id) } } }) : [];
  const learner = (planId: string, sourceId: string) => learnerExecutions.find((mapping) => originalPeople.some((row) => row.id === mapping.participantId && row.planId === planId && row.tuteeId === sourceId))?.tuteeId ?? sourceId;
  for (const cohort of cohorts) {
    cohort.plan.tutorId = executions.find((row) => row.planId === cohort.planId)?.tutorId ?? cohort.plan.tutorId;
    for (const person of cohort.participants) person.tuteeId = learner(cohort.planId, person.tuteeId);
  }
  for (const request of requests) {
    request.plan.tutorId = executions.find((row) => row.planId === request.planId)?.tutorId ?? request.plan.tutorId;
    request.participantIds = ids(request.participantIds).map((id) => learner(request.planId, id));
  }
  const keys = await participantKeys(
    tx,
    [
      ...new Set([
        schedule.tutorId,
        ...cohorts.map((row) => row.plan.tutorId),
        ...requests.map((row) => row.plan.tutorId),
      ]),
    ],
    [
      ...new Set([
        ...(schedule.tuteeIds ?? []),
        ...cohorts.flatMap((row) =>
          row.participants.map((person) => person.tuteeId),
        ),
        ...requests.flatMap((row) => ids(row.participantIds)),
      ]),
    ],
  );
  const candidateCohorts = cohorts.filter((cohort) => {
    if (schedule.preservedPlanIds?.includes(cohort.planId)) return false;
    if (
      !cohort.participants.length ||
      cohort.refreshSuppressed ||
      sessionRefreshSuppressed(
        cohort,
        refreshSchedules.get(cohort.plan.termId),
        now,
      ) ||
      cohort.startMin >= schedule.startMin + 45 ||
      cohort.endMin <= schedule.startMin ||
      !applies(cohort.date)
    )
      return false;
    if (
      cohort.plan.originalDate === cohort.date &&
      cohort.plan.assignments.length &&
      cohort.plan.assignments.every((row) => excluded.has(row.pairingId))
    )
      return false;
    return true;
  });
  const ordinaryStatus = await evaluateOrdinaryCohorts(
    tx,
    candidateCohorts,
    calendar,
    excluded,
    executions,
  );
  for (const cohort of candidateCohorts) {
    const status = ordinaryStatus.get(cohort.id);
    if (status) {
      const overrideTutees = cohort.participants
        .filter((person) => person.scheduleOverride)
        .map((person) => person.tuteeId);
      const ordinaryTutees = status.scheduleLive
        ? cohort.participants
            .filter(
              (person) =>
                !person.scheduleOverride &&
                status.liveOrdinaryTuteeIds.has(person.tuteeId),
            )
            .map((person) => person.tuteeId)
        : [];
      const hasLiveSchedule = overrideTutees.length > 0 || status.scheduleLive;
      const hasLiveRoom = overrideTutees.length > 0 || status.roomLive;
      if (!hasLiveSchedule) continue;
      if (
        (hasLiveRoom && schedule.roomId && schedule.roomId === cohort.roomId) ||
        participantsOverlap(
          keys,
          schedule.tutorId,
          schedule.tuteeIds ?? [],
          cohort.plan.tutorId,
          [...overrideTutees, ...ordinaryTutees],
        )
      )
        return fail(
          "The weekly change conflicts with an agreed dated session.",
          "CONFLICT",
        );
      continue;
    }
    if (
      (schedule.roomId && schedule.roomId === cohort.roomId) ||
      participantsOverlap(
        keys,
        schedule.tutorId,
        schedule.tuteeIds ?? [],
        cohort.plan.tutorId,
        cohort.participants.map((person) => person.tuteeId),
      )
    )
      return fail(
        "The weekly change conflicts with an agreed dated session.",
        "CONFLICT",
      );
  }
  for (const request of requests) {
    if (schedule.preservedPlanIds?.includes(request.planId)) continue;
    const offer = request.offers.find(
      (row) => row.id === request.currentOfferId,
    );
    if (
      !offer ||
      !isPendingOfferHoldLive({
        requestKind: request.kind,
        offer,
        source: requestSources.get(request.cohortId),
        termId: request.plan.termId,
        schedules: refreshSchedules,
        now,
      }) ||
      offer.startMin >= schedule.startMin + 45 ||
      offer.endMin <= schedule.startMin ||
      !applies(offer.date)
    )
      continue;
    if (
      (schedule.roomId && offer.roomId === schedule.roomId) ||
      participantsOverlap(
        keys,
        schedule.tutorId,
        schedule.tuteeIds ?? [],
        request.plan.tutorId,
        ids(request.participantIds),
      )
    )
      return fail(
        "The weekly change conflicts with a pending dated offer.",
        "CONFLICT",
      );
  }
}
