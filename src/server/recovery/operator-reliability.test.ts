import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TRPCError } from "@trpc/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LockDagViolationError } from "~/server/lock-dag";
import { applyRecords } from "~/server/record-transfer/apply";
import type { TransactionDb } from "~/server/transactions";
import {
  applyIsolatedCutover,
  publishPointer,
} from "./operator-cutover-cutover";
import {
  applyIsolatedRollback,
  createIsolatedRollbackPlan,
} from "./operator-cutover-rollback";
import {
  databaseIdentity,
  planHash,
  writeOperatorJson,
} from "./operator-plan";
import {
  applySiteReconciliation,
  readReconciliationSnapshot,
  signingKeyFingerprint,
} from "./operator-reconcile";
import { reviewedRecoverySchemaMetadata } from "./operator-schema";
import type { OperatorSql, SiteDependencies } from "./operator-site";

const EMPTY_CAPABILITY_FINGERPRINT =
  "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945";

const SOURCE_USER = "shbs_recovery_owner_0123456789ab";
const SOURCE_DB = "shbs_recovery_source_test";
const STAGE_DB = "shbs_recovery_stage_test";
const MAINT_DB = "shbs_recovery_maint_test";
const MAINT_USER = "shbs_recovery_maint_user";
const APP_USER = "shbs_recovery_app_user";
const ROLLBACK_MAINT_USER = "shbs_recovery_rb_admin";
const ROLLBACK_APP_USER = "shbs_recovery_rb_app";

const SOURCE_URL = `postgresql://${SOURCE_USER}:secret@127.0.0.1:55431/${SOURCE_DB}`;
const SOURCE_CTRL_URL = `postgresql://${SOURCE_USER}:secret@127.0.0.1:55431/postgres`;
const MAINT_URL = `postgresql://${MAINT_USER}:secret@127.0.0.1:55432/${MAINT_DB}`;
const TARGET_URL = `postgresql://${MAINT_USER}:secret@127.0.0.1:55432/${STAGE_DB}`;
const APP_URL = `postgresql://${APP_USER}:secret@127.0.0.1:55432/${STAGE_DB}`;
const ROLLBACK_MAINT_URL = `postgresql://${ROLLBACK_MAINT_USER}:secret@127.0.0.1:55431/${MAINT_DB}`;
const ROLLBACK_APP_URL = `postgresql://${ROLLBACK_APP_USER}:secret@127.0.0.1:55431/${SOURCE_DB}`;

const SECRET_1 = "synthetic-recovery-secret-0000000000000001";
const SECRET_2 = "synthetic-recovery-secret-0000000000000002";
const SECRET_3 = "synthetic-recovery-secret-0000000000000003";

function createSnapshotStubSql(
  overrides: {
    database?: string;
    username?: string;
    onQuery?: (
      sql: string,
      values?: unknown[],
    ) => Promise<{ rows: Record<string, unknown>[] } | undefined>;
    onClose?: () => Promise<void>;
  } = {},
): OperatorSql & { queries: string[]; closeCalls: number } {
  const queries: string[] = [];
  let closeCalls = 0;
  return {
    queries,
    get closeCalls() {
      return closeCalls;
    },
    async query(sql, values) {
      queries.push(sql);
      if (overrides.onQuery) {
        const custom = await overrides.onQuery(sql, values);
        if (custom !== undefined) return custom;
      }
      if (sql.includes("current_database() AS database")) {
        return {
          rows: [
            {
              database: overrides.database ?? STAGE_DB,
              username: overrides.username ?? MAINT_USER,
            },
          ],
        };
      }
      if (sql.includes("information_schema.columns")) {
        return { rows: [...reviewedRecoverySchemaMetadata.columns] };
      }
      if (sql.includes("pg_enum")) {
        return { rows: [...reviewedRecoverySchemaMetadata.enums] };
      }
      if (sql.includes("pg_trigger")) {
        return {
          rows: [
            {
              tgenabled: "O",
              tgtype: 19,
              proname: "advance_account_session_version",
            },
          ],
        };
      }
      if (sql.includes("WITH bounded AS MATERIALIZED")) {
        return {
          rows: [
            { count: "0", fingerprint: EMPTY_CAPABILITY_FINGERPRINT },
          ],
        };
      }
      if (sql.includes("to_regclass")) {
        return { rows: [{ dirty: false, maintenance: false }] };
      }
      if (sql.includes('WHERE "passwordHash" IS NOT NULL')) {
        return { rows: [{ count: "0" }] };
      }
      if (sql.includes("pg_roles r WHERE rolname=$1")) {
        return {
          rows: [
            {
              rolcanlogin: true,
              rolsuper: false,
              rolcreatedb: false,
              rolcreaterole: false,
              rolreplication: false,
              rolbypassrls: false,
              membership: false,
            },
          ],
        };
      }
      if (sql.includes("has_table_privilege")) {
        return { rows: [{ can_read: true, can_write: false }] };
      }
      if (sql.includes("has_schema_privilege")) {
        return { rows: [{ can_create: false }] };
      }
      if (sql.includes("pg_tables WHERE schemaname='public'")) {
        return { rows: [{ tablename: "User" }] };
      }
      if (sql.includes("pg_backend_pid")) {
        return { rows: [{ pid: 4242 }] };
      }
      if (sql.includes("pg_export_snapshot")) {
        return { rows: [{ snapshot: "00000001-00000001-1" }] };
      }
      if (sql.includes("shobj_description")) {
        return { rows: [{ marker: null }] };
      }
      return { rows: [] };
    },
    async close() {
      closeCalls += 1;
      if (overrides.onClose) await overrides.onClose();
    },
  };
}

function createSealedMaintenanceStub(
  overrides: {
    failTargetCleanup?: boolean;
    rolsuper?: boolean;
    targetConnLimit?: number;
    onQuery?: (
      sql: string,
      values?: unknown[],
    ) => Promise<{ rows: Record<string, unknown>[] } | undefined>;
  } = {},
): OperatorSql & { queries: string[]; closeCalls: number } {
  const queries: string[] = [];
  let closeCalls = 0;
  return {
    queries,
    get closeCalls() {
      return closeCalls;
    },
    async query(sql, values) {
      queries.push(sql);
      if (overrides.onQuery) {
        const custom = await overrides.onQuery(sql, values);
        if (custom !== undefined) return custom;
      }
      if (
        overrides.failTargetCleanup &&
        (sql.includes("ALLOW_CONNECTIONS false") ||
          sql.includes("REVOKE CONNECT"))
      ) {
        throw new Error("Simulated maintenance target cleanup failure");
      }
      if (sql.includes("pg_try_advisory_lock")) {
        return { rows: [{ locked: true }] };
      }
      if (sql.includes("pg_advisory_unlock")) {
        return { rows: [{ unlocked: true }] };
      }
      if (sql.includes("SELECT rolcanlogin, rolsuper")) {
        return {
          rows: [
            {
              rolcanlogin: false,
              rolsuper: false,
              rolcreaterole: false,
              rolcreatedb: false,
              rolreplication: false,
              rolbypassrls: false,
            },
          ],
        };
      }
      if (sql.includes("pg_stat_activity")) {
        return {
          rows: [
            {
              datallowconn: false,
              owner: MAINT_USER,
              public_connect: false,
              sessions: 0,
              autovacuum_sessions: 0,
            },
          ],
        };
      }
      if (sql.includes("SELECT rolsuper FROM pg_roles")) {
        return { rows: [{ rolsuper: overrides.rolsuper ?? true }] };
      }
      if (sql.includes("SELECT datconnlimit FROM pg_database")) {
        return {
          rows: [{ datconnlimit: overrides.targetConnLimit ?? -1 }],
        };
      }
      return { rows: [] };
    },
    async close() {
      closeCalls += 1;
    },
  };
}

async function buildEvidenceChain(dir: string) {
  const snapshotDb = createSnapshotStubSql();
  const snap = await readReconciliationSnapshot(snapshotDb);
  const snapHash = planHash(snap);

  const stagePlanId = randomUUID();
  const stageEvidenceDir = join(dir, "evidence");
  const stageRunDir = join(stageEvidenceDir, stagePlanId);
  const now = "2026-01-15T00:00:00.000Z";
  const dummyDigest = "a".repeat(64);
  const checkpoint = {
    database: SOURCE_DB,
    serverVersion: "16.4",
    tables: [{ table: "User", count: "0" }],
  };
  const stagePlan = {
    version: 1 as const,
    kind: "site-stage" as const,
    id: stagePlanId,
    createdAt: now,
    backup: {
      path: join(dir, "backup.sql.gz"),
      sha256: dummyDigest,
      bytes: 128,
      sqlBytes: 256,
    },
    source: databaseIdentity(SOURCE_URL),
    maintenance: databaseIdentity(MAINT_URL),
    targetName: STAGE_DB,
    evidenceDir: stageEvidenceDir,
    checkpoint,
    cutover: "BLOCKED_SECURITY_RECONCILIATION_AND_MANUAL_REVIEW" as const,
  };
  const stageReceipt = {
    version: 1 as const,
    kind: "site-stage-receipt" as const,
    planId: stagePlan.id,
    planHash: planHash(stagePlan),
    targetName: STAGE_DB,
    state: "SEALED_STAGING_ONLY" as const,
    cutover: "BLOCKED_SECURITY_RECONCILIATION_AND_MANUAL_REVIEW" as const,
    createdAt: now,
    before: checkpoint,
    restored: checkpoint,
    comparison: [{ table: "User", before: "0", restored: "0", changed: false }],
    currentEvidence: {
      path: join(stageRunDir, "current.dump"),
      bytes: 64,
      sha256: dummyDigest,
    },
    evidenceDirectory: stageRunDir,
  };
  await mkdir(stageRunDir, { recursive: true });
  await writeOperatorJson(join(stageRunDir, "receipt.json"), stageReceipt);

  const reconcilePlanId = randomUUID();
  const reconciliationPlan = {
    version: 1 as const,
    kind: "site-reconcile" as const,
    id: reconcilePlanId,
    createdAt: now,
    stagePlan,
    stageReceipt,
    sourceFingerprint: snapHash,
    restoredFingerprint: snapHash,
    previousSigningKeyFingerprint: signingKeyFingerprint(SECRET_1),
    rotatedSigningKeyFingerprint: signingKeyFingerprint(SECRET_2),
    credentialGenerations: [],
    policyRevision: 1 as const,
  };
  const reconciliationReceipt = {
    version: 1 as const,
    kind: "site-reconciliation-receipt" as const,
    planId: reconciliationPlan.id,
    planHash: planHash(reconciliationPlan),
    stagePlanId: stagePlan.id,
    targetName: STAGE_DB,
    state: "SECURITY_RECONCILED_SEALED" as const,
    sourceFingerprint: snapHash,
    targetFingerprint: snapHash,
    previousSigningKeyFingerprint: signingKeyFingerprint(SECRET_1),
    rotatedSigningKeyFingerprint: signingKeyFingerprint(SECRET_2),
    sourceEvidenceSha256: dummyDigest,
    createdAt: now,
    policyRevision: 1 as const,
    accountsReconciled: 0,
    accountsQuarantined: 0,
  };
  const reconDir = join(stageRunDir, "reconciliations", reconciliationPlan.id);
  await mkdir(reconDir, { recursive: true });
  await writeOperatorJson(join(reconDir, "receipt.json"), reconciliationReceipt);

  const acceptancePlanId = randomUUID();
  const acceptancePlan = {
    version: 1 as const,
    kind: "site-acceptance" as const,
    id: acceptancePlanId,
    createdAt: now,
    reconciliationPlan,
    reconciliationReceipt,
    application: databaseIdentity(APP_URL),
    acceptanceUserId: "user-accept-1",
    checkpointSessionVersion: 0,
    currentSessionVersion: 1,
  };
  const acceptanceReceipt = {
    version: 1 as const,
    kind: "site-acceptance-receipt" as const,
    planId: acceptancePlan.id,
    planHash: planHash(acceptancePlan),
    reconciliationReceiptHash: planHash(reconciliationReceipt),
    state: "ACCEPTED_ISOLATED_READ_ONLY_SEALED" as const,
    targetFingerprint: snapHash,
    sourceFingerprint: snapHash,
    signingKeyFingerprint: signingKeyFingerprint(SECRET_2),
    retiredSigningKeyFingerprints: [signingKeyFingerprint(SECRET_1)],
    application: databaseIdentity(APP_URL),
    createdAt: now,
    checks: ["READ_ONLY_OK"],
    nextAcceptance: {
      scope: "DISPOSABLE_WRITABLE_NEXT_CLONE" as const,
      checkoutSha: "b".repeat(40),
      runtimeBuildId: "build-test",
      serverSha256: dummyDigest,
      checks: [
        "NEXT_ORDINARY_CREDENTIALS_LOGIN",
        "NEXT_NOTIFICATION_WORKER_NO_RESTORED_DELIVERY_REPLAY",
      ],
      workerObservationMs: 10,
      syntheticTransportConnections: 0,
      restoredQueueBeforeFingerprint: dummyDigest,
      restoredQueueAfterFingerprint: dummyDigest,
    },
  };
  const acceptDir = join(stageRunDir, "acceptance", acceptancePlan.id);
  await mkdir(acceptDir, { recursive: true });
  await writeOperatorJson(join(acceptDir, "receipt.json"), acceptanceReceipt);

  const pointerPath = join(dir, "deployment-pointer.json");
  const cutoverPlanId = randomUUID();
  const cutoverPlan = {
    version: 1 as const,
    kind: "site-isolated-cutover" as const,
    id: cutoverPlanId,
    createdAt: now,
    acceptancePlan,
    acceptanceReceipt,
    pointerPath,
    expectedPointerHash: planHash(null),
    previousTarget: databaseIdentity(SOURCE_URL),
    sourceConnectionLimit: 25,
  };

  return {
    snapHash,
    stagePlan,
    stageReceipt,
    stageRunDir,
    reconciliationPlan,
    reconciliationReceipt,
    acceptancePlan,
    acceptanceReceipt,
    pointerPath,
    cutoverPlan,
  };
}

let tempDir = "";

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "shbs-op-rel-"));
});

afterEach(async () => {
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
  }
});

describe("R3-03: applyIsolatedCutover cleanup isolation & CONNECT revocation", () => {
  it("revokes CONNECT and unfences sourceControl cleanly when pointer publication fails", async () => {
    const fx = await buildEvidenceChain(tempDir);
    const sourceConn = createSnapshotStubSql({
      database: SOURCE_DB,
      username: SOURCE_USER,
    });
    const sourceCtrlConn = createSnapshotStubSql({
      database: "postgres",
      username: SOURCE_USER,
      onQuery: async (sql) => {
        if (sql.includes("SELECT datallowconn,datconnlimit")) {
          return {
            rows: [
              {
                datallowconn: true,
                datconnlimit: 25,
                owner: SOURCE_USER,
              },
            ],
          };
        }
        if (sql.includes("pg_stat_activity")) {
          return {
            rows: [
              {
                datallowconn: false,
                owner: SOURCE_USER,
                public_connect: false,
                sessions: 0,
                autovacuum_sessions: 0,
              },
            ],
          };
        }
        return undefined;
      },
    });
    const outerMaintenance = createSealedMaintenanceStub();
    const innerMaintenance = createSealedMaintenanceStub();
    const targetConn = createSnapshotStubSql({
      database: STAGE_DB,
      username: MAINT_USER,
    });
    let maintenanceConnectCount = 0;

    // Make publishPointer fail with STALE_DEPLOYMENT_POINTER by writing a pointer
    // right as the app probe finishes, AFTER GRANT CONNECT and ALLOW_CONNECTIONS true.
    const appConn = createSnapshotStubSql({
      database: STAGE_DB,
      username: APP_USER,
      onClose: async () => {
        await publishPointer(fx.pointerPath, planHash(null), {
          version: 1,
          kind: "isolated-recovery-deployment",
          operationId: randomUUID(),
          target: databaseIdentity(APP_URL),
          signingKeyFingerprint: signingKeyFingerprint(SECRET_2),
          runtime: "READ_ONLY_NO_OUTBOUND",
          createdAt: "2026-01-15T00:01:00.000Z",
        });
      },
    });

    const dependencies: SiteDependencies = {
      async connect(url) {
        if (url === SOURCE_URL) return sourceConn;
        if (url === SOURCE_CTRL_URL) return sourceCtrlConn;
        if (url === MAINT_URL) {
          maintenanceConnectCount += 1;
          return maintenanceConnectCount === 1
            ? outerMaintenance
            : innerMaintenance;
        }
        if (url === TARGET_URL) return targetConn;
        if (url === APP_URL) return appConn;
        throw new Error(`Unexpected connect URL: ${url}`);
      },
      async execute() {
        throw new Error("Unexpected tool execute");
      },
    };

    await expect(
      applyIsolatedCutover(
        fx.cutoverPlan,
        SOURCE_URL,
        MAINT_URL,
        {
          previousAuthSecret: SECRET_1,
          rotatedAuthSecret: SECRET_2,
          applicationUrl: APP_URL,
          reason: "Rehearsal cutover failure cleanup",
        },
        dependencies,
      ),
    ).rejects.toThrow("STALE_DEPLOYMENT_POINTER");

    expect(outerMaintenance.queries).toContain(
      `ALTER DATABASE "${STAGE_DB}" ALLOW_CONNECTIONS false`,
    );
    expect(outerMaintenance.queries).toContain(
      `REVOKE CONNECT ON DATABASE "${STAGE_DB}" FROM "${APP_USER}"`,
    );
    expect(sourceCtrlConn.queries).toContain(
      `ALTER DATABASE "${SOURCE_DB}" CONNECTION LIMIT 25`,
    );
    expect(sourceCtrlConn.queries).toContain(
      `ALTER DATABASE "${SOURCE_DB}" ALLOW_CONNECTIONS true`,
    );
    expect(sourceConn.closeCalls).toBe(1);
    expect(sourceCtrlConn.closeCalls).toBe(1);
    expect(outerMaintenance.closeCalls).toBe(1);
  });

  it("still unfences sourceControl even when maintenance target re-seal fails", async () => {
    const fx = await buildEvidenceChain(tempDir);
    const sourceConn = createSnapshotStubSql({
      database: SOURCE_DB,
      username: SOURCE_USER,
    });
    const sourceCtrlConn = createSnapshotStubSql({
      database: "postgres",
      username: SOURCE_USER,
      onQuery: async (sql) => {
        if (sql.includes("SELECT datallowconn,datconnlimit")) {
          return {
            rows: [
              { datallowconn: true, datconnlimit: 25, owner: SOURCE_USER },
            ],
          };
        }
        if (sql.includes("pg_stat_activity")) {
          return {
            rows: [
              {
                datallowconn: false,
                owner: SOURCE_USER,
                public_connect: false,
                sessions: 0,
                autovacuum_sessions: 0,
              },
            ],
          };
        }
        return undefined;
      },
    });
    const outerMaintenance = createSealedMaintenanceStub({
      failTargetCleanup: true,
    });
    const innerMaintenance = createSealedMaintenanceStub();
    const targetConn = createSnapshotStubSql({
      database: STAGE_DB,
      username: MAINT_USER,
    });
    let maintenanceConnectCount = 0;

    const dependencies: SiteDependencies = {
      async connect(url) {
        if (url === SOURCE_URL) return sourceConn;
        if (url === SOURCE_CTRL_URL) return sourceCtrlConn;
        if (url === MAINT_URL) {
          maintenanceConnectCount += 1;
          return maintenanceConnectCount === 1
            ? outerMaintenance
            : innerMaintenance;
        }
        if (url === TARGET_URL) return targetConn;
        if (url === APP_URL) {
          throw new Error("Simulated app probe failure");
        }
        throw new Error(`Unexpected connect URL: ${url}`);
      },
      async execute() {
        throw new Error("Unexpected tool execute");
      },
    };

    await expect(
      applyIsolatedCutover(
        fx.cutoverPlan,
        SOURCE_URL,
        MAINT_URL,
        {
          previousAuthSecret: SECRET_1,
          rotatedAuthSecret: SECRET_2,
          applicationUrl: APP_URL,
          reason: "Rehearsal cutover maintenance error",
        },
        dependencies,
      ),
    ).rejects.toThrow("STAGE_FAILED_FENCE_REQUIRES_MANUAL_INTERVENTION");

    // Source MUST still be unfenced despite maintenance target cleanup throwing.
    expect(sourceCtrlConn.queries).toContain(
      `ALTER DATABASE "${SOURCE_DB}" CONNECTION LIMIT 25`,
    );
    expect(sourceCtrlConn.queries).toContain(
      `ALTER DATABASE "${SOURCE_DB}" ALLOW_CONNECTIONS true`,
    );
    expect(sourceConn.closeCalls).toBe(1);
    expect(sourceCtrlConn.closeCalls).toBe(1);
    expect(outerMaintenance.closeCalls).toBe(1);
  });
});

describe("R3-04: applyIsolatedRollback preflight fencing & createIsolatedRollbackPlan control cleanup", () => {
  async function buildRollbackFixture(dir: string) {
    const fx = await buildEvidenceChain(dir);
    const pointer = {
      version: 1 as const,
      kind: "isolated-recovery-deployment" as const,
      operationId: fx.cutoverPlan.id,
      target: databaseIdentity(APP_URL),
      signingKeyFingerprint: signingKeyFingerprint(SECRET_2),
      runtime: "READ_ONLY_NO_OUTBOUND" as const,
      createdAt: "2026-01-15T00:05:00.000Z",
    };
    await publishPointer(fx.pointerPath, planHash(null), pointer);
    const cutoverReceipt = {
      version: 1 as const,
      kind: "site-isolated-cutover-receipt" as const,
      planId: fx.cutoverPlan.id,
      planHash: planHash(fx.cutoverPlan),
      state: "ISOLATED_READ_ONLY_CUTOVER" as const,
      pointerHash: planHash(pointer),
      pointer,
      previousTarget: fx.cutoverPlan.previousTarget,
      acceptanceReceiptHash: planHash(fx.acceptanceReceipt),
      createdAt: pointer.createdAt,
    };
    const cutoverDir = join(fx.stageRunDir, "cutovers", fx.cutoverPlan.id);
    await mkdir(cutoverDir, { recursive: true });
    await writeOperatorJson(join(cutoverDir, "receipt.json"), cutoverReceipt);

    const rollbackPlan = {
      version: 1 as const,
      kind: "site-isolated-rollback" as const,
      id: randomUUID(),
      createdAt: "2026-01-15T00:10:00.000Z",
      cutoverPlan: fx.cutoverPlan,
      cutoverReceipt,
      rollbackMaintenance: databaseIdentity(ROLLBACK_MAINT_URL),
      rollbackApplication: databaseIdentity(ROLLBACK_APP_URL),
      rollbackConnectionLimit: 25,
      rollbackFencedConnectionLimit: 0,
      targetConnectionLimit: -1,
      currentSecurityFingerprint: fx.snapHash,
      rollbackFingerprint: fx.snapHash,
      previousSigningKeyFingerprint: signingKeyFingerprint(SECRET_2),
      rotatedSigningKeyFingerprint: signingKeyFingerprint(SECRET_3),
    };

    return { ...fx, cutoverReceipt, rollbackPlan };
  }

  it("createIsolatedRollbackPlan closes control and preserves ISOLATED_ROLLBACK_REQUIRES_OPERATOR_SUPERUSER without calling ALLOW_CONNECTIONS false", async () => {
    const fx = await buildRollbackFixture(tempDir);
    const currentDb = createSnapshotStubSql({
      database: STAGE_DB,
      username: APP_USER,
    });
    const controlDb = createSealedMaintenanceStub({
      rolsuper: false,
      onQuery: async (sql) => {
        if (sql.includes("ALLOW_CONNECTIONS false")) {
          throw new Error("42501 permission denied");
        }
        return undefined;
      },
    });
    const dependencies: SiteDependencies = {
      async connect(url) {
        if (url === APP_URL) return currentDb;
        if (url === ROLLBACK_MAINT_URL) return controlDb;
        throw new Error(`Unexpected connect URL: ${url}`);
      },
      async execute() {
        throw new Error("Unexpected tool execute");
      },
    };

    await expect(
      createIsolatedRollbackPlan(
        {
          cutoverPlan: fx.cutoverPlan,
          cutoverReceipt: fx.cutoverReceipt,
          currentApplicationUrl: APP_URL,
          rollbackMaintenanceUrl: ROLLBACK_MAINT_URL,
          rollbackApplicationUrl: ROLLBACK_APP_URL,
          previousAuthSecret: SECRET_2,
          rotatedAuthSecret: SECRET_3,
        },
        SOURCE_URL,
        MAINT_URL,
        dependencies,
      ),
    ).rejects.toThrow("ISOLATED_ROLLBACK_REQUIRES_OPERATOR_SUPERUSER");

    expect(
      controlDb.queries.some((sql) => sql.includes("ALLOW_CONNECTIONS false")),
    ).toBe(false);
    expect(controlDb.closeCalls).toBe(1);
    expect(currentDb.closeCalls).toBe(1);
  });

  it.each([
    {
      name: "non-superuser operator",
      rolsuper: false,
      targetConnLimit: -1,
      expectedError: "ISOLATED_ROLLBACK_REQUIRES_OPERATOR_SUPERUSER",
    },
    {
      name: "stale rollback connection limit",
      rolsuper: true,
      targetConnLimit: 77,
      expectedError: "STALE_ROLLBACK_CONNECTION_LIMIT",
    },
  ])(
    "applyIsolatedRollback does not run ALLOW_CONNECTIONS false on rejected preflight ($name)",
    async ({ rolsuper, targetConnLimit, expectedError }) => {
      const fx = await buildRollbackFixture(tempDir);
      const stageAdmin = createSealedMaintenanceStub({
        rolsuper,
        targetConnLimit,
      });
      const originalAdmin = createSealedMaintenanceStub({
        rolsuper,
        targetConnLimit: 0,
        onQuery: async (sql) => {
          if (sql.includes("shobj_description")) {
            return { rows: [{ marker: null }] };
          }
          if (sql.includes("owned_databases")) {
            return {
              rows: [
                {
                  owned_databases: "1",
                  rolsuper: false,
                  rolcreatedb: false,
                  rolcreaterole: false,
                  rolreplication: false,
                  rolbypassrls: false,
                },
              ],
            };
          }
          return undefined;
        },
      });
      const dependencies: SiteDependencies = {
        async connect(url) {
          if (url === MAINT_URL) return stageAdmin;
          if (url === ROLLBACK_MAINT_URL) return originalAdmin;
          throw new Error(`Unexpected connect URL: ${url}`);
        },
        async execute() {
          throw new Error("Unexpected tool execute");
        },
      };

      await expect(
        applyIsolatedRollback(
          fx.rollbackPlan,
          SOURCE_URL,
          MAINT_URL,
          {
            previousAuthSecret: SECRET_2,
            rotatedAuthSecret: SECRET_3,
            rollbackMaintenanceUrl: ROLLBACK_MAINT_URL,
            rollbackApplicationUrl: ROLLBACK_APP_URL,
            freshPassword: "FreshRollbackPassword123!",
            reason: "Preflight rejection should not fence target",
          },
          dependencies,
        ),
      ).rejects.toThrow(expectedError);

      expect(
        stageAdmin.queries.some((sql) =>
          sql.includes("ALLOW_CONNECTIONS false"),
        ),
      ).toBe(false);
      expect(
        originalAdmin.queries.some((sql) =>
          sql.includes("ALLOW_CONNECTIONS false"),
        ),
      ).toBe(false);
      expect(stageAdmin.closeCalls).toBe(1);
      expect(originalAdmin.closeCalls).toBe(1);
    },
  );
});

describe("R3-05: record-transfer/apply.ts rethrows concurrency/timeout/Lock-DAG errors", () => {
  function makeApplyTx(executeRawError: unknown): TransactionDb {
    let queryCall = 0;
    return {
      $queryRaw: vi.fn(async () => {
        queryCall += 1;
        if (queryCall === 1) {
          return [
            {
              table: "Term",
              name: "id",
              type: "text",
              nullable: false,
              defaulted: false,
              primary: true,
              enumValues: null,
            },
            {
              table: "Term",
              name: "name",
              type: "text",
              nullable: false,
              defaulted: false,
              primary: false,
              enumValues: null,
            },
            {
              table: "Term",
              name: "schoolYear",
              type: "text",
              nullable: false,
              defaulted: false,
              primary: false,
              enumValues: null,
            },
            {
              table: "Term",
              name: "quarter",
              type: "Quarter",
              nullable: false,
              defaulted: false,
              primary: false,
              enumValues: ["Q1", "Q2", "Q3", "Q4"],
            },
          ];
        }
        return [];
      }),
      $executeRaw: vi.fn(async () => {
        throw executeRawError;
      }),
    } as unknown as TransactionDb;
  }

  const termCsv = [
    {
      name: "Term.csv",
      text: "id,name,schoolYear,quarter\nterm-1,26-27 Q1,26-27,Q1\n",
    },
  ];

  it.each([
    ["PG 40001 serialization", Object.assign(new Error("serialization"), { code: "40001" })],
    ["Prisma P2034 serialization", Object.assign(new Error("tx conflict"), { code: "P2034" })],
    ["PG 40P01 deadlock", Object.assign(new Error("deadlock"), { code: "40P01" })],
    ["PG 57014 statement timeout", Object.assign(new Error("query canceled"), { code: "57014" })],
    [
      "LockDagViolationError",
      new LockDagViolationError({
        code: "ORDER_INVERSION",
        requestedKey: "program:period",
        requestedMode: "EXCLUSIVE",
        message: "Order inversion",
      }),
    ],
  ])("rethrows %s directly instead of wrapping as BAD_REQUEST", async (_label, err) => {
    const tx = makeApplyTx(err);
    await expect(
      applyRecords(tx, termCsv, { prelockedUsers: true }),
    ).rejects.toBe(err);
  });

  it("still wraps ordinary constraint errors as TRPCError BAD_REQUEST", async () => {
    const tx = makeApplyTx(
      Object.assign(new Error("duplicate key value violates unique constraint 23505"), {
        code: "23505",
      }),
    );
    await expect(
      applyRecords(tx, termCsv, { prelockedUsers: true }),
    ).rejects.toBeInstanceOf(TRPCError);
    await expect(
      applyRecords(makeApplyTx(new Error("23505 unique constraint")), termCsv, {
        prelockedUsers: true,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("R3-06: writeOperatorJson atomic exclusive creation", () => {
  it("preserves EEXIST atomically and leaves no partial target or temp files on serialization failure", async () => {
    const targetPath = join(tempDir, "plan.json");
    await writeOperatorJson(targetPath, { ok: true, count: 1 });
    expect(JSON.parse(await readFile(targetPath, "utf8"))).toEqual({
      ok: true,
      count: 1,
    });

    await expect(
      writeOperatorJson(targetPath, { ok: false, count: 2 }),
    ).rejects.toMatchObject({ code: "EEXIST" });
    expect(JSON.parse(await readFile(targetPath, "utf8"))).toEqual({
      ok: true,
      count: 1,
    });

    const badPath = join(tempDir, "unserializable.json");
    await expect(
      writeOperatorJson(badPath, { bad: 1n }),
    ).rejects.toThrow();

    const entries = await readdir(tempDir);
    expect(entries).toEqual(["plan.json"]);
  });
});

describe("R3-07: applySiteReconciliation tolerates post-commit read-only source COMMIT failure", () => {
  it("succeeds and writes receipt.json without failure.json when source COMMIT fails after target COMMIT", async () => {
    const fx = await buildEvidenceChain(tempDir);
    // Use a fresh reconciliation plan ID so its evidence folder does not exist yet.
    const freshReconPlan = {
      ...fx.reconciliationPlan,
      id: randomUUID(),
    };
    const reconEvidenceDir = join(
      fx.stageRunDir,
      "reconciliations",
      freshReconPlan.id,
    );

    let targetCommitted = false;
    let sourceConnectCount = 0;

    const sourceConn = createSnapshotStubSql({
      database: SOURCE_DB,
      username: SOURCE_USER,
      onQuery: async (sql) => {
        if (sql === "COMMIT" && targetCommitted) {
          throw new Error("source read-only connection dropped at COMMIT");
        }
        return undefined;
      },
    });
    const freshnessConn = createSnapshotStubSql({
      database: SOURCE_DB,
      username: SOURCE_USER,
    });
    const maintConn = createSealedMaintenanceStub();
    const targetConn = createSnapshotStubSql({
      database: STAGE_DB,
      username: MAINT_USER,
      onQuery: async (sql) => {
        if (sql === "COMMIT") {
          targetCommitted = true;
        }
        return undefined;
      },
    });

    const dependencies: SiteDependencies = {
      async connect(url) {
        if (url === SOURCE_URL) {
          sourceConnectCount += 1;
          return sourceConnectCount === 1 ? sourceConn : freshnessConn;
        }
        if (url === MAINT_URL) return maintConn;
        if (url === TARGET_URL) return targetConn;
        throw new Error(`Unexpected connect URL: ${url}`);
      },
      async execute(request) {
        if (request.outputPath) {
          await writeFile(request.outputPath, Buffer.from("PGDMP-synthetic-dump"));
        }
      },
    };

    const receipt = await applySiteReconciliation(
      freshReconPlan,
      SOURCE_URL,
      MAINT_URL,
      {
        previousAuthSecret: SECRET_1,
        rotatedAuthSecret: SECRET_2,
        reason: "Post-commit source COMMIT failure resilience",
      },
      dependencies,
    );

    expect(receipt.state).toBe("SECURITY_RECONCILED_SEALED");
    expect(receipt.planId).toBe(freshReconPlan.id);
    expect(targetCommitted).toBe(true);
    expect(targetConn.queries).not.toContain("ROLLBACK");

    const files = await readdir(reconEvidenceDir);
    expect(files).toContain("receipt.json");
    expect(files).not.toContain("failure.json");
  });
});
