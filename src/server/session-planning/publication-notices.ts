import type { Prisma, SessionPlanCohort } from "../../../generated/prisma";
import { filterPlanSubjectsForTutees } from "~/lib/tutee-excuse";
import type { TransactionDb } from "~/server/transactions";
import { insertSessionNotices } from "./notice-inserts";
import { sessionNoticePriority } from "./notice-priority";
import { notificationTuteeRecipients } from "./notification-recipients";

const READ_BATCH_SIZE = 500;
type PublicationCohort = Pick<
  SessionPlanCohort,
  "id" | "version" | "startsAt" | "endsAt" | "roomId" | "online"
>;
type TutoringPauseNotice = Readonly<{ pauseStartDate: string; pauseEndDate: string }>;
export type PublicationAssignmentSubject = Readonly<{
  pairingId: string;
  subject: string;
  tuteeIds: readonly string[];
}>;
export type PublicationContinuationMember = Readonly<{
  pairingId: string;
  tuteeId: string;
  releasedAt?: Date | null;
}>;
export type PublicationNoticeInput = Readonly<{
  tutorId: string;
  timeZone: string;
  subjects: readonly string[];
  assignments?: readonly PublicationAssignmentSubject[];
  continuationMembers?: readonly PublicationContinuationMember[];
  cohort: Readonly<PublicationCohort>;
  tuteeIds: readonly string[];
  event: "schedule_updated" | "cancelled";
  tutoringPause?: TutoringPauseNotice;
}>;
export type PublicationNotice = Readonly<{
  tutorId: string;
  timeZone: string;
  subjects: readonly string[];
  assignments?: readonly PublicationAssignmentSubject[];
  continuationMembers?: readonly PublicationContinuationMember[];
  cohort: Readonly<
    Omit<PublicationCohort, "startsAt" | "endsAt"> & {
      startsAt: string;
      endsAt: string;
    }
  >;
  tuteeIds: readonly string[];
  event: PublicationNoticeInput["event"];
  tutoringPause?: TutoringPauseNotice;
}>;

/** Capture the decided audience and clocks before later publication writes.
 * ISO strings and copied/frozen arrays avoid mutable Date/roster references.
 */
export function capturePublicationNotice(
  input: PublicationNoticeInput,
): PublicationNotice {
  return Object.freeze({
    tutorId: input.tutorId,
    timeZone: input.timeZone,
    subjects: Object.freeze([...input.subjects]),
    ...(input.assignments
      ? {
          assignments: Object.freeze(
            input.assignments.map((assignment) =>
              Object.freeze({
                pairingId: assignment.pairingId,
                subject: assignment.subject,
                tuteeIds: Object.freeze([...assignment.tuteeIds]),
              }),
            ),
          ),
        }
      : {}),
    ...(input.continuationMembers
      ? {
          continuationMembers: Object.freeze(
            input.continuationMembers.map((member) =>
              Object.freeze({
                pairingId: member.pairingId,
                tuteeId: member.tuteeId,
                releasedAt:
                  member.releasedAt instanceof Date
                    ? new Date(member.releasedAt.getTime())
                    : (member.releasedAt ?? null),
              }),
            ),
          ),
        }
      : {}),
    cohort: Object.freeze({
      id: input.cohort.id,
      version: input.cohort.version,
      startsAt: input.cohort.startsAt.toISOString(),
      endsAt: input.cohort.endsAt.toISOString(),
      roomId: input.cohort.roomId,
      online: input.cohort.online,
    }),
    tuteeIds: Object.freeze([...input.tuteeIds]),
    event: input.event,
    ...(input.tutoringPause ? { tutoringPause: Object.freeze({ ...input.tutoringPause }) } : {}),
  });
}

/** Finalize only newly created, non-actionable publication notices. The caller
 * owns the planning fence/transaction and has already serialized every conflict
 * decision and plan/cohort/participant write. Reconciliation and formal requests
 * retain their existing paths, including original-clock and response authority.
 *
 * Contacts/room names are deliberately read fresh at finalization; the decided
 * audience/clocks above are never rederived from a later cohort. This is no
 * authority cache. Delivery independently rechecks address ownership after commit.
 * Errors propagate so the caller rolls back publication and all notice inserts.
 */
export async function queuePublicationNotices(
  tx: Pick<
    TransactionDb,
    "user" | "studentProfileOwnership" | "room" | "sessionNotice"
  >,
  descriptors: readonly PublicationNotice[],
): Promise<void> {
  if (!descriptors.length) return;
  const tutorIds = [...new Set(descriptors.map((notice) => notice.tutorId))];
  const tuteeIds = [
    ...new Set(descriptors.flatMap((notice) => notice.tuteeIds)),
  ];
  const roomIds = [
    ...new Set(
      descriptors.flatMap((notice) =>
        notice.cohort.roomId ? [notice.cohort.roomId] : [],
      ),
    ),
  ];
  const tutors = new Map<string, { id: string; email: string }>();
  for (let offset = 0; offset < tutorIds.length; offset += READ_BATCH_SIZE) {
    const users = await tx.user.findMany({
      where: {
        tutorId: { in: tutorIds.slice(offset, offset + READ_BATCH_SIZE) },
      },
      select: { id: true, email: true, tutorId: true },
    });
    for (const user of users)
      if (user.tutorId !== null) tutors.set(user.tutorId, user);
  }
  const tutees = new Map<string, { id: string; email: string }>();
  for (let offset = 0; offset < tuteeIds.length; offset += READ_BATCH_SIZE)
    for (const { tuteeId, user } of await notificationTuteeRecipients(
      tx,
      tuteeIds.slice(offset, offset + READ_BATCH_SIZE),
    ))
      tutees.set(tuteeId, user);
  const roomNames = new Map<string, string>();
  for (let offset = 0; offset < roomIds.length; offset += READ_BATCH_SIZE) {
    const rooms = await tx.room.findMany({
      where: { id: { in: roomIds.slice(offset, offset + READ_BATCH_SIZE) } },
      select: { id: true, name: true },
    });
    for (const room of rooms) roomNames.set(room.id, room.name);
  }
  const intents: Prisma.SessionNoticeCreateManyInput[] = [];
  for (const notice of descriptors) {
    const tutor = tutors.get(notice.tutorId);
    const audience = tutor?.email
      ? [{ actorKey: `tutor:${notice.tutorId}`, user: tutor }]
      : [];
    for (const tuteeId of notice.tuteeIds) {
      const user = tutees.get(tuteeId);
      if (user) audience.push({ actorKey: `tutee:${tuteeId}`, user });
    }
    const { cohort } = notice;
    // Preserve the legacy stored context verbatim, including null room labels,
    // leading whitespace and clipping. Rendering owns sessionNoticeContext.
    // Scope subjectLabel per tutee when assignment ownership is available so
    // shared group cohorts never leak sibling tutees' subjects.
    const baseContext = {
      isActionable: false,
      startsAt: cohort.startsAt,
      endsAt: cohort.endsAt,
      timeZone: notice.timeZone,
      originalStartsAt: cohort.startsAt,
      roomLabel: cohort.roomId
        ? (roomNames.get(cohort.roomId)?.slice(0, 120) ?? null)
        : null,
      online: cohort.online,
    };
    const continuationMembers = notice.continuationMembers ?? [];
    for (const person of audience) {
      const isTutor = person.actorKey.startsWith("tutor:");
      const recipientRole = isTutor ? "tutor" : "tutee";
      const recipientSubjects = notice.assignments
        ? isTutor
          ? notice.tuteeIds.length
            ? filterPlanSubjectsForTutees(
                notice.assignments,
                notice.tuteeIds,
                continuationMembers,
              )
            : notice.subjects
          : filterPlanSubjectsForTutees(
              notice.assignments,
              [person.actorKey.slice(6)],
              continuationMembers,
            )
        : notice.subjects;
      const context = {
        ...baseContext,
        subjectLabel: [...new Set(recipientSubjects)].join(" / ").slice(0, 200),
      };
      intents.push({
        dedupeKey: `cohort:${cohort.id}:${cohort.version}:${notice.event}:${person.actorKey}`,
        recipientUserId: person.user.id,
        recipientEmail: person.user.email,
        event: notice.event,
        priority: sessionNoticePriority(notice.event, { isActionable: false }),
        context:
          notice.event === "cancelled" && notice.tutoringPause
            ? {
                ...context,
                recipientRole,
                outcomeReason: "TUTORING_PAUSE",
                ...notice.tutoringPause,
              }
            : {
                ...context,
                recipientRole,
              },
      });
    }
  }
  // One operation-wide call retains first-intent dedupe, queue state, bounded
  // inserts and normal row-level recovery triggers without broad conflict skips.
  await insertSessionNotices(tx, intents);
}
