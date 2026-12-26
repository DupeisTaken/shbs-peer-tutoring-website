import type { TransactionDb } from "~/server/transactions";

/**
 * Single source of truth for PostgreSQL recovery change-journal coverage checks
 * shared by both initial-admission recovery (`admission.ts`) and domain
 * checkpoints (`checkpoint.ts`).
 *
 * Translation terminal receipts preserve deny/replay evidence independently of
 * checkpoint adapters; operational/ephemeral tables listed here are explicitly
 * excluded from domain change-journal tracking.
 */
export const RECOVERY_JOURNAL_EXEMPT_TABLES = [
  "RecoveryAction",
  "RecoveryCheckpoint",
  "RecoveryEvent",
  "RecoveryTrackedEntity",
  "RecoveryFence",
  "RecoveryChange",
  "RecoveryReceipt",
  "RecoveryDeliveryEffect",
  "RecoveryDeliveryCancellation",
  "RecoveryDeliveryCoverage",
  "RecoveryWorkflowDraft",
  "TranslationIntentReceipt",
  "ApprovalRequest",
  "_prisma_migrations",
  "AuditLog",
  "Notification",
  "EmailDelivery",
  "EmailOutbox",
  "SignupMailAttempt",
  "UsernameNamespaceGuard",
  "SignupQuota",
  "SignupLease",
  "PublicApplicationRateLimit",
  "CaptchaProof",
  "CaptchaGrant",
  "SchedulingMaintenanceState",
  "SchedulingDirtyEvent",
] as const;

export const RECOVERY_JOURNAL_SPECIAL_TRIGGER_GROUPS = {
  "recovery_capture_identity_authority()": [
    "RetiredHistoryOwnership",
    "HistoryRowOwnership",
    "PersonHistoryCorrectionReceipt",
    "ParticipantConsolidation",
    "PairingExecutionSuccessor",
    "SessionPlanExecution",
    "SessionParticipantExecution",
    "SessionResponseExecution",
    "QualificationTransferGrant",
    "PersonParticipationTransferReceipt",
    "StudentRequestExecutionAssignment",
  ],
  "recovery_capture_person_partition()": ["PersonPartitionReceipt"],
  "recovery_capture_continuation_change()": [
    "StudentContinuationReceipt",
    "StudentContinuationAssignment",
    "StudentContinuationPairing",
    "SessionPlanContinuationMember",
  ],
  "recovery_capture_imported_provenance()": ["ImportedRecordProvenance"],
  "recovery_capture_archive_provenance_receipt()": ["ArchiveProvenanceReceipt"],
} as const;

const EXEMPT_TABLES_PARAM: string[] = [...RECOVERY_JOURNAL_EXEMPT_TABLES];
const IDENTITY_AUTHORITY_TABLES_PARAM: string[] = [
  ...RECOVERY_JOURNAL_SPECIAL_TRIGGER_GROUPS[
    "recovery_capture_identity_authority()"
  ],
];
const PERSON_PARTITION_TABLES_PARAM: string[] = [
  ...RECOVERY_JOURNAL_SPECIAL_TRIGGER_GROUPS[
    "recovery_capture_person_partition()"
  ],
];
const CONTINUATION_TABLES_PARAM: string[] = [
  ...RECOVERY_JOURNAL_SPECIAL_TRIGGER_GROUPS[
    "recovery_capture_continuation_change()"
  ],
];
const IMPORTED_PROVENANCE_TABLES_PARAM: string[] = [
  ...RECOVERY_JOURNAL_SPECIAL_TRIGGER_GROUPS[
    "recovery_capture_imported_provenance()"
  ],
];
const ARCHIVE_PROVENANCE_RECEIPT_TABLES_PARAM: string[] = [
  ...RECOVERY_JOURNAL_SPECIAL_TRIGGER_GROUPS[
    "recovery_capture_archive_provenance_receipt()"
  ],
];

/**
 * Inspect `pg_tables` / `pg_trigger` inside the active transaction to verify
 * every non-exempt public table carries an enabled, unqualified, non-deferred
 * `recovery_change_journal` trigger bound to its expected capture function.
 *
 * Uses flat `text[]` array parameters (`= ANY(...)`) derived directly from the
 * exported registries above (zero hardcoded table duplicates; #1241-safe).
 */
export async function findMissingRecoveryJournalCoverage(
  tx: TransactionDb,
): Promise<Array<{ tableName: string }>> {
  // A matching name/function is insufficient: WHEN predicates and UPDATE OF
  // filters can silently omit writes while retaining the expected event mask.
  // Constraint triggers can defer coverage past the planner's transaction reads.
  return tx.$queryRaw<Array<{ tableName: string }>>`
    SELECT tablename AS "tableName" FROM pg_tables p WHERE schemaname='public'
    AND NOT (p.tablename = ANY(${EXEMPT_TABLES_PARAM}::text[]))
    AND NOT EXISTS (
      SELECT 1 FROM pg_trigger t
      WHERE t.tgrelid=format('%I.%I',p.schemaname,p.tablename)::regclass
        AND t.tgname='recovery_change_journal'
        AND t.tgenabled IN ('O','A')
        AND t.tgtype=29
        AND t.tgqual IS NULL
        AND t.tgattr::text=''
        AND t.tgnargs=0
        AND NOT t.tgisinternal
        AND t.tgconstraint=0
        AND NOT t.tgdeferrable
        AND NOT t.tginitdeferred
        AND t.tgfoid=CASE
          WHEN p.tablename = ANY(${IDENTITY_AUTHORITY_TABLES_PARAM}::text[]) THEN to_regprocedure('recovery_capture_identity_authority()')
          WHEN p.tablename = ANY(${PERSON_PARTITION_TABLES_PARAM}::text[]) THEN to_regprocedure('recovery_capture_person_partition()')
          WHEN p.tablename = ANY(${CONTINUATION_TABLES_PARAM}::text[]) THEN to_regprocedure('recovery_capture_continuation_change()')
          WHEN p.tablename = ANY(${IMPORTED_PROVENANCE_TABLES_PARAM}::text[]) THEN to_regprocedure('recovery_capture_imported_provenance()')
          WHEN p.tablename = ANY(${ARCHIVE_PROVENANCE_RECEIPT_TABLES_PARAM}::text[]) THEN to_regprocedure('recovery_capture_archive_provenance_receipt()')
          ELSE to_regprocedure('recovery_capture_change()')
        END
    )
    ORDER BY tablename`;
}
