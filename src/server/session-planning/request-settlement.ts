import { randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import type { Prisma } from "../../../generated/prisma";
import { isExtraSourcePlan, type PlanningTime, PARTICIPANT_TUTEE_POLICY_REQUIRED_ERROR, assignmentRoster, responseDeadline } from "~/lib/session-planning";
import { effectiveOfferCutoffAt, sessionRefreshSuppressed, readSessionRefreshSchedules, sessionExceedsRefresh } from "./refresh-boundary";
import { isRegularTutoringPaused } from "~/lib/tutoring-policy";
import type { TransactionDb } from "~/server/transactions";
import { getProgramTimingSettings } from "~/server/program/timing-settings-reader";
import { sessionResponseWindowMs } from "~/lib/program-timing";
import { executionPairingId, executionResponseOwnerIds, executionAssignments } from "~/server/participant-execution";
import { requestInclude, ids, fail, type Request, type NoticePlan, audit, lockSessionPlanning } from "./core";
import { pauseRanges, offerRequiresExplicitAgreement } from "./pause-policy";
import { recipients } from "./recipients";
import { resolvePlanningTimetableDay, cohortTimetableWeekdayMatchesPlan } from "./schedule-calc";
import { loadCohort, reloadRequest, affirmativeResponseProvenance } from "./loaders";
import { notice, isValidResponseWindowHours } from "./notices";
import { sourceIsCurrent, reconcileCohortExcuses } from "./source-currency";
import { validateTarget } from "./validation";


export async function sourceStatusAllowsRequest(
  tx: TransactionDb,
  source: Awaited<ReturnType<typeof loadCohort>>,
  requestKind: string,
  participantIds?: readonly string[],
): Promise<boolean> {
  if (source.status === "SCHEDULED") return true;
  if (source.status === "RECORDED" || requestKind === "CANCEL") return false;
  const scopedParticipants = source.plan.participants.filter(
    (person) =>
      person.cohortId === source.id &&
      (!participantIds || participantIds.includes(person.tuteeId)),
  );
  // Every requested learner must still belong to this cancelled source cohort
  // (e.g. a learner moved off via applyNewSessionSchedule must not inherit a
  // remaining suppressed co-tutee's holiday/pause eligibility).
  if (
    participantIds &&
    (!participantIds.length ||
      !participantIds.every((id) =>
        scopedParticipants.some((person) => person.tuteeId === id),
      ))
  ) {
    return false;
  }
  if (
    requestKind === "EXTRA" &&
    isExtraSourcePlan(source.plan) &&
    !source.sourceInvalidated &&
    !source.refreshSuppressed &&
    scopedParticipants.length > 0
  ) {
    return true;
  }
  const sourceCalendar = resolvePlanningTimetableDay(
    source.date,
    await tx.schoolCalendarDay.findMany(),
  );
  const primaryAssignment =
    source.plan.assignments.find((row) => row.primary) ??
    source.plan.assignments[0];
  const sourcePairing = primaryAssignment
    ? await tx.pairing.findUnique({
        where: {
          id: await executionPairingId(tx, primaryAssignment.pairingId),
        },
        select: { dayOfWeek: true, scheduleEffectiveFrom: true },
      })
    : null;
  const sourcePreCutover = Boolean(
    sourcePairing?.scheduleEffectiveFrom &&
      source.plan.originalDate < sourcePairing.scheduleEffectiveFrom &&
      source.date < sourcePairing.scheduleEffectiveFrom,
  );
  const calendarSuppressed =
    (source.sourceInvalidated ||
      (participantIds
        ? scopedParticipants.every((person) => person.calendarSuppressed)
        : scopedParticipants.some((person) => person.calendarSuppressed))) &&
    source.plan.kind === "REGULAR" &&
    !source.rescheduled &&
    (!sourceCalendar.isSchoolDay ||
      !cohortTimetableWeekdayMatchesPlan(
        sourceCalendar.effectiveTimetableWeekday,
        source.date,
        source.plan.originalDate,
        sourcePairing?.dayOfWeek,
        sourcePreCutover,
      ));
  if (calendarSuppressed) return true;
  const tutoringPauseSuppressed =
    (participantIds
      ? scopedParticipants.every((person) => person.tutoringPauseSuppressed)
      : scopedParticipants.some((person) => person.tutoringPauseSuppressed)) &&
    isRegularTutoringPaused(source.date, await pauseRanges(tx));
  return tutoringPauseSuppressed;
}


/** Reconcile other pending requests referencing a cohort whose start moved earlier
 * in-place or whose status transitioned to CANCELLED, clamping stale offer cutoffs
 * and response deadlines or closing requests whose source/cutoff is no longer live. */
export async function reconcileCohortPendingRequests(
  tx: TransactionDb,
  cohortId: string,
  now: Date,
  excludeRequestId?: string,
) {
  const pending = await tx.sessionPlanningRequest.findMany({
    where: {
      cohortId,
      status: { in: ["PENDING", "SPLIT_REQUESTED"] },
      ...(excludeRequestId ? { id: { not: excludeRequestId } } : {}),
    },
    include: requestInclude,
  });
  if (!pending.length) return;
  const cohort = await loadCohort(tx, cohortId);
  for (const req of pending) {
    if (
      !(await sourceStatusAllowsRequest(
        tx,
        cohort,
        req.kind,
        ids(req.participantIds),
      ))
    ) {
      await closeRequest(tx, req, "STALE", "stale", now);
      continue;
    }
    if (req.status === "SPLIT_REQUESTED") {
      if (cohort.startsAt <= now) {
        await closeRequest(tx, req, "EXPIRED", "expired", now);
      }
      continue;
    }
    const offer = req.offers.find((row) => row.id === req.currentOfferId);
    if (!offer) continue;
    const clampedCutoff = effectiveOfferCutoffAt(
      offer.cutoffAt,
      offer.startsAt,
      cohort.startsAt,
    );
    if (clampedCutoff.getTime() < offer.cutoffAt.getTime()) {
      await tx.sessionPlanningOffer.update({
        where: { id: offer.id },
        data: { cutoffAt: clampedCutoff },
      });
      await tx.sessionPlanningResponse.updateMany({
        where: {
          offerId: offer.id,
          state: "PENDING",
          deadline: { gte: clampedCutoff },
        },
        data: { deadline: null },
      });
    }
    if (clampedCutoff <= now) {
      const pausedTarget = await offerRequiresExplicitAgreement(tx, offer);
      const missedAutomaticWindow =
        !pausedTarget &&
        offer.responses.some(
          (response) =>
            response.state === "PENDING" &&
            response.deliveredAt &&
            response.deadline &&
            response.deadline < clampedCutoff,
        );
      await closeRequest(
        tx,
        req,
        "EXPIRED",
        missedAutomaticWindow ? "deadline_missed" : "expired",
        now,
      );
    }
  }
}


export async function makeOffer(
  tx: TransactionDb,
  requestId: string,
  authorKey: string,
  time: PlanningTime,
  now: Date,
  matchedKey?: string,
) {
  const request = await reloadRequest(tx, requestId);
  const source = await loadCohort(tx, request.cohortId);
  const people = ids(request.participantIds);
  if (
    source.startsAt <= now ||
    !(await sourceStatusAllowsRequest(tx, source, request.kind, people))
  ) {
    fail(
      "The original session has started or is no longer available for scheduling.",
      "CONFLICT",
    );
  }
  // A cancellation refers to the existing commitment; it neither searches for
  // another room nor reserves a new interval while participants decide.
  const window =
    request.kind === "CANCEL"
      ? {
          date: source.date,
          startMin: source.startMin,
          endMin: source.endMin,
          startsAt: source.startsAt,
          endsAt: source.endsAt,
          roomId: source.roomId,
          online: source.online,
        }
      : await validateTarget(
          tx,
          request.plan,
          time,
          people,
          source,
          request.scope,
          requestId,
          now,
        );
  let effectiveSourceStartsAt = source.startsAt;
  // Pairing-backed extra proposals use a synthetic anchor cohort whose clock
  // tracks the latest proposed/countered extra window so counteroffers or split
  // child offers on a later date are never prematurely cut off by an earlier offer.
  if (
    request.kind === "EXTRA" &&
    isExtraSourcePlan(source.plan) &&
    window.startsAt.getTime() > source.startsAt.getTime()
  ) {
    await tx.sessionPlanCohort.update({
      where: { id: source.id },
      data: {
        date: window.date,
        startMin: window.startMin,
        endMin: window.endMin,
        startsAt: window.startsAt,
        endsAt: window.endsAt,
      },
    });
    effectiveSourceStartsAt = window.startsAt;
  }
  const cutoffAt = new Date(
    Math.min(effectiveSourceStartsAt.getTime(), window.startsAt.getTime()),
  );
  if (cutoffAt <= now) {
    fail("This proposal's cutoff has already passed.", "CONFLICT");
  }
  const sequence = request.offers.length + 1;
  const offerId = randomUUID();
  // The caller's own policy was already checked by requireTutor or respondingActor;
  // any remaining tutee-policy failure belongs to a participating tutee.
  const audience = await recipients(tx, request.plan, people, true, {
    policyMessage: PARTICIPANT_TUTEE_POLICY_REQUIRED_ERROR,
  });
  await tx.sessionPlanningOffer.create({
    data: {
      id: offerId,
      requestId,
      sequence,
      authorKey,
      ...window,
      cutoffAt,
      responses: {
        create: audience.map((recipient) => ({
          actorKey: recipient.actorKey,
          actorUserId: recipient.user.id,
          state:
            recipient.actorKey === authorKey ||
            recipient.actorKey === matchedKey
              ? "ACCEPTED"
              : "PENDING",
          acceptedBy:
            recipient.actorKey === authorKey
              ? "AUTHOR"
              : recipient.actorKey === matchedKey
                ? "MATCHED"
                : null,
          respondedAt:
            recipient.actorKey === authorKey ||
            recipient.actorKey === matchedKey
              ? now
              : null,
        })),
      },
    },
  });
  await tx.sessionPlanningRequest.update({
    where: { id: requestId },
    data: { currentOfferId: offerId, version: { increment: 1 } },
  });
  const current = await reloadRequest(tx, requestId);
  await notice(tx, current, sequence === 1 ? "proposed" : "countered");
  return current;
}


export async function closeRequest(
  tx: TransactionDb,
  request: Request,
  status: string,
  event: string,
  now: Date,
  subjectPlanOverride?: Pick<NoticePlan, "assignments" | "continuationMembers">,
) {
  await tx.sessionPlanningRequest.update({
    where: { id: request.id },
    data: { status, version: { increment: 1 } },
  });
  await notice(
    tx,
    await reloadRequest(tx, request.id),
    event,
    undefined,
    subjectPlanOverride,
  );
  await audit(tx, request.id, event, true);
  void now;
}


export async function finishAgreement(
  tx: TransactionDb,
  request: Request,
  now: Date,
  automatic = false,
) {
  const offer = request.offers.find((row) => row.id === request.currentOfferId);
  if (!offer) return;
  if (offer.responses.some((row) => row.state !== "ACCEPTED")) return;
  const pausedTarget = await offerRequiresExplicitAgreement(tx, offer);
  if (pausedTarget) {
    for (const response of offer.responses)
      if (!(await affirmativeResponseProvenance(tx, request, offer, response))) return;
    const audience = await recipients(
      tx,
      request.plan,
      ids(request.participantIds),
      true,
      {
        checkPolicy: !automatic,
        policyMessage: PARTICIPANT_TUTEE_POLICY_REQUIRED_ERROR,
      },
    );
    const owners = await executionResponseOwnerIds(tx, offer.responses.map((row) => row.id));
    if (!audience.every((actor) => offer.responses.some((response) => response.actorKey === actor.actorKey &&
      (owners.get(response.id) ?? response.actorUserId) === actor.user.id))) {
      await closeRequest(tx, request, "STALE", "stale", now);
      return;
    }
  }
  const source = await loadCohort(tx, request.cohortId);
  if (source.refreshSuppressed || sessionRefreshSuppressed(source,
    (await readSessionRefreshSchedules(tx)).get(source.plan.termId), now)) {
    await closeRequest(tx, request, "STALE", "stale", now);
    return;
  }
  const people = ids(request.participantIds);
  if (
    !(await sourceIsCurrent(tx, request.plan)) ||
    !(await sourceStatusAllowsRequest(tx, source, request.kind, people)) ||
    source.startsAt <= now ||
    offer.startsAt <= now ||
    offer.cutoffAt <= now
  ) {
    await closeRequest(tx, request, "STALE", "stale", now);
    return;
  }
  if (request.kind === "CANCEL") {
    // Agreement cancels only the captured extra-session audience. A changed
    // dated commitment requires a new review, never a cancellation of its successor.
    if (
      source.plan.kind !== "EXTRA" ||
      source.status !== "SCHEDULED" ||
      source.date !== offer.date ||
      source.startMin !== offer.startMin ||
      source.endMin !== offer.endMin ||
      source.roomId !== offer.roomId ||
      source.online !== offer.online ||
      source.startsAt.getTime() !== offer.startsAt.getTime() ||
      source.endsAt.getTime() !== offer.endsAt.getTime() ||
      people.some(
        (id) =>
          !source.plan.participants.some(
            (person) =>
              person.tuteeId === id &&
              person.cohortId === source.id &&
              person.status === "SCHEDULED",
          ),
      ) ||
      (await tx.session.count({ where: { planningCohortId: source.id } }))
    ) {
      await closeRequest(tx, request, "STALE", "stale", now);
      return;
    }
    await tx.sessionPlanParticipant.updateMany({
      where: {
        planId: source.planId,
        cohortId: source.id,
        tuteeId: { in: people },
      },
      data: {
        status: "CANCELLED",
        calendarSuppressed: false,
        tutoringPauseSuppressed: false,
        version: { increment: 1 },
      },
    });
    const remaining = await tx.sessionPlanParticipant.count({
      where: { cohortId: source.id, status: "SCHEDULED" },
    });
    await tx.sessionPlanCohort.update({
      where: { id: source.id },
      data: {
        status: remaining ? "SCHEDULED" : "CANCELLED",
        version: { increment: 1 },
      },
    });
    await reconcileCohortExcuses(tx, {
      cohortId: source.id,
      tuteeIds: people,
      reason: "Extra session cancelled by agreement.",
      now,
    });
    if (!remaining) {
      await reconcileCohortPendingRequests(tx, source.id, now, request.id);
    }
    await closeRequest(tx, request, "ACCEPTED", "cancelled", now);
    return;
  }
  let resolvedRoomId = offer.roomId;
  try {
    const validated = await validateTarget(
      tx,
      request.plan,
      offer,
      people,
      source,
      request.scope,
      request.id,
      now,
    );
    resolvedRoomId = validated.roomId;
  } catch (error) {
    if (!(error instanceof TRPCError)) throw error;
    await closeRequest(tx, request, "STALE", "stale", now);
    return;
  }
  let targetPlanId = request.planId;
  let extraActivePairingIds: Set<string> | null = null;
  if (request.kind === "EXTRA") {
    const generationKey = `extra:${request.parentRequestId ?? request.id}`;
    const extraAssignments = request.plan.assignments
      .map((row) => ({
        pairingId: row.pairingId,
        subject: row.subject,
        tuteeIds: assignmentRoster(request.plan, row),
        primary: row.primary,
      }))
      .filter((row) => row.tuteeIds.length > 0);
    if (!extraAssignments.length) {
      await closeRequest(tx, request, "STALE", "stale", now);
      return;
    }
    if (!extraAssignments.some((row) => row.primary)) {
      extraAssignments.sort((a, b) => a.pairingId.localeCompare(b.pairingId));
      extraAssignments[0]!.primary = true;
    }
    extraActivePairingIds = new Set(
      extraAssignments.map((row) => row.pairingId),
    );
    const extra = await tx.sessionPlan.upsert({
      where: { generationKey },
      update: {},
      create: {
        generationKey,
        tutorId: request.plan.tutorId,
        termId: request.plan.termId,
        originalDate: offer.date,
        timeZone: request.plan.timeZone,
        kind: "EXTRA",
        sourceFingerprint: request.plan.sourceFingerprint,
        continuationMembers: {
          create: request.plan.continuationMembers
            .filter((member) => extraActivePairingIds!.has(member.pairingId))
            .map((member) => ({
              pairingId: member.pairingId,
              tuteeId: member.tuteeId,
              assignmentId: member.assignmentId,
              sourceSurveyId: member.sourceSurveyId,
              sourceTuteeId: member.sourceTuteeId,
              joinedAt: member.joinedAt,
              releasedAt: member.releasedAt,
            })),
        },
        assignments: {
          create: extraAssignments,
        },
      },
    });
    targetPlanId = extra.id;
  }
  const sourceRoster = request.plan.participants.filter(
    (person) =>
      person.cohortId === source.id &&
      (person.status === "SCHEDULED" || person.calendarSuppressed || person.tutoringPauseSuppressed),
  );
  const movesWholeCohort =
    request.kind !== "EXTRA" &&
    sourceRoster.length > 0 &&
    sourceRoster.every((person) => people.includes(person.tuteeId));
  const shared =
    request.kind !== "EXTRA" || request.parentRequestId
      ? await tx.sessionPlanCohort.findFirst({
          where: {
            planId: targetPlanId,
            date: offer.date,
            startMin: offer.startMin,
            endMin: offer.endMin,
            roomId: resolvedRoomId,
            online: offer.online,
            status: "SCHEDULED",
            id: { not: source.id },
          },
        })
      : null;
  const clocks = {
    date: offer.date,
    startMin: offer.startMin,
    endMin: offer.endMin,
    startsAt: offer.startsAt,
    endsAt: offer.endsAt,
    roomId: resolvedRoomId,
    online: offer.online,
  };
  const cohort =
    movesWholeCohort && !shared
      ? await tx.sessionPlanCohort.update({
          where: { id: source.id },
          data: {
            ...clocks,
            rescheduled: true,
            status: "SCHEDULED",
            sourceInvalidated: false,
            version: { increment: 1 },
          },
        })
      : (shared ??
        (await tx.sessionPlanCohort.create({
          data: {
            planId: targetPlanId,
            ...clocks,
            rescheduled: request.kind === "RESCHEDULE",
          },
        })));
  if (shared)
    await tx.sessionPlanCohort.update({
      where: { id: shared.id },
      data: { version: { increment: 1 } },
    });
  for (const tuteeId of people) {
    if (request.kind === "EXTRA")
      await tx.sessionPlanParticipant.create({
        data: { planId: targetPlanId, tuteeId, cohortId: cohort.id, scheduleOverride: true },
      });
    else
      await tx.sessionPlanParticipant.update({
        where: { planId_tuteeId: { planId: request.planId, tuteeId } },
        data: {
          cohortId: cohort.id,
          status: "SCHEDULED",
          scheduleOverride: true,
          calendarSuppressed: false,
          tutoringPauseSuppressed: false,
          version: { increment: 1 },
        },
      });
  }
  if (targetPlanId !== request.planId) {
    const execution = await tx.sessionPlanExecution.findUnique({ where: { planId: request.planId } });
    if (execution) {
      const copiedAssignments = extraActivePairingIds
        ? executionAssignments
            .parse(execution.assignments)
            .filter((row) => extraActivePairingIds.has(row.sourcePairingId))
        : (execution.assignments as Prisma.InputJsonValue);
      await tx.sessionPlanExecution.upsert({
        where: { planId: targetPlanId },
        create: {
          planId: targetPlanId,
          tutorId: execution.tutorId,
          assignments: copiedAssignments,
          receiptId: execution.receiptId,
        },
        update: {},
      });
      const originalMembers = await tx.sessionParticipantExecution.findMany({ where: { participantId: { in: request.plan.participants.map((row) => row.id) } } });
      const childMembers = await tx.sessionPlanParticipant.findMany({ where: { planId: targetPlanId } });
      for (const child of childMembers) {
        const original = request.plan.participants.find((row) => row.tuteeId === child.tuteeId);
        const authority = originalMembers.find((row) => row.participantId === original?.id);
        if (authority) await tx.sessionParticipantExecution.upsert({ where: { participantId: child.id }, create: { participantId: child.id, tuteeId: authority.tuteeId, sourceSurveyIds: authority.sourceSurveyIds, receiptId: execution.receiptId }, update: {} });
      }
    }
  }
  if (request.kind !== "EXTRA" && cohort.id !== source.id) {
    const remaining = await tx.sessionPlanParticipant.count({
      where: { cohortId: source.id, status: "SCHEDULED" },
    });
    const nextSourceStatus =
      remaining && !source.sourceInvalidated ? "SCHEDULED" : "CANCELLED";
    await tx.sessionPlanCohort.update({
      where: { id: source.id },
      data: {
        status: nextSourceStatus,
        version: { increment: 1 },
      },
    });
    const notifiedRemovalReviewTuteeIds = new Set<string>();
    await reconcileCohortExcuses(tx, {
      cohortId: source.id,
      tuteeIds: people,
      reason: "Session rescheduled to a new date or time.",
      now,
      notifiedRemovalReviewTuteeIds,
    });
    if (shared) {
      await reconcileCohortExcuses(tx, {
        cohortId: shared.id,
        tuteeIds: people,
        includeRejected: true,
        reason: "Session rescheduled to a shared cohort.",
        now,
        notifiedRemovalReviewTuteeIds,
      });
    }
    if (nextSourceStatus === "CANCELLED") {
      await reconcileCohortPendingRequests(tx, source.id, now, request.id);
    }
  } else if (request.kind !== "EXTRA" && cohort.id === source.id) {
    await reconcileCohortExcuses(tx, {
      cohortId: source.id,
      includeRejected: true,
      reason: "Session rescheduled to a new date or time.",
      now,
    });
    if (cohort.startsAt.getTime() < source.startsAt.getTime()) {
      await reconcileCohortPendingRequests(tx, source.id, now, request.id);
    }
  }
  await closeRequest(
    tx,
    request,
    "ACCEPTED",
    automatic && !pausedTarget ? "autoaccepted" : "accepted",
    now,
  );
}


/** Provider acceptance records delivery. A response starts a silence clock only
 * when neither live policy nor any already-admitted guidance required consent. */
export async function markSessionResponseDelivered(
  tx: TransactionDb,
  responseId: string,
  acceptedAt: Date,
  admittedExplicitOnly = false,
  admittedResponseWindowHours?: number,
) {
  await lockSessionPlanning(tx);
  const response = await tx.sessionPlanningResponse.findUnique({
    where: { id: responseId },
    include: { offer: { include: { request: { include: { plan: { select: { termId: true } } } } } } },
  });
  if (
    response?.state !== "PENDING" ||
    response.offer.request.status !== "PENDING" ||
    response.offer.request.currentOfferId !== response.offerId
  )
    return false;
  const source = await loadCohort(tx, response.offer.request.cohortId);
  const now = new Date();
  const refresh = (await readSessionRefreshSchedules(tx)).get(response.offer.request.plan.termId);
  if (
    source.refreshSuppressed ||
    sessionRefreshSuppressed(source, refresh, now) ||
    sessionExceedsRefresh(response.offer, refresh) ||
    !(await sourceStatusAllowsRequest(
      tx,
      source,
      response.offer.request.kind,
      ids(response.offer.request.participantIds),
    ))
  )
    return false;
  const effectiveCutoffAt = effectiveOfferCutoffAt(
    response.offer.cutoffAt,
    response.offer.startsAt,
    source.startsAt,
  );
  if (effectiveCutoffAt <= now) return false;
  const explicitOnly = admittedExplicitOnly || await offerRequiresExplicitAgreement(tx, response.offer);
  if (response.deliveredAt) {
    // A delayed normal completion must not outvote a stricter receipt admitted
    // concurrently, including a provider attempt whose acknowledgement was lost.
    if (explicitOnly && response.deadline)
      await tx.sessionPlanningResponse.update({ where: { id: response.id }, data: { deadline: null } });
    return false;
  }
  const windowHours = isValidResponseWindowHours(admittedResponseWindowHours)
    ? admittedResponseWindowHours
    : (await getProgramTimingSettings(tx)).sessionResponseWindowHours;
  await tx.sessionPlanningResponse.update({
    where: { id: response.id },
    data: {
      deliveredAt: acceptedAt,
      deadline: explicitOnly
        ? null
        : responseDeadline(
            acceptedAt,
            effectiveCutoffAt,
            sessionResponseWindowMs(windowHours),
          ),
    },
  });
  return true;
}


export type SettleRequestResult = {
  timeoutVersion?: number;
  deferredPendingNoticeEvent?: "proposed" | "response_autoaccepted";
};

export async function settleRequest(
  tx: TransactionDb,
  request: Request,
  now: Date,
  options?: { deferPendingNotice?: boolean },
): Promise<SettleRequestResult> {
  if (request.status !== "PENDING" && request.status !== "SPLIT_REQUESTED") return {};
  const refresh = (await readSessionRefreshSchedules(tx)).get(request.plan.termId);
  const source = await loadCohort(tx, request.cohortId);
  if (source.refreshSuppressed || sessionRefreshSuppressed(source, refresh, now)) {
    await closeRequest(tx, request, "STALE", "stale", now);
    return {};
  }
  const target = request.offers.find((row) => row.id === request.currentOfferId);
  if (target && sessionExceedsRefresh(target, refresh)) {
    await closeRequest(tx, request, "STALE", "stale", now);
    return {};
  }
  if (request.status === "SPLIT_REQUESTED") {
    if (source.startsAt <= now)
      await closeRequest(tx, request, "EXPIRED", "expired", now);
    else if (
      !(await sourceIsCurrent(tx, request.plan)) ||
      !(await sourceStatusAllowsRequest(
        tx,
        source,
        request.kind,
        ids(request.participantIds),
      ))
    )
      await closeRequest(tx, request, "STALE", "stale", now);
    return {};
  }
  if (request.status !== "PENDING") return {};
  const offer = request.offers.find((row) => row.id === request.currentOfferId);
  if (!offer) return {};
  const pausedTarget = await offerRequiresExplicitAgreement(tx, offer);
  if (
    !(await sourceIsCurrent(tx, request.plan)) ||
    !(await sourceStatusAllowsRequest(
      tx,
      source,
      request.kind,
      ids(request.participantIds),
    ))
  ) {
    await closeRequest(tx, request, "STALE", "stale", now);
    return {};
  }
  let audience: Awaited<ReturnType<typeof recipients>>;
  try {
    // Background sweeps must not mark pending requests STALE solely because a new
    // policy revision was published; interactive responses still enforce current consent.
    audience = await recipients(tx, request.plan, ids(request.participantIds), true, {
      checkPolicy: false,
    });
  } catch {
    await closeRequest(tx, request, "STALE", "stale", now);
    return {};
  }
  const responseOwners = await executionResponseOwnerIds(tx, offer.responses.map((row) => row.id));
  if (
    offer.responses.some(
      (response) =>
        !audience.some(
          (person) =>
            person.actorKey === response.actorKey &&
            person.user.id === (responseOwners.get(response.id) ?? response.actorUserId),
        ),
    )
  ) {
    await closeRequest(tx, request, "STALE", "stale", now);
    return {};
  }
  // Cutoff wins over late mail and late worker execution: short notice never invents consent.
  // Also guard against a stale offer.cutoffAt after an earlier in-place cohort move.
  const effectiveCutoffAt = effectiveOfferCutoffAt(
    offer.cutoffAt,
    offer.startsAt,
    source.startsAt,
  );
  if (effectiveCutoffAt <= now) {
    const missedAutomaticWindow = !pausedTarget && offer.responses.some(
      (response) =>
        response.state === "PENDING" &&
        response.deliveredAt &&
        response.deadline &&
        response.deadline < effectiveCutoffAt,
    );
    await closeRequest(
      tx,
      request,
      "EXPIRED",
      missedAutomaticWindow ? "deadline_missed" : "expired",
      now,
    );
    return {};
  }
  const unconfirmed = [];
  if (pausedTarget) for (const response of offer.responses)
    if (response.state === "ACCEPTED" && !(await affirmativeResponseProvenance(tx, request, offer, response))) unconfirmed.push(response.id);
  const changed = pausedTarget
    ? await tx.sessionPlanningResponse.updateMany({
        where: { offerId: offer.id, id: { in: unconfirmed }, state: "ACCEPTED" },
        data: { state: "PENDING", acceptedBy: null, respondedAt: null, deadline: null },
      })
    : await tx.sessionPlanningResponse.updateMany({
    where: {
      offerId: offer.id,
      state: "PENDING",
      deliveredAt: { not: null },
      deadline: { lte: now },
    },
    data: { state: "ACCEPTED", acceptedBy: "TIMEOUT", respondedAt: now },
  });
  // Time spent under an explicit-only pause cannot become silence consent when
  // the pause is later removed. Preserve delivery evidence, never restart clocks.
  const cleared = pausedTarget ? await tx.sessionPlanningResponse.updateMany({
    where: { offerId: offer.id, state: "PENDING", deadline: { not: null } },
    data: { deadline: null },
  }) : { count: 0 };
  let timeoutVersion: number | undefined;
  if (changed.count || cleared.count) {
    const updated = await tx.sessionPlanningRequest.update({
      where: { id: request.id },
      data: { version: { increment: 1 } },
    });
    if (!pausedTarget) timeoutVersion = updated.version;
  }
  const current = await reloadRequest(tx, request.id);
  await finishAgreement(tx, current, now, true);
  const latest = await reloadRequest(tx, request.id);
  const pendingNoticeEvent =
    (changed.count || cleared.count) && latest.status === "PENDING"
      ? pausedTarget
        ? ("proposed" as const)
        : ("response_autoaccepted" as const)
      : undefined;
  if (pendingNoticeEvent && !options?.deferPendingNotice)
    await notice(tx, latest, pendingNoticeEvent);
  return {
    timeoutVersion,
    deferredPendingNoticeEvent: options?.deferPendingNotice
      ? pendingNoticeEvent
      : undefined,
  };
}
