/** Operator-only reviewed archive provenance reconciliation workflow.
 * Never imports Next, environment loading, or shared application DB singletons. */
import { Prisma } from "../../../generated/prisma";
import { lockAccountProfile } from "~/server/account-profile-lock";
import { lockAttendanceSchedule } from "~/server/attendance-schedule-lock";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import type { ProvenanceRecoveryReference } from "~/server/imported-records";
import { historicalImportError } from "~/server/record-transfer-boundary";
import { lockImportedSessionSources } from "~/server/record-transfer-session-lock";
import { lockApplicationReview } from "~/server/request-review";
import { zeroSchoolHoursComponents } from "../school-hours/accounting";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import { operatorAssert } from "./operator-cli";
import { planHash } from "./operator-plan";
import {
  FINANCIAL_TABLES,
  REFERENCE_CONFIGURATION_TABLES,
  buildSafeSummary,
  checkLiveParentBoundaries,
  checkRecoveryCoverage,
  computeSelectedColumnsHash,
  describeAutomationEffects,
  evaluateSchoolHoursState,
  fetchRowByKey,
  fullRowHash,
  isActiveReferenceConfiguration,
  loadSchoolHoursData,
  projectReceipt,
  provenanceCandidateFileSchema,
  rawChangeFor,
  readSchemaRevision,
  resolveTypedRecoveryReferences,
  validateCandidates,
  type AppliedProvenanceReceipt,
  type ArchiveProvenancePreview,
  type ProvenanceAction,
  type ProvenanceBlocker,
  type ProvenanceCandidateFile,
  type ProvenanceCandidatePreview,
  type SchoolHoursOverlap,
  type ValidatedCandidate,
} from "./operator-provenance-eval";

export {
  REFERENCE_CONFIGURATION_TABLES,
  SAFE_SUMMARY_FIELDS,
  canonicalFieldValue,
  computeSelectedColumnsHash,
  extractProvenanceCandidatesFromFiles,
  extractProvenanceCandidatesFromPath,
  provenanceActionSchema,
  provenanceCandidateFileSchema,
  provenanceCandidateSchema,
} from "./operator-provenance-eval";
export type {
  AppliedProvenanceReceipt,
  ArchiveProvenancePreview,
  ProvenanceAction,
  ProvenanceBlocker,
  ProvenanceCandidateFile,
  ProvenanceCandidatePreview,
  SchoolHoursOverlap,
} from "./operator-provenance-eval";

const SCHOOL_HOURS_LOCK = "school-hours-chain";

async function authorizeOperator(tx: TransactionDb, actorId: string) {
  const user = await tx.user.findUnique({
    where: { id: actorId },
    select: {
      id: true,
      name: true,
      role: true,
      suspendedAt: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
    },
  });
  operatorAssert(
    user &&
      ["HEAD", "ADMIN"].includes(user.role) &&
      !user.suspendedAt &&
      !user.mergedIntoId &&
      !user.recoveryVoidedAt,
    "FORBIDDEN",
  );
  return user;
}

/** Read-only preview of a fixed explicit candidate set. Computes current row
 * hashes, typed scalar/composite keys, native/reference distinctions, recovery
 * references, automation effects, and school-hours ledger overlap without writes. */
export async function previewArchiveProvenance(
  tx: TransactionDb,
  rawCandidates: ProvenanceCandidateFile,
  options: {
    actorId: string;
    sourceRevision?: string;
    now?: Date;
  },
): Promise<ArchiveProvenancePreview> {
  await authorizeOperator(tx, options.actorId);
  const parsedFile = provenanceCandidateFileSchema.parse(rawCandidates);
  const validated = validateCandidates(parsedFile);
  const now = options.now ?? new Date();

  const [coverage, schemaRevision, schoolData, activeTerms] = await Promise.all([
    checkRecoveryCoverage(tx),
    readSchemaRevision(tx),
    loadSchoolHoursData(tx),
    tx.term.findMany({
      where: { active: true },
      select: { id: true, startDate: true, endDate: true },
    }),
  ]);
  const activeTermIds = new Set(activeTerms.map((t) => t.id));

  const existingProvenanceRows = await tx.importedRecordProvenance.findMany({
    where: {
      OR: validated.map((c) => ({ entity: c.entity, recordId: c.recordId })),
    },
    select: { entity: true, recordId: true, importedAt: true },
  });
  const existingProvenanceMap = new Map(
    existingProvenanceRows.map((row) => [
      `${row.entity}\0${row.recordId}`,
      row.importedAt.toISOString(),
    ]),
  );

  // Batch-check which candidates are requested to be marked in this same batch
  // (e.g., for mixed-origin merged-session warnings).
  const batchMarkingSessions = new Set(
    validated
      .filter((c) => c.entity === "Session" && c.action === "MARK_IMPORTED")
      .map((c) => c.recordId),
  );

  const beforeSchoolKeys = new Set(
    schoolData.importedFinancial.map((row) => `${row.entity}:${row.recordId}`),
  );
  const beforeSchool = evaluateSchoolHoursState(schoolData, beforeSchoolKeys);

  const openingSourcesMap = new Map(
    beforeSchool.opening.sources.map((s) => [s.key, s]),
  );
  const committedSourcesMap = new Map(
    beforeSchool.committed.sources.map((s) => [s.key, s]),
  );

  const topBlockers: ProvenanceBlocker[] = [];
  if (coverage.replicationMode !== "origin") {
    topBlockers.push({
      code: "REPLICATION_MODE_NOT_ORIGIN",
      message: "Recovery requires PostgreSQL session_replication_role = origin.",
    });
  }
  if (
    !coverage.provenanceTriggerOk ||
    !coverage.receiptTriggerOk ||
    !coverage.receiptImmutableOk
  ) {
    topBlockers.push({
      code: "MISSING_PROVENANCE_RECOVERY_COVERAGE",
      message:
        "ImportedRecordProvenance and ArchiveProvenanceReceipt require active typed recovery and immutability triggers.",
    });
  }

  const overlaps: SchoolHoursOverlap[] = [];
  const candidatePreviews: ProvenanceCandidatePreview[] = [];
  const simulatedSchoolKeys = new Set(beforeSchoolKeys);
  const affectedBeneficiaries = new Set<string>();
  const allTrackedRoots = new Set<string>();

  for (const candidate of validated) {
    const row = await fetchRowByKey(
      tx,
      candidate.entity,
      candidate.key,
      candidate.pkFields,
    );
    const markedAt =
      existingProvenanceMap.get(`${candidate.entity}\0${candidate.recordId}`) ??
      null;
    const marked = markedAt !== null;
    const proposedAction: ProvenanceAction | "NO_OP" =
      candidate.action === "MARK_IMPORTED"
        ? marked
          ? "NO_OP"
          : "MARK_IMPORTED"
        : marked
          ? "RELEASE_IMPORTED"
          : "NO_OP";

    const currentRowHash = row ? fullRowHash(candidate.entity, row) : null;
    const safeSummary = row
      ? buildSafeSummary(candidate.entity, row, candidate.pkFields)
      : null;

    let importValueMatch: ProvenanceCandidatePreview["importValueMatch"];
    if (!row) importValueMatch = "ROW_MISSING";
    else if (candidate.expectedColumnNames && candidate.expectedRowHash) {
      const liveSelectedHash = computeSelectedColumnsHash(
        candidate.entity,
        row,
        candidate.expectedColumnNames,
      );
      importValueMatch =
        liveSelectedHash === candidate.expectedRowHash
          ? "EXACT_MATCH"
          : "VALUE_MISMATCH";
    } else {
      importValueMatch = "NO_IMPORT_HASH_PROVIDED";
    }

    const nativeSignals: string[] = [];
    const warnings: string[] = [];
    const blockers: ProvenanceBlocker[] = [];

    if (!row) {
      if (proposedAction === "MARK_IMPORTED") {
        blockers.push({
          code: "RECORD_NOT_FOUND",
          message: `Cannot mark missing ${candidate.entity} record as imported.`,
        });
      } else {
        warnings.push(
          "Source record is not currently present in the database; only its provenance marker exists.",
        );
      }
    }

    if (importValueMatch === "VALUE_MISMATCH") {
      nativeSignals.push("IMPORT_VALUE_MISMATCH");
      blockers.push({
        code: "SOURCE_VALUE_MISMATCH_WITH_IMPORT_EVIDENCE",
        message:
          "Current database row values do not match the original import file hash (possible native late correction or non-matching native record).",
      });
    }

    let classificationKind: ProvenanceCandidatePreview["classificationKind"] =
      !row
        ? "MISSING_RECORD"
        : REFERENCE_CONFIGURATION_TABLES.has(candidate.entity)
          ? "CURRENT_REFERENCE_CONFIGURATION"
          : "EXACT_HISTORICAL_IMPORT";

    if (row && proposedAction === "MARK_IMPORTED") {
      const boundaryError = historicalImportError(candidate.entity, row, now);
      if (boundaryError) {
        classificationKind = "NATIVE_LATE_CORRECTION_OR_LIVE";
        nativeSignals.push("HISTORICAL_BOUNDARY_VIOLATION");
        blockers.push({
          code: "ACTIVE_OR_LIVE_RECORD_CANNOT_BE_ARCHIVED",
          message: boundaryError,
        });
      }
      if (REFERENCE_CONFIGURATION_TABLES.has(candidate.entity)) {
        warnings.push(
          "Reference configuration table: verify this row is historical archive setup, not current program configuration.",
        );
        const activeRef = await isActiveReferenceConfiguration(
          tx,
          candidate.entity,
          row,
          activeTerms,
          activeTermIds,
          now,
        );
        if (activeRef) {
          nativeSignals.push("ACTIVE_REFERENCE_CONFIG");
          blockers.push({
            code: "ACTIVE_REFERENCE_CONFIGURATION",
            message: `Cannot classify active/current ${candidate.entity} reference configuration as a historical archive import.`,
          });
        }
      }
      const parentCheck = await checkLiveParentBoundaries(
        tx,
        candidate,
        row,
        activeTermIds,
        batchMarkingSessions,
        now,
      );
      nativeSignals.push(...parentCheck.signals);
      warnings.push(...parentCheck.warnings);
      blockers.push(...parentCheck.blockers);
      if (parentCheck.isLiveNative) {
        classificationKind = "NATIVE_LATE_CORRECTION_OR_LIVE";
      }
    }

    // Native AuditLog history signal (never used to infer origin, only to flag native corrections).
    const nativeAuditCount = await tx.auditLog.count({
      where: {
        entity: candidate.entity,
        entityId: candidate.recordId,
        operation: {
          notIn: ["recordTransfer.import", "recovery.archiveProvenance"],
        },
      },
    });
    if (nativeAuditCount > 0) {
      nativeSignals.push("NATIVE_AUDIT_HISTORY");
      if (
        classificationKind === "EXACT_HISTORICAL_IMPORT" &&
        importValueMatch !== "EXACT_MATCH"
      ) {
        classificationKind = "NATIVE_LATE_CORRECTION_OR_LIVE";
      }
      warnings.push(
        `Found ${nativeAuditCount} non-import audit log entries for this key; verify it is not a native late correction.`,
      );
    }

    // Typed recovery references and live tracked recovery roots.
    const recoveryReferences = await resolveTypedRecoveryReferences(
      tx,
      candidate,
      row,
    );
    const trackedRows = recoveryReferences.length
      ? await tx.recoveryTrackedEntity.findMany({
          where: {
            OR: recoveryReferences.map((ref) => ({
              entity: ref.entity,
              recordId: ref.recordId,
            })),
          },
          select: { actionId: true },
        })
      : [];
    const trackedRecoveryActionIds = [
      ...new Set(trackedRows.map((r) => r.actionId)),
    ].sort();
    for (const rootId of trackedRecoveryActionIds) allTrackedRoots.add(rootId);
    if (trackedRecoveryActionIds.length > 0) {
      nativeSignals.push("TRACKED_BY_RECOVERY_ROOT");
      warnings.push(
        `Linked to ${trackedRecoveryActionIds.length} recovery root(s); provenance changes will journal UNSUPPORTED consequences and advance their recovery fence.`,
      );
    }

    // School-hours ledger overlap checks for financial sources.
    if (FINANCIAL_TABLES.has(candidate.entity)) {
      const entity = candidate.entity as
        | "Session"
        | "ServiceHourAdjustment"
        | "Patrol";
      const prefix =
        entity === "Session"
          ? "session"
          : entity === "Patrol"
            ? "patrol"
            : "adjustment";
      const sourceKey = `${prefix}:${candidate.recordId}`;
      const committedSource = committedSourcesMap.get(sourceKey) ?? null;
      const openingSource = openingSourcesMap.get(sourceKey) ?? null;
      const anchored = committedSource ?? openingSource;
      const currentAmount = row
        ? Number(
            entity === "Session"
              ? row.shCount
              : entity === "Patrol"
                ? row.hours
                : row.amount,
          )
        : null;
      const currentBeneficiaryId = row
        ? entity === "Patrol"
          ? beforeSchool.resolveBeneficiary(`user:${String(row.crewUserId)}`)
          : beforeSchool.tutorKey(String(row.tutorId))
        : null;
      if (currentBeneficiaryId) affectedBeneficiaries.add(currentBeneficiaryId);
      if (anchored) {
        const anchoredOwner = beforeSchool.resolveBeneficiary(
          anchored.beneficiaryId,
        );
        if (anchoredOwner) affectedBeneficiaries.add(anchoredOwner);
        overlaps.push({
          stage: committedSource ? "COMMITTED" : "OPENING",
          sourceKey,
          entity,
          recordId: candidate.recordId,
          beneficiaryId: anchoredOwner ?? anchored.beneficiaryId,
          anchoredOwnerKind: anchored.ownerKind,
          anchoredOwnerId: anchored.ownerId,
          anchoredComponent: anchored.component,
          anchoredAmount: anchored.value,
          currentAmount,
          currentBeneficiaryId,
          headReportId: committedSource ? schoolData.head?.id ?? null : null,
        });
      }

      if (proposedAction === "MARK_IMPORTED") {
        if (committedSource) {
          blockers.push({
            code: "COMMITTED_SCHOOL_HOURS_OVERLAP",
            message:
              "Source is anchored in a committed SchoolHoursReport; classifying it as imported would erase or conflict with a committed anchor.",
          });
        } else if (openingSource) {
          blockers.push({
            code: "OPENING_SCHOOL_HOURS_OVERLAP",
            message:
              "Source is anchored in the reviewed SchoolHoursSchedule opening baseline; reconcile the opening ledger explicitly before classifying.",
          });
        } else {
          simulatedSchoolKeys.add(`${entity}:${candidate.recordId}`);
        }
      } else if (proposedAction === "RELEASE_IMPORTED") {
        if (!anchored) {
          blockers.push({
            code: "SILENT_ARCHIVE_CREDIT_RELEASE",
            message:
              "Cannot release an unanchored archived financial source into reportable school credit without explicit school-ledger reconciliation.",
          });
        } else {
          const anchoredOwner = beforeSchool.resolveBeneficiary(
            anchored.beneficiaryId,
          );
          const componentMatches =
            entity === "Session"
              ? anchored.component === "earned"
              : entity === "Patrol"
                ? anchored.component === "crew"
                : anchored.component ===
                  (row?.type === "EXTRA" ? "extras" : "deductions");
          if (
            !row ||
            currentAmount === null ||
            !new Prisma.Decimal(currentAmount).eq(anchored.value) ||
            !anchoredOwner ||
            currentBeneficiaryId !== anchoredOwner ||
            !componentMatches
          ) {
            blockers.push({
              code: "ANCHORED_SOURCE_DRIFT",
              message:
                "Archived source no longer matches its anchored school-hours owner, component, or amount; releasing it would manufacture a reversal or re-report changed hours.",
            });
          } else {
            simulatedSchoolKeys.delete(`${entity}:${candidate.recordId}`);
          }
        }
      }
    }

    candidatePreviews.push({
      entity: candidate.entity,
      keyKind: candidate.keyKind,
      key: candidate.key,
      recordId: candidate.recordId,
      requestedAction: candidate.action,
      proposedAction,
      exists: row !== null,
      currentProvenance: { marked, importedAt: markedAt },
      currentRowHash,
      safeSummary,
      importValueMatch,
      classificationKind,
      nativeSignals: [...new Set(nativeSignals)].sort(),
      recoveryReferences,
      trackedRecoveryActionIds,
      automationEffects: describeAutomationEffects(
        candidate.entity,
        proposedAction,
        candidate.recordId,
      ),
      warnings,
      blockers,
    });
  }

  const afterSchool = evaluateSchoolHoursState(schoolData, simulatedSchoolKeys);

  // Verify simulation never introduces a new school-hours blocker or manufactures a signed reversal.
  const beforeBlockerKeys = new Set(
    beforeSchool.blockers.map((b) => `${b.code}\0${b.beneficiaryId ?? ""}`),
  );
  for (const blocker of afterSchool.blockers) {
    if (!beforeBlockerKeys.has(`${blocker.code}\0${blocker.beneficiaryId ?? ""}`)) {
      topBlockers.push({
        code: "SCHOOL_HOURS_REVERSAL_OR_BLOCKER_INTRODUCED",
        message: `Proposed provenance changes would introduce school-hours blocker ${blocker.code}.`,
      });
    }
  }

  const beneficiaryImpacts: ArchiveProvenancePreview["schoolHours"]["beneficiaryImpacts"] =
    [];
  for (const beneficiaryId of [...affectedBeneficiaries].sort()) {
    const beforeLive =
      beforeSchool.currentPeople.get(beneficiaryId) ??
      zeroSchoolHoursComponents();
    const afterLive =
      afterSchool.currentPeople.get(beneficiaryId) ??
      zeroSchoolHoursComponents();
    const oldBefore = beforeSchool.previous.get(beneficiaryId);
    const oldAfter = afterSchool.previous.get(beneficiaryId);
    const beforeDelta = rawChangeFor(beforeLive, oldBefore);
    const afterDelta = rawChangeFor(afterLive, oldAfter);
    beneficiaryImpacts.push({
      beneficiaryId,
      reviewed: Boolean(oldAfter),
      before: beforeLive,
      after: afterLive,
      alreadyReported: oldAfter?.components ?? null,
      beforeRawChange: beforeDelta.rawChange,
      afterRawChange: afterDelta.rawChange,
      beforeHoursToAdd: beforeDelta.hoursToAdd,
      afterHoursToAdd: afterDelta.hoursToAdd,
    });
    if (
      beforeDelta.rawChange !== null &&
      afterDelta.rawChange !== null &&
      afterDelta.rawChange < 0 &&
      afterDelta.rawChange < beforeDelta.rawChange
    ) {
      topBlockers.push({
        code: "SCHOOL_HOURS_SIGNED_REVERSAL_MANUFACTURED",
        message: `Proposed provenance changes would manufacture a negative school-hours reversal for ${beneficiaryId}.`,
      });
    }
  }

  const markCount = candidatePreviews.filter(
    (c) => c.proposedAction === "MARK_IMPORTED",
  ).length;
  const releaseCount = candidatePreviews.filter(
    (c) => c.proposedAction === "RELEASE_IMPORTED",
  ).length;
  const noOpCount = candidatePreviews.filter(
    (c) => c.proposedAction === "NO_OP",
  ).length;
  const blockedCount = candidatePreviews.filter(
    (c) => c.blockers.length > 0,
  ).length;

  const applicable = topBlockers.length === 0 && blockedCount === 0;
  const sourceRevision =
    options.sourceRevision ?? parsedFile.sourceRevision ?? null;

  const fingerprint = planHash({
    version: 1,
    evidenceLabel: parsedFile.evidenceLabel,
    sourceRevision,
    schemaRevision,
    coverage,
    schoolHours: {
      headReportId: schoolData.head?.id ?? null,
      baselineVersion: schoolData.config?.baselineVersion ?? 0,
      scheduleEnabled: schoolData.config?.enabled ?? false,
      beforeContentHash: beforeSchool.contentHash,
      afterContentHash: afterSchool.contentHash,
      overlaps,
    },
    topBlockers,
    candidates: candidatePreviews.map((c) => ({
      entity: c.entity,
      recordId: c.recordId,
      requestedAction: c.requestedAction,
      proposedAction: c.proposedAction,
      exists: c.exists,
      currentProvenance: c.currentProvenance,
      currentRowHash: c.currentRowHash,
      importValueMatch: c.importValueMatch,
      trackedRecoveryActionIds: c.trackedRecoveryActionIds,
      blockers: c.blockers,
    })),
  });

  return {
    version: 1,
    evidenceLabel: parsedFile.evidenceLabel,
    sourceRevision,
    schemaRevision,
    coverage,
    summary: {
      totalCandidates: candidatePreviews.length,
      markCount,
      releaseCount,
      noOpCount,
      blockedCount,
      trackedRecoveryRootCount: allTrackedRoots.size,
    },
    schoolHours: {
      headReportId: schoolData.head?.id ?? null,
      baselineVersion: schoolData.config?.baselineVersion ?? 0,
      scheduleEnabled: schoolData.config?.enabled ?? false,
      beforeContentHash: beforeSchool.contentHash,
      afterContentHash: afterSchool.contentHash,
      beforeBlockers: beforeSchool.blockers,
      afterBlockers: afterSchool.blockers,
      overlaps,
      beneficiaryImpacts,
    },
    blockers: topBlockers,
    applicable,
    fingerprint,
    candidates: candidatePreviews,
  };
}

async function acquireSharedWriterFences(
  tx: TransactionDb,
  candidates: readonly ValidatedCandidate[],
  actorId: string,
) {
  const hasAttendance = candidates.some(
    (c) =>
      c.entity === "Session" ||
      c.entity === "SessionTutee" ||
      c.entity === "SessionFlag" ||
      (c.entity === "ServiceHourAdjustment" && c.recordId.startsWith("flag:")),
  );
  const hasFinancial = candidates.some((c) => FINANCIAL_TABLES.has(c.entity));

  // Canonical global lock order matching checkpoint.ts, school-hours.ts, and record-transfer.ts.
  if (hasAttendance) await lockAttendanceSchedule(tx, false);
  await lockEntity(tx, "program:period");
  await lockUsernameNamespace(tx);
  await lockAccountProfile(tx, actorId);
  if (hasFinancial) await lockEntity(tx, SCHOOL_HOURS_LOCK);
  await lockEntity(tx, "program-record-transfer");

  const meetingIds = new Set<string>();
  const meetingTutorIds = new Set<string>();
  const applicationIds = new Set<string>();
  const sessionIds = new Set<string>();
  const tuteeIds = new Set<string>();
  const tutorIds = new Set<string>();

  for (const c of candidates) {
    if (c.entity === "TutorMeeting") meetingIds.add(c.recordId);
    else if (c.entity === "MeetingAttendance") {
      const row = await tx.meetingAttendance.findUnique({
        where: { id: c.recordId },
        select: { meetingId: true, tutorId: true },
      });
      if (row) {
        meetingIds.add(row.meetingId);
        meetingTutorIds.add(row.tutorId);
      }
    } else if (c.entity === "ServiceHourAdjustment") {
      const row = await tx.serviceHourAdjustment.findUnique({
        where: { id: c.recordId },
        select: { tutorId: true },
      });
      if (row && c.recordId.startsWith("mtgabs_")) {
        meetingTutorIds.add(row.tutorId);
      }
      if (c.recordId.startsWith("flag:")) {
        const flag = await tx.sessionFlag.findUnique({
          where: { id: c.recordId.slice(5) },
          select: { sessionId: true },
        });
        if (flag) sessionIds.add(flag.sessionId);
      } else if (c.recordId.startsWith("interview_")) {
        const apps = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
          SELECT id FROM "TutorApplication" WHERE ${c.recordId} LIKE 'interview_' || id || '_%'
        `);
        for (const a of apps) applicationIds.add(a.id);
      }
    } else if (c.entity === "TutorApplication") {
      applicationIds.add(c.recordId);
    } else if (
      c.entity === "InterviewAssignment" ||
      c.entity === "InterviewVote"
    ) {
      applicationIds.add(String(c.key.applicationId));
    } else if (c.entity === "ApplicationSubjectIntent") {
      const row = await tx.applicationSubjectIntent.findUnique({
        where: { id: c.recordId },
        select: { applicationId: true },
      });
      if (row) applicationIds.add(row.applicationId);
    } else if (c.entity === "Session") {
      sessionIds.add(c.recordId);
    } else if (c.entity === "SessionTutee") {
      sessionIds.add(String(c.key.sessionId));
      tuteeIds.add(String(c.key.tuteeId));
    } else if (c.entity === "SessionFlag") {
      const row = await tx.sessionFlag.findUnique({
        where: { id: c.recordId },
        select: { sessionId: true },
      });
      if (row) sessionIds.add(row.sessionId);
    } else if (c.entity === "PatrolObservation") {
      // PatrolObservation carries room/time evidence without a direct session FK.
    } else if (c.entity === "Tutee") {
      tuteeIds.add(c.recordId);
    } else if (c.entity === "TuteeRemovalRequest") {
      const row = await tx.tuteeRemovalRequest.findUnique({
        where: { id: c.recordId },
        select: { tuteeId: true },
      });
      if (row) tuteeIds.add(row.tuteeId);
    } else if (c.entity === "DisciplinaryCard") {
      const row = await tx.disciplinaryCard.findUnique({
        where: { id: c.recordId },
        select: { tuteeId: true },
      });
      if (row) tuteeIds.add(row.tuteeId);
    } else if (c.entity === "Tutor") {
      tutorIds.add(c.recordId);
    }
  }

  for (const id of [...meetingIds].sort())
    await lockEntity(tx, `meeting-record:${id}`);
  for (const id of [...meetingTutorIds].sort())
    await lockEntity(tx, `meeting-hours:${id}`);
  for (const id of [...applicationIds].sort())
    await lockApplicationReview(tx, id);
  // Match correctAttendance and attendanceCheckpointAdapter: tutee:* strictly precedes session-flag:*.
  for (const id of [...tuteeIds].sort()) await lockEntity(tx, `tutee:${id}`);
  if (sessionIds.size) await lockImportedSessionSources(tx, sessionIds, []);
  for (const id of [...tutorIds].sort())
    await lockEntity(tx, `membership:tutor:${id}`);
}

/** Apply an explicitly operator-reviewed archive provenance plan inside a
 * Serializable transaction with shared writer fences, fresh hash/authority
 * verification, idempotent receipt persistence, and zero mutation to source
 * amounts or current memberships. */
export async function applyArchiveProvenanceFromOperator(
  db: DomainDb,
  input: {
    candidates: ProvenanceCandidateFile;
    planHash: string;
    expectedFingerprint: string;
    sourceRevision?: string;
    reason: string;
    clientKey: string;
  },
  actor: { id: string },
): Promise<AppliedProvenanceReceipt> {
  const parsedFile = provenanceCandidateFileSchema.parse(input.candidates);
  const validated = validateCandidates(parsedFile);
  const reason = input.reason.trim();
  operatorAssert(reason.length >= 1 && reason.length <= 1000, "INVALID_REASON");
  operatorAssert(
    /^[a-f0-9]{64}$/.test(input.planHash),
    "INVALID_PLAN_HASH",
  );
  operatorAssert(
    /^[a-f0-9]{64}$/.test(input.expectedFingerprint),
    "INVALID_FINGERPRINT",
  );
  operatorAssert(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      input.clientKey,
    ),
    "INVALID_CLIENT_KEY",
  );

  const inputHash = planHash({
    version: 1,
    planHash: input.planHash,
    expectedFingerprint: input.expectedFingerprint,
    reason,
    candidates: validated.map((c) => ({
      entity: c.entity,
      recordId: c.recordId,
      action: c.action,
      expectedRowHash: c.expectedRowHash ?? null,
    })),
  });

  return inTransaction(
    db,
    async (tx) => {
      await acquireSharedWriterFences(tx, validated, actor.id);
      const user = await authorizeOperator(tx, actor.id);

      const existing = await tx.archiveProvenanceReceipt.findUnique({
        where: {
          actorId_clientKey: { actorId: actor.id, clientKey: input.clientKey },
        },
      });
      if (existing) {
        operatorAssert(existing.inputHash === inputHash, "CLIENT_KEY_REUSED");
        return projectReceipt(existing, true);
      }

      const fresh = await previewArchiveProvenance(tx, parsedFile, {
        actorId: actor.id,
        sourceRevision: input.sourceRevision,
      });
      operatorAssert(
        fresh.fingerprint === input.expectedFingerprint,
        "STALE_PROVENANCE_PLAN",
      );
      operatorAssert(
        fresh.applicable && fresh.blockers.length === 0,
        "PROVENANCE_PLAN_BLOCKED",
      );

      let markedCount = 0;
      let releasedCount = 0;
      let noOpCount = 0;
      const entityCounts: Record<string, number> = {};
      const subjectMap = new Map<string, ProvenanceRecoveryReference>();

      for (const item of fresh.candidates) {
        if (item.proposedAction === "NO_OP") {
          noOpCount++;
          continue;
        }
        entityCounts[item.entity] = (entityCounts[item.entity] ?? 0) + 1;
        for (const ref of item.recoveryReferences) {
          subjectMap.set(`${ref.entity}\0${ref.recordId}`, ref);
        }
        if (item.proposedAction === "MARK_IMPORTED") {
          await tx.importedRecordProvenance.create({
            data: { entity: item.entity, recordId: item.recordId },
          });
          markedCount++;
        } else {
          await tx.importedRecordProvenance.delete({
            where: {
              entity_recordId: {
                entity: item.entity,
                recordId: item.recordId,
              },
            },
          });
          releasedCount++;
        }
      }

      const subjects = [...subjectMap.values()].sort((a, b) => {
        const cmp = a.entity.localeCompare(b.entity);
        return cmp !== 0 ? cmp : a.recordId.localeCompare(b.recordId);
      });

      const evidence = {
        version: 1 as const,
        evidenceLabel: fresh.evidenceLabel,
        sourceRevision: fresh.sourceRevision,
        schemaRevision: fresh.schemaRevision,
        markedCount,
        releasedCount,
        noOpCount,
        entityCounts,
        schoolHoursBeforeHash: fresh.schoolHours.beforeContentHash,
        schoolHoursAfterHash: fresh.schoolHours.afterContentHash,
      };

      const receipt = await tx.archiveProvenanceReceipt.create({
        data: {
          actorId: actor.id,
          clientKey: input.clientKey,
          inputHash,
          planHash: input.planHash,
          fingerprint: fresh.fingerprint,
          reason,
          channel: "OPERATOR",
          evidence,
          subjects,
        },
      });

      await tx.auditLog.create({
        data: {
          userId: user.id,
          userName: user.name,
          action: "Reconciled archive provenance",
          entity: "ArchiveProvenanceReceipt",
          entityId: receipt.id,
          operation: "recovery.archiveProvenance",
          details: {
            receiptId: receipt.id,
            evidenceLabel: fresh.evidenceLabel,
            planHash: input.planHash,
            fingerprint: fresh.fingerprint,
            markedCount,
            releasedCount,
            noOpCount,
            entityCounts,
          },
        },
      });

      return projectReceipt(receipt, false);
    },
    { isolationLevel: "Serializable" },
  );
}

/** Read-only safe projection of a durable archive provenance receipt. */
export async function readArchiveProvenanceReceipt(
  tx: TransactionDb,
  receiptId: string,
  actorId: string,
): Promise<AppliedProvenanceReceipt | null> {
  await authorizeOperator(tx, actorId);
  const row = await tx.archiveProvenanceReceipt.findUnique({
    where: { id: receiptId },
  });
  return row ? projectReceipt(row, false) : null;
}
