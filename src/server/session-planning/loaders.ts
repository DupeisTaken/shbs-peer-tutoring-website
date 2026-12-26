import { TRPCError } from "@trpc/server";
import {
  SESSION_REFRESH_BOUNDARY_ERROR,
  compareOwnedOfferResponses,
  isExtraSourcePlan,
  selectOwnedSuggestionTutee,
} from "~/lib/session-planning";
import { lockPlanningSources } from "./source-locks";
import {
  effectiveOfferCutoffAt,
  readSessionRefreshSchedules,
  sessionRefreshSuppressed,
} from "./refresh-boundary";
import { pairingEntries } from "~/lib/pairing-groups";
import { isRegularTutoringPaused } from "~/lib/tutoring-policy";
import type { TransactionDb } from "~/server/transactions";
import { ownedStudentIds } from "~/server/student-ownership";
import { supersededPairingIds, executionResponseOwnerIds, executionResponseActor, executionPlanTutorId, executionSourceIdsBatch } from "~/server/participant-execution";
import { planInclude, fail, type Actor, actorAccount, requireTutor, extraPairingInclude, operationalStudentSources, studentOwner, requestInclude, type Request, type Plan, type Cohort, ids } from "./core";
import {
  pauseRanges,
  affirmativeAcceptance,
  nonBindingRoomMatches,
  offerRequiresExplicitAgreement,
} from "./pause-policy";
import { recipients } from "./recipients";
import { sourceIsCurrent } from "./source-currency";


export async function findCohort(tx: TransactionDb, id: string) {
  return tx.sessionPlanCohort.findUnique({
    where: { id },
    include: { plan: { include: planInclude } },
  });
}


export async function loadCohort(tx: TransactionDb, id: string) {
  const cohort = await findCohort(tx, id);
  if (!cohort) fail("This dated session no longer exists.", "NOT_FOUND");
  return cohort;
}


export async function loadOwnedTutorCohort(
  tx: TransactionDb,
  actor: Actor,
  cohortId: string,
  readOnly = false,
) {
  await actorAccount(tx, actor, readOnly);
  const cohort = await findCohort(tx, cohortId);
  if (!cohort)
    fail("Only this active tutor can file the formal request.", "FORBIDDEN");
  await requireTutor(tx, actor, cohort.plan.tutorId, cohort.plan.id, readOnly);
  return cohort;
}


export async function loadOwnedTutorExtraPairing(
  tx: TransactionDb,
  actor: Actor,
  pairingId: string,
  expectedTuteeIds?: readonly string[],
  readOnly = false,
) {
  await actorAccount(tx, actor, readOnly);
  const target = await tx.pairing.findUnique({
    where: { id: pairingId },
    select: {
      id: true,
      tutorId: true,
      termId: true,
      term: { select: { active: true } },
    },
  });
  if (!target?.term.active)
    fail("Only this active tutor can file the formal request.", "FORBIDDEN");
  const targetSuperseded =
    typeof tx.pairingExecutionSuccessor?.findMany === "function"
      ? await supersededPairingIds(tx, [target.id])
      : [];
  if (targetSuperseded.includes(target.id))
    fail("Only this active tutor can file the formal request.", "FORBIDDEN");
  await requireTutor(tx, actor, target.tutorId, undefined, readOnly);
  const readActiveTutorPairings = async () => {
    const raw = await tx.pairing.findMany({
      where: {
        tutorId: target.tutorId,
        termId: target.termId,
        term: { active: true },
        tutor: { status: "ACTIVE" },
      },
      include: extraPairingInclude,
      orderBy: { id: "asc" },
    });
    const superseded =
      raw.length && typeof tx.pairingExecutionSuccessor?.findMany === "function"
        ? new Set(
            await supersededPairingIds(
              tx,
              raw.map((row) => row.id),
            ),
          )
        : new Set<string>();
    return raw.filter((row) => !superseded.has(row.id));
  };
  let rows = await readActiveTutorPairings();
  if (!readOnly) {
    const candidateIds = rows.map((row) => row.id);
    const candidateTuteeIds = [
      ...new Set(
        rows.flatMap((row) => row.tutees.map((member) => member.tuteeId)),
      ),
    ];
    await lockPlanningSources(
      tx,
      [
        {
          tutorId: target.tutorId,
          tuteeIds: candidateTuteeIds,
          pairingIds: candidateIds,
        },
      ],
      { skipUserLock: true },
    );
    rows = await readActiveTutorPairings();
  }
  const entry = pairingEntries(rows).find((item) =>
    item.pairings.some((row) => row.id === pairingId),
  );
  if (!entry)
    fail("Only this active tutor can file the formal request.", "FORBIDDEN");
  if (entry.groupStatus === "needsRepair")
    fail(
      "This combined group needs repair before scheduling an extra session.",
      "CONFLICT",
    );
  const tuteeById = new Map<string, { id: string; name: string }>();
  for (const row of entry.pairings) {
    for (const member of row.tutees) {
      if (!tuteeById.has(member.tuteeId)) {
        tuteeById.set(member.tuteeId, {
          id: member.tuteeId,
          name: member.tutee.englishName,
        });
      }
    }
  }
  const roster = [...tuteeById.keys()].sort();
  if (!roster.length)
    fail("Select a current learner in this pairing.", "CONFLICT");
  if (expectedTuteeIds) {
    const normalizedExpected = [...new Set(expectedTuteeIds)].sort();
    if (
      normalizedExpected.length !== roster.length ||
      normalizedExpected.some((id, index) => id !== roster[index])
    ) {
      fail("The assignment or roster changed. Reload the session.", "CONFLICT");
    }
  }
  return {
    entry,
    primary: entry.primary,
    roster,
    tutees: roster.map((id) => tuteeById.get(id)!),
  };
}


export async function loadOwnedSuggestionCohort(
  tx: TransactionDb,
  actor: Actor,
  cohortId: string,
  options: {
    tuteeId?: string;
    readOnly?: boolean;
  } = {},
) {
  await actorAccount(tx, actor, options.readOnly ?? false);
  const cohort = await findCohort(tx, cohortId);
  if (!cohort)
    fail("Only this session's tutee can suggest a change.", "FORBIDDEN");
  const owned = await operationalStudentSources(
    tx,
    cohort.plan,
    await ownedStudentIds(tx, actor.id),
  );
  const scheduledOwned = cohort.plan.participants
    .filter(
      (row) =>
        row.cohortId === cohort.id &&
        row.status === "SCHEDULED" &&
        owned.includes(row.tuteeId),
    )
    .map((row) => row.tuteeId)
    .sort();
  const pausedOwned = cohort.plan.participants
    .filter(
      (row) =>
        row.cohortId === cohort.id &&
        row.tutoringPauseSuppressed &&
        owned.includes(row.tuteeId),
    )
    .map((row) => row.tuteeId)
    .sort();
  const anyOwned = [...new Set([...scheduledOwned, ...pausedOwned])].sort();
  if (!anyOwned.length)
    fail("Only this session's tutee can suggest a change.", "FORBIDDEN");
  let requestedCandidateIds: string[] | undefined;
  if (options.tuteeId !== undefined) {
    const requestedSources = options.tuteeId
      ? await operationalStudentSources(tx, cohort.plan, [options.tuteeId])
      : [];
    requestedCandidateIds = anyOwned.filter(
      (id) => id === options.tuteeId || requestedSources.includes(id),
    );
    if (!requestedCandidateIds.length)
      fail("Only this session's tutee can suggest a change.", "FORBIDDEN");
  }
  return { cohort, scheduledOwned, pausedOwned, requestedCandidateIds };
}


export async function resolveOwnedSuggestionTutee(
  tx: TransactionDb,
  actor: Actor,
  ownedSuggestion: Awaited<ReturnType<typeof loadOwnedSuggestionCohort>>,
  pausedOnly = false,
) {
  const policyPaused =
    ownedSuggestion.pausedOwned.length > 0 &&
    isRegularTutoringPaused(
      ownedSuggestion.cohort.date,
      await pauseRanges(tx),
    );
  const tuteeId = selectOwnedSuggestionTutee({
    scheduledOwnedIds: ownedSuggestion.scheduledOwned,
    pausedOwnedIds: ownedSuggestion.pausedOwned,
    policyPaused,
    pausedOnly,
    requestedCandidateIds: ownedSuggestion.requestedCandidateIds,
  });
  if (!tuteeId)
    fail("The session changed. Reload before continuing.", "CONFLICT");
  const mappedParticipant = ownedSuggestion.cohort.plan.participants.find(
    (row) =>
      row.cohortId === ownedSuggestion.cohort.id && row.tuteeId === tuteeId,
  );
  const participantExecution =
    mappedParticipant &&
    typeof tx.sessionParticipantExecution?.findUnique === "function"
      ? await tx.sessionParticipantExecution.findUnique({
          where: { participantId: mappedParticipant.id },
        })
      : null;
  const effectiveTuteeId = participantExecution?.tuteeId ?? tuteeId;
  if ((await studentOwner(tx, effectiveTuteeId)).id !== actor.id)
    fail("This profile's owner changed.", "FORBIDDEN");
  return tuteeId;
}


export async function ensureWritable(
  tx: TransactionDb,
  cohort: Awaited<ReturnType<typeof loadCohort>>,
  version: number,
  now: Date,
  readOnly = false,
  allowExtraAnchor = false,
) {
  if (cohort.version !== version)
    fail("The session changed. Reload before continuing.", "CONFLICT");
  if (cohort.refreshSuppressed || sessionRefreshSuppressed(cohort,
    (await readSessionRefreshSchedules(tx)).get(cohort.plan.termId), now))
    fail(SESSION_REFRESH_BOUNDARY_ERROR, "CONFLICT");
  const pausedSource = cohort.plan.participants.some((person) =>
    person.cohortId === cohort.id && person.tutoringPauseSuppressed) &&
    isRegularTutoringPaused(cohort.date, await pauseRanges(tx));
  const extraAnchorSource =
    allowExtraAnchor &&
    isExtraSourcePlan(cohort.plan) &&
    !cohort.sourceInvalidated;
  if (
    cohort.status === "RECORDED" ||
    (cohort.status !== "SCHEDULED" && !pausedSource && !extraAnchorSource) ||
    cohort.startsAt <= now
  )
    fail(
      "This session has started or is no longer available for scheduling.",
      "CONFLICT",
    );
  if (!(await sourceIsCurrent(tx, cohort.plan, false, undefined, readOnly)))
    fail("The assignment or roster changed. Reload the session.", "CONFLICT");
}


async function findRequest(tx: TransactionDb, id: string) {
  return tx.sessionPlanningRequest.findUnique({
    where: { id },
    include: requestInclude,
  });
}


export async function reloadRequest(tx: TransactionDb, id: string) {
  const request = await findRequest(tx, id);
  if (!request) fail("Scheduling request not found.", "NOT_FOUND");
  return request;
}


export async function loadOwnedTutorRequest(
  tx: TransactionDb,
  actor: Actor,
  requestId: string,
  readOnly = false,
) {
  await actorAccount(tx, actor, readOnly);
  const request = await findRequest(tx, requestId);
  if (!request)
    fail("Only this active tutor can file the formal request.", "FORBIDDEN");
  await requireTutor(tx, actor, request.plan.tutorId, request.plan.id, readOnly);
  return request;
}


export async function loadParticipantRequest(
  tx: TransactionDb,
  actor: Actor,
  requestId: string,
  readOnly = false,
  options?: {
    now?: Date;
    requiresExplicitAcceptance?: boolean;
    cutoffReached?: boolean;
  },
) {
  await actorAccount(tx, actor, readOnly);
  const request = await findRequest(tx, requestId);
  if (!request)
    fail("This request does not belong to your session.", "FORBIDDEN");
  const key = await respondingActor(tx, actor, request, readOnly, options);
  return { request, key };
}


export async function affirmativeResponseProvenance(
  tx: TransactionDb,
  request: Request,
  offer: Request["offers"][number],
  response: Request["offers"][number]["responses"][number],
  depth = 0,
): Promise<boolean> {
  if (response.state !== "ACCEPTED" || !affirmativeAcceptance.has(response.acceptedBy ?? "") || depth > 8) return false;
  if (response.acceptedBy !== "MATCHED" || !request.parentRequestId) return true;
  // Older splits labelled carried TIMEOUT consent MATCHED. Verify the exact
  // parent offer instead of trusting that lossy historical label.
  const parent = await reloadRequest(tx, request.parentRequestId);
  const prior = parent.offers.find((row) => row.id === parent.currentOfferId);
  if (prior?.date !== offer.date || prior.startMin !== offer.startMin || prior.endMin !== offer.endMin ||
      prior.startsAt.getTime() !== offer.startsAt.getTime() || prior.endsAt.getTime() !== offer.endsAt.getTime()) return false;
  if (!(await nonBindingRoomMatches(tx, prior, offer))) return false;
  const evidence = prior.responses.find((row) => row.actorKey === response.actorKey);
  return !!evidence && affirmativeResponseProvenance(tx, parent, prior, evidence, depth + 1);
}


/** Only an exact accepted offer by the current tutor and learner authorizes a
 * paused-date exception. Flags and historical timeout acceptance are not consent. */
export async function affirmativePauseParticipants(tx: TransactionDb, plan: Plan, cohort: Cohort) {
  const extraRoot = plan.kind === "EXTRA" && plan.generationKey.startsWith("extra:")
    ? plan.generationKey.slice(6) : null;
  const requests = await tx.sessionPlanningRequest.findMany({
    where: {
      status: "ACCEPTED",
      kind: { not: "CANCEL" },
      OR: [{ planId: plan.id }, ...(extraRoot ? [{ id: extraRoot }, { parentRequestId: extraRoot }] : [])],
    },
    include: requestInclude,
  });
  const result = new Set<string>();
  for (const request of requests) {
    const offer = request.offers.find((row) => row.id === request.currentOfferId);
    if (offer?.date !== cohort.date || offer.startMin !== cohort.startMin ||
        offer.endMin !== cohort.endMin ||
        offer.startsAt.getTime() !== cohort.startsAt.getTime() || offer.endsAt.getTime() !== cohort.endsAt.getTime()) continue;
    if (!(await nonBindingRoomMatches(tx, offer, cohort))) continue;
    const owners = await executionResponseOwnerIds(tx, offer.responses.map((row) => row.id));
    const affirmative = new Set<string>();
    for (const response of offer.responses)
      if (await affirmativeResponseProvenance(tx, request, offer, response)) affirmative.add(response.id);
    for (const tuteeId of ids(request.participantIds)) {
      if (!plan.participants.some((person) => person.tuteeId === tuteeId && person.cohortId === cohort.id)) continue;
      try {
        // Already-agreed pause exceptions keep their historical agreement even if a
        // later tutee-policy revision is published before the lesson runs.
        const audience = await recipients(tx, request.plan, [tuteeId], true, {
          checkPolicy: false,
        });
        if (audience.length >= 2 && audience.every((actor) => offer.responses.some((response) =>
          response.actorKey === actor.actorKey &&
          (owners.get(response.id) ?? response.actorUserId) === actor.user.id &&
          affirmative.has(response.id)))) result.add(tuteeId);
      } catch {
        // Missing/currently ineligible owners require a fresh agreement.
      }
    }
  }
  return result;
}


/** A pause stops automatic recurrence, not already-confirmed extra commitments.
 * Retention does not grant consent to new offers or revive cancelled participants. */
export async function retainedPauseParticipants(tx: TransactionDb, plan: Plan, cohort: Cohort) {
  const retained = await affirmativePauseParticipants(tx, plan, cohort);
  if (plan.kind === "EXTRA" && cohort.status === "SCHEDULED") {
    for (const person of plan.participants) {
      if (person.cohortId === cohort.id && person.status === "SCHEDULED")
        retained.add(person.tuteeId);
    }
  }
  return retained;
}


export async function respondingActor(
  tx: TransactionDb,
  actor: Actor,
  request: Request,
  readOnly = false,
  options?: {
    now?: Date;
    requiresExplicitAcceptance?: boolean;
    cutoffReached?: boolean;
  },
) {
  const account = await actorAccount(tx, actor, readOnly);
  const currentOffer = request.offers.find((row) => row.id === request.currentOfferId);
  const verifyExecutionResponse = async (
    response: NonNullable<typeof currentOffer>["responses"][number],
    execution: { userId: string; actorKey: string },
  ) => {
    if (execution.actorKey.startsWith("tutor:"))
      await requireTutor(tx, actor, request.plan.tutorId, request.plan.id, readOnly);
    else if ((await studentOwner(tx, execution.actorKey.slice(6))).id !== actor.id)
      return fail("This profile's owner changed.", "FORBIDDEN");
    return response.actorKey;
  };
  const pendingResponses: Array<{
    response: NonNullable<typeof currentOffer>["responses"][number];
    execution: { userId: string; actorKey: string };
  }> = [];
  const resolvedResponses: Array<{
    response: NonNullable<typeof currentOffer>["responses"][number];
    execution: { userId: string; actorKey: string };
  }> = [];
  for (const response of currentOffer?.responses ?? []) {
    const execution = await executionResponseActor(tx, response);
    if (execution.userId !== actor.id) continue;
    if (response.state === "PENDING") {
      pendingResponses.push({ response, execution });
    } else {
      resolvedResponses.push({ response, execution });
    }
  }
  if (pendingResponses.length > 0) {
    let selectionOptions:
      | {
          now: Date;
          requiresExplicitAcceptance: boolean;
          cutoffReached: boolean;
        }
      | undefined;
    if (
      options?.now &&
      currentOffer &&
      pendingResponses.length > 1 &&
      pendingResponses.some(
        ({ response }) =>
          response.deliveredAt !== null &&
          response.deadline !== null &&
          response.deadline.getTime() <= options.now!.getTime(),
      )
    ) {
      let cutoffReached = options.cutoffReached;
      if (cutoffReached === undefined) {
        if (
          currentOffer.cutoffAt.getTime() <= options.now.getTime() ||
          currentOffer.startsAt.getTime() <= options.now.getTime()
        ) {
          cutoffReached = true;
        } else {
          const source = await tx.sessionPlanCohort.findUnique({
            where: { id: request.cohortId },
            select: { startsAt: true },
          });
          const effectiveCutoffAt = effectiveOfferCutoffAt(
            currentOffer.cutoffAt,
            currentOffer.startsAt,
            source?.startsAt ?? currentOffer.startsAt,
          );
          cutoffReached = effectiveCutoffAt.getTime() <= options.now.getTime();
        }
      }
      const requiresExplicitAcceptance =
        options.requiresExplicitAcceptance ??
        (cutoffReached
          ? false
          : await offerRequiresExplicitAgreement(tx, currentOffer));
      selectionOptions = {
        now: options.now,
        requiresExplicitAcceptance,
        cutoffReached,
      };
    }
    pendingResponses.sort((a, b) =>
      compareOwnedOfferResponses(a.response, b.response, selectionOptions),
    );
    const chosen = pendingResponses[0]!;
    return verifyExecutionResponse(chosen.response, chosen.execution);
  }
  resolvedResponses.sort((a, b) =>
    compareOwnedOfferResponses(a.response, b.response),
  );
  if (account.tutorId === await executionPlanTutorId(tx, request.plan.id, request.plan.tutorId)) {
    await requireTutor(tx, actor, request.plan.tutorId, request.plan.id, readOnly);
    return `tutor:${request.plan.tutorId}`;
  }
  // Support non-PENDING responses (e.g. a transferred/consolidated tutee who
  // authored the current group counteroffer and is now calling requestSeparateSession),
  // matching readSessionAgenda's myResponse / canRequestSplit resolution.
  const participantIds = ids(request.participantIds);
  let sawStaleNonPendingOwner = false;
  for (const { response, execution } of resolvedResponses) {
    if (
      !response.actorKey.startsWith("tutee:") ||
      !participantIds.includes(response.actorKey.slice("tutee:".length))
    )
      continue;
    const originalId = response.actorKey.slice("tutee:".length);
    let effectiveTuteeId = execution.actorKey.slice("tutee:".length);
    if (execution.actorKey === response.actorKey) {
      const mapped = request.plan.participants.find(
        (row) => row.tuteeId === originalId,
      );
      const participantExecution = mapped
        ? await tx.sessionParticipantExecution.findUnique({
            where: { participantId: mapped.id },
          })
        : null;
      if (participantExecution) effectiveTuteeId = participantExecution.tuteeId;
    }
    try {
      if ((await studentOwner(tx, effectiveTuteeId)).id === actor.id) {
        return response.actorKey;
      }
      sawStaleNonPendingOwner = true;
    } catch (error) {
      if (error instanceof TRPCError) {
        sawStaleNonPendingOwner = true;
        continue;
      }
      throw error;
    }
  }
  const owned = await ownedStudentIds(tx, actor.id);
  // Prefer operationalStudentSources first (exact match to readSessionAgenda's
  // ownedSources, excluding any participant transferred away via
  // SessionParticipantExecution so it cannot shadow another owned participant).
  const operationalOwned = await operationalStudentSources(
    tx,
    request.plan,
    owned,
  );
  let tuteeId = participantIds.find((id) => operationalOwned.includes(id));
  if (
    !tuteeId &&
    owned.length &&
    typeof (tx as unknown as { participantConsolidation?: { findMany?: unknown } })
      .participantConsolidation?.findMany === "function"
  ) {
    const byTarget = await executionSourceIdsBatch(tx, "TUTEE", owned);
    const consolidatedOwned = new Set([...byTarget.values()].flat());
    const participantExecutions = await tx.sessionParticipantExecution.findMany({
      where: {
        participantId: { in: request.plan.participants.map((row) => row.id) },
      },
    });
    const pinnedByParticipantId = new Map(
      participantExecutions.map((row) => [row.participantId, row.tuteeId]),
    );
    tuteeId = participantIds.find((id) => {
      if (!consolidatedOwned.has(id)) return false;
      const member = request.plan.participants.find((row) => row.tuteeId === id);
      const pinned = member ? pinnedByParticipantId.get(member.id) : undefined;
      return !pinned || owned.includes(pinned);
    });
  }
  if (!tuteeId)
    return fail(
      sawStaleNonPendingOwner
        ? "This profile's owner changed."
        : "This request does not belong to your session.",
      "FORBIDDEN",
    );
  const mappedParticipant = request.plan.participants.find(
    (row) => row.tuteeId === tuteeId,
  );
  const participantExecution = mappedParticipant
    ? await tx.sessionParticipantExecution.findUnique({
        where: { participantId: mappedParticipant.id },
      })
    : null;
  const effectiveTuteeId = participantExecution?.tuteeId ?? tuteeId;
  if ((await studentOwner(tx, effectiveTuteeId)).id !== actor.id)
    return fail("This profile's owner changed.", "FORBIDDEN");
  return `tutee:${tuteeId}`;
}


export async function resolveSplitEligibleActor(
  tx: TransactionDb,
  actor: Actor,
  request: Request,
): Promise<string | null> {
  const rejectionKeys = ids(request.rejectionKeys);
  if (!rejectionKeys.length) return null;
  const currentOffer = request.offers.find(
    (row) => row.id === request.currentOfferId,
  );
  const participantIds = ids(request.participantIds);
  const candidates = [...(currentOffer?.responses ?? [])]
    .filter((response) => rejectionKeys.includes(response.actorKey))
    .sort((a, b) =>
      a.actorKey < b.actorKey ? -1 : a.actorKey > b.actorKey ? 1 : 0,
    );
  let sawStaleOwner = false;
  let lastOwnershipError: TRPCError | null = null;
  for (const response of candidates) {
    const execution = await executionResponseActor(tx, response);
    if (execution.userId !== actor.id) continue;
    if (execution.actorKey.startsWith("tutor:")) {
      try {
        await requireTutor(tx, actor, request.plan.tutorId, request.plan.id);
        return response.actorKey;
      } catch (error) {
        if (error instanceof TRPCError) {
          lastOwnershipError = error;
          continue;
        }
        throw error;
      }
    }
    if (!response.actorKey.startsWith("tutee:")) continue;
    const originalId = response.actorKey.slice("tutee:".length);
    if (!participantIds.includes(originalId)) continue;
    let effectiveTuteeId = execution.actorKey.startsWith("tutee:")
      ? execution.actorKey.slice("tutee:".length)
      : originalId;
    if (execution.actorKey === response.actorKey) {
      const mapped = request.plan.participants.find(
        (row) => row.tuteeId === originalId,
      );
      const participantExecution = mapped
        ? await tx.sessionParticipantExecution.findUnique({
            where: { participantId: mapped.id },
          })
        : null;
      if (participantExecution) effectiveTuteeId = participantExecution.tuteeId;
    }
    try {
      if ((await studentOwner(tx, effectiveTuteeId)).id === actor.id) {
        return response.actorKey;
      }
      sawStaleOwner = true;
    } catch (error) {
      if (error instanceof TRPCError) {
        lastOwnershipError = error;
        continue;
      }
      throw error;
    }
  }
  if (lastOwnershipError) throw lastOwnershipError;
  if (sawStaleOwner) fail("This profile's owner changed.", "FORBIDDEN");
  return null;
}
