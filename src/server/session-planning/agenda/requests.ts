import {
  compareOwnedOfferResponses,
  isPendingResponseDueTimeout,
} from "~/lib/session-planning";
import {
  effectiveOfferCutoffAt,
  type SessionRefreshSchedule,
  sessionRefreshSuppressed,
  sessionExceedsRefresh,
} from "../refresh-boundary";
import type { createSchoolCalendarSnapshot } from "~/lib/school-calendar";
import {
  type TutoringPauseRange,
  isRegularTutoringPaused,
} from "~/lib/tutoring-policy";
import type { TransactionDb } from "~/server/transactions";
import { type Actor, fail, ids, type Request } from "../core";
import type { AgendaCohortRow } from "./shared";

export async function projectAgendaRequests(
  tx: TransactionDb,
  params: {
    requests: readonly Request[];
    rowById: ReadonlyMap<string, AgendaCohortRow>;
    role: "tutor" | "tutee";
    actor: Actor;
    owned: string[];
    ownedSources: (plan: {
      participants: readonly { id: string; tuteeId: string }[];
    }) => string[];
    tutoringPauses: readonly TutoringPauseRange[];
    refreshSchedules: ReadonlyMap<string, SessionRefreshSchedule>;
    calendarSnapshot: ReturnType<typeof createSchoolCalendarSnapshot>;
    executionByResponse: ReadonlyMap<
      string,
      {
        responseId: string;
        userId: string;
        profileKind: string;
        profileId: string;
      }
    >;
    tutorNames: ReadonlyMap<string, string>;
    studentNames: ReadonlyMap<string, string>;
    now: Date;
  },
) {
  const {
    requests,
    rowById,
    role,
    actor,
    owned,
    ownedSources,
    tutoringPauses,
    refreshSchedules,
    calendarSnapshot,
    executionByResponse,
    tutorNames,
    studentNames,
    now,
  } = params;

  const explicitOfferIds = new Set<string>();
  const unpausedOfferIds: string[] = [];
  for (const request of requests) {
    const offer = request.offers.find(
      (row) => row.id === request.currentOfferId,
    );
    if (!offer) continue;
    if (isRegularTutoringPaused(offer.date, tutoringPauses)) {
      explicitOfferIds.add(offer.id);
    } else {
      unpausedOfferIds.push(offer.id);
    }
  }
  if (unpausedOfferIds.length) {
    const explicitNotices = await tx.sessionNotice.findMany({
      where: {
        offerId: { in: unpausedOfferIds },
        attemptStartedAt: { not: null },
        context: { path: ["requiresExplicitAcceptance"], equals: true },
      },
      select: { offerId: true },
      distinct: ["offerId"],
    });
    for (const row of explicitNotices) {
      if (row.offerId) explicitOfferIds.add(row.offerId);
    }
  }

  const projected = [];
  for (const request of requests) {
    const source = rowById.get(request.cohortId);
    const offer = request.offers.find(
      (row) => row.id === request.currentOfferId,
    );
    if (
      (source &&
        (source.refreshSuppressed ||
          sessionRefreshSuppressed(
            source,
            refreshSchedules.get(source.plan.termId),
            now,
          ))) ||
      (offer &&
        sessionExceedsRefresh(offer, refreshSchedules.get(request.plan.termId)))
    )
      continue;
    const requestOwned = role === "tutee" ? ownedSources(request.plan) : owned;
    if (
      role === "tutee" &&
      !ids(request.participantIds).some((id) => requestOwned.includes(id))
    )
      continue;
    const responseName = (
      response: Request["offers"][number]["responses"][number],
    ) => {
      const pin =
        response.state === "PENDING"
          ? executionByResponse.get(response.id)
          : undefined;
      if (pin) {
        const names = pin.profileKind === "TUTOR" ? tutorNames : studentNames;
        return (
          names.get(pin.profileId) ??
          fail("The executing response profile is unavailable.", "CONFLICT")
        );
      }
      return response.actorKey.startsWith("tutor:")
        ? request.plan.tutor.englishName
        : (request.plan.participants.find(
            (person) => `tutee:${person.tuteeId}` === response.actorKey,
          )?.tutee.englishName ?? "Tutee");
    };
    const responses =
      offer?.responses
        .filter(
          (response) =>
            role === "tutor" ||
            (executionByResponse.get(response.id)?.userId ??
              response.actorUserId) === actor.id ||
            response.actorKey.startsWith("tutor:"),
        )
        .map((response) => ({
          id: response.id,
          actorKey: response.actorKey,
          name: responseName(response),
          state: response.state,
          deadline: response.deadline,
          deliveredAt: response.deliveredAt,
          acceptedBy: response.acceptedBy,
          isMe:
            (executionByResponse.get(response.id)?.userId ??
              response.actorUserId) === actor.id,
        })) ?? [];
    const requiresExplicitAcceptance = Boolean(
      offer && explicitOfferIds.has(offer.id),
    );
    const effectiveCutoffAt = offer
      ? effectiveOfferCutoffAt(
          offer.cutoffAt,
          offer.startsAt,
          source?.startsAt ?? offer.startsAt,
        )
      : null;
    const cutoffReached = Boolean(
      effectiveCutoffAt && effectiveCutoffAt.getTime() <= now.getTime(),
    );
    const hasOpenPendingResponse =
      offer?.responses.some(
        (response) =>
          response.state === "PENDING" &&
          !isPendingResponseDueTimeout(response, {
            now,
            requiresExplicitAcceptance,
            cutoffReached,
          }),
      ) ?? false;
    const myResponses = responses
      .filter((response) => response.isMe)
      .sort((a, b) =>
        compareOwnedOfferResponses(a, b, {
          now,
          requiresExplicitAcceptance,
          cutoffReached,
        }),
      );
    const myResponse = myResponses[0] ?? null;
    projected.push({
      id: request.id,
      version: request.version,
      planId: request.planId,
      cohortId: request.cohortId,
      kind: request.kind,
      scope: request.scope,
      status: request.status,
      stage: request.stage,
      participantIds:
        role === "tutor"
          ? ids(request.participantIds)
          : ids(request.participantIds).filter((id) =>
              requestOwned.includes(id),
            ),
      currentOffer: offer
        ? {
            id: offer.id,
            date: offer.date,
            startMin: offer.startMin,
            endMin: offer.endMin,
            roomId: offer.roomId,
            online: offer.online,
            startsAt: offer.startsAt,
            endsAt: offer.endsAt,
            cutoffAt: offer.cutoffAt,
            ...(requiresExplicitAcceptance
              ? { requiresExplicitAcceptance: true }
              : {}),
            responses,
            myResponse,
            schoolClosed: !calendarSnapshot.resolve(offer.date).isSchoolDay,
            canReject:
              request.status === "PENDING" &&
              !cutoffReached &&
              myResponse?.state === "PENDING" &&
              !isPendingResponseDueTimeout(myResponse, {
                now,
                requiresExplicitAcceptance,
                cutoffReached,
              }) &&
              (request.scope === "ONE" ||
                !ids(request.rejectionKeys).includes(myResponse.actorKey)),
            canRequestSplit:
              request.kind !== "CANCEL" &&
              request.status === "PENDING" &&
              !cutoffReached &&
              hasOpenPendingResponse &&
              request.scope === "ALL" &&
              myResponses.some((response) =>
                ids(request.rejectionKeys).includes(response.actorKey),
              ),
          }
        : null,
    });
  }
  return projected;
}
