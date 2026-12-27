/** Explicit isolated cutover phase and deployment pointer publication. */
import { randomUUID } from "node:crypto";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { operatorAssert, OperatorError } from "./operator-cli";
import {
  databaseIdentity,
  planHash,
  readOperatorPlan,
} from "./operator-plan";
import {
  requireIdleRecoveryDatabase,
  withSealedSiteTarget,
  type OperatorSql,
  type SiteDependencies,
} from "./operator-site";
import {
  assertRotatedSigningSecrets,
  readReconciliationSnapshot,
  type RecoverySigningSecrets,
} from "./operator-reconcile";
import {
  assertIsolatedRehearsalIdentity,
  assertReadOnlyApplicationRole,
  digest,
  identity,
  quote,
  siteAcceptancePlanSchema,
  siteAcceptanceReceiptSchema,
  snapshot,
  validateReconciliation,
  writeReceiptOnce,
} from "./operator-cutover-acceptance";

/** Use the same reviewed source endpoint/role, outside the database we fence. */
export async function connectSourceMaintenance(
  sourceUrl: string,
  dependencies: Pick<SiteDependencies, "connect">,
): Promise<OperatorSql> {
  const source = databaseIdentity(sourceUrl);
  const url = new URL(sourceUrl);
  url.pathname = "/postgres";
  const control = await dependencies.connect(url.toString());
  try {
    const identity = (
      await control.query(
        "SELECT current_database() AS database,current_user AS username",
      )
    ).rows[0];
    operatorAssert(
      identity?.database === "postgres" && identity.username === source.user,
      "CUTOVER_SOURCE_MAINTENANCE_ENDPOINT_MISMATCH",
    );
    return control;
  } catch (error) {
    await control.close().catch(() => undefined);
    throw error;
  }
}

export const pointerSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("isolated-recovery-deployment"),
    operationId: z.uuid(),
    target: identity,
    signingKeyFingerprint: digest,
    runtime: z.literal("READ_ONLY_NO_OUTBOUND"),
    createdAt: z.iso.datetime(),
  })
  .strict();

export const siteCutoverPlanSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("site-isolated-cutover"),
    id: z.uuid(),
    createdAt: z.iso.datetime(),
    acceptancePlan: siteAcceptancePlanSchema,
    acceptanceReceipt: siteAcceptanceReceiptSchema,
    pointerPath: z.string(),
    expectedPointerHash: digest,
    previousTarget: identity,
    sourceConnectionLimit: z.number().int().min(-1),
  })
  .strict();

export const siteCutoverReceiptSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("site-isolated-cutover-receipt"),
    planId: z.uuid(),
    planHash: digest,
    state: z.literal("ISOLATED_READ_ONLY_CUTOVER"),
    pointerHash: digest,
    pointer: pointerSchema,
    previousTarget: identity,
    acceptanceReceiptHash: digest,
    createdAt: z.iso.datetime(),
  })
  .strict();

export async function readPointer(path: string) {
  try {
    const file = await open(path, "r");
    try {
      const stat = await file.stat();
      operatorAssert(
        stat.isFile() && stat.size <= 1024 * 1024,
        "INVALID_DEPLOYMENT_POINTER",
      );
      return pointerSchema.parse(JSON.parse(await file.readFile("utf8")));
    } finally {
      await file.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new OperatorError("INVALID_DEPLOYMENT_POINTER");
  }
}

export async function publishPointer(
  path: string,
  expectedHash: string,
  value: z.infer<typeof pointerSchema>,
) {
  const absolute = resolve(path),
    lock = `${absolute}.lock`;
  await mkdir(dirname(absolute), { recursive: true, mode: 0o700 });
  await mkdir(lock, { recursive: false, mode: 0o700 });
  try {
    operatorAssert(
      planHash(await readPointer(absolute)) === expectedHash,
      "STALE_DEPLOYMENT_POINTER",
    );
    const temp = join(lock, "pointer.json");
    const file = await open(temp, "wx", 0o600);
    try {
      await file.writeFile(`${JSON.stringify(value, null, 2)}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temp, absolute);
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

export async function createIsolatedCutoverPlan(
  input: {
    acceptancePlan: unknown;
    acceptanceReceipt: unknown;
    pointerPath: string;
  },
  sourceUrl: string,
  maintenanceUrl: string,
  dependencies: SiteDependencies,
) {
  const acceptance = siteAcceptancePlanSchema.parse(input.acceptancePlan),
    receipt = siteAcceptanceReceiptSchema.parse(input.acceptanceReceipt);
  operatorAssert(
    receipt.nextAcceptance !== null &&
      receipt.nextAcceptance.checks.includes(
        "NEXT_ORDINARY_CREDENTIALS_LOGIN",
      ) &&
      receipt.nextAcceptance.checks.includes(
        "NEXT_NOTIFICATION_WORKER_NO_RESTORED_DELIVERY_REPLAY",
      ),
    "GENUINE_NEXT_ACCEPTANCE_REQUIRED",
  );
  const reconcile = acceptance.reconciliationPlan;
  await validateReconciliation(
    reconcile,
    acceptance.reconciliationReceipt,
    sourceUrl,
    maintenanceUrl,
  );
  operatorAssert(
    receipt.planHash === planHash(acceptance) &&
      receipt.planId === acceptance.id,
    "ACCEPTANCE_RECEIPT_MISMATCH",
  );
  await readOperatorPlan(
    join(
      reconcile.stageReceipt.evidenceDirectory,
      "acceptance",
      acceptance.id,
      "receipt.json",
    ),
    planHash(receipt),
  );
  const pointerPath = resolve(input.pointerPath),
    pointer = await readPointer(pointerPath);
  operatorAssert(
    pointer === null ||
      planHash(pointer.target) === planHash(reconcile.stagePlan.source),
    "DEPLOYMENT_POINTER_SOURCE_MISMATCH",
  );
  operatorAssert(
    pointer === null ||
      pointer.signingKeyFingerprint === reconcile.previousSigningKeyFingerprint,
    "DEPLOYMENT_POINTER_SIGNING_KEY_MISMATCH",
  );
  await withSealedSiteTarget(
    reconcile.stagePlan,
    maintenanceUrl,
    dependencies,
    async (target) => {
      operatorAssert(
        planHash(await snapshot(target)) === receipt.targetFingerprint,
        "STALE_ACCEPTED_TARGET",
      );
    },
  );
  const source = await dependencies.connect(sourceUrl);
  let sourceConnectionLimit: number;
  try {
    const state = (
      await source.query(
        "SELECT datallowconn,datconnlimit,pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname=current_database()",
      )
    ).rows[0];
    operatorAssert(
      state?.datallowconn === true &&
        state.owner === reconcile.stagePlan.source.user,
      "CUTOVER_SOURCE_OPERATOR_MUST_OWN_DATABASE",
    );
    sourceConnectionLimit = Number(state.datconnlimit);
  } finally {
    await source.close();
  }
  return siteCutoverPlanSchema.parse({
    version: 1,
    kind: "site-isolated-cutover",
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    acceptancePlan: acceptance,
    acceptanceReceipt: receipt,
    pointerPath,
    expectedPointerHash: planHash(pointer),
    previousTarget: reconcile.stagePlan.source,
    sourceConnectionLimit,
  });
}

export async function applyIsolatedCutover(
  data: unknown,
  sourceUrl: string,
  maintenanceUrl: string,
  input: RecoverySigningSecrets & { applicationUrl: string; reason: string },
  dependencies: SiteDependencies,
) {
  const plan = siteCutoverPlanSchema.parse(data),
    acceptance = plan.acceptancePlan,
    reconcile = acceptance.reconciliationPlan;
  operatorAssert(
    plan.acceptanceReceipt.nextAcceptance?.checks.includes(
      "NEXT_NOTIFICATION_WORKER_NO_RESTORED_DELIVERY_REPLAY",
    ),
    "GENUINE_NEXT_ACCEPTANCE_REQUIRED",
  );
  operatorAssert(
    planHash(plan.previousTarget) === planHash(reconcile.stagePlan.source),
    "CUTOVER_PREVIOUS_TARGET_MISMATCH",
  );
  operatorAssert(
    plan.acceptanceReceipt.planId === acceptance.id &&
      plan.acceptanceReceipt.planHash === planHash(acceptance),
    "ACCEPTANCE_RECEIPT_MISMATCH",
  );
  assertRotatedSigningSecrets(input, reconcile);
  for (const endpoint of [
    reconcile.stagePlan.source,
    reconcile.stagePlan.maintenance,
    acceptance.application,
  ])
    assertIsolatedRehearsalIdentity(endpoint);
  operatorAssert(
    planHash(databaseIdentity(input.applicationUrl)) ===
      planHash(acceptance.application) &&
      input.reason.trim().length > 0 &&
      input.reason.length <= 1000,
    "INVALID_CUTOVER_INPUT",
  );
  await validateReconciliation(
    reconcile,
    acceptance.reconciliationReceipt,
    sourceUrl,
    maintenanceUrl,
  );
  await readOperatorPlan(
    join(
      reconcile.stageReceipt.evidenceDirectory,
      "acceptance",
      acceptance.id,
      "receipt.json",
    ),
    planHash(plan.acceptanceReceipt),
  );
  const existing = await readPointer(plan.pointerPath);
  const evidence = join(
    reconcile.stageReceipt.evidenceDirectory,
    "cutovers",
    plan.id,
  );
  if (existing?.operationId === plan.id) {
    operatorAssert(
      planHash(existing.target) === planHash(acceptance.application) &&
        existing.signingKeyFingerprint ===
          reconcile.rotatedSigningKeyFingerprint,
      "CUTOVER_RECEIPT_MISMATCH",
    );
    const receipt = siteCutoverReceiptSchema.parse({
      version: 1,
      kind: "site-isolated-cutover-receipt",
      planId: plan.id,
      planHash: planHash(plan),
      state: "ISOLATED_READ_ONLY_CUTOVER",
      pointerHash: planHash(existing),
      pointer: existing,
      previousTarget: plan.previousTarget,
      acceptanceReceiptHash: planHash(plan.acceptanceReceipt),
      createdAt: existing.createdAt,
    });
    await writeReceiptOnce(join(evidence, "receipt.json"), receipt);
    return receipt;
  }
  const source = await dependencies.connect(sourceUrl);
  let maintenance: OperatorSql | undefined;
  let sourceControl: OperatorSql | undefined;
  let published = false,
    sourceFenced = false,
    sourceTransaction = false,
    targetGranted = false,
    targetOpened = false;
  try {
    maintenance = await dependencies.connect(maintenanceUrl);
    sourceControl = await connectSourceMaintenance(sourceUrl, dependencies);
    await mkdir(dirname(evidence), { recursive: true, mode: 0o700 });
    await mkdir(evidence, { recursive: true, mode: 0o700 });
    await writeReceiptOnce(join(evidence, "intent.json"), {
      planHash: planHash(plan),
      reason: input.reason,
    });
    const ownPids = [
      Number(
        (await source.query("SELECT pg_backend_pid() AS pid")).rows[0]?.pid,
      ),
      Number(
        (await sourceControl.query("SELECT pg_backend_pid() AS pid")).rows[0]
          ?.pid,
      ),
    ];
    const sourceState = (
      await sourceControl.query(
        "SELECT datallowconn,datconnlimit,pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname=$1",
        [reconcile.stagePlan.source.database],
      )
    ).rows[0];
    operatorAssert(
      sourceState?.datallowconn === true &&
        sourceState.owner === reconcile.stagePlan.source.user &&
        Number(sourceState.datconnlimit) === plan.sourceConnectionLimit,
      "STALE_CUTOVER_SOURCE_CONFIGURATION",
    );
    sourceFenced = true;
    await sourceControl.query(
      `ALTER DATABASE ${quote(reconcile.stagePlan.source.database)} CONNECTION LIMIT 0`,
    );
    await sourceControl.query(
      `ALTER DATABASE ${quote(reconcile.stagePlan.source.database)} ALLOW_CONNECTIONS false`,
    );
    await requireIdleRecoveryDatabase(
      sourceControl,
      reconcile.stagePlan.source.database,
      "CUTOVER_REQUIRES_QUIESCENT_SOURCE",
      {
        sealed: true,
        exceptPids: ownPids,
      },
    );
    await source.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    sourceTransaction = true;
    await source.query("SET LOCAL lock_timeout='5s'");
    const tables = await source.query(
      "SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename LIMIT 501",
    );
    operatorAssert(
      tables.rows.length > 0 && tables.rows.length <= 500,
      "TOO_MANY_TABLES",
    );
    await source.query(
      `LOCK TABLE ${tables.rows.map((row) => `public.${quote(String(row.tablename))}`).join(",")} IN SHARE MODE`,
    );
    await withSealedSiteTarget(
      reconcile.stagePlan,
      maintenanceUrl,
      dependencies,
      async (target) => {
        operatorAssert(
          planHash(await readReconciliationSnapshot(source)) ===
            plan.acceptanceReceipt.sourceFingerprint,
          "STALE_SOURCE_SECURITY_FINGERPRINT",
        );
        operatorAssert(
          planHash(await snapshot(target)) ===
            plan.acceptanceReceipt.targetFingerprint,
          "STALE_ACCEPTED_TARGET",
        );
        await assertReadOnlyApplicationRole(
          target,
          acceptance.application.user,
        );
      },
    );
    const pointer = pointerSchema.parse({
      version: 1,
      kind: "isolated-recovery-deployment",
      operationId: plan.id,
      target: acceptance.application,
      signingKeyFingerprint: reconcile.rotatedSigningKeyFingerprint,
      runtime: "READ_ONLY_NO_OUTBOUND",
      createdAt: new Date().toISOString(),
    });
    await maintenance.query(
      `GRANT CONNECT ON DATABASE ${quote(acceptance.application.database)} TO ${quote(acceptance.application.user)}`,
    );
    targetGranted = true;
    await maintenance.query(
      `ALTER DATABASE ${quote(acceptance.application.database)} ALLOW_CONNECTIONS true`,
    );
    targetOpened = true;
    const app = await dependencies.connect(input.applicationUrl);
    try {
      const identity = await app.query(
        "SELECT current_database() AS database,current_user AS username",
      );
      operatorAssert(
        identity.rows[0]?.database === acceptance.application.database &&
          identity.rows[0]?.username === acceptance.application.user,
        "CUTOVER_APPLICATION_ENDPOINT_MISMATCH",
      );
    } finally {
      await app.close();
    }
    await publishPointer(plan.pointerPath, plan.expectedPointerHash, pointer);
    published = true;
    await source.query("COMMIT");
    sourceTransaction = false;
    const receipt = {
      version: 1,
      kind: "site-isolated-cutover-receipt",
      planId: plan.id,
      planHash: planHash(plan),
      state: "ISOLATED_READ_ONLY_CUTOVER",
      pointerHash: planHash(pointer),
      pointer,
      previousTarget: plan.previousTarget,
      acceptanceReceiptHash: planHash(plan.acceptanceReceipt),
      createdAt: pointer.createdAt,
    };
    await writeReceiptOnce(join(evidence, "receipt.json"), receipt);
    return receipt;
  } finally {
    let fenceFailed = false;
    try {
      if (sourceTransaction)
        await source.query("ROLLBACK").catch(() => undefined);
      if (!published && maintenance) {
        if (targetOpened) {
          try {
            await maintenance.query(
              `ALTER DATABASE ${quote(acceptance.application.database)} ALLOW_CONNECTIONS false`,
            );
          } catch {
            fenceFailed = true;
          }
        }
        if (targetGranted) {
          try {
            await maintenance.query(
              `REVOKE CONNECT ON DATABASE ${quote(acceptance.application.database)} FROM ${quote(acceptance.application.user)}`,
            );
          } catch {
            fenceFailed = true;
          }
        }
      }
      if (!published && sourceFenced && sourceControl) {
        try {
          await sourceControl.query(
            `ALTER DATABASE ${quote(reconcile.stagePlan.source.database)} CONNECTION LIMIT ${plan.sourceConnectionLimit}`,
          );
        } catch {
          fenceFailed = true;
        }
        try {
          await sourceControl.query(
            `ALTER DATABASE ${quote(reconcile.stagePlan.source.database)} ALLOW_CONNECTIONS true`,
          );
        } catch {
          fenceFailed = true;
        }
      }
    } finally {
      await maintenance?.close().catch(() => undefined);
      await sourceControl?.close().catch(() => undefined);
      await source.close().catch(() => undefined);
    }
    if (fenceFailed) {
      throw new OperatorError(
        "STAGE_FAILED_FENCE_REQUIRES_MANUAL_INTERVENTION",
      );
    }
  }
}
