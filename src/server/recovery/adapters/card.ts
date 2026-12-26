import type { DisciplinaryCard } from "../../../../generated/prisma";
import { correctCardReview } from "~/server/corrections/card";
import { recoveryHash, recoveryJson } from "../capture";
import {
  captureAdapters,
  captureCardCheckpoint,
  cardCheckpointState,
  cardIssuance,
  cardSnapshotSchema,
  lockCardCheckpoint,
  lockCorrectionTutees,
} from "../checkpoint-capture-adapters";
export { lockCorrectionTutees };
import type {
  CheckpointAdapter,
  CheckpointJournalChange,
} from "../checkpoint-contract";
import {
  disbandedReservationRelease,
  fieldsOnly,
  preservedCheckpointChange,
} from "./shared";
import {
  correctionParticipantState,
  inspectCorrectionRestoration,
  lockCorrectionAssignments,
} from "./correction-state";

const reviewFields = [
  "reviewStatus",
  "reviewNote",
  "reviewedById",
  "reviewedAt",
  "updatedAt",
];
/** Legacy v1 issuance payload (prior to DisciplinaryCard.excuseId). */
function issuanceV1(card: DisciplinaryCard) {
  return {
    id: card.id,
    tuteeId: card.tuteeId,
    color: card.color,
    source: card.source,
    reason: card.reason,
    issuedByTutorId: card.issuedByTutorId,
    sessionId: card.sessionId,
    createdAt: card.createdAt,
  };
}
function key(change: CheckpointJournalChange) {
  return change.recordKey &&
    typeof change.recordKey === "object" &&
    !Array.isArray(change.recordKey)
    ? change.recordKey
    : {};
}
export function independentCard(
  change: CheckpointJournalChange,
  selectedId: string,
  tuteeId: string,
) {
  if (change.entity !== "DisciplinaryCard" || key(change).id === selectedId)
    return false;
  const body = change.after ?? change.before;
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    body.tuteeId !== tuteeId
  )
    return false;
  // Their current judgments contribute to standing but are never replayed. A
  // delete/rebind or accompanying lifecycle action still requires its own review.
  return (
    change.operation === "INSERT" ||
    fieldsOnly(change, "DisciplinaryCard", reviewFields)
  );
}
export function supportedCardConsequence(
  change: CheckpointJournalChange,
  tuteeIds: Set<string>,
  causalEvents: Set<string>,
  punishmentIds: Set<string>,
  pairingIds: Set<string>,
) {
  if (!causalEvents.has(change.eventId)) return false;
  const record = key(change);
  const body = change.after ?? change.before;
  const owner =
    body && typeof body === "object" && !Array.isArray(body)
      ? body.tuteeId
      : null;
  // Removal releases room/slot reservations on assignments it emptied (#1137).
  if (
    (change.entity === "PairingGroup" ||
      (typeof record.id === "string" && pairingIds.has(record.id))) &&
    disbandedReservationRelease(change, pairingIds)
  )
    return true;
  if (
    change.entity === "Pairing" &&
    typeof record.id === "string" &&
    pairingIds.has(record.id) &&
    fieldsOnly(change, "Pairing", ["roomVersion"])
  ) {
    const before =
      change.before &&
      typeof change.before === "object" &&
      !Array.isArray(change.before)
        ? change.before
        : {};
    const after =
      change.after &&
      typeof change.after === "object" &&
      !Array.isArray(change.after)
        ? change.after
        : {};
    return (
      typeof before.roomVersion === "number" &&
      after.roomVersion === before.roomVersion + 1
    );
  }
  if (
    change.entity === "Tutee" &&
    typeof record.id === "string" &&
    tuteeIds.has(record.id)
  )
    return fieldsOnly(change, "Tutee", ["status", "updatedAt"]);
  if (
    change.entity === "PairingTutee" &&
    typeof record.tuteeId === "string" &&
    tuteeIds.has(record.tuteeId)
  )
    return ["INSERT", "DELETE"].includes(change.operation);
  if (
    change.entity === "TuteeRemovalRequest" &&
    typeof record.id === "string" &&
    punishmentIds.has(record.id) &&
    typeof owner === "string" &&
    tuteeIds.has(owner)
  )
    return (
      change.operation === "INSERT" ||
      fieldsOnly(change, "TuteeRemovalRequest", [
        "state",
        "resolvedAt",
        "resolvedByName",
        "pairingSnapshot",
        "removedPeriodKey",
      ])
    );
  return false;
}
export const cardCheckpointAdapter: CheckpointAdapter = {
  id: captureAdapters.CARD.id,
  version: captureAdapters.CARD.version,
  sourceEntity: captureAdapters.CARD.sourceEntity,
  directRoles: captureAdapters.CARD.directRoles,
  lock: (tx, id, raw) =>
    lockCardCheckpoint(tx, id, raw, lockCorrectionAssignments),
  capture: (tx, id) =>
    captureCardCheckpoint(tx, id, correctionParticipantState),
  async inspect(tx, id, raw, context) {
    const saved = cardSnapshotSchema.parse(raw);
    const current = await cardCheckpointState(
      tx,
      id,
      correctionParticipantState,
    );
    const restoration = await inspectCorrectionRestoration(
      tx,
      saved.participant,
      current.participant,
      { reviews: [{ id, reviewStatus: saved.reviewStatus }] },
    );
    const blockers = restoration.blockers;
    if (!current.features.DISCIPLINE)
      blockers.push("The discipline module must be enabled before reviewing a card.");
    // Legacy v1 snapshots did not hash excuseId; accept them only for cards
    // that still have no excuse link so pre-excuse checkpoints stay recoverable
    // while any new/mutated excuse binding fails closed.
    const expectedIssuanceHash =
      saved.version === 2
        ? recoveryHash(cardIssuance(current.card))
        : (current.card.excuseId ?? null) === null
          ? recoveryHash(issuanceV1(current.card))
          : null;
    if (saved.id !== id || saved.issuanceHash !== expectedIssuanceHash)
      blockers.push("Original card issuance changed.");
    const events = new Set(
      context.changes
        .filter(
          (change) =>
            key(change).id === id &&
            fieldsOnly(change, "DisciplinaryCard", reviewFields),
        )
        .map((change) => change.eventId),
    );
    if (
      context.changes.some(
        (change) =>
          !preservedCheckpointChange(change) &&
          !independentCard(change, id, current.card.tuteeId) &&
          !(
            key(change).id === id &&
            fieldsOnly(change, "DisciplinaryCard", reviewFields)
          ) &&
          !supportedCardConsequence(
            change,
            new Set([current.card.tuteeId]),
            events,
            new Set(
              current.participant.removals
                .filter((row) => row.kind === "PUNISHMENT")
                .map((row) => row.id),
            ),
            new Set([
              ...saved.participant.memberships.map((row) => row.pairingId),
              ...saved.participant.groupPairingIds,
            ]),
          ),
      )
    )
      blockers.push(
        "Independent discipline, membership or attendance decisions require their own correction.",
      );
    return {
      current: recoveryJson({ ...current, restoration }),
      compensatedEventIds: [...events],
      blockers,
      warnings: [
        "Standing is recomputed from all current cards; historical balances and reviewer credentials are never restored.",
      ],
      effects: [
        `Record a new ${saved.reviewStatus.toLowerCase()} review of this card.`,
        "Recompute punishment consequences with current participation checks.",
      ],
      preserved: [
        "Original issuance and all previous review/removal evidence.",
        "Independent cards, credentials, access restrictions and policy agreements.",
      ],
    };
  },
  async apply(tx, id, raw, actor, reason) {
    const saved = cardSnapshotSchema.parse(raw);
    const current = await cardCheckpointState(
      tx,
      id,
      correctionParticipantState,
    );
    await correctCardReview(
      tx,
      {
        id,
        expectedUpdatedAt: current.card.updatedAt,
        reviewStatus: saved.reviewStatus,
        reviewNote: `Recovery: ${reason}`.slice(0, 500),
      },
      actor,
    );
    return {
      cardId: id,
      reviewStatus: saved.reviewStatus,
      reviewerId: actor.id,
      standingRecomputed: true,
    };
  },
};
