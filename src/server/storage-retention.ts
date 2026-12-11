import { UNSUBSCRIBE_TTL_SECONDS } from "./email/unsubscribe-token";
import { safeErrorMeta, type DomainDb, type TransactionDb } from "./transactions";

/** Default cadence for periodic bounded retention sweeps (6 hours). */
export const STORAGE_RETENTION_INTERVAL_MS = 6 * 60 * 60_000;

/**
 * Initial grace delay after process boot before the first retention sweep runs
 * (5 minutes). Avoids contending with cold-start readiness probes, blue/green
 * cutovers, and post-recovery Next.js acceptance windows (which observe live
 * workers for up to 90 s and require restored queue inventories to stay intact).
 */
export const STORAGE_RETENTION_STARTUP_DELAY_MS = 5 * 60_000;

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

const PROTECTED_CATEGORY_SET = new Set<string>(PROTECTED_EMAIL_DELIVERY_CATEGORIES);
const PROTECTED_STATUS_SET = new Set<string>(PROTECTED_EMAIL_DELIVERY_STATUSES);

export type RetentionPolicy = {
  readonly [K in keyof typeof STORAGE_RETENTION_POLICY]: number;
};

export type EmailDeliveryRetentionCandidate = {
  status: string;
  category: string;
  createdAt: Date;
  completedAt: Date | null;
  schoolHoursReportId: string | null;
  monthlyHoursReportId: string | null;
  schoolHoursReminderSourceId: string | null;
  requestKind: string | null;
  requestId: string | null;
  hasRequestAppeal: boolean;
  hasChildReminder: boolean;
  hasRecoveryEffect: boolean;
  hasRecoveryTracking: boolean;
  hasHistoryRowOwnership: boolean;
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
 * Pure decision predicate matching the SQL retention guard on `EmailDelivery`.
 * Fail-closed: any protected category, active/uncertain status, report/request link,
 * or foreign/soft reference keeps the row intact indefinitely.
 */
export function isEmailDeliveryEligibleForPruning(
  row: EmailDeliveryRetentionCandidate,
  now: Date,
  policy: RetentionPolicy = STORAGE_RETENTION_POLICY,
): boolean {
  if (!isRetentionPolicySafe(policy)) return false;
  if (PROTECTED_STATUS_SET.has(row.status)) return false;
  if (PROTECTED_CATEGORY_SET.has(row.category)) return false;
  if (
    row.schoolHoursReportId !== null ||
    row.monthlyHoursReportId !== null ||
    row.schoolHoursReminderSourceId !== null ||
    row.requestKind !== null ||
    row.requestId !== null
  ) {
    return false;
  }
  if (
    row.hasRequestAppeal ||
    row.hasChildReminder ||
    row.hasRecoveryEffect ||
    row.hasRecoveryTracking ||
    row.hasHistoryRowOwnership
  ) {
    return false;
  }
  if (!["SKIPPED", "SENT", "CANCELLED", "FAILED"].includes(row.status)) {
    return false;
  }

  const effectiveTimestamp = row.completedAt ?? row.createdAt;
  const ageMs = now.getTime() - effectiveTimestamp.getTime();
  if (!Number.isFinite(ageMs) || ageMs < 0) return false;

  if (row.status === "SKIPPED") {
    return ageMs >= policy.emailDeliverySkippedGraceDays * DAY_MS;
  }
  if (row.category === "security") {
    return ageMs >= policy.emailDeliverySecurityGraceDays * DAY_MS;
  }
  return ageMs >= policy.emailDeliveryOptionalGraceDays * DAY_MS;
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

  const authCutoff = new Date(
    now.getTime() - STORAGE_RETENTION_POLICY.authTokenGraceHours * HOUR_MS,
  );
  const usedConfirmationCutoff = new Date(
    now.getTime() - STORAGE_RETENTION_POLICY.usedConfirmationGraceHours * HOUR_MS,
  );
  const stagingCutoff = new Date(
    now.getTime() - STORAGE_RETENTION_POLICY.signupStagingGraceDays * DAY_MS,
  );
  const revokedCalendarCutoff = new Date(
    now.getTime() - STORAGE_RETENTION_POLICY.revokedCalendarTokenGraceDays * DAY_MS,
  );
  const skippedMailCutoff = new Date(
    now.getTime() - STORAGE_RETENTION_POLICY.emailDeliverySkippedGraceDays * DAY_MS,
  );
  const securityMailCutoff = new Date(
    now.getTime() - STORAGE_RETENTION_POLICY.emailDeliverySecurityGraceDays * DAY_MS,
  );
  const optionalMailCutoff = new Date(
    now.getTime() - STORAGE_RETENTION_POLICY.emailDeliveryOptionalGraceDays * DAY_MS,
  );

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
          WHERE d.status IN ('SKIPPED', 'SENT', 'CANCELLED', 'FAILED')
            AND d.category NOT IN ('request_service', 'school_hours', 'monthly_hours')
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
