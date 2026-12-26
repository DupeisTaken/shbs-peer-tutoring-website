import { insertSessionNotices } from "./notice-inserts";
import { sessionNoticePriority } from "./notice-priority";
import { sessionNoticeContext } from "~/server/session-planning-notice-copy";
import type { TransactionDb } from "~/server/transactions";
import { getProgramTimingSettings } from "~/server/program/timing-settings-reader";
import { PROGRAM_TIMING_BOUNDS, DEFAULT_PROGRAM_TIMING_SETTINGS, HOUR_MS } from "~/lib/program-timing";
import { type Request, type NoticePlan, ids, type Cohort } from "./core";
import { offerRequiresExplicitAgreement } from "./pause-policy";
import { recipients, resolveSessionNoticeSubjectLabel } from "./recipients";


const RESPONSE_WINDOW_NOTICE_EVENTS = new Set([
  "proposed",
  "countered",
  "cancellation_proposed",
  "autoaccepted",
  "response_autoaccepted",
  "cancellation_response_autoaccepted",
]);


const AUTOACCEPTED_NOTICE_EVENTS = new Set([
  "autoaccepted",
  "response_autoaccepted",
  "cancellation_response_autoaccepted",
]);


export function isValidResponseWindowHours(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= PROGRAM_TIMING_BOUNDS.sessionResponseWindowHours.min &&
    value <= PROGRAM_TIMING_BOUNDS.sessionResponseWindowHours.max
  );
}


async function resolveNoticeResponseWindowHours(
  tx: TransactionDb,
  event: string,
  offer: Request["offers"][number] | undefined,
): Promise<number | undefined> {
  if (!RESPONSE_WINDOW_NOTICE_EVENTS.has(event)) return undefined;
  const liveHours = (await getProgramTimingSettings(tx)).sessionResponseWindowHours;
  // Omit the key when the governing window is the default 24h and matches live
  // ProgramTimingSettings so default-settings notices preserve exact baseline
  // SessionNotice.context shape (while still recording non-default windows and
  // any 24h auto-accept whose live setting has since changed).
  const persistWindowHours = (hours: number) =>
    hours === DEFAULT_PROGRAM_TIMING_SETTINGS.sessionResponseWindowHours &&
    hours === liveHours
      ? undefined
      : hours;
  if (AUTOACCEPTED_NOTICE_EVENTS.has(event) && offer) {
    // Prefer the exact response window admitted on this offer's delivered proposal/counteroffer.
    const admittedOfferNotice = await tx.sessionNotice.findFirst({
      where: {
        offerId: offer.id,
        attemptStartedAt: { not: null },
        event: { in: ["proposed", "countered", "cancellation_proposed"] },
      },
      orderBy: { attemptStartedAt: "asc" },
      select: { context: true },
    });
    const admittedHours = sessionNoticeContext(
      admittedOfferNotice?.context,
    ).responseWindowHours;
    if (admittedHours !== undefined) {
      return persistWindowHours(admittedHours);
    }

    // Fallback for legacy offers without a stored window: recover unclamped TIMEOUT span.
    const timedOut = offer.responses.find(
      (row) =>
        row.acceptedBy === "TIMEOUT" &&
        row.deliveredAt !== null &&
        row.deadline !== null &&
        row.deadline.getTime() < offer.cutoffAt.getTime(),
    );
    if (timedOut?.deliveredAt && timedOut.deadline) {
      const diffMs =
        timedOut.deadline.getTime() - timedOut.deliveredAt.getTime();
      if (diffMs > 0 && diffMs % HOUR_MS === 0) {
        const derivedHours = diffMs / HOUR_MS;
        if (isValidResponseWindowHours(derivedHours)) {
          return persistWindowHours(derivedHours);
        }
      }
    }
  }
  return persistWindowHours(liveHours);
}


export async function notice(
  tx: TransactionDb,
  request: Request,
  event: string,
  offerId?: string,
  subjectPlanOverride?: Pick<NoticePlan, "assignments" | "continuationMembers">,
) {
  const offer = request.offers.find(
    (row) => row.id === (offerId ?? request.currentOfferId),
  );
  const isRescheduleCancellation =
    event === "cancelled" && request.kind === "RESCHEDULE";
  const isExtraCancellation =
    event === "cancelled" && request.kind === "EXTRA";
  const initial = await tx.sessionNotice.findFirst({
    where: { requestId: request.id, event: "proposed" },
    orderBy: { createdAt: "asc" },
    select: { context: true },
  });
  const context = initial?.context;
  const initialOriginal =
    context &&
    typeof context === "object" &&
    !Array.isArray(context) &&
    typeof context.originalStartsAt === "string"
      ? context.originalStartsAt
      : null;
  // For a stage-3 RESCHEDULE cancellation, the actual cancelled appointment is
  // the source cohort, not the final rejected offer.
  const sourceCohort =
    isRescheduleCancellation || (!initialOriginal && !isExtraCancellation)
      ? await tx.sessionPlanCohort.findUnique({
          where: { id: request.cohortId },
          select: { startsAt: true, endsAt: true, roomId: true, online: true },
        })
      : null;
  const original = isExtraCancellation
    ? null
    : (initialOriginal ?? sourceCohort?.startsAt.toISOString() ?? null);
  const effectiveRoomId = isRescheduleCancellation
    ? (sourceCohort?.roomId ?? null)
    : (offer?.roomId ?? null);
  const effectiveOnline = isRescheduleCancellation
    ? (sourceCohort?.online ?? false)
    : (offer?.online ?? false);
  const room = effectiveRoomId
    ? await tx.room.findUnique({
        where: { id: effectiveRoomId },
        select: { name: true },
      })
    : null;
  const requiresExplicitAcceptance = !!offer && await offerRequiresExplicitAgreement(tx, offer);
  const responseWindowHours = await resolveNoticeResponseWindowHours(
    tx,
    event,
    offer,
  );
  const affectedTuteeIds = ids(request.participantIds);
  for (const recipient of await recipients(
    tx,
    request.plan,
    affectedTuteeIds,
    false,
  )) {
    const response = offer?.responses.find(
      (row) => row.actorKey === recipient.actorKey && row.state === "PENDING",
    );
    const actionable =
      ["proposed", "countered"].includes(event) &&
      request.status === "PENDING" &&
      Boolean(response) &&
      request.currentOfferId === offer?.id;
    await tx.sessionNotice.upsert({
      where: {
        dedupeKey: `${request.id}:${request.version}:${event}:${recipient.actorKey}`,
      },
      update: {},
      create: {
        dedupeKey: `${request.id}:${request.version}:${event}:${recipient.actorKey}`,
        requestId: request.id,
        offerId: offer?.id,
        responseId: actionable ? response?.id : null,
        recipientUserId: recipient.user.id,
        recipientEmail: recipient.user.email,
        event,
        priority: sessionNoticePriority(event, { isActionable: actionable }),
        context: {
          isActionable: actionable,
          recipientRole: recipient.actorKey.startsWith("tutor:")
            ? "tutor"
            : "tutee",
          ...(requiresExplicitAcceptance ? { requiresExplicitAcceptance: true } : {}),
          ...(responseWindowHours !== undefined ? { responseWindowHours } : {}),
          startsAt: isRescheduleCancellation
            ? (sourceCohort?.startsAt.toISOString() ?? original)
            : (offer?.startsAt.toISOString() ?? null),
          endsAt: isRescheduleCancellation
            ? (sourceCohort?.endsAt.toISOString() ?? null)
            : (offer?.endsAt.toISOString() ?? null),
          originalStartsAt: original,
          ...(isRescheduleCancellation && offer
            ? {
                proposedStartsAt: offer.startsAt.toISOString(),
                proposedEndsAt: offer.endsAt.toISOString(),
              }
            : {}),
          subjectLabel: resolveSessionNoticeSubjectLabel(
            subjectPlanOverride ?? request.plan,
            recipient.actorKey,
            affectedTuteeIds,
            isRescheduleCancellation
              ? (sourceCohort?.startsAt ?? offer?.startsAt)
              : offer?.startsAt,
          ),
          roomLabel: room?.name.slice(0, 120) ?? null,
          online: effectiveOnline,
          timeZone: request.plan.timeZone,
          stage: ["A", "B", "C"][request.stage - 1] ?? "GROUP",
          scope: request.scope,
          kind: request.kind,
          ...(event === "deadline_missed"
            ? { outcomeReason: "MISSED_AUTOMATIC_RESPONSE_WINDOW" }
            : {}),
        },
      },
    });
  }
}


export async function notifyPlanChange(
  tx: TransactionDb,
  plan: NoticePlan,
  cohort: Cohort,
  event: string,
  originalStartsAt = cohort.startsAt,
  affectedTuteeIds?: readonly string[],
  tutoringPause?: { pauseStartDate: string; pauseEndDate: string },
) {
  const targetTuteeIds = plan.participants
    .filter(
      (person) =>
        person.cohortId === cohort.id &&
        (!affectedTuteeIds || affectedTuteeIds.includes(person.tuteeId)),
    )
    .map((person) => person.tuteeId);
  const audience = await recipients(tx, plan, targetTuteeIds, false);
  const room = cohort.roomId
    ? await tx.room.findUnique({
        where: { id: cohort.roomId },
        select: { name: true },
      })
    : null;
  await insertSessionNotices(
    tx,
    audience.map((person) => ({
      dedupeKey: `cohort:${cohort.id}:${cohort.version}:${event}:${person.actorKey}`,
      recipientUserId: person.user.id,
      recipientEmail: person.user.email,
      event,
      priority: sessionNoticePriority(event, { isActionable: false }),
      context: {
        isActionable: false,
        recipientRole: person.actorKey.startsWith("tutor:") ? "tutor" : "tutee",
        startsAt: cohort.startsAt.toISOString(),
        endsAt: cohort.endsAt.toISOString(),
        timeZone: plan.timeZone,
        originalStartsAt: originalStartsAt.toISOString(),
        subjectLabel: resolveSessionNoticeSubjectLabel(
          plan,
          person.actorKey,
          targetTuteeIds,
          cohort.startsAt,
        ),
        roomLabel: room?.name.slice(0, 120) ?? null,
        online: cohort.online,
        ...(tutoringPause ? {
          outcomeReason: "TUTORING_PAUSE",
          ...tutoringPause,
        } : {}),
      },
    })),
  );
}
