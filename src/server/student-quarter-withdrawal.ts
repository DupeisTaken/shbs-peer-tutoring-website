import {
  releaseDisbandedPairingReservations,
  supersededPairingIds,
} from "./participant-execution";
import { preserveHistoricalAcademics } from "./historical-academic-snapshot";
import { quarterBlockAccountWhere } from "./history-row-ownership";
import {
  lockSessionPlanning,
  releaseSessionLegacyParticipation,
} from "./session-planning";
import { closeStudentRequest } from "./student-request-state";
import type { TransactionDb } from "./transactions";
import {
  invalid,
  lockQuarterWithdrawalScope,
  quarterWithdrawalEvidenceSchema,
  readQuarterWithdrawalEvidence,
  readQuarterWithdrawalScope,
  resolveQuarterWithdrawalProfileLockIds,
  type LockedQuarterWithdrawalScope,
  type QuarterWithdrawalEvidence,
  type QuarterWithdrawalScope,
} from "./student-quarter-withdrawal-evidence";

export {
  lockQuarterWithdrawalScope,
  quarterWithdrawalEvidenceSchema,
  readQuarterWithdrawalEvidence,
  readQuarterWithdrawalScope,
  resolveQuarterWithdrawalProfileLockIds,
  type LockedQuarterWithdrawalScope,
  type QuarterWithdrawalEvidence,
  type QuarterWithdrawalScope,
};

/** One reviewed decision owns all closures; single-request recall, unassignment
 * and schedule review keep using their existing exact-source primitives. */
export async function applyQuarterWithdrawal(
  tx: TransactionDb,
  scope: LockedQuarterWithdrawalScope,
  input: { actorId: string; now: Date },
) {
  const current = await readQuarterWithdrawalScope(tx, {
    reviewId: scope.review.id,
  });
  if (JSON.stringify(current.evidence) !== JSON.stringify(scope.evidence))
    invalid(
      "Tutoring participation changed. Reload the current withdrawal review.",
    );
  const { actorId, now } = input;
  await lockSessionPlanning(tx);
  const owner = scope.owner!;
  const term = scope.term!;
  // A pre-existing email block may belong to another account/source. Keep its
  // provenance; a separate current-account row is required after alias changes.
  const emailCandidates = [
    ...new Set([
      ...(scope.review.surveyId
        ? scope.surveys
            .filter((row) => row.id === scope.review.surveyId)
            .map((row) => row.email)
        : [owner.email]),
      ...scope.surveys.map((row) => row.email),
      owner.email,
    ]),
  ];
  const existing = await tx.studentQuarterBlock.findMany({
    where: { intakeTermId: term.id, email: { in: emailCandidates } },
  });
  if (
    !(await tx.studentQuarterBlock.count({
      where: {
        intakeTermId: term.id,
        AND: [await quarterBlockAccountWhere(tx, owner.id)],
      },
    }))
  ) {
    const email = emailCandidates.find(
      (email) => !existing.some((row) => row.email === email),
    );
    if (!email)
      invalid(
        "The withdrawal restriction has conflicting account provenance. Review the account restriction before approval.",
      );
    await tx.studentQuarterBlock.create({
      data: {
        email,
        intakeTermId: term.id,
        userId: owner.id,
        surveyId: scope.review.surveyId,
        legacyTuteeId: scope.review.legacyTuteeId,
      },
    });
  }
  await tx.studentRequestReview.update({
    where: { id: scope.review.id },
    data: { state: "APPROVED", resolvedAt: now, resolvedByUserId: actorId },
  });
  for (const source of scope.surveys)
    await closeStudentRequest(tx, source, "ABORTED", now);
  const removedManualPairingIds: string[] = [];
  for (const profile of scope.manual) {
    await preserveHistoricalAcademics(tx, "TUTEE", profile.id);
    const members = scope.evidence.manualAssignments.filter(
      (member) => member.sourceTuteeId === profile.id,
    );
    for (const member of members) {
      // Manual source ownership never overrides an independent exact source.
      const mappings = await tx.studentRequestExecutionAssignment.findMany({
        where: {
          pairingId: member.pairingId,
          tuteeId: member.tuteeId,
          releasedAt: null,
        },
      });
      const sources = await tx.studentSurvey.findMany({
        where: {
          id: { in: mappings.map((row) => row.surveyId) },
          state: "OPEN",
          intakeTermId: term.id,
        },
        select: { id: true, tuteeId: true },
      });
      if (
        mappings.some(
          (mapping) =>
            !sources.some(
              (source) =>
                source.id === mapping.surveyId &&
                source.tuteeId === mapping.sourceTuteeId,
            ),
        )
      )
        invalid("Manual execution authority needs review before withdrawal.");
      if (sources.length) continue;
      const removed = await tx.pairingTutee.deleteMany({
        where: { pairingId: member.pairingId, tuteeId: member.tuteeId },
      });
      if (removed.count) removedManualPairingIds.push(member.pairingId);
      await releaseSessionLegacyParticipation(
        tx,
        {
          pairingId: member.pairingId,
          tuteeId: member.tuteeId,
          sourceTuteeId: profile.id,
          termId: term.id,
        },
        now,
      );
    }
    for (const id of [
      ...new Set([profile.id, ...members.map((member) => member.tuteeId)]),
    ]) {
      if (
        !(await tx.pairingTutee.count({
          where: {
            tuteeId: id,
            pairingId: { notIn: await supersededPairingIds(tx) },
            pairing: { term: { active: true } },
          },
        }))
      )
        await tx.tutee.update({ where: { id }, data: { status: "INACTIVE" } });
    }
  }
  await releaseDisbandedPairingReservations(tx, removedManualPairingIds);
  await tx.studentRequestReview.updateMany({
    where: {
      state: "PENDING",
      OR: [
        { surveyId: { in: scope.surveys.map((row) => row.id) } },
        {
          legacyTuteeId: { in: scope.manual.map((row) => row.id) },
          legacyIntakeTermId: term.id,
        },
      ],
    },
    data: { state: "DENIED", resolvedAt: now, resolvedByUserId: actorId },
  });
  return {
    surveyIds: scope.surveys.map((row) => row.id),
    legacyTuteeIds: scope.manual.map((row) => row.id),
    termId: term.id,
    ownerId: owner.id,
  };
}
