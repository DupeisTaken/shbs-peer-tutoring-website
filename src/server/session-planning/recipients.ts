import { notificationTuteeRecipients } from "./notification-recipients";
import type { TransactionDb } from "~/server/transactions";
import { type PlanAssignmentSubjectSource, type PlanContinuationMemberSource, filterPlanSubjectsForTutees } from "~/lib/tutee-excuse";
import { executionPlanTutorId, executionParticipantId } from "~/server/participant-execution";
import { type RecipientPlan, fail, studentOwner } from "./core";


export async function recipients(
  tx: TransactionDb,
  plan: RecipientPlan,
  participantIds: string[],
  strict = true,
  options?: { checkPolicy?: boolean; policyMessage?: string },
) {
  const executorId = plan.id ? await executionPlanTutorId(tx, plan.id, plan.tutorId) : await executionParticipantId(tx, "TUTOR", plan.tutorId);
  const tutor = executorId === plan.tutorId ? plan.tutor.user : (await tx.tutor.findUnique({ where: { id: executorId }, include: { user: true } }))?.user;
  if (!tutor?.email && strict)
    fail("The tutor needs a linked account and mailbox.");
  const result: {
    actorKey: string;
    user: NonNullable<typeof tutor>;
  }[] = tutor?.email
    ? [
        {
          actorKey: `tutor:${plan.tutorId}`,
          user: tutor,
        },
      ]
    : [];
  if (!strict) {
    const canonical = new Map(await Promise.all(participantIds.map(async (sourceId) => [sourceId, await executionParticipantId(tx, "TUTEE", sourceId)] as const)));
    const owners = await notificationTuteeRecipients(tx, [...canonical.values()]);
    for (const sourceId of participantIds) {
      const user = owners.find((row) => row.tuteeId === canonical.get(sourceId))?.user;
      if (user) result.push({ actorKey: `tutee:${sourceId}`, user });
    }
    return result;
  }
  for (const tuteeId of participantIds) {
    const user = await studentOwner(tx, tuteeId, options);
    result.push({
      actorKey: `tutee:${tuteeId}`,
      user,
    });
  }
  return result;
}


/**
 * Scope a `SessionNotice` `subjectLabel` to the recipient:
 * - Tutee recipients (`tutee:<id>`) receive strictly that tutee's own active
 *   (non-released) assignments in the `SessionPlan` (fail-closed, never sibling subjects).
 * - Tutor recipients receive the combined active (non-released) subjects across
 *   the affected cohort/request participants.
 */
export function resolveSessionNoticeSubjectLabel(
  plan: {
    assignments: readonly PlanAssignmentSubjectSource[];
    continuationMembers?: readonly PlanContinuationMemberSource[];
  },
  actorKey: string,
  affectedTuteeIds: readonly string[],
  asOf?: Date,
): string {
  const continuationMembers = plan.continuationMembers ?? [];
  const targetTuteeIds = actorKey.startsWith("tutee:")
    ? [actorKey.slice(6)]
    : affectedTuteeIds;
  return filterPlanSubjectsForTutees(
    plan.assignments,
    targetTuteeIds,
    continuationMembers,
    asOf,
  )
    .join(" / ")
    .slice(0, 200);
}
