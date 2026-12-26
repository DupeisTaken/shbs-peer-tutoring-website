import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { requireAcademicConfirmation } from "~/server/academics";
import { databaseScope, deferUntilCommit } from "~/server/db-scope";
import { preserveHistoricalAcademics } from "~/server/historical-academic-snapshot";
import { requirePolicy } from "~/server/policy-acceptance";
import { invalidateFeaturesCache } from "~/server/program/features";
import { updateContinuationOpening } from "~/server/program/continuation-opening";
import { changeSchoolDeparture } from "~/server/school-departure";
import { requireSchoolParticipation } from "~/server/school-departure-guards";
import { studentSignupAnswersInput } from "~/server/student-signup-answers";
import {
  captureAdapters,
  programRefreshOwnerIds,
  programRefreshSavedSchema,
} from "../checkpoint-capture-adapters";
export { programRefreshOwnerIds };
import { assertPairingGroupsRemainEligible } from "~/server/tutor-scheduling";
import { recoveryHash, recoveryJson } from "../capture";
import type {
  CheckpointAdapter,
  CheckpointJournalChange,
} from "../checkpoint-contract";
import { createRecoveryWorkflowDraft } from "../workflow-draft";
import {
  assertRecoveryAssignmentEligibility,
  inspectRecoveryAssignmentEligibility,
  inspectRecoveryParticipantEligibility,
} from "./assignment-eligibility";
import {
  fieldsOnly,
  participantIdentity,
  preservedCheckpointChange,
} from "./shared";

type ProgramRefreshSnapshot = z.infer<
  ReturnType<typeof programRefreshSavedSchema>
>;
const termFields = [
  "active",
  "signupOpensAt",
  "tutorSignupOpensAt",
  "signupOpeningStateSince",
  "signupFirstOpenedAt",
  "continuationSourceTermId",
  "continuationQuarterTransition",
  "nextRecruitmentRevision",
];
function forwardChange(
  change: CheckpointJournalChange,
  saved: ProgramRefreshSnapshot,
  destinationId: string | undefined,
) {
  const key =
    change.recordKey &&
    typeof change.recordKey === "object" &&
    !Array.isArray(change.recordKey)
      ? change.recordKey
      : {};
  const capturedTutor = saved.tutors.some((row) => row.id === key.id);
  const capturedTutee = saved.tutees.some((row) => row.id === key.id);
  if (
    change.entity === "User" &&
    !saved.departures.some((row) => row.userId === key.id)
  )
    return false;
  if (
    (change.entity === "Tutor" && !capturedTutor) ||
    (change.entity === "Tutee" && !capturedTutee)
  )
    return false;
  if (
    change.entity === "SchoolDeparture" ||
    change.entity === "SchoolDepartureEvent"
  ) {
    if (!saved.departures.some((row) => row.userId === key.userId))
      return false;
  }
  if (
    change.entity === "Term" &&
    (typeof key.id !== "string" ||
      ![saved.sourceId, destinationId].includes(key.id))
  )
    return false;
  if (
    change.entity === "ProgramFeature" &&
    !saved.features.some((row) => row.key === key.key)
  )
    return false;
  if (change.entity === "Person") return false;
  if (preservedCheckpointChange(change)) return true;
  if (change.entity === "Term" && change.operation === "INSERT")
    return key.id === destinationId;
  if (fieldsOnly(change, "Term", termFields)) return true;
  if (
    fieldsOnly(change, "ProgramFeature", [
      "enabled",
      "pendingEnabled",
      "revision",
      "updatedAt",
    ])
  )
    return true;
  if (
    fieldsOnly(change, "Tutor", [
      "status",
      "updatedAt",
      "preferredAssignedBlocks",
      "workloadPreferenceVersion",
    ])
  )
    return true;
  if (fieldsOnly(change, "Tutee", ["status", "updatedAt"])) return true;
  if (change.entity === "PairingTutee" && change.operation === "DELETE")
    return saved.memberships.some(
      (row) => row.pairingId === key.pairingId && row.tuteeId === key.tuteeId,
    );
  if (
    fieldsOnly(change, "SchoolDeparture", [
      "reason",
      "revision",
      "confirmedAt",
      "confirmedById",
      "source",
      "effectiveAt",
      "tutorDerived",
      "observerRevoked",
    ])
  )
    return true;
  if (change.entity === "SchoolDeparture" && change.operation === "INSERT")
    return true;
  if (fieldsOnly(change, "StudentSurvey", ["state", "resolvedAt"]))
    return saved.surveys.some((row) => row.id === key.id);
  if (
    fieldsOnly(change, "ScheduledProgramRefresh", [
      "state",
      "completedAt",
      "blockedReason",
      "version",
      "updatedAt",
    ])
  )
    return key.id === saved.scheduleId;
  if (
    fieldsOnly(change, "TutorStatusRequest", [
      "state",
      "resolvedAt",
      "resolvedById",
      "resolvedByName",
    ])
  )
    return saved.tutors.some((row) => row.id === key.tutorId);
  if (
    fieldsOnly(change, "StudentRequestReview", [
      "state",
      "resolvedAt",
      "resolvedByUserId",
    ])
  )
    return (
      saved.surveys.some((row) => row.id === key.surveyId) ||
      saved.tutees.some((row) => row.id === key.legacyTuteeId)
    );
  return false;
}
function laterPreserved(
  change: CheckpointJournalChange,
  saved: ProgramRefreshSnapshot,
  destinationId: string | undefined,
) {
  const key =
    change.recordKey &&
    typeof change.recordKey === "object" &&
    !Array.isArray(change.recordKey)
      ? change.recordKey
      : {};
  if (
    change.entity === "User" &&
    !saved.departures.some((row) => row.userId === key.id)
  )
    return false;
  if (
    change.entity === "Tutor" &&
    !saved.tutors.some((row) => row.id === key.id)
  )
    return false;
  if (
    change.entity === "Tutee" &&
    !saved.tutees.some((row) => row.id === key.id)
  )
    return false;
  if (
    change.entity === "Term" &&
    (typeof key.id !== "string" ||
      ![saved.sourceId, destinationId].includes(key.id))
  )
    return false;
  if (
    change.entity === "ProgramFeature" &&
    !saved.features.some((row) => row.key === key.key)
  )
    return false;
  if (
    change.entity === "SchoolDeparture" &&
    !saved.departures.some((row) => row.userId === key.userId)
  )
    return false;
  if (change.entity === "Person") return false;
  return (
    preservedCheckpointChange(change) ||
    fieldsOnly(change, "Term", ["signupFirstOpenedAt"]) ||
    fieldsOnly(change, "ProgramFeature", [
      "pendingEnabled",
      "revision",
      "updatedAt",
      "updatedByName",
    ]) ||
    fieldsOnly(change, "SchoolDeparture", [
      "observerRevoked",
      "revision",
      "confirmedAt",
      "confirmedById",
      "source",
    ])
  );
}
export const programRefreshCheckpointAdapter: CheckpointAdapter = {
  id: captureAdapters.PROGRAM_REFRESH.id,
  version: captureAdapters.PROGRAM_REFRESH.version,
  sourceEntity: captureAdapters.PROGRAM_REFRESH.sourceEntity,
  directRoles: captureAdapters.PROGRAM_REFRESH.directRoles,
  lock: captureAdapters.PROGRAM_REFRESH.lock,
  capture: captureAdapters.PROGRAM_REFRESH.capture,
  async inspect(tx, sourceId, raw, context) {
    const saved = programRefreshSavedSchema().parse(raw);
    const blockers: string[] = [];
    if (saved.sourceId !== sourceId)
      blockers.push("Refresh checkpoint source does not match.");
    const active = await tx.term.findMany({
      where: { active: true },
      select: { id: true },
      orderBy: { id: "asc" },
    });
    const source = await tx.term.findUniqueOrThrow({ where: { id: sourceId } });
    const destination = await tx.term.findUnique({
      where: { schoolYear_quarter: saved.destination },
    });
    if (
      active.length !== 1 ||
      ![source.id, destination?.id].includes(active[0]?.id)
    )
      blockers.push(
        "Another period activation requires a separate reviewed recovery.",
      );
    const native = await tx.recoveryCheckpoint.findMany({
      where: {
        adapter: "PROGRAM_REFRESH",
        sourceId,
        captureTransactionId: {
          in: context.events.map((event) => event.transactionId),
        },
      },
      select: { captureTransactionId: true },
    });
    const nativeTransactions = new Set(
      native.map((row) => row.captureTransactionId),
    );
    const originalEvents = new Set(
      context.events
        .filter((event) => nativeTransactions.has(event.transactionId))
        .map((event) => event.id),
    );
    for (const change of context.changes)
      if (
        !(originalEvents.has(change.eventId)
          ? forwardChange(change, saved, destination?.id)
          : laterPreserved(change, saved, destination?.id))
      )
        blockers.push(`Unsupported refresh descendant: ${change.entity}.`);
    const currentMembers = [],
      departures = [],
      assignmentEvidence = [],
      drafts = [];
    for (const [kind, rows] of [
      ["TUTOR", saved.tutors],
      ["TUTEE", saved.tutees],
    ] as const)
      for (const row of rows) {
        const identity = await participantIdentity(tx, kind, row.id);
        if (recoveryHash(identity.binding) !== row.bindingHash)
          blockers.push(
            "Refresh participant grouping or exact ownership changed.",
          );
        const record =
          kind === "TUTOR"
            ? await tx.tutor.findUniqueOrThrow({
                where: { id: row.id },
                select: { id: true, status: true, updatedAt: true },
              })
            : await tx.tutee.findUniqueOrThrow({
                where: { id: row.id },
                select: { id: true, status: true, updatedAt: true },
              });
        currentMembers.push({ kind, record, identity });
      }
    const newTutors = await tx.tutor.findMany({
      where: {
        status: { in: ["ACTIVE", "PENDING"] },
        id: { notIn: saved.tutors.map((row) => row.id) },
      },
      select: { id: true },
      take: 1,
    });
    const newTutees = await tx.tutee.findMany({
      where: {
        status: { in: ["ACTIVE", "PENDING"] },
        id: { notIn: saved.tutees.map((row) => row.id) },
      },
      select: { id: true },
      take: 1,
    });
    if (newTutors.length || newTutees.length)
      blockers.push(
        "New independent participation prevents reversing this period activation.",
      );
    const reversedDepartureUserIds = [];
    for (const before of saved.departures) {
      const current = await tx.schoolDeparture.findUnique({
        where: { userId: before.userId },
      });
      departures.push(current);
      if (
        current?.reason &&
        current.reason !== before.reason &&
        (before.reason || current.reason !== "GRADUATED")
      )
        blockers.push(
          "Independent departure facts cannot be replaced by refresh recovery.",
        );
      if (!before.reason && current?.reason === "GRADUATED")
        reversedDepartureUserIds.push(before.userId);
    }
    for (const survey of saved.surveys) {
      const current = await tx.studentSurvey.findUniqueOrThrow({
        where: { id: survey.id },
        select: {
          id: true,
          state: true,
          tuteeId: true,
          confirmedAt: true,
          verificationDueAt: true,
        },
      });
      if (
        survey.state === "OPEN" &&
        (current.state !== "OPEN" ||
          (!current.confirmedAt &&
            current.verificationDueAt &&
            current.verificationDueAt <= new Date()))
      ) {
        const identity = survey.tuteeId
          ? await participantIdentity(tx, "TUTEE", survey.tuteeId)
          : null;
        if (
          identity?.ownerIds.length !== 1 ||
          !studentSignupAnswersInput.safeParse(survey.answers).success
        )
          blockers.push(
            "A closed refresh-derived request lacks exact owner/draft evidence.",
          );
        drafts.push(current);
      }
    }
    const draftTutees = new Set(
      drafts.flatMap((row) => (row.tuteeId ? [row.tuteeId] : [])),
    );
    const accessEvidence = [];
    for (const [kind, rows] of [
      ["TUTOR", saved.tutors],
      ["TUTEE", saved.tutees],
    ] as const)
      for (const row of rows) {
        if (
          !["ACTIVE", "PENDING"].includes(row.status) ||
          (kind === "TUTEE" && draftTutees.has(row.id))
        )
          continue;
        const unchanged = currentMembers.some(
          (current) =>
            current.kind === kind &&
            current.record.id === row.id &&
            current.record.status === row.status,
        );
        if (unchanged) continue;
        const access = await inspectRecoveryParticipantEligibility(tx, {
          kind,
          sourceId: row.id,
          restoredSchoolYear: source.schoolYear,
          reversedDepartureUserIds,
        });
        blockers.push(...access.blockers);
        accessEvidence.push(access.evidence);
      }
    for (const link of saved.memberships) {
      if (draftTutees.has(link.tuteeId)) continue;
      // Source-period and refresh-derived departure checks become valid only
      // after the reviewed period/departure compensation. Hash current evidence
      // now; the same full ordinary eligibility guard runs before any reattach.
      const tutorId = (
        await tx.pairing.findUniqueOrThrow({
          where: { id: link.pairingId },
          select: { tutorId: true },
        })
      ).tutorId;
      const inspected = await inspectRecoveryAssignmentEligibility(tx, {
        pairingId: link.pairingId,
        tuteeId: link.tuteeId,
        expectedScheduleHash: link.scheduleHash,
        expectedEnrollmentHash: link.enrollmentHash,
        restoredTutorStatus: saved.tutors.find((row) => row.id === tutorId)
          ?.status,
        restoredTuteeStatus: saved.tutees.find((row) => row.id === link.tuteeId)
          ?.status,
        restoredPeriod: { termId: sourceId, schoolYear: source.schoolYear },
        reversedDepartureUserIds,
      });
      blockers.push(...inspected.blockers);
      assignmentEvidence.push(inspected.evidence);
    }
    const features = await tx.programFeature.findMany({
      orderBy: { key: "asc" },
    });
    return {
      current: recoveryJson({
        active,
        source,
        destination,
        currentMembers,
        departures,
        assignmentEvidence,
        accessEvidence,
        features,
        drafts,
      }),
      blockers,
      warnings: drafts.length
        ? [
            "Closed graduation-derived requests remain closed; their owners must submit fresh reviewed drafts.",
          ]
        : [],
      effects: [
        "Restore the captured source period and attributable lifecycle effects, preserving actual opening and completed schedule history.",
        "Retain current security settings; restore eligible captured memberships with current consent and qualification checks.",
        ...(drafts.length
          ? [
              `Create ${drafts.length} owner-review draft(s); restoration awaits their ordinary fresh submissions.`,
            ]
          : []),
      ],
      preserved: [
        "Current credentials, security features, restrictions, consent and immutable decisions.",
        "Completed refresh schedules, actual signup-opening evidence, new staged settings and all original history.",
      ],
      compensatedEventIds: [...originalEvents].filter((eventId) =>
        context.changes.some(
          (change) =>
            change.eventId === eventId && !preservedCheckpointChange(change),
        ),
      ),
    };
  },
  async apply(tx, sourceId, raw, actor, reason, context) {
    const saved = programRefreshSavedSchema().parse(raw);
    const destination = await tx.term.findUnique({
      where: { schoolYear_quarter: saved.destination },
    });
    if (destination && destination.id !== sourceId) {
      await updateContinuationOpening(tx, destination.id, {
        active: false,
        ...(saved.destinationBefore
          ? {
              signupOpensAt: saved.destinationBefore.signupOpensAt
                ? new Date(saved.destinationBefore.signupOpensAt)
                : null,
              tutorSignupOpensAt: saved.destinationBefore.tutorSignupOpensAt
                ? new Date(saved.destinationBefore.tutorSignupOpensAt)
                : null,
            }
          : {}),
      });
      await tx.term.update({
        where: { id: destination.id },
        data: { nextRecruitmentRevision: { increment: 1 } },
      });
    }
    await updateContinuationOpening(tx, sourceId, { active: true });
    await tx.term.update({
      where: { id: sourceId },
      data: { nextRecruitmentRevision: { increment: 1 } },
    });
    let featuresChanged = false;
    for (const feature of saved.features)
      if (feature.key !== "EMAIL_2FA") {
        const current = await tx.programFeature.findUnique({
          where: { key: feature.key },
        });
        if (current && current.enabled !== feature.enabled) {
          await tx.programFeature.update({
            where: { key: feature.key },
            data: { enabled: feature.enabled, revision: { increment: 1 } },
          });
          featuresChanged = true;
        }
      }
    if (featuresChanged) {
      const deferred = deferUntilCommit(async () => {
        invalidateFeaturesCache();
      });
      if (!deferred && "$connect" in tx && !databaseScope.getStore()) {
        invalidateFeaturesCache();
      }
    }
    const sortedDepartures = [...saved.departures].sort((a, b) =>
      a.userId.localeCompare(b.userId),
    );
    for (const before of sortedDepartures) {
      const current = await tx.schoolDeparture.findUnique({
        where: { userId: before.userId },
      });
      if (!before.reason && current?.reason === "GRADUATED")
        await changeSchoolDeparture(
          tx,
          {
            userId: before.userId,
            action: "RETURN",
            expectedRevision: current.revision,
            explanation: reason,
          },
          actor.id,
          "PROGRAM_REFRESH_RECOVERY",
          { skipLock: true },
        );
    }
    const drafts = [],
      draftTutees = new Set<string>();
    for (const survey of saved.surveys) {
      const current = await tx.studentSurvey.findUniqueOrThrow({
        where: { id: survey.id },
        select: { state: true, confirmedAt: true, verificationDueAt: true },
      });
      if (
        survey.state === "OPEN" &&
        (current.state !== "OPEN" ||
          (!current.confirmedAt &&
            current.verificationDueAt &&
            current.verificationDueAt <= new Date())) &&
        survey.tuteeId
      ) {
        drafts.push(
          await createRecoveryWorkflowDraft(tx, {
            actionId: context.actionId,
            sourceSurveyId: survey.id,
            sourceTuteeId: survey.tuteeId,
            answers: survey.answers,
          }),
        );
        draftTutees.add(survey.tuteeId);
      }
    }
    for (const row of saved.tutors) {
      const current = await tx.tutor.findUniqueOrThrow({
        where: { id: row.id },
        select: { status: true },
      });
      if (current.status === row.status) continue;
      if (row.status === "ACTIVE") {
        const identity = await participantIdentity(tx, "TUTOR", row.id);
        for (const owner of identity.owners) {
          if (
            owner.suspendedAt ||
            owner.mergedIntoId ||
            owner.recoveryVoidedAt ||
            owner.tutorAccessRevoked
          )
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message:
                "Current restrictions prevent restoring tutoring participation.",
            });
          await requireSchoolParticipation(tx, owner.id);
          await requireAcademicConfirmation(tx, owner.id);
          await requirePolicy(tx, owner.id, "tutor-policy");
        }
      }
      const nextStatus = z
        .enum([
          "ACTIVE",
          "PENDING",
          "ARCHIVED",
          "OPTED_OUT",
          "GRADUATED",
          "TRANSFERRED",
        ])
        .parse(row.status);
      if (nextStatus === "ACTIVE" || nextStatus === "PENDING")
        await preserveHistoricalAcademics(tx, "TUTOR", row.id);
      await tx.tutor.update({
        where: { id: row.id },
        data: { status: nextStatus },
      });
    }
    for (const row of saved.tutees)
      if (!draftTutees.has(row.id)) {
        const current = await tx.tutee.findUniqueOrThrow({
          where: { id: row.id },
          select: { status: true },
        });
        if (current.status === row.status) continue;
        const nextStatus = z
          .enum(["ACTIVE", "PENDING", "INACTIVE"])
          .parse(row.status);
        if (nextStatus === "ACTIVE" || nextStatus === "PENDING") {
          const access = await inspectRecoveryParticipantEligibility(tx, {
            kind: "TUTEE",
            sourceId: row.id,
          });
          if (access.blockers.length)
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: access.blockers.join(" "),
            });
          await preserveHistoricalAcademics(tx, "TUTEE", row.id);
        }
        await tx.tutee.update({
          where: { id: row.id },
          data: { status: nextStatus },
        });
      }
    for (const link of saved.memberships)
      if (!draftTutees.has(link.tuteeId)) {
        await assertRecoveryAssignmentEligibility(tx, {
          ...link,
          expectedScheduleHash: link.scheduleHash,
          expectedEnrollmentHash: link.enrollmentHash,
        });
        await tx.pairingTutee.createMany({
          data: { pairingId: link.pairingId, tuteeId: link.tuteeId },
          skipDuplicates: true,
        });
      }
    if (saved.memberships.length > 0) {
      await assertPairingGroupsRemainEligible(tx, {
        pairingIds: [
          ...new Set(saved.memberships.map((link) => link.pairingId)),
        ],
      });
    }
    return recoveryJson({
      outcome: drafts.length ? "AWAITING_OWNER_ACTION" : "APPLIED",
      sourceTermId: sourceId,
      destinationTermId: destination?.id ?? null,
      drafts,
    });
  },
};
