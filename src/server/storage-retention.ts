import { UNSUBSCRIBE_TTL_SECONDS } from "./email/unsubscribe-token";
import { safeErrorMeta, type DomainDb, type TransactionDb } from "./transactions";

/** Default cadence for periodic bounded retention sweeps (6 hours). */
export const STORAGE_RETENTION_INTERVAL_MS = 6 * 60 * 60_000;

/**
 * Startup warmup delay before the first retention sweep runs (5 minutes).
 * Keeps cold boot, readiness probes, and post-recovery verification windows
 * free from background table pruning.
 */
export const STORAGE_RETENTION_INITIAL_DELAY_MS = 5 * 60_000;

/** Maximum rows removed per locked mini-batch so autovacuum and concurrent writes stay smooth. */
export const STORAGE_RETENTION_BATCH_SIZE = 500;

/** Maximum batches per table per sweep (500 * 10 = 5,000 rows/table/sweep). */
export const STORAGE_RETENTION_MAX_BATCHES_PER_TABLE = 10;

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/** Unsubscribe capability tokens expire after 90 days; retain sent optional outbox rows 5 days longer. */
export const UNSUBSCRIBE_TTL_DAYS = UNSUBSCRIBE_TTL_SECONDS / 86_400;

export const STORAGE_RETENTION_POLICY = {
  authTokenGraceHours: 24,
  usedConfirmationGraceHours: 1,
  signupStagingGraceDays: 7,
  revokedCalendarTokenGraceDays: 30,
  emailDeliverySkippedGraceDays: 7,
  emailDeliverySecurityGraceDays: 30,
  emailDeliveryOptionalGraceDays: 95,
} as const;

/**
 * Categories that represent durable financial, reporting, or public-request appeal
 * evidence and are NEVER removed by automated outbox retention.
 */
export const PROTECTED_EMAIL_DELIVERY_CATEGORIES = [
  "request_service",
  "school_hours",
  "monthly_hours",
] as const;

/**
 * Active or unresolved delivery states that MUST NEVER be pruned.
 */
export const PROTECTED_EMAIL_DELIVERY_STATUSES = [
  "PENDING",
  "SENDING",
  "UNCERTAIN",
  "UNCERTAIN_RECOVERY",
] as const;

/**
 * Terminal delivery states eligible for bounded retention pruning once past their
 * grace window and free of references/uncertainty markers.
 */
export const PRUNABLE_EMAIL_DELIVERY_STATUSES = [
  "SKIPPED",
  "SENT",
  "CANCELLED",
  "FAILED",
] as const;

export type RetentionPolicy = {
  readonly [K in keyof typeof STORAGE_RETENTION_POLICY]: number;
};

export type RetentionCutoffs = {
  authCutoff: Date;
  usedConfirmationCutoff: Date;
  stagingCutoff: Date;
  revokedCalendarCutoff: Date;
  skippedMailCutoff: Date;
  securityMailCutoff: Date;
  optionalMailCutoff: Date;
};

/**
 * Verify that retention windows satisfy every domain safety floor:
 * - Auth token grace stays >= 24h (well beyond 60s resend cooldowns).
 * - Optional email retention strictly exceeds the 90-day HMAC unsubscribe TTL.
 * - All grace durations are positive finite numbers.
 */
export function isRetentionPolicySafe(policy: RetentionPolicy): boolean {
  const values = Object.values(policy);
  if (values.some((v) => !Number.isFinite(v) || v <= 0)) return false;
  if (policy.authTokenGraceHours < 24) return false;
  if (policy.signupStagingGraceDays < 1) return false;
  if (policy.revokedCalendarTokenGraceDays < 7) return false;
  if (policy.emailDeliverySkippedGraceDays < 1) return false;
  if (policy.emailDeliverySecurityGraceDays < 7) return false;
  if (policy.emailDeliveryOptionalGraceDays <= UNSUBSCRIBE_TTL_DAYS) return false;
  return true;
}

/**
 * Compute all SQL retention cutoff timestamps from `now` and a validated policy.
 * Used directly by `runStorageRetentionSweep` as the single source of truth.
 */
export function computeRetentionCutoffs(
  now: Date,
  policy: RetentionPolicy = STORAGE_RETENTION_POLICY,
): RetentionCutoffs {
  if (!Number.isFinite(now.getTime())) {
    throw new Error("Invalid retention reference timestamp.");
  }
  if (!isRetentionPolicySafe(policy)) {
    throw new Error("Unsafe storage retention policy configuration.");
  }
  const nowMs = now.getTime();
  return {
    authCutoff: new Date(nowMs - policy.authTokenGraceHours * HOUR_MS),
    usedConfirmationCutoff: new Date(
      nowMs - policy.usedConfirmationGraceHours * HOUR_MS,
    ),
    stagingCutoff: new Date(nowMs - policy.signupStagingGraceDays * DAY_MS),
    revokedCalendarCutoff: new Date(
      nowMs - policy.revokedCalendarTokenGraceDays * DAY_MS,
    ),
    skippedMailCutoff: new Date(
      nowMs - policy.emailDeliverySkippedGraceDays * DAY_MS,
    ),
    securityMailCutoff: new Date(
      nowMs - policy.emailDeliverySecurityGraceDays * DAY_MS,
    ),
    optionalMailCutoff: new Date(
      nowMs - policy.emailDeliveryOptionalGraceDays * DAY_MS,
    ),
  };
}

export const RETENTION_TABLES = [
  "EmailVerificationCode",
  "PasswordResetToken",
  "StudentActionConfirmation",
  "SignupQuota",
  "SignupLease",
  "CaptchaProof",
  "CaptchaGrant",
  "PublicApplicationRateLimit",
  "CrewSignupVerification",
  "ViewerSignup",
  "StudentSignup",
  "StudentSignupIntent",
  "SessionCalendarToken",
  "EmailDelivery",
] as const;

export type RetentionTableName = (typeof RETENTION_TABLES)[number];

export type StorageRetentionSummary = {
  deletedByTable: Record<RetentionTableName, number>;
  totalDeleted: number;
  skippedByLock: RetentionTableName[];
  stoppedEarly: boolean;
};

export interface StorageRetentionOptions {
  now?: Date;
  batchSize?: number;
  maxBatchesPerTable?: number;
  shouldStop?: () => boolean;
}

type RetentionDb = Pick<DomainDb, "$transaction">;

async function deleteBatchWithAdvisoryLock(
  database: RetentionDb,
  table: RetentionTableName,
  runDelete: (tx: TransactionDb) => Promise<number>,
): Promise<{ locked: boolean; deleted: number }> {
  return database.$transaction(async (tx) => {
    const lockKey = `shbs:storage-retention:${table}`;
    const [acquired] = await tx.$queryRaw<{ locked: boolean }[]>`
      SELECT pg_try_advisory_xact_lock(hashtext(${lockKey})) AS locked`;
    if (!acquired?.locked) {
      return { locked: false, deleted: 0 };
    }
    const deleted = await runDelete(tx);
    return { locked: true, deleted };
  });
}

function emptyCounts(): Record<RetentionTableName, number> {
  return {
    EmailVerificationCode: 0,
    PasswordResetToken: 0,
    StudentActionConfirmation: 0,
    SignupQuota: 0,
    SignupLease: 0,
    CaptchaProof: 0,
    CaptchaGrant: 0,
    PublicApplicationRateLimit: 0,
    CrewSignupVerification: 0,
    ViewerSignup: 0,
    StudentSignup: 0,
    StudentSignupIntent: 0,
    SessionCalendarToken: 0,
    EmailDelivery: 0,
  };
}

/**
 * Prune expired transient, rate-limit, verification, staging, and terminal outbox rows
 * in bounded `FOR UPDATE SKIP LOCKED` batches protected by per-table transaction advisory
 * locks. Never deletes durable domain records, active credentials, protected report/appeal
 * deliveries, recovery-tracked entities, or optional deliveries still inside the 90-day
 * unsubscribe window.
 */
export async function runStorageRetentionSweep(
  database: DomainDb,
  options: StorageRetentionOptions = {},
): Promise<StorageRetentionSummary> {
  const deletedByTable = emptyCounts();
  const skippedByLock: RetentionTableName[] = [];
  let totalDeleted = 0;
  let stoppedEarly = false;

  if (typeof (database as { $transaction?: unknown }).$transaction !== "function") {
    return { deletedByTable, totalDeleted, skippedByLock, stoppedEarly };
  }
  if (!isRetentionPolicySafe(STORAGE_RETENTION_POLICY)) {
    throw new Error("Unsafe storage retention policy configuration.");
  }

  const now = options.now ?? new Date();
  const {
    authCutoff,
    usedConfirmationCutoff,
    stagingCutoff,
    revokedCalendarCutoff,
    skippedMailCutoff,
    securityMailCutoff,
    optionalMailCutoff,
  } = computeRetentionCutoffs(now, STORAGE_RETENTION_POLICY);
  const batchSize = Math.max(
    1,
    Math.min(5_000, Math.floor(options.batchSize ?? STORAGE_RETENTION_BATCH_SIZE)),
  );
  const maxBatches = Math.max(
    1,
    Math.min(
      100,
      Math.floor(options.maxBatchesPerTable ?? STORAGE_RETENTION_MAX_BATCHES_PER_TABLE),
    ),
  );
  const shouldStop = options.shouldStop ?? (() => false);
  const prunableStatuses = [...PRUNABLE_EMAIL_DELIVERY_STATUSES];
  const protectedCategories = [...PROTECTED_EMAIL_DELIVERY_CATEGORIES];

  const tableDeleters: readonly (readonly [
    RetentionTableName,
    (tx: TransactionDb) => Promise<number>,
  ])[] = [
    [
      "EmailVerificationCode",
      (tx) => tx.$executeRaw`
        DELETE FROM "EmailVerificationCode"
        WHERE id IN (
          SELECT id FROM "EmailVerificationCode"
          WHERE "expiresAt" <= ${authCutoff}
            OR ("consumedAt" IS NOT NULL AND "consumedAt" <= ${authCutoff})
          LIMIT ${batchSize}
          FOR UPDATE SKIP LOCKED
        )`,
    ],
    [
      "PasswordResetToken",
      (tx) => tx.$executeRaw`
        DELETE FROM "PasswordResetToken"
        WHERE id IN (
          SELECT id FROM "PasswordResetToken"
          WHERE "expiresAt" <= ${authCutoff}
            OR ("consumedAt" IS NOT NULL AND "consumedAt" <= ${authCutoff})
          LIMIT ${batchSize}
          FOR UPDATE SKIP LOCKED
        )`,
    ],
    [
      "StudentActionConfirmation",
      (tx) => tx.$executeRaw`
        DELETE FROM "StudentActionConfirmation"
        WHERE id IN (
          SELECT id FROM "StudentActionConfirmation"
          WHERE "expiresAt" <= ${now}
            OR ("usedAt" IS NOT NULL AND "usedAt" <= ${usedConfirmationCutoff})
          LIMIT ${batchSize}
          FOR UPDATE SKIP LOCKED
        )`,
    ],
    [
      "SignupQuota",
      (tx) => tx.$executeRaw`
        DELETE FROM "SignupQuota"
        WHERE "key" IN (
          SELECT "key" FROM "SignupQuota"
          WHERE "expiresAt" <= ${now}
          LIMIT ${batchSize}
          FOR UPDATE SKIP LOCKED
        )`,
    ],
    [
      "SignupLease",
      (tx) => tx.$executeRaw`
        DELETE FROM "SignupLease"
        WHERE "slot" IN (
          SELECT "slot" FROM "SignupLease"
          WHERE "expiresAt" <= ${now}
          LIMIT ${batchSize}
          FOR UPDATE SKIP LOCKED
        )`,
    ],
    [
      "CaptchaProof",
      (tx) => tx.$executeRaw`
        DELETE FROM "CaptchaProof"
        WHERE "key" IN (
          SELECT "key" FROM "CaptchaProof"
          WHERE "expiresAt" <= ${now}
          LIMIT ${batchSize}
          FOR UPDATE SKIP LOCKED
        )`,
    ],
    [
      "CaptchaGrant",
      (tx) => tx.$executeRaw`
        DELETE FROM "CaptchaGrant"
        WHERE "tokenHash" IN (
          SELECT "tokenHash" FROM "CaptchaGrant"
          WHERE "expiresAt" <= ${now}
          LIMIT ${batchSize}
          FOR UPDATE SKIP LOCKED
        )`,
    ],
    [
      "PublicApplicationRateLimit",
      (tx) => tx.$executeRaw`
        DELETE FROM "PublicApplicationRateLimit"
        WHERE "key" IN (
          SELECT "key" FROM "PublicApplicationRateLimit"
          WHERE "resetsAt" <= ${stagingCutoff}
          LIMIT ${batchSize}
          FOR UPDATE SKIP LOCKED
        )`,
    ],
    [
      "CrewSignupVerification",
      (tx) => tx.$executeRaw`
        DELETE FROM "CrewSignupVerification"
        WHERE id IN (
          SELECT id FROM "CrewSignupVerification"
          WHERE "codeExpiresAt" <= ${stagingCutoff}
          LIMIT ${batchSize}
          FOR UPDATE SKIP LOCKED
        )`,
    ],
    [
      "ViewerSignup",
      (tx) => tx.$executeRaw`
        DELETE FROM "ViewerSignup"
        WHERE id IN (
          SELECT id FROM "ViewerSignup"
          WHERE ("usedAt" IS NOT NULL AND "usedAt" <= ${stagingCutoff})
            OR ("usedAt" IS NULL AND "codeExpiresAt" <= ${stagingCutoff})
          LIMIT ${batchSize}
          FOR UPDATE SKIP LOCKED
        )`,
    ],
    [
      "StudentSignup",
      (tx) => tx.$executeRaw`
        DELETE FROM "StudentSignup"
        WHERE email IN (
          SELECT email FROM "StudentSignup"
          WHERE ("usedAt" IS NOT NULL AND "usedAt" <= ${stagingCutoff})
            OR ("usedAt" IS NULL AND "expiresAt" <= ${stagingCutoff})
          LIMIT ${batchSize}
          FOR UPDATE SKIP LOCKED
        )`,
    ],
    [
      "StudentSignupIntent",
      (tx) => tx.$executeRaw`
        DELETE FROM "StudentSignupIntent"
        WHERE id IN (
          SELECT r.id FROM "StudentSignupIntent" r
          WHERE r."completedAt" IS NULL
            AND r."expiresAt" <= ${stagingCutoff}
            AND NOT EXISTS (
              SELECT 1 FROM "RecoveryTrackedEntity" t
              WHERE t.entity = 'StudentSignupIntent' AND t."recordId" = r.id
            )
          LIMIT ${batchSize}
          FOR UPDATE SKIP LOCKED
        )`,
    ],
    [
      "SessionCalendarToken",
      (tx) => tx.$executeRaw`
        DELETE FROM "SessionCalendarToken"
        WHERE id IN (
          SELECT r.id FROM "SessionCalendarToken" r
          WHERE r."revokedAt" IS NOT NULL
            AND r."revokedAt" <= ${revokedCalendarCutoff}
            AND NOT EXISTS (
              SELECT 1 FROM "RecoveryTrackedEntity" t
              WHERE t.entity = 'SessionCalendarToken' AND t."recordId" = r.id
            )
          LIMIT ${batchSize}
          FOR UPDATE SKIP LOCKED
        )`,
    ],
    [
      "EmailDelivery",
      (tx) => tx.$executeRaw`
        DELETE FROM "EmailDelivery"
        WHERE id IN (
          SELECT d.id FROM "EmailDelivery" d
          WHERE d.status = ANY(${prunableStatuses}::text[])
            -- Any non-SENT row with a recorded transport admission timestamp represents an
            -- uncertain/in-flight delivery (matching delivery-status.ts and delivery-effects.ts)
            -- and must never be silently pruned. Confirmed SENT rows retain attemptStartedAt.
            AND (d.status = 'SENT' OR d."attemptStartedAt" IS NULL)
            AND d.category <> ALL(${protectedCategories}::text[])
            AND d."schoolHoursReportId" IS NULL
            AND d."monthlyHoursReportId" IS NULL
            AND d."schoolHoursReminderSourceId" IS NULL
            AND d."requestKind" IS NULL
            AND d."requestId" IS NULL
            AND (
              (d.status = 'SKIPPED' AND COALESCE(d."completedAt", d."createdAt") <= ${skippedMailCutoff})
              OR (d.category = 'security' AND COALESCE(d."completedAt", d."createdAt") <= ${securityMailCutoff})
              OR (COALESCE(d."completedAt", d."createdAt") <= ${optionalMailCutoff})
            )
            AND NOT EXISTS (
              SELECT 1 FROM "RequestInvalidityAppeal" a WHERE a."noticeId" = d.id
            )
            AND NOT EXISTS (
              SELECT 1 FROM "EmailDelivery" c WHERE c."schoolHoursReminderSourceId" = d.id
            )
            AND NOT EXISTS (
              SELECT 1 FROM "RecoveryDeliveryEffect" e WHERE e."deliveryId" = d.id
            )
            AND NOT EXISTS (
              SELECT 1 FROM "RecoveryTrackedEntity" t
              WHERE t.entity = 'EmailDelivery' AND t."recordId" = d.id
            )
            AND NOT EXISTS (
              SELECT 1 FROM "HistoryRowOwnership" h
              WHERE h.entity = 'EmailDelivery' AND h."recordId" = d.id
            )
          LIMIT ${batchSize}
          FOR UPDATE SKIP LOCKED
        )`,
    ],
  ];

  for (const [table, deleteOneBatch] of tableDeleters) {
    if (shouldStop()) {
      stoppedEarly = true;
      break;
    }
    try {
      for (let batch = 0; batch < maxBatches; batch++) {
        if (shouldStop()) {
          stoppedEarly = true;
          break;
        }
        const result = await deleteBatchWithAdvisoryLock(
          database,
          table,
          deleteOneBatch,
        );
        if (!result.locked) {
          skippedByLock.push(table);
          break;
        }
        deletedByTable[table] += result.deleted;
        totalDeleted += result.deleted;
        if (result.deleted < batchSize) break;
      }
    } catch (error) {
      console.error(
        `[storage-retention] prune failed for ${table}`,
        safeErrorMeta(error),
      );
    }
  }

  return { deletedByTable, totalDeleted, skippedByLock, stoppedEarly };
}
