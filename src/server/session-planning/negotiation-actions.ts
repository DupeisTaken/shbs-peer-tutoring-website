import { randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import {
  type PlanningTime,
  isOddSessionTime,
  isPendingResponseDueTimeout,
  plannedWindow,
  EXTRA_SOURCE_GENERATION_PREFIX,
  PARTICIPANT_TUTEE_POLICY_REQUIRED_ERROR,
  oneNegotiationAction,
  SESSION_REFRESH_BOUNDARY_ERROR,
} from "~/lib/session-planning";
import { sessionNoticePriority } from "./notice-priority";
import {
  effectiveOfferCutoffAt,
  readSessionRefreshSchedules,
  sessionRefreshSuppressed,
  sessionExceedsRefresh,
} from "./refresh-boundary";
import { type DomainDb, inTransaction } from "~/server/transactions";
import { getProgramTimeZone } from "~/server/program/time-zone-reader";
import { executionResponseOwnerIds } from "~/server/participant-execution";
import { type Actor, actorAccount, type ValidationPlan, type Cohort, fail, ids, proposalRoster, operationalStudentSources, type Versioned, precheckPlanningReceipt, lockPlanningEntry, receipt, audit, type Proposed, fingerprint, studentOwner } from "./core";
import { affirmativeAcceptance, offerRequiresExplicitAgreement } from "./pause-policy";
import { recipients, resolveSessionNoticeSubjectLabel } from "./recipients";
import {
  loadOwnedTutorExtraPairing,
  loadCohort,
  loadParticipantRequest,
  findCohort,
  loadOwnedSuggestionCohort,
  resolveOwnedSuggestionTutee,
  loadOwnedTutorCohort,
  ensureWritable,
  reloadRequest,
  respondingActor,
  resolveSplitEligibleActor,
  loadOwnedTutorRequest,
} from "./loaders";
import { notice } from "./notices";
import { reconcileCohortExcuses, sourceIsCurrent } from "./source-currency";
import { type ValidationConflictSnapshot, validateTarget, candidateRoomHasConflict } from "./validation";
import { makeOffer, finishAgreement, settleRequest, closeRequest, reconcileCohortPendingRequests, sourceStatusAllowsRequest } from "./request-settlement";


export type SessionLocationPreview = PlanningTime & {
  mode: "propose" | "suggest" | "alternative";
  cohortId?: string;
  expectedVersion?: number;
  pairingId?: string;
  expectedTuteeIds?: string[];
  scope: "ONE" | "ALL";
  tuteeId?: string;
  kind: "RESCHEDULE" | "EXTRA";
  requestId?: string;
  requestVersion?: number;
  offerId?: string;
  pausedOnly?: boolean;
};


/** Preview reserves nothing. The editor submits this exact room through the
 * existing locked validator; a race must fail, never silently replace consent. */
export async function previewSessionLocation(
  db: DomainDb,
  actor: Actor,
  input: SessionLocationPreview,
) {
  return inTransaction(
    db,
    async (tx) => {
      await actorAccount(tx, actor, true);
      const now = new Date();
      let scope = input.scope;
      let kind = input.kind;
      let requestId: string | undefined;
      let people: string[];
      let validationPlan: ValidationPlan;
      let validationSource: Cohort;
      let preferredRoomId: string | null;
      if (input.pairingId) {
        if (input.mode !== "propose" || input.kind !== "EXTRA") {
          return fail(
            "Pairing-backed previews apply only to extra session proposals.",
          );
        }
        const ownedPairing = await loadOwnedTutorExtraPairing(
          tx,
          actor,
          input.pairingId,
          input.expectedTuteeIds,
          true,
        );
        const requestedId =
          input.tuteeId && ownedPairing.roster.includes(input.tuteeId)
            ? input.tuteeId
            : undefined;
        people =
          scope === "ALL"
            ? ownedPairing.roster
            : requestedId
              ? [requestedId]
              : [];
        if (!people.length)
          return fail("Select a current learner in this pairing.");
        const timeZone = await getProgramTimeZone(tx);
        validationPlan = {
          id: "",
          tutorId: ownedPairing.primary.tutorId,
          termId: ownedPairing.primary.termId,
          originalDate: input.date,
          timeZone,
          term: ownedPairing.primary.term,
          assignments: ownedPairing.entry.pairings.map((row) => ({
            pairingId: row.id,
          })),
        };
        validationSource = {
          id: "",
          planId: "",
          date: input.date,
          startMin: input.startMin,
          endMin: input.startMin + 45,
          startsAt: now,
          endsAt: now,
          roomId: null,
          online: true,
          rescheduled: false,
          sourceInvalidated: false,
          refreshSuppressed: false,
          status: "CANCELLED",
          version: 1,
          createdAt: now,
          updatedAt: now,
        };
        preferredRoomId = input.roomId ?? ownedPairing.primary.roomId;
      } else {
        if (!input.cohortId || input.expectedVersion === undefined) {
          return fail("Select a dated session or active pairing.");
        }
        let cohort: Awaited<ReturnType<typeof loadCohort>>;
        let ownedSuggestion:
          | Awaited<ReturnType<typeof loadOwnedSuggestionCohort>>
          | undefined;
        if (input.mode === "alternative") {
          if (!input.requestId)
            return fail("Select the current scheduling request.");
          // Authorize request ownership before inspecting cohortId so unrelated callers
          // receive a uniform FORBIDDEN for nonexistent vs foreign request/cohort IDs,
          // and authorized callers with mismatched cohortId never probe foreign cohorts.
          const { request, key } = await loadParticipantRequest(
            tx,
            actor,
            input.requestId,
            true,
            { now },
          );
          if (request.cohortId !== input.cohortId)
            return fail(
              "This offer is no longer available for a counteroffer.",
              "CONFLICT",
            );
          const foundCohort = await findCohort(tx, request.cohortId);
          if (!foundCohort)
            return fail("This request does not belong to your session.", "FORBIDDEN");
          cohort = foundCohort;
          const offer = request.offers.find(
            (row) => row.id === request.currentOfferId,
          );
          const responseOwners = offer
            ? await executionResponseOwnerIds(
                tx,
                offer.responses.map((row) => row.id),
              )
            : new Map<string, string>();
          const effectiveCutoffAt = offer
            ? effectiveOfferCutoffAt(
                offer.cutoffAt,
                offer.startsAt,
                cohort.startsAt,
              )
            : null;
          const cutoffReached = Boolean(
            effectiveCutoffAt && effectiveCutoffAt.getTime() <= now.getTime(),
          );
          const selectedResponse = offer?.responses.find(
            (row) =>
              row.actorKey === key &&
              (responseOwners.get(row.id) ?? row.actorUserId) === actor.id &&
              row.state === "PENDING",
          );
          const requiresExplicitAcceptance =
            offer && !cutoffReached
              ? await offerRequiresExplicitAgreement(tx, offer)
              : false;
          if (
            request.status !== "PENDING" ||
            request.version !== input.requestVersion ||
            offer?.id !== input.offerId ||
            !offer ||
            cutoffReached ||
            !selectedResponse ||
            isPendingResponseDueTimeout(selectedResponse, {
              now,
              requiresExplicitAcceptance,
              cutoffReached,
            }) ||
            (request.scope === "ONE" && request.stage >= 3) ||
            (request.scope === "ALL" && ids(request.rejectionKeys).includes(key))
          )
            return fail(
              "This offer is no longer available for a counteroffer.",
              "CONFLICT",
            );
          people = ids(request.participantIds);
          scope = request.scope === "ONE" ? "ONE" : "ALL";
          kind = request.kind === "EXTRA" ? "EXTRA" : "RESCHEDULE";
          requestId = request.id;
        } else if (input.mode === "suggest") {
          ownedSuggestion = await loadOwnedSuggestionCohort(
            tx,
            actor,
            input.cohortId,
            {
              tuteeId: input.tuteeId,
              readOnly: true,
            },
          );
          cohort = ownedSuggestion.cohort;
          people = [];
          scope = "ONE";
          kind = "RESCHEDULE";
        } else {
          cohort = await loadOwnedTutorCohort(tx, actor, input.cohortId, true);
          const roster = proposalRoster(cohort, input.pausedOnly);
          const requestedSources = input.tuteeId
            ? await operationalStudentSources(tx, cohort.plan, [input.tuteeId])
            : [];
          const requestedId =
            input.tuteeId && roster.includes(input.tuteeId)
              ? input.tuteeId
              : requestedSources.find((id) => roster.includes(id));
          people =
            scope === "ALL" ? roster : requestedId ? [requestedId] : [];
          if (!people.length)
            return fail("Select a current learner in this dated session.");
          // Multiple EXTRA requests may be queued concurrently; time-overlap holds
          // are enforced below by validateTarget. Only non-EXTRA requests block duplicates.
          if (kind !== "EXTRA") {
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
              return fail(
                "A scheduling request is already open for these learners.",
                "CONFLICT",
              );
          }
        }
        await ensureWritable(
          tx,
          cohort,
          input.expectedVersion,
          now,
          true,
          input.mode === "alternative" && kind === "EXTRA",
        );
        if (ownedSuggestion) {
          people = [
            await resolveOwnedSuggestionTutee(
              tx,
              actor,
              ownedSuggestion,
              Boolean(input.pausedOnly),
            ),
          ];
        }
        validationPlan = cohort.plan;
        validationSource = cohort;
        preferredRoomId = input.roomId ?? cohort.roomId;
      }
      const snapshotRef: { current?: ValidationConflictSnapshot } = {};
      const oddTime = isOddSessionTime(input.startMin);
      // Validate time, term, refresh boundary and participant overlaps once in
      // RepeatableRead and capture the exact overlapping conflict sets so
      // candidate rooms are scanned in memory in O(1) DB queries.
      await validateTarget(
        tx,
        validationPlan,
        { ...input, roomId: null },
        people,
        validationSource,
        scope,
        requestId,
        now,
        undefined,
        false,
        undefined,
        kind,
        false,
        snapshotRef,
      );
      if (input.online) {
        return {
          roomId: null,
          roomName: null,
          online: true,
          roomUnavailable: false,
          oddTime,
        };
      }
      const rooms = await tx.room.findMany({
        orderBy: [{ programOrder: "asc" }, { name: "asc" }, { id: "asc" }],
        select: { id: true, name: true },
      });
      // Retaining a usable source/suggestion room avoids needless location changes.
      const preferred = preferredRoomId;
      const candidates = [
        ...rooms.filter((room) => room.id === preferred),
        ...rooms.filter((room) => room.id !== preferred),
      ];
      const conflictSnapshot = snapshotRef.current!;
      for (const room of candidates) {
        if (!candidateRoomHasConflict(conflictSnapshot, room.id)) {
          return {
            roomId: room.id,
            roomName: room.name,
            online: false,
            roomUnavailable: false,
            oddTime,
          };
        }
      }
      // Room assignments are non-binding: allow proceeding without an assigned
      // classroom and prompt the tutor/tutee to arrange another space if needed.
      return {
        roomId: null,
        roomName: null,
        online: false,
        roomUnavailable: true,
        oddTime,
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}


export async function suggestSessionTime(
  db: DomainDb,
  actor: Actor,
  input: PlanningTime &
    Versioned & { cohortId: string; pausedOnly?: boolean; tuteeId?: string },
) {
  return inTransaction(db, async (tx) => {
    // Pre-lock authorization gate (zero locks held): verify caller eligibility and
    // participant ownership before acquiring global planning locks or running ensureWritable,
    // while still allowing idempotent receipt replays for previously accepted clientKeys.
    await actorAccount(tx, actor, true);
    if (
      !(await precheckPlanningReceipt(tx, actor.id, input.clientKey, [
        "suggest",
        input,
      ]))
    ) {
      await loadOwnedSuggestionCohort(tx, actor, input.cohortId, {
        tuteeId: input.tuteeId,
        readOnly: true,
      });
    }
    await lockPlanningEntry(tx, [actor.id], { policies: ["tutee-policy"] });
    await actorAccount(tx, actor);
    return receipt(tx, actor, input.clientKey, ["suggest", input], async () => {
      // Re-verify participant ownership strictly BEFORE ensureWritable so version,
      // status, or refresh-suppression state never leaks to unauthorized callers.
      const now = new Date();
      const ownedSuggestion = await loadOwnedSuggestionCohort(
        tx,
        actor,
        input.cohortId,
        { tuteeId: input.tuteeId },
      );
      await ensureWritable(tx, ownedSuggestion.cohort, input.expectedVersion, now);
      const tuteeId = await resolveOwnedSuggestionTutee(
        tx,
        actor,
        ownedSuggestion,
        Boolean(input.pausedOnly),
      );
      const cohort = ownedSuggestion.cohort;
      const window = await validateTarget(
        tx,
        cohort.plan,
        input,
        [tuteeId],
        cohort,
        "ONE",
      );
      const suggestion = await tx.sessionPlanningSuggestion.create({
        data: {
          planId: cohort.planId,
          cohortId: cohort.id,
          tuteeId,
          actorUserId: actor.id,
          sourceVersion: cohort.version,
          date: input.date,
          startMin: input.startMin,
          roomId: input.online ? null : window.roomId,
          online: input.online,
        },
      });
      const audience = await recipients(tx, cohort.plan, [tuteeId]);
      const cohortActiveTuteeIds = cohort.plan.participants
        .filter(
          (row) =>
            row.cohortId === cohort.id &&
            (row.status === "SCHEDULED" ||
              row.tutoringPauseSuppressed ||
              row.calendarSuppressed),
        )
        .map((row) => row.tuteeId);
      const tutorSubjectTuteeIds = cohortActiveTuteeIds.length
        ? cohortActiveTuteeIds
        : [tuteeId];
      const room = window.roomId
        ? await tx.room.findUnique({
            where: { id: window.roomId },
            select: { name: true },
          })
        : null;
      for (const person of audience)
        await tx.sessionNotice.create({
          data: {
            dedupeKey: `suggestion:${suggestion.id}:${person.actorKey}`,
            recipientUserId: person.user.id,
            recipientEmail: person.user.email,
            event: "suggestion",
            priority: sessionNoticePriority("suggestion", {
              isActionable: false,
            }),
            context: {
              isActionable: false,
              recipientRole: person.actorKey.startsWith("tutor:")
                ? "tutor"
                : "tutee",
              startsAt: window.startsAt.toISOString(),
              endsAt: window.endsAt.toISOString(),
              timeZone: cohort.plan.timeZone,
              originalStartsAt: cohort.startsAt.toISOString(),
              subjectLabel: resolveSessionNoticeSubjectLabel(
                cohort.plan,
                person.actorKey,
                tutorSubjectTuteeIds,
              ),
              roomLabel: room?.name.slice(0, 120) ?? null,
              online: input.online,
            },
          },
        });
      await audit(tx, suggestion.id, "suggestion");
      return { id: suggestion.id };
    });
  });
}


export async function proposeSessionCancellation(
  db: DomainDb,
  actor: Actor,
  input: Versioned & {
    cohortId: string;
    scope: "ONE" | "ALL";
    tuteeId?: string;
  },
) {
  return inTransaction(db, async (tx) => {
    await actorAccount(tx, actor, true);
    if (
      !(await precheckPlanningReceipt(tx, actor.id, input.clientKey, [
        "proposeCancellation",
        input,
      ]))
    ) {
      await loadOwnedTutorCohort(tx, actor, input.cohortId, true);
    }
    await lockPlanningEntry(tx, [actor.id], {
      policies: ["tutee-policy", "tutor-policy"],
    });
    await actorAccount(tx, actor);
    return receipt(
      tx,
      actor,
      input.clientKey,
      ["proposeCancellation", input],
      async () => {
        const now = new Date();
        const cohort = await loadOwnedTutorCohort(tx, actor, input.cohortId);
        await ensureWritable(tx, cohort, input.expectedVersion, now);
        if (
          cohort.plan.kind !== "EXTRA" ||
          cohort.status !== "SCHEDULED" ||
          (await tx.session.count({ where: { planningCohortId: cohort.id } }))
        )
          return fail(
            "Only an unstarted extra session can be proposed for cancellation.",
            "CONFLICT",
          );
        const roster = cohort.plan.participants
          .filter(
            (row) => row.cohortId === cohort.id && row.status === "SCHEDULED",
          )
          .map((row) => row.tuteeId)
          .sort();
        const mapped = input.tuteeId
          ? await operationalStudentSources(tx, cohort.plan, [input.tuteeId])
          : [];
        const selected =
          input.tuteeId && roster.includes(input.tuteeId)
            ? input.tuteeId
            : mapped.find((id) => roster.includes(id));
        const people =
          input.scope === "ALL" ? roster : selected ? [selected] : [];
        if (!people.length)
          return fail("Select a current learner in this dated session.");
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
          return fail(
            "A scheduling request is already open for these learners.",
            "CONFLICT",
          );
        const request = await tx.sessionPlanningRequest.create({
          data: {
            planId: cohort.planId,
            cohortId: cohort.id,
            kind: "CANCEL",
            scope: input.scope,
            participantIds: people,
          },
        });
        await makeOffer(
          tx,
          request.id,
          `tutor:${cohort.plan.tutorId}`,
          cohort,
          now,
        );
        await audit(tx, request.id, "cancellationProposed");
        return { id: request.id };
      },
    );
  });
}


export async function proposeSession(
  db: DomainDb,
  actor: Actor,
  input: Proposed,
) {
  return inTransaction(db, async (tx) => {
    await actorAccount(tx, actor, true);
    if (
      !(await precheckPlanningReceipt(tx, actor.id, input.clientKey, [
        "propose",
        input,
      ]))
    ) {
      if (input.pairingId) {
        if (input.kind !== "EXTRA" || input.suggestionId || input.pausedOnly) {
          return fail("Pairing-backed proposals apply only to extra sessions.");
        }
        await loadOwnedTutorExtraPairing(
          tx,
          actor,
          input.pairingId,
          input.expectedTuteeIds,
          true,
        );
      } else {
        if (!input.cohortId || input.expectedVersion === undefined) {
          return fail("Select a dated session or active pairing.");
        }
        await loadOwnedTutorCohort(tx, actor, input.cohortId, true);
      }
    }
    await lockPlanningEntry(tx, [actor.id], {
      policies: ["tutee-policy", "tutor-policy"],
    });
    await actorAccount(tx, actor);
    return receipt(tx, actor, input.clientKey, ["propose", input], async () => {
      const now = new Date();
      if (input.pairingId) {
        if (input.kind !== "EXTRA" || input.suggestionId || input.pausedOnly) {
          return fail("Pairing-backed proposals apply only to extra sessions.");
        }
        const ownedPairing = await loadOwnedTutorExtraPairing(
          tx,
          actor,
          input.pairingId,
          input.expectedTuteeIds,
          false,
        );
        const requestedId =
          input.tuteeId && ownedPairing.roster.includes(input.tuteeId)
            ? input.tuteeId
            : undefined;
        const people =
          input.scope === "ALL"
            ? ownedPairing.roster
            : requestedId
              ? [requestedId]
              : [];
        if (!people.length)
          return fail("Select a current learner in this pairing.");
        const timeZone = await getProgramTimeZone(tx);
        let anchorWindow: ReturnType<typeof plannedWindow>;
        try {
          anchorWindow = plannedWindow(
            { date: input.date, startMin: input.startMin, roomId: null, online: true },
            timeZone,
          );
        } catch {
          return fail("Choose a valid 45-minute time in the program timezone.");
        }
        if (anchorWindow.startsAt <= now) {
          return fail("The proposed lesson must start in the future.");
        }
        const requestId = randomUUID();
        const planId = randomUUID();
        const cohortId = randomUUID();
        const rosterHash = fingerprint(
          ownedPairing.entry.pairings.map((row) => [
            row.id,
            row.subject,
            row.tutees.map((item) => item.tuteeId).sort(),
          ]),
        );
        // Anchor the extra-session negotiation to a non-scheduled extra-source plan
        // (persisted with kind="EXTRA" to satisfy SessionPlan_kind_check) capturing
        // the live pairing/group snapshot. Once agreed, finishAgreement materializes
        // a standard SCHEDULED EXTRA SessionPlan & SessionPlanCohort.
        await tx.sessionPlan.create({
          data: {
            id: planId,
            generationKey: `${EXTRA_SOURCE_GENERATION_PREFIX}${requestId}`,
            tutorId: ownedPairing.primary.tutorId,
            termId: ownedPairing.primary.termId,
            originalDate: anchorWindow.date,
            timeZone,
            kind: "EXTRA",
            sourceFingerprint: rosterHash,
            assignments: {
              create: ownedPairing.entry.pairings.map((row, index) => ({
                pairingId: row.id,
                subject: row.subject,
                tuteeIds: row.tutees.map((item) => item.tuteeId).sort(),
                primary: index === 0,
              })),
            },
            cohorts: {
              create: {
                id: cohortId,
                date: anchorWindow.date,
                startMin: anchorWindow.startMin,
                endMin: anchorWindow.endMin,
                startsAt: anchorWindow.startsAt,
                endsAt: anchorWindow.endsAt,
                roomId: null,
                online: true,
                status: "CANCELLED",
              },
            },
            participants: {
              // Scope EXTRA_SOURCE participant rows strictly to the requested
              // learners so uninvited peers in a scope="ONE" proposal never gain
              // plan visibility or receive the anchor cohort in their agenda.
              create: people.map((tuteeId) => ({
                tuteeId,
                cohortId,
                status: "CANCELLED",
                calendarSuppressed: false,
                tutoringPauseSuppressed: false,
              })),
            },
          },
        });
        const request = await tx.sessionPlanningRequest.create({
          data: {
            id: requestId,
            planId,
            cohortId,
            kind: "EXTRA",
            scope: input.scope,
            participantIds: people,
          },
        });
        const current = await makeOffer(
          tx,
          request.id,
          `tutor:${ownedPairing.primary.tutorId}`,
          input,
          now,
        );
        await finishAgreement(tx, current, now);
        await audit(tx, request.id, "proposed");
        return { id: request.id };
      }
      if (!input.cohortId || input.expectedVersion === undefined) {
        return fail("Select a dated session or active pairing.");
      }
      const cohort = await loadOwnedTutorCohort(tx, actor, input.cohortId);
      await ensureWritable(tx, cohort, input.expectedVersion, now);
      const roster = proposalRoster(cohort, input.pausedOnly);
      const requestedSources = input.tuteeId ? await operationalStudentSources(tx, cohort.plan, [input.tuteeId]) : [];
      const requestedId = input.tuteeId && roster.includes(input.tuteeId) ? input.tuteeId : requestedSources.find((id) => roster.includes(id));
      const people =
        input.scope === "ALL"
          ? roster
          : requestedId
            ? [requestedId]
            : [];
      if (!people.length)
        return fail("Select a current learner in this dated session.");
      // Multiple EXTRA requests may be queued concurrently; makeOffer/validateTarget
      // enforces that none of their time windows overlap for the tutor or learners.
      if (input.kind !== "EXTRA") {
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
          return fail(
            "A scheduling request is already open for these learners.",
            "CONFLICT",
          );
      }
      const request = await tx.sessionPlanningRequest.create({
        data: {
          planId: cohort.planId,
          cohortId: cohort.id,
          kind: input.kind,
          scope: input.scope,
          participantIds: people,
        },
      });
      let matchedKey: string | undefined;
      if (input.suggestionId) {
        if (input.kind !== "RESCHEDULE")
          return fail(
            "A reschedule suggestion cannot authorize an extra lesson.",
            "CONFLICT",
          );
        const suggestion = await tx.sessionPlanningSuggestion.findUnique({
          where: { id: input.suggestionId },
        });
        if (suggestion?.cohortId !== cohort.id)
          return fail("The suggestion no longer exists.", "CONFLICT");
        if (
          suggestion.usedAt ||
          suggestion.sourceVersion !== cohort.version ||
          !people.includes(suggestion.tuteeId) ||
          suggestion.date !== input.date ||
          suggestion.startMin !== input.startMin ||
          suggestion.online !== input.online ||
          suggestion.roomId !==
            (input.online ? null : (input.roomId ?? null)) ||
          (
            await studentOwner(tx, suggestion.tuteeId, {
              policyMessage: PARTICIPANT_TUTEE_POLICY_REQUIRED_ERROR,
            })
          ).id !== suggestion.actorUserId
        )
          return fail(
            "The suggestion changed or does not exactly match this proposal.",
            "CONFLICT",
          );
        matchedKey = `tutee:${suggestion.tuteeId}`;
        await tx.sessionPlanningSuggestion.update({
          where: { id: suggestion.id },
          data: { usedAt: now },
        });
      }
      const current = await makeOffer(
        tx,
        request.id,
        `tutor:${cohort.plan.tutorId}`,
        input,
        now,
        matchedKey,
      );
      await finishAgreement(tx, current, now);
      await audit(tx, request.id, "proposed");
      return { id: request.id };
    });
  });
}


export async function respondSession(
  db: DomainDb,
  actor: Actor,
  input: Versioned & {
    requestId: string;
    offerId: string;
    decision: "ACCEPT" | "REJECT";
    alternative?: PlanningTime;
  },
) {
  return inTransaction(db, async (tx) => {
    const precheckNow = new Date();
    await actorAccount(tx, actor, true);
    if (
      !(await precheckPlanningReceipt(tx, actor.id, input.clientKey, [
        "respond",
        input,
      ]))
    ) {
      await loadParticipantRequest(tx, actor, input.requestId, true, {
        now: precheckNow,
      });
    }
    await lockPlanningEntry(tx, [actor.id], {
      policies: ["tutee-policy", "tutor-policy"],
    });
    await actorAccount(tx, actor);
    return receipt(tx, actor, input.clientKey, ["respond", input], async () => {
      const now = new Date();
      const { key: initialKey, request: beforeSettlement } =
        await loadParticipantRequest(tx, actor, input.requestId, false, { now });
      const conflictMessage = "This offer is no longer current. Reload its outcome.";
      if (
        beforeSettlement.status !== "PENDING" ||
        beforeSettlement.version !== input.expectedVersion ||
        beforeSettlement.currentOfferId !== input.offerId
      )
        return fail(conflictMessage, "CONFLICT");

      // A timeout recorded under this lock can advance the checked version
      // while the same offer remains open for the responding participant.
      // Defer any intermediate pending notice until this decision's final
      // request state is known so we never enqueue contradictory emails.
      const settlement = await settleRequest(tx, beforeSettlement, now, {
        deferPendingNotice: true,
      });
      const request = await reloadRequest(tx, beforeSettlement.id);
      if (
        request.status !== "PENDING" ||
        request.version !== (settlement.timeoutVersion ?? input.expectedVersion) ||
        request.currentOfferId !== input.offerId
      )
        return fail(conflictMessage, "CONFLICT");
      // An account can own multiple response keys. Recheck the pending key
      // after a timeout, including its execution ownership and policy.
      const key =
        settlement.timeoutVersion === undefined
          ? initialKey
          : await respondingActor(tx, actor, request, false, { now });
      const offer = request.offers.find((row) => row.id === input.offerId)!;
      const responseOwners = await executionResponseOwnerIds(tx, offer.responses.map((row) => row.id));
      const response = offer.responses.find(
        (row) => row.actorKey === key && (responseOwners.get(row.id) ?? row.actorUserId) === actor.id,
      );
      if (response?.state !== "PENDING")
        return fail(
          "Your response is already recorded or is not required.",
          "CONFLICT",
        );
      // Only transferred responses have execution evidence to advance. Issuing
      // an empty update for an ordinary response creates a spurious audit entry.
      if (responseOwners.has(response.id)) {
        await tx.sessionResponseExecution.updateMany({
          where: { responseId: response.id },
          data: { respondedByUserId: actor.id, revision: { increment: 1 } },
        });
      }
      if (input.decision === "ACCEPT") {
        await tx.sessionPlanningResponse.update({
          where: { id: response.id },
          data: { state: "ACCEPTED", acceptedBy: "EXPLICIT", respondedAt: now },
        });
        await tx.sessionPlanningRequest.update({
          where: { id: request.id },
          data: { version: { increment: 1 } },
        });
        await finishAgreement(tx, await reloadRequest(tx, request.id), now);
        const latest = await reloadRequest(tx, request.id);
        if (latest.status === "PENDING") {
          if (
            settlement.deferredPendingNoticeEvent &&
            latest.currentOfferId === input.offerId
          ) {
            await notice(tx, request, settlement.deferredPendingNoticeEvent);
          }
          await notice(tx, latest, "response_accepted");
        }
      } else if (request.kind === "CANCEL") {
        if (input.alternative)
          return fail("A cancellation response does not propose another time.");
        await tx.sessionPlanningResponse.update({
          where: { id: response.id },
          data: { state: "REJECTED", respondedAt: now },
        });
        await closeRequest(
          tx,
          request,
          "REJECTED",
          "cancellation_rejected",
          now,
        );
      } else {
        const action =
          request.scope === "ONE"
            ? oneNegotiationAction(request.stage, input.decision)
            : "COUNTER";
        const used = ids(request.rejectionKeys);
        if (request.scope === "ALL" && used.includes(key))
          return fail(
            "Your group rejection is already used. Ask for separate rescheduling.",
            "CONFLICT",
          );
        if (action !== "CANCEL" && !input.alternative)
          return fail("Supply an alternative available time.");
        await tx.sessionPlanningResponse.update({
          where: { id: response.id },
          data: { state: "REJECTED", respondedAt: now },
        });
        if (action === "CANCEL") {
          if (request.kind !== "EXTRA")
            await tx.sessionPlanParticipant.updateMany({
              where: {
                planId: request.planId,
                tuteeId: { in: ids(request.participantIds) },
              },
              data: {
                status: "CANCELLED",
                calendarSuppressed: false,
                tutoringPauseSuppressed: false,
                version: { increment: 1 },
              },
            });
          if (request.kind !== "EXTRA") {
            const remaining = await tx.sessionPlanParticipant.count({
              where: { cohortId: request.cohortId, status: "SCHEDULED" },
            });
            const source = await tx.sessionPlanCohort.findUniqueOrThrow({
              where: { id: request.cohortId },
            });
            const nextSourceStatus =
              remaining && !source.sourceInvalidated ? "SCHEDULED" : "CANCELLED";
            await tx.sessionPlanCohort.update({
              where: { id: request.cohortId },
              data: {
                status: nextSourceStatus,
                version: { increment: 1 },
              },
            });
            await reconcileCohortExcuses(tx, {
              cohortId: request.cohortId,
              tuteeIds: ids(request.participantIds),
              reason: "Session cancelled after reschedule negotiation.",
              now,
            });
            if (nextSourceStatus === "CANCELLED") {
              await reconcileCohortPendingRequests(tx, request.cohortId, now, request.id);
            }
          }
          await closeRequest(tx, request, "CANCELLED", "cancelled", now);
        } else {
          await tx.sessionPlanningRequest.update({
            where: { id: request.id },
            data: {
              stage:
                request.scope === "ONE" ? request.stage + 1 : request.stage,
              rejectionKeys: [...used, key],
            },
          });
          await makeOffer(tx, request.id, key, input.alternative!, now);
        }
      }
      await audit(tx, request.id, "responded");
      return { id: request.id };
    });
  });
}


export async function requestSeparateSession(
  db: DomainDb,
  actor: Actor,
  input: Versioned & { requestId: string },
) {
  return inTransaction(db, async (tx) => {
    const precheckNow = new Date();
    await actorAccount(tx, actor, true);
    if (
      !(await precheckPlanningReceipt(tx, actor.id, input.clientKey, [
        "split",
        input,
      ]))
    ) {
      await loadParticipantRequest(tx, actor, input.requestId, true, {
        now: precheckNow,
      });
    }
    await lockPlanningEntry(tx, [actor.id], {
      policies: ["tutee-policy", "tutor-policy"],
    });
    await actorAccount(tx, actor);
    return receipt(tx, actor, input.clientKey, ["split", input], async () => {
      const now = new Date();
      const { request: beforeSettlement } = await loadParticipantRequest(
        tx,
        actor,
        input.requestId,
        false,
        { now },
      );
      const conflictMessage =
        "Separate rescheduling is not available for this request.";
      if (
        beforeSettlement.kind === "CANCEL" ||
        beforeSettlement.scope !== "ALL" ||
        beforeSettlement.status !== "PENDING" ||
        beforeSettlement.version !== input.expectedVersion
      )
        return fail(conflictMessage, "CONFLICT");
      const settlement = await settleRequest(tx, beforeSettlement, now, {
        deferPendingNotice: true,
      });
      const request = await reloadRequest(tx, beforeSettlement.id);
      if (
        request.kind === "CANCEL" ||
        request.scope !== "ALL" ||
        request.status !== "PENDING" ||
        request.version !== (settlement.timeoutVersion ?? input.expectedVersion)
      )
        return fail(conflictMessage, "CONFLICT");
      const splitKey = await resolveSplitEligibleActor(tx, actor, request);
      if (!splitKey) return fail(conflictMessage, "CONFLICT");
      // Changing parent state immediately removes its hold and disables every old deadline.
      await closeRequest(
        tx,
        request,
        "SPLIT_REQUESTED",
        "split_requested",
        now,
      );
      return { id: request.id };
    });
  });
}


export async function formalizeSeparateSessions(
  db: DomainDb,
  actor: Actor,
  input: Versioned & {
    requestId: string;
    childOffers?: Record<string, PlanningTime>;
    cancel?: boolean;
  },
) {
  return inTransaction(db, async (tx) => {
    await actorAccount(tx, actor, true);
    if (
      !(await precheckPlanningReceipt(tx, actor.id, input.clientKey, [
        "formalizeSplit",
        input,
      ]))
    ) {
      await loadOwnedTutorRequest(tx, actor, input.requestId, true);
    }
    await lockPlanningEntry(tx, [actor.id], {
      policies: ["tutee-policy", "tutor-policy"],
    });
    await actorAccount(tx, actor);
    return receipt(
      tx,
      actor,
      input.clientKey,
      ["formalizeSplit", input],
      async () => {
        const now = new Date();
        let parent = await loadOwnedTutorRequest(tx, actor, input.requestId);
        await settleRequest(tx, parent, now);
        parent = await reloadRequest(tx, parent.id);
        if (
          parent.kind === "CANCEL" ||
          parent.status !== "SPLIT_REQUESTED" ||
          parent.version !== input.expectedVersion
        )
          return fail("The split request changed. Reload first.", "CONFLICT");
        if (
          input.cancel &&
          input.childOffers &&
          Object.keys(input.childOffers).length > 0
        )
          return fail(
            "Cannot supply individual child offers while cancelling a split request.",
          );
        const offer = parent.offers.find(
          (row) => row.id === parent.currentOfferId,
        );
        if (!offer)
          return fail(
            "The split request has no active offer. Reload first.",
            "CONFLICT",
          );
        const source = await loadCohort(tx, parent.cohortId);
        const refresh = (await readSessionRefreshSchedules(tx)).get(
          parent.plan.termId,
        );
        if (
          source.refreshSuppressed ||
          sessionRefreshSuppressed(source, refresh, now) ||
          sessionExceedsRefresh(offer, refresh)
        )
          return fail(SESSION_REFRESH_BOUNDARY_ERROR, "CONFLICT");
        const participants = ids(parent.participantIds);
        if (
          source.startsAt <= now ||
          !(await sourceIsCurrent(tx, parent.plan)) ||
          !(await sourceStatusAllowsRequest(
            tx,
            source,
            parent.kind,
            participants,
          ))
        )
          return fail(
            "The original session has started or its roster changed. Reload the split outcome.",
            "CONFLICT",
          );
        if (input.cancel) {
          const expired = offer.startsAt <= now;
          await closeRequest(
            tx,
            parent,
            expired ? "EXPIRED" : "STALE",
            expired ? "expired" : "stale",
            now,
          );
          return {
            id: parent.id,
            childIds: [] as string[],
            skippedParticipantIds: participants,
          };
        }
        const resolvedChildOffers = new Map<string, PlanningTime>();
        for (const [key, customTime] of Object.entries(input.childOffers ?? {})) {
          let targetTuteeId: string | undefined;
          if (participants.includes(key)) {
            targetTuteeId = key;
          } else {
            const matched = (
              await operationalStudentSources(tx, parent.plan, [key])
            ).filter((id) => participants.includes(id));
            if (matched.length === 1) targetTuteeId = matched[0];
          }
          if (!targetTuteeId)
            return fail(
              "Custom split offer references a participant not in this split request.",
            );
          if (resolvedChildOffers.has(targetTuteeId))
            return fail(
              "Duplicate custom split offer for the same participant.",
            );
          resolvedChildOffers.set(targetTuteeId, customTime);
        }
        const responseOwners = await executionResponseOwnerIds(
          tx,
          offer.responses.map((row) => row.id),
        );
        const childIds: string[] = [];
        const skippedParticipantIds: string[] = [];
        const parentKind =
          parent.kind === "EXTRA" ? "EXTRA" : "RESCHEDULE";
        for (const tuteeId of participants) {
          const customOffer = resolvedChildOffers.get(tuteeId);
          if (!customOffer) {
            if (offer.startsAt <= now) {
              skippedParticipantIds.push(tuteeId);
              continue;
            }
            const currentSource = await loadCohort(tx, parent.cohortId);
            try {
              await validateTarget(
                tx,
                parent.plan,
                offer,
                [tuteeId],
                currentSource,
                "ONE",
                undefined,
                now,
                undefined,
                false,
                undefined,
                parentKind,
                false,
                undefined,
                parent.id,
              );
            } catch (error) {
              if (error instanceof TRPCError) {
                skippedParticipantIds.push(tuteeId);
                continue;
              }
              throw error;
            }
          }
          const child = await tx.sessionPlanningRequest.create({
            data: {
              planId: parent.planId,
              cohortId: parent.cohortId,
              kind: parent.kind,
              scope: "ONE",
              participantIds: [tuteeId],
              parentRequestId: parent.id,
            },
          });
          const mappedParticipant = parent.plan.participants.find(
            (row) => row.tuteeId === tuteeId,
          );
          const participantExecution = mappedParticipant
            ? await tx.sessionParticipantExecution.findUnique({
                where: { participantId: mappedParticipant.id },
              })
            : null;
          const owner = await studentOwner(
            tx,
            participantExecution?.tuteeId ?? tuteeId,
            { policyMessage: PARTICIPANT_TUTEE_POLICY_REQUIRED_ERROR },
          );
          const targetOffer = customOffer ?? offer;
          const matchesParentOffer =
            !customOffer ||
            (customOffer.date === offer.date &&
              customOffer.startMin === offer.startMin &&
              Boolean(customOffer.online) === offer.online &&
              (customOffer.online ? null : (customOffer.roomId ?? null)) ===
                (offer.online ? null : (offer.roomId ?? null)));
          const mutual =
            matchesParentOffer &&
            offer.startsAt > now &&
            offer.responses.some(
              (row) =>
                row.actorKey === `tutor:${parent.plan.tutorId}` &&
                (responseOwners.get(row.id) ?? row.actorUserId) === actor.id &&
                row.state === "ACCEPTED" &&
                affirmativeAcceptance.has(row.acceptedBy ?? ""),
            ) &&
            offer.responses.some(
              (row) =>
                row.actorKey === `tutee:${tuteeId}` &&
                (responseOwners.get(row.id) ?? row.actorUserId) === owner.id &&
                row.state === "ACCEPTED" &&
                affirmativeAcceptance.has(row.acceptedBy ?? ""),
            );
          const current = await makeOffer(
            tx,
            child.id,
            `tutor:${parent.plan.tutorId}`,
            targetOffer,
            now,
            mutual ? `tutee:${tuteeId}` : undefined,
          );
          await finishAgreement(tx, current, now);
          childIds.push(child.id);
        }
        if (childIds.length > 0) {
          await closeRequest(tx, parent, "SPLIT", "split", now);
        } else {
          // None of the carried parent offers could be reused individually
          // (e.g. parent ALL offer overlapped source, lost its unheld slot, or
          // started before source). Close the parent cleanly so participants
          // can propose fresh individual times without deadlock.
          const expired = offer.startsAt <= now;
          await closeRequest(
            tx,
            parent,
            expired ? "EXPIRED" : "STALE",
            expired ? "expired" : "stale",
            now,
          );
        }
        return {
          id: parent.id,
          childIds,
          ...(skippedParticipantIds.length ? { skippedParticipantIds } : {}),
        };
      },
    );
  });
}
