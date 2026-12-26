import superjson from "superjson";
import { z } from "zod";
import { APPROVAL_OPERATIONS } from "~/lib/approval-policy";
import { captureReviewReferences } from "~/server/approval-reference-capture";
import { DEFAULT_FEATURES } from "~/server/program/features";
import { getProgramTimeZone } from "~/server/program/time-zone";
import type { TransactionDb } from "~/server/transactions";
import { Prisma, ProgramFeatureKey } from "../../../../generated/prisma";
import { authoritySnapshot } from "../authority";
import {
  captureCatalogueRoomsPreAuthorityTargets,
  captureCatalogueRoomsTargets,
  captureWillingnessTarget,
  expandCatalogueRoomsIds,
  guardCatalogueRoomsTarget,
} from "./catalogue-rooms";
import {
  captureContentTranslationsTargets,
  guardContentTranslationsTarget,
} from "./content-translations";
import {
  captureEarlyGovernanceRecoveryTargets,
  captureGovernanceRecoveryTargets,
  guardGovernanceRecoveryTarget,
} from "./governance-recovery";
import {
  captureEarlyParticipantsWorkflowTargets,
  captureParticipantsWorkflowPreAuthorityTargets,
  captureParticipantsWorkflowTargets,
  expandDisciplineAppealIds,
  expandParticipantsWorkflowIds,
  guardParticipantsWorkflowTarget,
} from "./participants-workflow";
import {
  captureEarlyProgramCalendarTargets,
  captureProgramCalendarPreAuthorityTargets,
  captureProgramCalendarTargets,
  guardProgramCalendarTarget,
} from "./program-calendar";
import type { ProposalEvidenceOptions, TargetCaptureContext } from "./shared";

export type { ProposalEvidenceOptions } from "./shared";

const ID_TABLES: Record<string, string> = {
  tutorId: "Tutor",
  tuteeId: "Tutee",
  userId: "User",
  roomId: "Room",
  timeSlotId: "TimeSlot",
  pairingId: "Pairing",
  sessionId: "Session",
  patrolId: "Patrol",
  applicationId: "TutorApplication",
  meetingId: "TutorMeeting",
  groupId: "CourseGroup",
  levelId: "SubjectLevel",
  subjectId: "Subject",
  postId: "NewsPost",
  sectionId: "LandingSection",
  pageId: "CustomPage",
  cardId: "DisciplinaryCard",
  appealId: "AccountAppeal",
  flagId: "SessionFlag",
  attendedTutorId: "Tutor",
};

const CHILD_RELATIONS = [
  ["Pairing", "PairingTutee", "pairingId"],
  ["Session", "SessionTutee", "sessionId"],
  ["Session", "SessionFlag", "sessionId"],
  ["Patrol", "PatrolObservation", "patrolId"],
  ["TutorApplication", "InterviewAssignment", "applicationId"],
  ["TutorApplication", "InterviewVote", "applicationId"],
  ["TutorApplication", "ApplicationSubjectIntent", "applicationId"],
  ["Tutor", "TutorQualification", "tutorId"],
  ["Tutor", "QualificationGrant", "tutorId"],
  ["CourseGroup", "Subject", "groupId"],
  ["StudentSurvey", "StudentRequestReview", "surveyId"],
  ["Tutor", "Pairing", "tutorId"],
  ["Tutor", "TutorAvailability", "tutorId"],
  ["Tutor", "ServiceHourAdjustment", "tutorId"],
  ["Tutee", "PairingTutee", "tuteeId"],
  ["Tutee", "TuteeAvailability", "tuteeId"],
  ["Tutee", "TuteeRequestInvalidity", "tuteeId"],
  ["Tutee", "LegacySignupDecline", "tuteeId"],
  ["Tutee", "TuteeRemovalRequest", "tuteeId"],
  ["Tutee", "DisciplinaryCard", "tuteeId"],
  ["TimeSlot", "Pairing", "timeSlotId"],
  ["Room", "RoomAllowedSlot", "roomId"],
  ["Room", "RoomUnavailability", "roomId"],
  ["TutorMeeting", "MeetingAttendance", "meetingId"],
  ["NewsPost", "NewsTranslation", "postId"],
  ["LandingSection", "LandingSectionTranslation", "sectionId"],
] as const;

function collectTargetIds(
  operation: string,
  primary: string,
  input: unknown,
): Map<string, Set<string>> {
  const ids = new Map<string, Set<string>>();
  const collect = (value: unknown, key = "") => {
    const singular = key.replace(/Ids$/, "Id");
    const table =
      key === "id" || key === "ids" || key === "requestId"
        ? primary
        : operation === "admin.decideCrewApplication" &&
            singular === "applicationId"
          ? "CrewApplication"
          : ID_TABLES[singular];
    if (typeof value === "string" && table) {
      const set = ids.get(table) ?? new Set<string>();
      set.add(value);
      ids.set(table, set);
    } else if (Array.isArray(value)) value.forEach((v) => collect(v, key));
    else if (value && typeof value === "object" && !(value instanceof Date))
      Object.entries(value).forEach(([k, v]) => collect(v, k));
  };
  collect(input);
  return ids;
}

function selectFieldsForTable(
  table: string,
  operation: string,
  includeReviewPresentation: boolean,
): string {
  // User secrets and audit undo payloads are never proposal evidence.
  let selectSql =
    table === "User"
      ? ["admin.updateAccountProfile", "admin.updateAccountAcademics"].includes(
          operation,
        )
        ? // Review both explicit links and the current alternative name without exposing credentials.
          "jsonb_build_object('id', t.id, 'name', t.name, 'alternativeNames', t.\"alternativeNames\", 'profileVersion', t.\"profileVersion\", 'role', t.role, 'tutorId', t.\"tutorId\", 'studentId', t.\"studentId\")"
        : "jsonb_build_object('id', t.id, 'name', t.name, 'role', t.role, 'tutorId', t.\"tutorId\", 'tutorAccessRevoked', t.\"tutorAccessRevoked\", 'tuteeMember', t.\"tuteeMember\", 'canTranslate', t.\"canTranslate\", 'crewStatus', t.\"crewStatus\", 'suspendedAt', t.\"suspendedAt\")"
      : table === "Pairing"
        ? // Additive room columns do not stale untouched pre-deployment proposals.
          "to_jsonb(t) - CASE WHEN t.\"roomVersion\" = 0 AND t.\"roomMode\" IN ('LEGACY','FIXED') AND NOT t.\"roomNeedsAssignment\" AND t.\"roomShortageKey\" IS NULL THEN ARRAY['roomMode','roomVersion','roomNeedsAssignment','roomShortageKey']::text[] ELSE ARRAY[]::text[] END"
        : table === "Tutor"
          ? // Advisory self-service changes never stale assignments or older proposal shapes.
            "to_jsonb(t) - ARRAY['passwordHash','tokenHash','codeHash','undoData','details','data','policySnapshot','preferredAssignedBlocks','workloadPreferenceVersion']::text[]"
          : table === "DirectMessage"
            ? "to_jsonb(t) - ARRAY['body','clientKey']::text[]"
            : table === "StudentSignupAppeal"
              ? "to_jsonb(t) - ARRAY['clientKey','inputHash','decisionKey','decisionHash']::text[]"
              : table === "RegistrationCode"
                ? "jsonb_build_object('id', t.id, 'kind', t.kind, 'tutorId', t.\"tutorId\", 'applicationId', t.\"applicationId\", 'crewApplicationId', t.\"crewApplicationId\", 'label', t.label, 'issuedById', t.\"issuedById\", 'issuedByName', t.\"issuedByName\", 'expiresAt', t.\"expiresAt\", 'usedAt', t.\"usedAt\", 'usedByUserId', t.\"usedByUserId\", 'emailVerifiedAt', t.\"emailVerifiedAt\", 'createdAt', t.\"createdAt\")"
                : ["TutorApplication", "StudentSurvey"].includes(table)
                  ? // Untouched additive columns must not invalidate pre-migration proposals.
                    // A first flag or later clear leaves a positive revision in every future snapshot.
                    "to_jsonb(t) - ARRAY['passwordHash','tokenHash','codeHash','undoData','details','data','policySnapshot']::text[] - CASE WHEN t.\"invalidityVersion\" = 0 AND t.\"invalidatedAt\" IS NULL THEN ARRAY['invalidReason','invalidatedAt','invalidatedById','invalidatedByName','invalidityVersion']::text[] ELSE ARRAY[]::text[] END" +
                    // Preserve old decisions for untouched applications. Every actual
                    // correction contributes its positive revision to future fingerprints.
                    (table === "TutorApplication"
                      ? " - CASE WHEN t.\"identityRevision\" = 0 THEN ARRAY['identityRevision']::text[] ELSE ARRAY[]::text[] END"
                      : "")
                  : "to_jsonb(t) - ARRAY['passwordHash','tokenHash','codeHash','undoData','details','data','policySnapshot']::text[]";

  if (table === "User" && includeReviewPresentation) {
    if (operation === "admin.updateAccountProfile")
      selectSql +=
        " || jsonb_build_object('firstName', t.\"firstName\", 'lastName', t.\"lastName\", 'preferredName', t.\"preferredName\")";
    if (operation === "admin.updateAccountUsername")
      selectSql +=
        " || jsonb_build_object('username', t.username, 'profileVersion', t.\"profileVersion\")";
  }

  return selectSql;
}

/** Read the proposed targets and their related rosters as review evidence using
 * structured evidence options. Comparing this snapshot at approval prevents silently
 * applying a proposal after those records change. Table names come exclusively from
 * our fixed policy, never request input. */
export async function captureProposalTargets(
  client: TransactionDb,
  operation: string,
  payload: unknown,
  evidence: ProposalEvidenceOptions = {},
): Promise<Record<string, Prisma.InputJsonValue>> {
  const input: unknown = superjson.deserialize(
    payload as Parameters<typeof superjson.deserialize>[0],
  );
  const fields = z.record(z.string(), z.unknown()).parse(input);
  const primary =
    operation === "admin.reorderCatalogue" && fields.kind === "levels"
      ? "SubjectLevel"
      : APPROVAL_OPERATIONS[operation]!;

  // Reference labels have their own version. Keep every existing v1 display/
  // authority projection byte-for-byte stable when this separate marker is absent.
  const capturedTargets = async (targets: Record<string, unknown>) => {
    const captured = JSON.parse(JSON.stringify(targets)) as Record<
      string,
      Prisma.InputJsonValue
    >;
    if (evidence.includeReviewReferences)
      captured.reviewReferences = await captureReviewReferences(
        client,
        operation,
        fields,
        captured,
      );
    return captured;
  };

  const ctx: TargetCaptureContext = {
    client,
    operation,
    primary,
    input,
    fields,
    evidence,
    capturedTargets,
  };

  // Phase A: Early-return self-contained target snapshots
  const earlyGovernance = await captureEarlyGovernanceRecoveryTargets(ctx);
  if (earlyGovernance) return earlyGovernance;
  const earlyProgram = await captureEarlyProgramCalendarTargets(ctx);
  if (earlyProgram) return earlyProgram;
  const earlyParticipants = await captureEarlyParticipantsWorkflowTargets(ctx);
  if (earlyParticipants) return earlyParticipants;

  // An automatic proposal approves the scheduling intent, not a previewed candidate room.
  // The slot itself and the edited pairing remain immutable review evidence.
  const automaticRoomIntent =
    [
      "admin.createPairing",
      "admin.updatePairing",
      "admin.setPairingRoom",
    ].includes(operation) && fields.roomMode === "AUTO";

  // Phase B: Pre-collection lock acquisition and CAS/precondition validation
  await guardCatalogueRoomsTarget(ctx);
  await guardContentTranslationsTarget(ctx);
  await guardGovernanceRecoveryTarget(ctx);
  await guardProgramCalendarTarget(ctx);
  await guardParticipantsWorkflowTarget(ctx);

  // Phase C: Collect primary and nested IDs, then apply domain-specific ID expansions
  const ids = collectTargetIds(operation, primary, input);
  await expandCatalogueRoomsIds(ctx, ids, automaticRoomIntent);
  await expandParticipantsWorkflowIds(ctx, ids);

  // Phase D: Assemble target evidence in canonical legacy-compatible key order
  const targets: Record<string, unknown> = {};

  await captureParticipantsWorkflowPreAuthorityTargets(ctx, ids, targets);

  // New captures opt in; replay selects this exact shape only when the immutable
  // request has the version marker. Old proposals retain their original digest
  // and missing originals, without backfilling from today's account/defaults.
  if (
    evidence.includeReviewPresentation &&
    [
      "admin.updateAccountProfile",
      "admin.updateAccountUsername",
      "program.setFeaturePending",
      "program.setSignupWindow",
      "corrections.correctAttendance",
    ].includes(operation)
  ) {
    const presentation: Record<string, unknown> = { version: 1 };
    if (operation === "program.setFeaturePending") {
      const key = z.nativeEnum(ProgramFeatureKey).parse(fields.key);
      const feature = await client.programFeature.findUnique({
        where: { key },
      });
      presentation.feature = {
        key,
        effective: feature?.enabled ?? DEFAULT_FEATURES[key],
        pending: feature?.pendingEnabled ?? null,
        source: feature ? "stored" : "default",
      };
    }
    if (operation === "program.setSignupWindow")
      presentation.timeZone = await getProgramTimeZone(client);
    targets.reviewPresentation = presentation;
  }

  await captureProgramCalendarPreAuthorityTargets(ctx, targets);
  await captureCatalogueRoomsPreAuthorityTargets(ctx, targets);

  if (evidence.includeAuthorityContext) {
    // A versioned marker lets old immutable requests keep their original fingerprint.
    // Global settings and the complete period matter even for operations with no row ID.
    targets.authorityContext = await authoritySnapshot(client);
  }

  await expandDisciplineAppealIds(ctx, ids);

  await captureProgramCalendarTargets(ctx, targets);
  await captureGovernanceRecoveryTargets(ctx, targets);
  await captureParticipantsWorkflowTargets(ctx, targets);
  await captureCatalogueRoomsTargets(ctx, targets);
  await captureContentTranslationsTargets(
    ctx,
    targets,
    (nestedOp, nestedPayload, nestedEvidence) =>
      captureProposalTargets(client, nestedOp, nestedPayload, nestedEvidence),
  );

  // Generic table row snapshots
  for (const [table, values] of [...ids.entries()].sort()) {
    const selectSql = selectFieldsForTable(
      table,
      operation,
      evidence.includeReviewPresentation ?? false,
    );
    targets[table] = await client.$queryRaw(
      Prisma.sql`SELECT ${Prisma.raw(selectSql)} AS record FROM ${Prisma.raw('"' + table + '"')} t WHERE t.id IN (${Prisma.join([...values].sort())}) ORDER BY t.id`,
    );
  }

  await captureWillingnessTarget(ctx, targets);

  // Child rows can change without touching their parent's updatedAt.
  for (const [parent, child, field] of CHILD_RELATIONS) {
    if (automaticRoomIntent && parent === "TimeSlot" && child === "Pairing")
      continue;
    if (
      !evidence.includeAuthorityContext &&
      (child === "ServiceHourAdjustment" ||
        child === "TuteeRemovalRequest" ||
        child === "DisciplinaryCard" ||
        child === "SessionFlag")
    )
      continue;
    const values = ids.get(parent);
    if (values?.size) {
      const childFields =
        child === "LegacySignupDecline"
          ? "to_jsonb(t) - ARRAY['clientKey','inputHash']::text[]"
          : child === "Pairing"
            ? "to_jsonb(t) - CASE WHEN t.\"roomVersion\" = 0 AND t.\"roomMode\" IN ('LEGACY','FIXED') AND NOT t.\"roomNeedsAssignment\" AND t.\"roomShortageKey\" IS NULL THEN ARRAY['roomMode','roomVersion','roomNeedsAssignment','roomShortageKey']::text[] ELSE ARRAY[]::text[] END"
            : "to_jsonb(t)";
      const rows = await client.$queryRaw<unknown[]>(
        Prisma.sql`SELECT ${Prisma.raw(childFields)} AS record FROM ${Prisma.raw('"' + child + '"')} t WHERE ${Prisma.raw('"' + field + '"')} IN (${Prisma.join([...values])}) ORDER BY to_jsonb(t)::text`,
      );
      if (
        ![
          "TuteeRequestInvalidity",
          "LegacySignupDecline",
          "RoomAllowedSlot",
        ].includes(child) ||
        rows.length
      )
        targets[`${parent}.${child}`] = rows;
    }
  }

  // Roster aliases must also observe review changes on their original public survey.
  // Omit an untouched zero-revision projection to preserve older approval evidence.
  const tuteeIds = ids.get("Tutee");
  if (tuteeIds?.size) {
    const reviews = await client.studentSurvey.findMany({
      where: { tuteeId: { in: [...tuteeIds] }, invalidityVersion: { gt: 0 } },
      orderBy: { id: "asc" },
      select: {
        id: true,
        tuteeId: true,
        invalidityVersion: true,
        invalidatedAt: true,
        invalidReason: true,
      },
    });
    if (reviews.length) targets["Tutee.StudentRequestInvalidity"] = reviews;
  }

  targets.period = await client.term.findFirst({
    where: { active: true },
    orderBy: { createdAt: "desc" },
    select: { id: true, schoolYear: true, quarter: true },
  });

  return capturedTargets(targets);
}

/** Backwards-compatible positional wrapper for `captureProposalTargets`. */
export async function proposalTargets(
  client: TransactionDb,
  operation: string,
  payload: unknown,
  includeRoomBlockContext = false,
  includeAuthorityContext = false,
  actorId?: string,
  includeReviewPresentation = false,
  includeReviewReferences = false,
  options?: { prelockedScope?: boolean },
) {
  return captureProposalTargets(client, operation, payload, {
    includeRoomBlockContext,
    includeAuthorityContext,
    actorId,
    includeReviewPresentation,
    includeReviewReferences,
    prelockedScope: options?.prelockedScope,
  });
}
