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
  participantIdentitiesBatch,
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
    const source = await tx.term.findUnique({ where: { id: sourceId } });
    if (!source) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Term not found." });
    }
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
    const tutorIds = saved.tutors.map((row) => row.id);
    const tuteeIds = saved.tutees.map((row) => row.id);
    const [tutorRecords, tuteeRecords] = await Promise.all([
      tutorIds.length > 0
        ? tx.tutor.findMany({
            where: { id: { in: tutorIds } },
            select: { id: true, status: true, updatedAt: true },
          })
        : [],
      tuteeIds.length > 0
        ? tx.tutee.findMany({
            where: { id: { in: tuteeIds } },
            select: { id: true, status: true, updatedAt: true },
          })
        : [],
    ]);
    const tutorRecordById = new Map(tutorRecords.map((row) => [row.id, row]));
    const tuteeRecordById = new Map(tuteeRecords.map((row) => [row.id, row]));
    const [tutorIdentities, tuteeIdentities] = await Promise.all([
      participantIdentitiesBatch(
        tx,
        "TUTOR",
        tutorRecords.map((row) => row.id),
      ),
      participantIdentitiesBatch(
        tx,
        "TUTEE",
        tuteeRecords.map((row) => row.id),
      ),
    ]);
    for (const [kind, rows] of [
      ["TUTOR", saved.tutors],
      ["TUTEE", saved.tutees],
    ] as const)
      for (const row of rows) {
        const record =
          kind === "TUTOR"
            ? tutorRecordById.get(row.id)
            : tuteeRecordById.get(row.id);
        const identity = (
          kind === "TUTOR" ? tutorIdentities : tuteeIdentities
        ).get(row.id);
        if (!record || !identity) {
          blockers.push(
            kind === "TUTOR"
              ? "A captured tutor was deleted."
              : "A captured learner was deleted.",
          );
          continue;
        }
        if (recoveryHash(identity.binding) !== row.bindingHash)
          blockers.push(
            "Refresh participant grouping or exact ownership changed.",
          );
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
    const departureUserIds = [
      ...new Set(saved.departures.map((before) => before.userId)),
    ];
    const departureRows =
      departureUserIds.length > 0
        ? await tx.schoolDeparture.findMany({
            where: { userId: { in: departureUserIds } },
          })
        : [];
    const departureByUserId = new Map(
      departureRows.map((row) => [row.userId, row]),
    );
    const reversedDepartureUserIds = [];
    for (const before of saved.departures) {
      const current = departureByUserId.get(before.userId) ?? null;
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
    const surveyIds = [...new Set(saved.surveys.map((survey) => survey.id))];
    const surveyRows =
      surveyIds.length > 0
        ? await tx.studentSurvey.findMany({
            where: { id: { in: surveyIds } },
            select: {
              id: true,
              state: true,
              tuteeId: true,
              confirmedAt: true,
              verificationDueAt: true,
            },
          })
        : [];
    const surveyById = new Map(surveyRows.map((row) => [row.id, row]));
    const now = new Date();
    const extraSurveyTuteeIds = [
      ...new Set(
        saved.surveys.flatMap((survey) => {
          const current = surveyById.get(survey.id);
          if (
            !current ||
            survey.state !== "OPEN" ||
            !(
              current.state !== "OPEN" ||
              (!current.confirmedAt &&
                current.verificationDueAt &&
                current.verificationDueAt <= now)
            ) ||
            !survey.tuteeId ||
            tuteeIdentities.has(survey.tuteeId)
          )
            return [];
          return [survey.tuteeId];
        }),
      ),
    ];
    type ParticipantIdentityMap = Awaited<
      ReturnType<typeof participantIdentitiesBatch>
    >;
    const existingExtraSurveyTuteeIds =
      extraSurveyTuteeIds.length > 0
        ? (
            await tx.tutee.findMany({
              where: { id: { in: extraSurveyTuteeIds } },
              select: { id: true },
            })
          ).map((row) => row.id)
        : [];
    const extraSurveyTuteeIdentities: ParticipantIdentityMap =
      existingExtraSurveyTuteeIds.length > 0
        ? await participantIdentitiesBatch(
            tx,
            "TUTEE",
            existingExtraSurveyTuteeIds,
          )
        : new Map<
            string,
            ParticipantIdentityMap extends Map<string, infer V> ? V : never
          >();
    for (const survey of saved.surveys) {
      const current = surveyById.get(survey.id);
      if (!current) {
        blockers.push("A captured student request was deleted.");
        continue;
      }
      if (
        survey.state === "OPEN" &&
        (current.state !== "OPEN" ||
          (!current.confirmedAt &&
            current.verificationDueAt &&
            current.verificationDueAt <= now))
      ) {
        const identity = survey.tuteeId
          ? (tuteeIdentities.get(survey.tuteeId) ??
            extraSurveyTuteeIdentities.get(survey.tuteeId) ??
            null)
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
    const currentStatusByMemberKey = new Map(
      currentMembers.map((current) => [
        `${current.kind}:${current.record.id}`,
        current.record.status,
      ]),
    );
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
        const currentStatus = currentStatusByMemberKey.get(
          `${kind}:${row.id}`,
        );
        if (currentStatus === undefined || currentStatus === row.status)
          continue;
        const access = await inspectRecoveryParticipantEligibility(tx, {
          kind,
          sourceId: row.id,
          restoredSchoolYear: source.schoolYear,
          reversedDepartureUserIds,
        });
        blockers.push(...access.blockers);
        accessEvidence.push(access.evidence);
      }
    const nonDraftPairingIds = [
      ...new Set(
        saved.memberships
          .filter((link) => !draftTutees.has(link.tuteeId))
          .map((link) => link.pairingId),
      ),
    ];
    const pairingRows =
      nonDraftPairingIds.length > 0
        ? await tx.pairing.findMany({
            where: { id: { in: nonDraftPairingIds } },
            select: { id: true, tutorId: true },
          })
        : [];
    const pairingTutorById = new Map(
      pairingRows.map((row) => [row.id, row.tutorId]),
    );
    const savedTutorStatusById = new Map(
      saved.tutors.map((row) => [row.id, row.status]),
    );
    const savedTuteeStatusById = new Map(
      saved.tutees.map((row) => [row.id, row.status]),
    );
    const extraMembershipTuteeIds = [
      ...new Set(
        saved.memberships
          .filter((link) => !draftTutees.has(link.tuteeId))
          .map((link) => link.tuteeId)
          .filter((id) => !tuteeIds.includes(id)),
      ),
    ];
    const extraMembershipTutorIds = [
      ...new Set(
        pairingRows
          .map((row) => row.tutorId)
          .filter((id) => !tutorIds.includes(id)),
      ),
    ];
    const [extraMembershipTutees, extraMembershipTutors] = await Promise.all([
      extraMembershipTuteeIds.length > 0
        ? tx.tutee.findMany({
            where: { id: { in: extraMembershipTuteeIds } },
            select: { id: true },
          })
        : [],
      extraMembershipTutorIds.length > 0
        ? tx.tutor.findMany({
            where: { id: { in: extraMembershipTutorIds } },
            select: { id: true },
          })
        : [],
    ]);
    const existingTuteeIdSet = new Set([
      ...tuteeRecordById.keys(),
      ...extraMembershipTutees.map((row) => row.id),
    ]);
    const existingTutorIdSet = new Set([
      ...tutorRecordById.keys(),
      ...extraMembershipTutors.map((row) => row.id),
    ]);
    for (const link of saved.memberships) {
      if (draftTutees.has(link.tuteeId)) continue;
      // Source-period and refresh-derived departure checks become valid only
      // after the reviewed period/departure compensation. Hash current evidence
      // now; the same full ordinary eligibility guard runs before any reattach.
      const tutorId = pairingTutorById.get(link.pairingId);
      if (!tutorId) {
        blockers.push("A captured assignment was deleted.");
        continue;
      }
      if (!existingTutorIdSet.has(tutorId)) {
        blockers.push("A captured tutor was deleted.");
        continue;
      }
      if (!existingTuteeIdSet.has(link.tuteeId)) {
        blockers.push("A captured learner was deleted.");
        continue;
      }
      const inspected = await inspectRecoveryAssignmentEligibility(tx, {
        pairingId: link.pairingId,
        tuteeId: link.tuteeId,
        expectedScheduleHash: link.scheduleHash,
        expectedEnrollmentHash: link.enrollmentHash,
        restoredTutorStatus: savedTutorStatusById.get(tutorId),
        restoredTuteeStatus: savedTuteeStatusById.get(link.tuteeId),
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
      const current = await tx.studentSurvey.findUnique({
        where: { id: survey.id },
        select: { state: true, confirmedAt: true, verificationDueAt: true },
      });
      if (!current) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Student request not found.",
        });
      }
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
      const current = await tx.tutor.findUnique({
        where: { id: row.id },
        select: { status: true },
      });
      if (!current) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Tutor not found.",
        });
      }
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
        const current = await tx.tutee.findUnique({
          where: { id: row.id },
          select: { status: true },
        });
        if (!current) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Tutee not found.",
          });
        }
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
