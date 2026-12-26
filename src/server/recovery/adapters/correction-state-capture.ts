import { z } from "zod";
import type { TransactionDb } from "~/server/transactions";
import { recoveryHash, recoveryJson } from "../capture";
import { participantIdentity } from "./shared";
import { recoveryAssignmentSnapshot } from "./assignment-snapshot";
import {
  canReinstatePunishmentRemoval,
  punishmentRemovalSnapshot,
} from "~/server/discipline/punishment-restoration";
import {
  executionParticipantId,
  executionSourceIds,
} from "~/server/participant-execution";

export const correctionMembership = z.object({
  pairingId: z.string(),
  scheduleHash: z.string(),
  enrollmentHash: z.string(),
});
export const correctionParticipant = z.object({
  id: z.string(),
  bindingHash: z.string(),
  memberships: z.array(correctionMembership),
  groupPairingIds: z.array(z.string()),
});
const removalSnapshot = punishmentRemovalSnapshot;

/** Fingerprints bind retained assignments and enrollment consent, not credentials.
 * A correction may recompute standing; it cannot invent consent to a new roster. */
export async function correctionParticipantState(
  tx: TransactionDb,
  id: string,
) {
  const targetId = await executionParticipantId(tx, "TUTEE", id);
  const execution = {
    targetId,
    sourceIds: (await executionSourceIds(tx, "TUTEE", targetId)).sort(),
  };
  const identity = await participantIdentity(tx, "TUTEE", id);
  const record = await tx.tutee.findUniqueOrThrow({
    where: { id },
    select: { id: true, status: true, updatedAt: true },
  });
  const links = await tx.pairingTutee.findMany({
    where: { tuteeId: id },
    orderBy: { pairingId: "asc" },
  });
  const removals = await tx.tuteeRemovalRequest.findMany({
    where: { tuteeId: id },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const cards = await tx.disciplinaryCard.findMany({
    where: { tuteeId: { in: execution.sourceIds } },
    orderBy: { id: "asc" },
  });
  const latest = removals
    .filter((row) => row.kind === "PUNISHMENT" && row.state === "APPROVED")
    .sort(
      (a, b) => (b.resolvedAt?.getTime() ?? 0) - (a.resolvedAt?.getTime() ?? 0),
    )[0];
  const previous = removalSnapshot.safeParse(latest?.pairingSnapshot);
  const pairingIds = [
    ...new Set([
      ...links.map((link) => link.pairingId),
      ...(previous.success ? previous.data.pairingIds : []),
    ]),
  ].sort();
  const survey = await tx.studentSurvey.findUnique({ where: { tuteeId: id } });
  const pairings = await tx.pairing.findMany({
    where: { id: { in: pairingIds } },
    include: { term: true },
    orderBy: { id: "asc" },
  });
  const groups = pairings.flatMap((pairing) =>
    pairing.groupId ? [pairing.groupId] : [],
  );
  const groupPairings = groups.length
    ? await tx.pairing.findMany({
        where: { groupId: { in: groups } },
        select: { id: true, groupId: true, tutorId: true, termId: true },
        orderBy: { id: "asc" },
      })
    : [];
  const memberships = [];
  for (const pairing of pairings) {
    const binding = await recoveryAssignmentSnapshot(tx, pairing.id, id);
    memberships.push({
      pairingId: pairing.id,
      scheduleHash: binding.scheduleHash,
      enrollmentHash: binding.enrollmentHash,
    });
  }
  const restoration =
    latest &&
    previous.success &&
    (await canReinstatePunishmentRemoval(tx, record, latest))
      ? {
          requestId: latest.id,
          pairingIds: previous.data.pairingIds,
          status: previous.data.status,
        }
      : null;
  return {
    execution,
    identity,
    record,
    links,
    removals,
    cards,
    pairings,
    groupPairings,
    memberships,
    restoration,
    snapshot: {
      id,
      bindingHash: recoveryHash(identity.binding),
      memberships,
      groupPairingIds: groupPairings.map((row) => row.id),
    },
    fingerprint: recoveryJson({
      execution,
      identity,
      record,
      links,
      removals,
      cards,
      pairings,
      groupPairings,
      survey,
    }),
  };
}
