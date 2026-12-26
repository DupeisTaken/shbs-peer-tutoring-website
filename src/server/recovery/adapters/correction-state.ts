import type { z } from "zod";
import type { TransactionDb } from "~/server/transactions";
import { recoveryHash } from "../capture";
import { inspectRecoveryAssignmentEligibility } from "./assignment-eligibility";
import { standingFromCounts } from "~/lib/discipline";
import {
  correctionMembership,
  correctionParticipant,
  correctionParticipantState,
} from "./correction-state-capture";
export {
  correctionMembership,
  correctionParticipant,
  correctionParticipantState,
};
export { lockCorrectionAssignments } from "~/server/corrections/lock-state";

export function correctionParticipantBlockers(
  saved: z.infer<typeof correctionParticipant>,
  current: Awaited<ReturnType<typeof correctionParticipantState>>,
  restoreMemberships = true,
) {
  const blockers: string[] = [];
  // Card/attendance snapshots and their locks describe the original learner,
  // while the ordinary writer can mutate a different canonical learner. Never
  // replay only part of a consolidated consequence without a typed full scope.
  if (
    current.execution.targetId !== saved.id ||
    current.execution.sourceIds.length > 1
  )
    blockers.push(
      "Consolidated disciplinary consequences require their owning participation workflow before checkpoint restoration.",
    );
  if (
    saved.id !== current.record.id ||
    saved.bindingHash !== recoveryHash(current.identity.binding)
  )
    blockers.push("Recorded participant ownership or grouping changed.");
  for (const pairingId of restoreMemberships
    ? (current.restoration?.pairingIds ?? [])
    : []) {
    const before = saved.memberships.find((row) => row.pairingId === pairingId);
    const now = current.memberships.find((row) => row.pairingId === pairingId);
    if (
      !before ||
      before.scheduleHash !== now?.scheduleHash ||
      before.enrollmentHash !== now?.enrollmentHash
    )
      blockers.push(
        "Punishment reversal would restore an assignment whose identity, schedule or enrollment consent changed.",
      );
  }
  return blockers;
}

export async function inspectCorrectionRestoration(
  tx: TransactionDb,
  saved: z.infer<typeof correctionParticipant>,
  current: Awaited<ReturnType<typeof correctionParticipantState>>,
  projection: {
    reviews: Array<{
      id: string;
      reviewStatus: "PENDING" | "VALID" | "INVALID";
    }>;
    addedRed?: number;
  },
) {
  // Evaluate the reviewed correction, not the mistaken contribution it removes.
  // Every independent current card remains in these counts.
  const valid = current.cards.filter(
    (card) =>
      (projection.reviews.find((review) => review.id === card.id)
        ?.reviewStatus ?? card.reviewStatus) === "VALID",
  );
  const disciplineAfterCorrection = {
    validYellow: valid.filter((card) => card.color === "YELLOW").length,
    validRed:
      valid.filter((card) => card.color === "RED").length +
      (projection.addedRed ?? 0),
  };
  const restores = !standingFromCounts({
    ...disciplineAfterCorrection,
    pendingYellow: 0,
    pendingRed: 0,
  }).removalPending;
  const blockers = correctionParticipantBlockers(saved, current, restores);
  const evidence = [];
  for (const pairingId of restores
    ? (current.restoration?.pairingIds ?? [])
    : []) {
    const before = saved.memberships.find((row) => row.pairingId === pairingId);
    if (!before || !current.pairings.some((row) => row.id === pairingId))
      continue;
    const inspected = await inspectRecoveryAssignmentEligibility(tx, {
      pairingId,
      tuteeId: saved.id,
      expectedScheduleHash: before.scheduleHash,
      expectedEnrollmentHash: before.enrollmentHash,
      restoredTuteeStatus: current.restoration?.status,
      disciplineAfterCorrection,
    });
    blockers.push(...inspected.blockers);
    evidence.push(inspected.evidence);
  }
  return { blockers, evidence, disciplineAfterCorrection, restores };
}
