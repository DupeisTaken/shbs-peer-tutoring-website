/** Explicit isolated rollback phase. Production endpoints are never accepted. */
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { operatorAssert, OperatorError } from "./operator-cli";
import { readDatabaseRecoveryMarker as databaseMarker } from "./operator-marker";
import {
  databaseIdentity,
  planHash,
  readOperatorPlan,
  writeOperatorJson,
} from "./operator-plan";
import {
  credentials,
  inspectCurrentEvidence,
  requireIdleRecoveryDatabase,
  type OperatorSql,
  type SiteDependencies,
} from "./operator-site";
import {
  assertRotatedSigningSecrets,
  readReconciliationSnapshot,
  reconcileSecuritySnapshot,
  validateSecurityIdentityClosure,
  type RecoverySigningSecrets,
} from "./operator-reconcile";
import {
  nextCloneEvidenceSchema,
  runIsolatedNextClone,
} from "./operator-next";
import {
  acceptanceAccount,
  acceptanceAccountAllowed,
  assertIsolatedRehearsalIdentity,
  assertReadOnlyApplicationRole,
  digest,
  identity,
  quote,
  runAcceptanceApplication,
  saveDatabaseMarker,
  setIsolatedAcceptancePassword,
  snapshot,
  validateReconciliation,
  writeReceiptOnce,
} from "./operator-cutover-acceptance";
import {
  pointerSchema,
  publishPointer,
  readPointer,
  siteCutoverPlanSchema,
  siteCutoverReceiptSchema,
} from "./operator-cutover-cutover";

export const siteRollbackPlanSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("site-isolated-rollback"),
    id: z.uuid(),
    createdAt: z.iso.datetime(),
    cutoverPlan: siteCutoverPlanSchema,
    cutoverReceipt: siteCutoverReceiptSchema,
    rollbackMaintenance: identity,
    rollbackApplication: identity,
    rollbackConnectionLimit: z.number().int().min(-1),
    rollbackFencedConnectionLimit: z.number().int().min(-1),
    targetConnectionLimit: z.number().int().min(-1),
    currentSecurityFingerprint: digest,
    rollbackFingerprint: digest,
    previousSigningKeyFingerprint: digest,
    rotatedSigningKeyFingerprint: digest,
  })
  .strict();

export const siteRollbackReceiptSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("site-isolated-rollback-receipt"),
    planId: z.uuid(),
    planHash: digest,
    state: z.literal("ROLLED_BACK_WITH_NEWEST_SECURITY_READ_ONLY"),
    pointer: pointerSchema,
    pointerHash: digest,
    sourceEvidenceSha256: digest,
    currentSecurityFingerprint: digest,
    targetFingerprint: digest,
    previousSigningKeyFingerprint: digest,
    rotatedSigningKeyFingerprint: digest,
    checks: z.array(z.string()).max(30),
    createdAt: z.iso.datetime(),
    nextAcceptance: nextCloneEvidenceSchema,
  })
  .strict();

const rollbackPendingSchema = z
  .object({
    kind: z.literal("site-rollback-pending"),
    planId: z.uuid(),
    planHash: digest,
    targetFingerprint: digest,
    sourceEvidenceSha256: digest,
  })
  .strict();

async function validateCutover(
  plan: z.infer<typeof siteCutoverPlanSchema>,
  receipt: z.infer<typeof siteCutoverReceiptSchema>,
  sourceUrl: string,
  maintenanceUrl: string,
) {
  const reconcile = plan.acceptancePlan.reconciliationPlan;
  await validateReconciliation(
    reconcile,
    plan.acceptancePlan.reconciliationReceipt,
    sourceUrl,
    maintenanceUrl,
  );
  operatorAssert(
    receipt.planHash === planHash(plan) &&
      receipt.planId === plan.id &&
      receipt.pointerHash === planHash(receipt.pointer),
    "CUTOVER_RECEIPT_MISMATCH",
  );
  await readOperatorPlan(
    join(
      reconcile.stageReceipt.evidenceDirectory,
      "cutovers",
      plan.id,
      "receipt.json",
    ),
    planHash(receipt),
  );
  operatorAssert(
    planHash(await readPointer(plan.pointerPath)) === receipt.pointerHash,
    "STALE_DEPLOYMENT_POINTER",
  );
}

export async function createIsolatedRollbackPlan(
  input: {
    cutoverPlan: unknown;
    cutoverReceipt: unknown;
    currentApplicationUrl: string;
    rollbackMaintenanceUrl: string;
    rollbackApplicationUrl: string;
  } & RecoverySigningSecrets,
  sourceUrl: string,
  maintenanceUrl: string,
  dependencies: SiteDependencies,
) {
  const cutover = siteCutoverPlanSchema.parse(input.cutoverPlan),
    receipt = siteCutoverReceiptSchema.parse(input.cutoverReceipt);
  await validateCutover(cutover, receipt, sourceUrl, maintenanceUrl);
  const source = cutover.acceptancePlan.reconciliationPlan.stagePlan.source;
  const maintenance = databaseIdentity(input.rollbackMaintenanceUrl),
    application = databaseIdentity(input.rollbackApplicationUrl),
    current = databaseIdentity(input.currentApplicationUrl);
  for (const endpoint of [source, maintenance, application, current])
    assertIsolatedRehearsalIdentity(endpoint);
  operatorAssert(
    planHash(current) === planHash(receipt.pointer.target) &&
      maintenance.host === source.host &&
      maintenance.port === source.port &&
      application.host === source.host &&
      application.port === source.port &&
      application.database === source.database &&
      application.user !== source.user &&
      application.user !== maintenance.user,
    "WRONG_ROLLBACK_ENDPOINT",
  );
  // Retiring this exact task-owned role cannot affect an unrelated deployment.
  operatorAssert(
    /^shbs_recovery_owner_[a-f0-9]{12}$/.test(source.user),
    "ROLLBACK_REQUIRES_TASK_OWNED_SOURCE_ROLE",
  );
  const keys = assertRotatedSigningSecrets(input);
  operatorAssert(
    keys.previousSigningKeyFingerprint ===
      receipt.pointer.signingKeyFingerprint,
    "ROLLBACK_CURRENT_SIGNING_KEY_MISMATCH",
  );
  operatorAssert(
    !cutover.acceptanceReceipt.retiredSigningKeyFingerprints.includes(
      keys.rotatedSigningKeyFingerprint,
    ),
    "ROLLBACK_CANNOT_REUSE_RETIRED_SIGNING_KEY",
  );
  const currentDb = await dependencies.connect(input.currentApplicationUrl);
  let original: OperatorSql | undefined;
  try {
    const originalUrl = new URL(input.rollbackMaintenanceUrl);
    originalUrl.pathname = `/${source.database}`;
    const control = await dependencies.connect(input.rollbackMaintenanceUrl);
    let opened = false;
    try {
      operatorAssert(
        (
          await control.query(
            "SELECT rolsuper FROM pg_roles WHERE rolname=current_user",
          )
        ).rows[0]?.rolsuper === true,
        "ISOLATED_ROLLBACK_REQUIRES_OPERATOR_SUPERUSER",
      );
      await control.query(
        `ALTER DATABASE ${quote(source.database)} ALLOW_CONNECTIONS true`,
      );
      opened = true;
      original = await dependencies.connect(originalUrl.toString());
    } finally {
      try {
        if (opened) {
          await control.query(
            `ALTER DATABASE ${quote(source.database)} ALLOW_CONNECTIONS false`,
          );
        }
      } finally {
        await control.close().catch(() => undefined);
      }
    }
    const newest = await snapshot(currentDb),
      old = await snapshot(original);
    validateSecurityIdentityClosure(newest, old);
    await assertReadOnlyApplicationRole(original, application.user);
    const originalLimit = (
      await original.query(
        "SELECT datconnlimit FROM pg_database WHERE datname=current_database()",
      )
    ).rows[0]?.datconnlimit;
    const targetLimit = (
      await currentDb.query(
        "SELECT datconnlimit FROM pg_database WHERE datname=current_database()",
      )
    ).rows[0]?.datconnlimit;
    return siteRollbackPlanSchema.parse({
      version: 1,
      kind: "site-isolated-rollback",
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      cutoverPlan: cutover,
      cutoverReceipt: receipt,
      rollbackMaintenance: maintenance,
      rollbackApplication: application,
      rollbackConnectionLimit: cutover.sourceConnectionLimit,
      rollbackFencedConnectionLimit: Number(originalLimit),
      targetConnectionLimit: Number(targetLimit),
      currentSecurityFingerprint: planHash(newest),
      rollbackFingerprint: planHash(old),
      ...keys,
    });
  } finally {
    await currentDb.close().catch(() => undefined);
    await original?.close().catch(() => undefined);
  }
}

export async function applyIsolatedRollback(
  data: unknown,
  sourceUrl: string,
  maintenanceUrl: string,
  input: RecoverySigningSecrets & {
    rollbackMaintenanceUrl: string;
    rollbackApplicationUrl: string;
    freshPassword: string;
    reason: string;
    nextRuntimeDirectory?: string;
  },
  dependencies: SiteDependencies,
) {
  const plan = siteRollbackPlanSchema.parse(data),
    cutover = plan.cutoverPlan,
    reconcile = cutover.acceptancePlan.reconciliationPlan;
  for (const endpoint of [
    reconcile.stagePlan.source,
    reconcile.stagePlan.maintenance,
    plan.rollbackMaintenance,
    plan.rollbackApplication,
  ])
    assertIsolatedRehearsalIdentity(endpoint);
  operatorAssert(
    /^shbs_recovery_owner_[a-f0-9]{12}$/.test(reconcile.stagePlan.source.user),
    "ROLLBACK_REQUIRES_TASK_OWNED_SOURCE_ROLE",
  );
  operatorAssert(
    plan.rollbackMaintenance.host === reconcile.stagePlan.source.host &&
      plan.rollbackMaintenance.port === reconcile.stagePlan.source.port &&
      plan.rollbackApplication.host === reconcile.stagePlan.source.host &&
      plan.rollbackApplication.port === reconcile.stagePlan.source.port &&
      plan.rollbackApplication.database ===
        reconcile.stagePlan.source.database &&
      plan.rollbackApplication.user !== reconcile.stagePlan.source.user &&
      plan.rollbackApplication.user !== plan.rollbackMaintenance.user,
    "WRONG_ROLLBACK_ENDPOINT",
  );
  assertRotatedSigningSecrets(input, plan);
  operatorAssert(
    !cutover.acceptanceReceipt.retiredSigningKeyFingerprints.includes(
      plan.rotatedSigningKeyFingerprint,
    ),
    "ROLLBACK_CANNOT_REUSE_RETIRED_SIGNING_KEY",
  );
  await validateReconciliation(
    reconcile,
    cutover.acceptancePlan.reconciliationReceipt,
    sourceUrl,
    maintenanceUrl,
  );
  await readOperatorPlan(
    join(
      reconcile.stageReceipt.evidenceDirectory,
      "cutovers",
      cutover.id,
      "receipt.json",
    ),
    planHash(plan.cutoverReceipt),
  );
  operatorAssert(
    planHash(databaseIdentity(input.rollbackMaintenanceUrl)) ===
      planHash(plan.rollbackMaintenance) &&
      planHash(databaseIdentity(input.rollbackApplicationUrl)) ===
        planHash(plan.rollbackApplication),
    "WRONG_ROLLBACK_ENDPOINT",
  );
  operatorAssert(
    input.reason.trim().length > 0 &&
      input.reason.length <= 1000 &&
      input.freshPassword.length >= 12 &&
      input.freshPassword.length <= 1024,
    "INVALID_ROLLBACK_INPUT",
  );
  const stageAdmin = await dependencies.connect(maintenanceUrl);
  let originalAdmin: OperatorSql | undefined;
  const latestUrl = new URL(maintenanceUrl);
  latestUrl.pathname = `/${reconcile.stagePlan.targetName}`;
  const rollbackUrl = new URL(input.rollbackMaintenanceUrl);
  rollbackUrl.pathname = `/${reconcile.stagePlan.source.database}`;
  let latest: OperatorSql | undefined, rollback: OperatorSql | undefined;
  let succeeded = false,
    fenced = false,
    stageLocked = false,
    originalLocked = false;
  const evidence = join(
    reconcile.stageReceipt.evidenceDirectory,
    "rollbacks",
    plan.id,
  );
  try {
    originalAdmin = await dependencies.connect(input.rollbackMaintenanceUrl);
    const marker = await databaseMarker(
      originalAdmin,
      reconcile.stagePlan.source.database,
    );
    const prepared = siteRollbackReceiptSchema.safeParse(marker),
      pending = rollbackPendingSchema.safeParse(marker);
    const resumed =
      (prepared.success && prepared.data.planId === plan.id) ||
      (pending.success && pending.data.planId === plan.id);
    const resumeMarker =
      prepared.success && prepared.data.planId === plan.id
        ? prepared.data
        : pending.success && pending.data.planId === plan.id
          ? pending.data
          : null;
    if (resumeMarker)
      operatorAssert(
        resumeMarker.planHash === planHash(plan),
        "ROLLBACK_RECEIPT_MISMATCH",
      );
    const existing = await readPointer(cutover.pointerPath);
    if (existing?.operationId === plan.id) {
      operatorAssert(
        prepared.success &&
          prepared.data.planHash === planHash(plan) &&
          prepared.data.pointerHash === planHash(existing),
        "ROLLBACK_RECEIPT_MISMATCH",
      );
      await writeReceiptOnce(join(evidence, "receipt.json"), prepared.data);
      succeeded = true;
      return prepared.data;
    }
    operatorAssert(
      planHash(existing) === plan.cutoverReceipt.pointerHash,
      "STALE_DEPLOYMENT_POINTER",
    );
    const stageLock = await stageAdmin.query(
      "SELECT pg_try_advisory_lock(hashtext($1)) AS locked",
      [`shbs-recovery:${reconcile.stagePlan.targetName}`],
    );
    operatorAssert(stageLock.rows[0]?.locked === true, "RECOVERY_TARGET_BUSY");
    stageLocked = true;
    const originalLock = await originalAdmin.query(
      "SELECT pg_try_advisory_lock(hashtext($1)) AS locked",
      [`shbs-recovery:${reconcile.stagePlan.source.database}`],
    );
    operatorAssert(
      originalLock.rows[0]?.locked === true,
      "RECOVERY_TARGET_BUSY",
    );
    originalLocked = true;
    await mkdir(dirname(evidence), { recursive: true, mode: 0o700 });
    if (!resumed) {
      await mkdir(evidence, { recursive: false, mode: 0o700 });
      await writeOperatorJson(join(evidence, "intent.json"), {
        planHash: planHash(plan),
        reason: input.reason,
      });
    }
    for (const [admin, name] of [
      [stageAdmin, reconcile.stagePlan.targetName],
      [originalAdmin, reconcile.stagePlan.source.database],
    ] as const) {
      await requireIdleRecoveryDatabase(
        admin,
        name,
        "ROLLBACK_REQUIRES_QUIESCENT_DATABASES",
      );
    }
    const role = await originalAdmin.query(
      "SELECT r.rolsuper,r.rolcreatedb,r.rolcreaterole,r.rolreplication,r.rolbypassrls,(SELECT count(*)::text FROM pg_database WHERE datdba=r.oid) AS owned_databases FROM pg_roles r WHERE rolname=$1",
      [reconcile.stagePlan.source.user],
    );
    operatorAssert(
      role.rows[0]?.owned_databases === "1" &&
        [
          "rolsuper",
          "rolcreatedb",
          "rolcreaterole",
          "rolreplication",
          "rolbypassrls",
        ].every((key) => role.rows[0]?.[key] === false),
      "ROLLBACK_SOURCE_ROLE_NOT_EXCLUSIVELY_OWNED",
    );
    for (const admin of [stageAdmin, originalAdmin])
      operatorAssert(
        (
          await admin.query(
            "SELECT rolsuper FROM pg_roles WHERE rolname=current_user",
          )
        ).rows[0]?.rolsuper === true,
        "ISOLATED_ROLLBACK_REQUIRES_OPERATOR_SUPERUSER",
      );
    if (!resumed) {
      operatorAssert(
        Number(
          (
            await stageAdmin.query(
              "SELECT datconnlimit FROM pg_database WHERE datname=$1",
              [reconcile.stagePlan.targetName],
            )
          ).rows[0]?.datconnlimit,
        ) === plan.targetConnectionLimit,
        "STALE_ROLLBACK_CONNECTION_LIMIT",
      );
      operatorAssert(
        Number(
          (
            await originalAdmin.query(
              "SELECT datconnlimit FROM pg_database WHERE datname=$1",
              [reconcile.stagePlan.source.database],
            )
          ).rows[0]?.datconnlimit,
        ) === plan.rollbackFencedConnectionLimit,
        "STALE_ROLLBACK_CONNECTION_LIMIT",
      );
    }
    // Acquire operator connections before fencing; no application connection
    // survives the quiescence check. Both sites remain fenced on any failure.
    // A resumed operation may already have fenced either side. Only the
    // superuser/operator session is acquired during this brief opening.
    // Connection limit0 excludes every normal application role while allowing
    // only the dedicated superuser's snapshot-bound pg_dump connection.
    fenced = true;
    await stageAdmin.query(
      `ALTER DATABASE ${quote(reconcile.stagePlan.targetName)} CONNECTION LIMIT 0`,
    );
    await originalAdmin.query(
      `ALTER DATABASE ${quote(reconcile.stagePlan.source.database)} CONNECTION LIMIT 0`,
    );
    await stageAdmin.query(
      `ALTER DATABASE ${quote(reconcile.stagePlan.targetName)} ALLOW_CONNECTIONS true`,
    );
    latest = await dependencies.connect(latestUrl.toString());
    await originalAdmin.query(
      `ALTER DATABASE ${quote(reconcile.stagePlan.source.database)} ALLOW_CONNECTIONS true`,
    );
    rollback = await dependencies.connect(rollbackUrl.toString());
    await latest.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const newest = await readReconciliationSnapshot(latest);
    operatorAssert(
      planHash(newest) === plan.currentSecurityFingerprint,
      "STALE_ROLLBACK_SECURITY_FINGERPRINT",
    );
    const exported = await latest.query(
      "SELECT pg_export_snapshot() AS snapshot",
    );
    const snapshotId = String(exported.rows[0]?.snapshot);
    operatorAssert(
      /^[a-fA-F0-9-]+$/.test(snapshotId),
      "INVALID_EXPORTED_SOURCE_SNAPSHOT",
    );
    const saved = join(evidence, "newest-security-source.dump");
    if (!resumed)
      await dependencies.execute({
        tool: "pg_dump",
        args: ["--format=custom", "--no-password", `--snapshot=${snapshotId}`],
        env: credentials(maintenanceUrl, reconcile.stagePlan.targetName),
        outputPath: saved,
      });
    const newestEvidence = await inspectCurrentEvidence(saved);
    // pg_dump needs a new connection: the snapshot-bound dump must finish before
    // ALLOW_CONNECTIONS=false, which rejects even a superuser's new connection.
    await stageAdmin.query(
      `ALTER DATABASE ${quote(reconcile.stagePlan.targetName)} ALLOW_CONNECTIONS false`,
    );
    await originalAdmin.query(
      `ALTER DATABASE ${quote(reconcile.stagePlan.source.database)} ALLOW_CONNECTIONS false`,
    );
    await latest.query("COMMIT");
    await latest.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    operatorAssert(
      planHash(await readReconciliationSnapshot(latest)) ===
        plan.currentSecurityFingerprint,
      "STALE_ROLLBACK_SECURITY_FINGERPRINT",
    );
    if (resumeMarker)
      operatorAssert(
        newestEvidence.sha256 === resumeMarker.sourceEvidenceSha256 &&
          planHash(await snapshot(rollback)) === resumeMarker.targetFingerprint,
        "STALE_ROLLBACK_TARGET",
      );
    if (!resumed) await rollback.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
    let rollbackCommitted = resumed;
    try {
      if (!resumed) {
        const old = await readReconciliationSnapshot(rollback);
        operatorAssert(
          planHash(old) === plan.rollbackFingerprint,
          "STALE_ROLLBACK_TARGET",
        );
        validateSecurityIdentityClosure(newest, old);
        await reconcileSecuritySnapshot(rollback, newest, old);
        await assertReadOnlyApplicationRole(
          rollback,
          plan.rollbackApplication.user,
        );
        const userId = cutover.acceptancePlan.acceptanceUserId;
        operatorAssert(
          acceptanceAccountAllowed(await acceptanceAccount(rollback, userId)),
          "ROLLBACK_ACCEPTANCE_ACCOUNT_NOT_AUTHORIZED",
        );
        await setIsolatedAcceptancePassword(
          rollback,
          userId,
          input.freshPassword,
        );
        await rollback.query(
          `ALTER ROLE ${quote(reconcile.stagePlan.source.user)} NOLOGIN`,
        );
        await rollback.query(
          `REVOKE CONNECT ON DATABASE ${quote(plan.rollbackApplication.database)} FROM PUBLIC`,
        );
        await rollback.query(
          `GRANT CONNECT ON DATABASE ${quote(plan.rollbackApplication.database)} TO ${quote(plan.rollbackApplication.user)}`,
        );
        await saveDatabaseMarker(rollback, plan.rollbackApplication.database, {
          kind: "site-rollback-pending",
          planId: plan.id,
          planHash: planHash(plan),
          targetFingerprint: planHash(
            await readReconciliationSnapshot(rollback),
          ),
          sourceEvidenceSha256: newestEvidence.sha256,
        });
        await rollback.query("COMMIT");
        rollbackCommitted = true;
      }
      await latest.query("COMMIT").catch(() => undefined);
    } catch (error) {
      if (!rollbackCommitted)
        await rollback.query("ROLLBACK").catch(() => undefined);
      await latest.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
    const final = await snapshot(rollback);
    const userId = cutover.acceptancePlan.acceptanceUserId;
    const account = (
      await rollback.query(
        'SELECT email,username FROM public."User" WHERE id=$1',
        [userId],
      )
    ).rows[0];
    operatorAssert(
      typeof account?.email === "string",
      "NEXT_ACCEPTANCE_ACCOUNT_MISSING",
    );
    // Clone the still-sealed return database only after releasing our own target
    // connection and advisory lock. Both real deployment endpoints stay fenced.
    await rollback.close();
    rollback = undefined;
    await originalAdmin.query("SELECT pg_advisory_unlock(hashtext($1))", [
      `shbs-recovery:${reconcile.stagePlan.source.database}`,
    ]);
    originalLocked = false;
    const nextAcceptance = await runIsolatedNextClone(
      {
        templateDatabase: plan.rollbackApplication.database,
        mode: "after-recovery",
        authSecret: input.rotatedAuthSecret,
        userId,
        identifier:
          typeof account.username === "string"
            ? account.username
            : account.email,
        password: input.freshPassword,
        previousAuthSecret: input.previousAuthSecret,
        runtimeDirectory: input.nextRuntimeDirectory,
      },
      input.rollbackMaintenanceUrl,
      dependencies,
    );
    const returnLock = await originalAdmin.query(
      "SELECT pg_try_advisory_lock(hashtext($1)) AS locked",
      [`shbs-recovery:${reconcile.stagePlan.source.database}`],
    );
    operatorAssert(returnLock.rows[0]?.locked === true, "RECOVERY_TARGET_BUSY");
    originalLocked = true;
    await requireIdleRecoveryDatabase(
      originalAdmin,
      plan.rollbackApplication.database,
      "ROLLBACK_TARGET_WAS_REOPENED",
      { sealed: true },
    );
    await originalAdmin.query(
      `ALTER DATABASE ${quote(plan.rollbackApplication.database)} ALLOW_CONNECTIONS true`,
    );
    try {
      rollback = await dependencies.connect(rollbackUrl.toString());
    } finally {
      await originalAdmin.query(
        `ALTER DATABASE ${quote(plan.rollbackApplication.database)} ALLOW_CONNECTIONS false`,
      );
    }
    operatorAssert(
      planHash(await snapshot(rollback)) === planHash(final),
      "STALE_ROLLBACK_TARGET",
    );
    await originalAdmin.query(
      `ALTER DATABASE ${quote(plan.rollbackApplication.database)} CONNECTION LIMIT ${plan.rollbackConnectionLimit}`,
    );
    await originalAdmin.query(
      `ALTER DATABASE ${quote(plan.rollbackApplication.database)} ALLOW_CONNECTIONS true`,
    );
    const app = await dependencies.connect(input.rollbackApplicationUrl);
    let checks: string[];
    try {
      checks = await runAcceptanceApplication(
        app,
        cutover.acceptancePlan.acceptanceUserId,
        input.freshPassword,
        input,
      );
    } finally {
      await app.close();
    }
    const pointer =
      prepared.success && prepared.data.planId === plan.id
        ? prepared.data.pointer
        : pointerSchema.parse({
            version: 1,
            kind: "isolated-recovery-deployment",
            operationId: plan.id,
            target: plan.rollbackApplication,
            signingKeyFingerprint: plan.rotatedSigningKeyFingerprint,
            runtime: "READ_ONLY_NO_OUTBOUND",
            createdAt: new Date().toISOString(),
          });
    const receipt = siteRollbackReceiptSchema.parse({
      version: 1,
      kind: "site-isolated-rollback-receipt",
      planId: plan.id,
      planHash: planHash(plan),
      state: "ROLLED_BACK_WITH_NEWEST_SECURITY_READ_ONLY",
      pointer,
      pointerHash: planHash(pointer),
      sourceEvidenceSha256: newestEvidence.sha256,
      currentSecurityFingerprint: plan.currentSecurityFingerprint,
      targetFingerprint: planHash(final),
      previousSigningKeyFingerprint: plan.previousSigningKeyFingerprint,
      rotatedSigningKeyFingerprint: plan.rotatedSigningKeyFingerprint,
      checks,
      nextAcceptance,
      createdAt: pointer.createdAt,
    });
    await saveDatabaseMarker(
      rollback,
      plan.rollbackApplication.database,
      receipt,
    );
    await publishPointer(
      cutover.pointerPath,
      plan.cutoverReceipt.pointerHash,
      pointer,
    );
    succeeded = true;
    await writeReceiptOnce(join(evidence, "receipt.json"), receipt);
    return receipt;
  } finally {
    await latest?.close().catch(() => undefined);
    await rollback?.close().catch(() => undefined);
    let fenceFailed = false;
    try {
      if (!succeeded && fenced) {
        await stageAdmin
          .query(
            `ALTER DATABASE ${quote(reconcile.stagePlan.targetName)} ALLOW_CONNECTIONS false`,
          )
          .catch(() => {
            fenceFailed = true;
          });
        await originalAdmin
          ?.query(
            `ALTER DATABASE ${quote(reconcile.stagePlan.source.database)} ALLOW_CONNECTIONS false`,
          )
          .catch(() => {
            fenceFailed = true;
          });
      }
    } finally {
      if (stageLocked)
        await stageAdmin
          .query("SELECT pg_advisory_unlock(hashtext($1))", [
            `shbs-recovery:${reconcile.stagePlan.targetName}`,
          ])
          .catch(() => undefined);
      if (originalLocked)
        await originalAdmin
          ?.query("SELECT pg_advisory_unlock(hashtext($1))", [
            `shbs-recovery:${reconcile.stagePlan.source.database}`,
          ])
          .catch(() => undefined);
      await stageAdmin.close().catch(() => undefined);
      await originalAdmin?.close().catch(() => undefined);
    }
    if (fenceFailed)
      throw new OperatorError(
        "STAGE_FAILED_FENCE_REQUIRES_MANUAL_INTERVENTION",
      );
  }
}
