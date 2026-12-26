import type { TransactionDb } from "~/server/transactions";
import { recoveryHash } from "../capture";
import { participantIdentity } from "./shared";

export async function recoveryAssignmentSnapshot(
  tx: TransactionDb,
  pairingId: string,
  tuteeId: string,
) {
  const pairing = await tx.pairing.findUniqueOrThrow({
    where: { id: pairingId },
    include: { term: true, tutor: true },
  });
  const tutee = await tx.tutee.findUniqueOrThrow({
    where: { id: tuteeId },
    select: {
      id: true,
      email: true,
      status: true,
      signedRulebook: true,
      signedAt: true,
      signatureName: true,
    },
  });
  const survey = await tx.studentSurvey.findUnique({ where: { tuteeId } });
  const tutorIdentity = await participantIdentity(tx, "TUTOR", pairing.tutorId);
  const tuteeIdentity = await participantIdentity(tx, "TUTEE", tuteeId);
  const scheduleHash = recoveryHash({
    pairingId,
    tutorId: pairing.tutorId,
    termId: pairing.termId,
    subject: pairing.subject,
    dayOfWeek: pairing.dayOfWeek,
    startMin: pairing.startMin,
    endMin: pairing.endMin,
    groupId: pairing.groupId,
    timeSlotId: pairing.timeSlotId,
    roomId: pairing.roomId,
    roomMode: pairing.roomMode,
    scheduleConfirmed: pairing.scheduleConfirmed,
  });
  const enrollmentHash = recoveryHash({
    tuteeId,
    termId: pairing.termId,
    surveyId: survey?.id ?? null,
    intakeTermId: survey?.intakeTermId ?? null,
    policyRevision: survey?.policyRevision ?? null,
    policySnapshot: survey?.policySnapshot ?? null,
    originalPayload: survey?.payload ?? null,
    signedRulebook: tutee.signedRulebook,
    signedAt: tutee.signedAt,
    signatureName: tutee.signatureName,
    tutorBinding: tutorIdentity.binding,
    tuteeBinding: tuteeIdentity.binding,
  });
  return {
    pairing,
    tutee,
    survey,
    tutorIdentity,
    tuteeIdentity,
    scheduleHash,
    enrollmentHash,
  };
}
