/** Explicit isolated acceptance phase and shared cutover helpers. Production endpoints are never accepted. */
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { encode, decode, type JWT } from "next-auth/jwt";
import { hashPassword, verifyPassword } from "../auth/password";
import { isSessionCurrent } from "../auth/session-version";
import type { DomainDb } from "../transactions";
import { operatorAssert } from "./operator-cli";
import { readDatabaseRecoveryMarker as databaseMarker } from "./operator-marker";
import {
  databaseIdentity,
  planHash,
  readOperatorPlan,
  writeOperatorJson,
} from "./operator-plan";
import {
  withSealedSiteTarget,
  validateStagedSite,
  type OperatorSql,
  type SiteDependencies,
} from "./operator-site";
import {
  assertRotatedSigningSecrets,
  readReconciliationSnapshot,
  siteReconciliationPlanSchema,
  siteReconciliationReceiptSchema,
  signingKeyFingerprint,
  type RecoverySigningSecrets,
} from "./operator-reconcile";
import {
  nextCloneEvidenceSchema,
  runIsolatedNextClone,
  type NextCapabilityProofs,
} from "./operator-next";

export const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const identity = z
  .object({
    host: z.string(),
    port: z.string(),
    database: z.string(),
    user: z.string(),
  })
  .strict();
export const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;

/** Caller owns the sealed, quiescent transaction. The password trigger's new
 * essential mail is retained but cannot become SMTP work in this rehearsal. */
export async function setIsolatedAcceptancePassword(
  db: OperatorSql,
  userId: string,
  password: string,
) {
  const existing = await db.query(
    'SELECT id FROM public."EmailDelivery" ORDER BY id LIMIT 10001',
  );
  operatorAssert(
    existing.rows.length <= 10000,
    "ACCEPTANCE_MAIL_INVENTORY_TOO_LARGE",
  );
  const existingIds = existing.rows.map((row) => {
    operatorAssert(
      typeof row.id === "string",
      "ACCEPTANCE_MAIL_IDENTITY_INVALID",
    );
    return row.id;
  });
  // Match queue_account_email's current verified-recipient predicate and its
  // owning safe-context renderer, rather than guessing localized JSON details.
  const recipients = await db.query(
    `
    SELECT e.email,public.notification_email_context('security_changed',
      jsonb_build_object('changedFields',ARRAY['password']::text[])) AS context
    FROM public."AccountEmail" e JOIN public."User" u ON u.id=e."userId"
    WHERE u.id=$1 AND u."mergedIntoId" IS NULL AND e."verifiedAt" IS NOT NULL
      AND (e.email=u.email OR u."emailSecondaryRecipients")
    ORDER BY e.email LIMIT 10001`,
    [userId],
  );
  operatorAssert(
    existingIds.length + recipients.rows.length <= 10000,
    "ACCEPTANCE_MAIL_INVENTORY_TOO_LARGE",
  );
  const expected = new Map<string, unknown>();
  for (const row of recipients.rows) {
    operatorAssert(
      typeof row.email === "string" && !expected.has(row.email),
      "ACCEPTANCE_MAIL_RECIPIENT_INVALID",
    );
    expected.set(row.email, row.context);
  }
  const changed = await db.query(
    'UPDATE public."User" SET "passwordHash"=$1,"mustChangePassword"=false WHERE id=$2 AND "mergedIntoId" IS NULL AND "recoveryVoidedAt" IS NULL AND "suspendedAt" IS NULL RETURNING id',
    [hashPassword(password), userId],
  );
  operatorAssert(
    changed.rows.length === 1 && changed.rows[0]?.id === userId,
    "ACCEPTANCE_PASSWORD_ACCOUNT_CHANGED",
  );
  const created = await db.query(
    'SELECT to_jsonb(d) AS row FROM public."EmailDelivery" d WHERE NOT(id=ANY($1::text[])) ORDER BY id LIMIT 10001',
    [existingIds],
  );
  operatorAssert(
    created.rows.length === expected.size,
    "ACCEPTANCE_PASSWORD_MAIL_NOT_ATTRIBUTABLE",
  );
  const notices = new Map<string, Record<string, unknown>>();
  const seenRecipients = new Set<string>();
  for (const entry of created.rows) {
    const row = entry.row as Record<string, unknown> | null;
    operatorAssert(
      row !== null &&
        typeof row === "object" &&
        !Array.isArray(row) &&
        typeof row.id === "string" &&
        !notices.has(row.id) &&
        row.userId === userId &&
        row.category === "security" &&
        row.event === "security_changed" &&
        typeof row.recipient === "string" &&
        expected.has(row.recipient) &&
        !seenRecipients.has(row.recipient) &&
        row.status === "PENDING" &&
        row.attempts === 0 &&
        row.attemptId === null &&
        row.attemptStartedAt === null &&
        row.leaseUntil === null &&
        row.completedAt === null &&
        row.previousPrimary === false &&
        row.preferenceTopic === null &&
        row.destination === null &&
        row.sourceNotificationId === null &&
        row.requestKind === null &&
        row.monthlyHoursReportId === null &&
        row.schoolHoursReportId === null &&
        planHash({ context: row.context }) ===
          planHash({ context: expected.get(row.recipient) }),
      "ACCEPTANCE_PASSWORD_MAIL_NOT_ATTRIBUTABLE",
    );
    notices.set(row.id, row);
    seenRecipients.add(row.recipient);
  }
  if (notices.size > 0) {
    const quarantined = await db.query(
      'UPDATE public."EmailDelivery" d SET status=\'CANCELLED_RECOVERY\' WHERE id=ANY($1::text[]) AND status=\'PENDING\' AND attempts=0 AND "attemptId" IS NULL AND "attemptStartedAt" IS NULL AND "leaseUntil" IS NULL RETURNING to_jsonb(d) AS row',
      [[...notices.keys()]],
    );
    operatorAssert(
      quarantined.rows.length === notices.size,
      "ACCEPTANCE_PASSWORD_MAIL_QUARANTINE_FAILED",
    );
    const verified = new Set<string>();
    for (const entry of quarantined.rows) {
      const row = entry.row as Record<string, unknown> | null;
      operatorAssert(
        row !== null &&
          typeof row === "object" &&
          typeof row.id === "string" &&
          notices.has(row.id) &&
          !verified.has(row.id) &&
          planHash(row) ===
            planHash({ ...notices.get(row.id), status: "CANCELLED_RECOVERY" }),
        "ACCEPTANCE_PASSWORD_MAIL_QUARANTINE_FAILED",
      );
      verified.add(row.id);
    }
  }
  return { noticesQuarantined: notices.size };
}

/** Database connection fences must be changed from the maintenance database. */
export async function withReadOnlyAcceptanceApplication<T>(
  maintenance: OperatorSql,
  application: { database: string; user: string },
  applicationUrl: string,
  dependencies: Pick<SiteDependencies, "connect">,
  inspect: (app: OperatorSql) => Promise<T>,
): Promise<T> {
  let app: OperatorSql | undefined;
  try {
    await maintenance.query(
      `GRANT CONNECT ON DATABASE ${quote(application.database)} TO ${quote(application.user)}`,
    );
    await maintenance.query(
      `ALTER DATABASE ${quote(application.database)} ALLOW_CONNECTIONS true`,
    );
    app = await dependencies.connect(applicationUrl);
    await maintenance.query(
      `ALTER DATABASE ${quote(application.database)} ALLOW_CONNECTIONS false`,
    );
    return await inspect(app);
  } finally {
    try {
      await app?.close();
    } finally {
      try {
        await maintenance.query(
          `ALTER DATABASE ${quote(application.database)} ALLOW_CONNECTIONS false`,
        );
      } finally {
        await maintenance.query(
          `REVOKE CONNECT ON DATABASE ${quote(application.database)} FROM ${quote(application.user)}`,
        );
      }
    }
  }
}

const SALT = "authjs.session-token";

export function acceptanceAccountAllowed(
  account: Record<string, unknown> | undefined,
) {
  if (
    !account ||
    account.suspendedAt ||
    account.mergedIntoId ||
    account.recoveryVoidedAt ||
    account.twoFactorEnabled
  )
    return false;
  if (
    account.role === "TUTOR" &&
    (account.tutorAccessRevoked === true ||
      account.tutorStatus !== "ACTIVE" ||
      account.departurePresent === true)
  )
    return false;
  if (
    account.role === "CREW" &&
    (account.crewStatus !== "ACTIVE" || account.departurePresent === true)
  )
    return false;
  if (
    account.role === "STUDENT" &&
    (account.tuteeMember !== true || account.departurePresent === true)
  )
    return false;
  if (account.role === "VIEWER" && account.observerRevoked === true)
    return false;
  return [
    "HEAD",
    "ADMIN",
    "COORDINATOR",
    "TUTOR",
    "CREW",
    "STUDENT",
    "VIEWER",
  ].includes(String(account.role));
}

// Returned users retain their SchoolDeparture row with reason = NULL; only a
// non-null reason represents an active departure (see school-departure.ts).
export async function acceptanceAccount(db: OperatorSql, userId: string) {
  return (
    await db.query(
      `SELECT u.id,u."passwordHash",u."sessionVersion",to_jsonb(u)->'historyAccessRevision' AS "historyAccessRevision",u.role,u."tutorId",u."mergedIntoId",u."recoveryVoidedAt",u."suspendedAt",u."twoFactorEnabled",u."tutorAccessRevoked",u."crewStatus",u."tuteeMember",t.status AS "tutorStatus",(d."reason" IS NOT NULL) AS "departurePresent",d."observerRevoked"
    FROM public."User" u LEFT JOIN public."Tutor" t ON t.id=u."tutorId" LEFT JOIN public."SchoolDeparture" d ON d."userId"=u.id WHERE u.id=$1`,
      [userId],
    )
  ).rows[0];
}

export function assertIsolatedRehearsalIdentity(
  endpoint: ReturnType<typeof databaseIdentity>,
) {
  operatorAssert(
    ["127.0.0.1", "localhost", "::1", "[::1]"].includes(endpoint.host) &&
      /^shbs_[a-z0-9_]+_test$/.test(endpoint.database),
    "CUTOVER_REQUIRES_ISOLATED_TEST_DATABASE",
  );
}

export async function snapshot(db: OperatorSql) {
  await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    const result = await readReconciliationSnapshot(db);
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}

export async function saveDatabaseMarker(
  db: OperatorSql,
  database: string,
  value: unknown,
) {
  await db.query(
    `COMMENT ON DATABASE ${quote(database)} IS '${JSON.stringify(value).replaceAll("'", "''")}'`,
  );
}

export async function writeReceiptOnce(path: string, value: unknown) {
  try {
    await writeOperatorJson(path, value);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    await readOperatorPlan(path, planHash(value));
  }
}

export async function assertReadOnlyApplicationRole(
  db: OperatorSql,
  user: string,
) {
  const role = await db.query(
    `SELECT r.rolcanlogin,r.rolsuper,r.rolcreatedb,r.rolcreaterole,r.rolreplication,r.rolbypassrls,
    EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid) AS membership FROM pg_roles r WHERE rolname=$1`,
    [user],
  );
  const row = role.rows[0];
  operatorAssert(
    row?.rolcanlogin === true &&
      [
        "rolsuper",
        "rolcreatedb",
        "rolcreaterole",
        "rolreplication",
        "rolbypassrls",
        "membership",
      ].every((field) => row[field] === false),
    "ACCEPTANCE_APPLICATION_ROLE_MUST_BE_READ_ONLY",
  );
  const access = await db.query(
    `SELECT COALESCE(bool_and(has_table_privilege($1,c.oid,'SELECT')),false) AS can_read,
    COALESCE(bool_or(has_table_privilege($1,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')),false) AS can_write
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind IN ('r','p')`,
    [user],
  );
  const create = await db.query(
    "SELECT has_schema_privilege($1,'public','CREATE') OR has_database_privilege($1,current_database(),'CREATE') AS can_create",
    [user],
  );
  operatorAssert(
    access.rows[0]?.can_read === true &&
      access.rows[0]?.can_write === false &&
      create.rows[0]?.can_create === false,
    "ACCEPTANCE_APPLICATION_ROLE_MUST_BE_READ_ONLY",
  );
}

export const siteAcceptancePlanSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("site-acceptance"),
    id: z.uuid(),
    createdAt: z.iso.datetime(),
    reconciliationPlan: siteReconciliationPlanSchema,
    reconciliationReceipt: siteReconciliationReceiptSchema,
    application: identity,
    acceptanceUserId: z.string().min(1).max(200),
    checkpointSessionVersion: z.number().int().nonnegative().nullable(),
    currentSessionVersion: z.number().int().nonnegative(),
  })
  .strict();

export const siteAcceptanceReceiptSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("site-acceptance-receipt"),
    planId: z.uuid(),
    planHash: digest,
    reconciliationReceiptHash: digest,
    state: z.literal("ACCEPTED_ISOLATED_READ_ONLY_SEALED"),
    targetFingerprint: digest,
    sourceFingerprint: digest,
    signingKeyFingerprint: digest,
    retiredSigningKeyFingerprints: z.array(digest).min(1).max(3),
    application: identity,
    createdAt: z.iso.datetime(),
    checks: z.array(z.string()).max(30),
    nextAcceptance: nextCloneEvidenceSchema.nullable(),
  })
  .strict();

export async function validateReconciliation(
  data: z.infer<typeof siteReconciliationPlanSchema>,
  receipt: z.infer<typeof siteReconciliationReceiptSchema>,
  sourceUrl: string,
  maintenanceUrl: string,
) {
  await validateStagedSite(
    data.stagePlan,
    data.stageReceipt,
    sourceUrl,
    maintenanceUrl,
  );
  operatorAssert(
    receipt.planId === data.id &&
      receipt.planHash === planHash(data) &&
      receipt.targetName === data.stagePlan.targetName,
    "RECONCILIATION_RECEIPT_MISMATCH",
  );
  await readOperatorPlan(
    join(
      data.stageReceipt.evidenceDirectory,
      "reconciliations",
      data.id,
      "receipt.json",
    ),
    planHash(receipt),
  );
}

export async function createSiteAcceptancePlan(
  input: {
    reconciliationPlan: unknown;
    reconciliationReceipt: unknown;
    applicationUrl: string;
    acceptanceUserId: string;
  },
  sourceUrl: string,
  maintenanceUrl: string,
  dependencies: SiteDependencies,
) {
  const plan = siteReconciliationPlanSchema.parse(input.reconciliationPlan),
    receipt = siteReconciliationReceiptSchema.parse(
      input.reconciliationReceipt,
    );
  await validateReconciliation(plan, receipt, sourceUrl, maintenanceUrl);
  const app = databaseIdentity(input.applicationUrl);
  for (const endpoint of [
    plan.stagePlan.source,
    plan.stagePlan.maintenance,
    app,
  ])
    assertIsolatedRehearsalIdentity(endpoint);
  operatorAssert(
    app.host === plan.stagePlan.maintenance.host &&
      app.port === plan.stagePlan.maintenance.port &&
      app.database === plan.stagePlan.targetName &&
      app.user !== plan.stagePlan.maintenance.user &&
      app.user !== plan.stagePlan.source.user,
    "WRONG_ACCEPTANCE_APPLICATION_DATABASE",
  );
  return await withSealedSiteTarget(
    plan.stagePlan,
    maintenanceUrl,
    dependencies,
    async (target) => {
      operatorAssert(
        planHash(await snapshot(target)) === receipt.targetFingerprint,
        "STALE_RECONCILED_TARGET",
      );
      await assertReadOnlyApplicationRole(target, app.user);
      operatorAssert(
        acceptanceAccountAllowed(
          await acceptanceAccount(target, input.acceptanceUserId),
        ),
        "ACCEPTANCE_ACCOUNT_NOT_AUTHORIZED",
      );
      const generations = plan.credentialGenerations.find(
        (row) => row.userId === input.acceptanceUserId,
      );
      operatorAssert(
        generations && generations.current !== null,
        "ACCEPTANCE_ACCOUNT_GENERATION_MISSING",
      );
      return siteAcceptancePlanSchema.parse({
        version: 1,
        kind: "site-acceptance",
        id: randomUUID(),
        createdAt: new Date().toISOString(),
        reconciliationPlan: plan,
        reconciliationReceipt: receipt,
        application: app,
        acceptanceUserId: input.acceptanceUserId,
        checkpointSessionVersion: generations.checkpoint,
        currentSessionVersion: generations.current,
      });
    },
  );
}

/** A real loopback HTTP app exercises shared scrypt, Auth.js encrypted JWT and
 * live generation checks; its database role cannot run any worker/deferred write. */
export async function runAcceptanceApplication(
  db: OperatorSql,
  userId: string,
  password: string,
  secrets: RecoverySigningSecrets,
  rejectedPasswords: readonly string[] = [],
  proof?: {
    checkpointAuthSecret?: string;
    checkpointSessionVersion: number | null;
    currentSessionVersion: number;
  },
) {
  const dbAdapter = {
    user: {
      async findUnique(args: { where: { id: string } }) {
        return (
          (
            await db.query(
              'SELECT "sessionVersion","mergedIntoId","recoveryVoidedAt",to_jsonb(u)->\'historyAccessRevision\' AS "historyAccessRevision" FROM public."User" u WHERE id=$1',
              [args.where.id],
            )
          ).rows[0] ?? null
        );
      },
    },
  } as unknown as Pick<DomainDb, "user">;
  const server = createServer((request, response) => {
    void (async () => {
      try {
        if (request.url === "/session") {
          const token =
            request.headers.authorization?.replace(/^Bearer /, "") ?? "";
          let decoded: JWT | null = null;
          try {
            decoded = await decode({
              token,
              secret: secrets.rotatedAuthSecret,
              salt: SALT,
            });
          } catch {
            /* An old key is rejected. */
          }
          const live =
            decoded?.sub === userId
              ? await acceptanceAccount(db, userId)
              : undefined;
          response.statusCode =
            decoded?.sub === userId &&
            acceptanceAccountAllowed(live) &&
            decoded.role === live?.role &&
            decoded.tutorId === live?.tutorId &&
            (await isSessionCurrent(dbAdapter, decoded))
              ? 200
              : 401;
          response.end();
          return;
        }
        if (request.url === "/signin" && request.method === "POST") {
          let body = "";
          for await (const chunk of request) {
            body += String(chunk);
            if (body.length > 4096)
              throw new Error("Oversized synthetic signin");
          }
          const candidate = JSON.parse(body) as { password?: string };
          const account = await acceptanceAccount(db, userId);
          if (
            !acceptanceAccountAllowed(account) ||
            typeof account?.passwordHash !== "string" ||
            typeof candidate.password !== "string" ||
            !verifyPassword(candidate.password, account.passwordHash)
          ) {
            response.statusCode = 401;
            response.end();
            return;
          }
          const token = await encode({
            secret: secrets.rotatedAuthSecret,
            salt: SALT,
            token: {
              sub: userId,
              sessionVersion: Number(account.sessionVersion),
              role: account.role as "ADMIN",
              tutorId: account.tutorId as string | null,
            },
          });
          response.setHeader("Content-Type", "application/json");
          response.end(JSON.stringify({ token }));
          return;
        }
        response.statusCode = 404;
        response.end();
      } catch {
        response.statusCode = 500;
        response.end();
      }
    })();
  });
  await new Promise<void>((accept, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", accept);
  });
  try {
    const address = server.address();
    operatorAssert(
      address && typeof address !== "string",
      "ACCEPTANCE_SERVER_FAILED",
    );
    const origin = `http://127.0.0.1:${address.port}`;
    const login = await fetch(`${origin}/signin`, {
      method: "POST",
      body: JSON.stringify({ password }),
      signal: AbortSignal.timeout(10000),
    });
    operatorAssert(login.status === 200, "FRESH_ACCEPTANCE_LOGIN_FAILED");
    for (const oldPassword of rejectedPasswords)
      operatorAssert(
        (
          await fetch(`${origin}/signin`, {
            method: "POST",
            body: JSON.stringify({ password: oldPassword }),
            signal: AbortSignal.timeout(10000),
          })
        ).status === 401,
        "OLD_PASSWORD_ACCEPTED",
      );
    const { token } = (await login.json()) as { token: string };
    operatorAssert(
      (
        await fetch(`${origin}/session`, {
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(10000),
        })
      ).status === 200,
      "FRESH_ACCEPTANCE_SESSION_FAILED",
    );
    const oldKeys = [
      {
        secret: secrets.previousAuthSecret,
        version: proof?.currentSessionVersion ?? 0,
      },
    ];
    if (
      proof?.checkpointAuthSecret &&
      proof.checkpointSessionVersion !== null
    ) {
      operatorAssert(
        signingKeyFingerprint(proof.checkpointAuthSecret) !==
          signingKeyFingerprint(secrets.rotatedAuthSecret),
        "CHECKPOINT_SIGNING_KEY_WAS_NOT_ROTATED",
      );
      oldKeys.push({
        secret: proof.checkpointAuthSecret,
        version: proof.checkpointSessionVersion,
      });
    }
    for (const { secret, version } of oldKeys) {
      const old = await encode({
        secret,
        salt: SALT,
        token: {
          sub: userId,
          sessionVersion: version,
          role: "ADMIN",
          tutorId: null,
        },
      });
      operatorAssert(
        (
          await fetch(`${origin}/session`, {
            headers: { authorization: `Bearer ${old}` },
            signal: AbortSignal.timeout(10000),
          })
        ).status === 401,
        "OLD_SIGNING_KEY_ACCEPTED",
      );
    }
    const current = (
      await db.query('SELECT "sessionVersion" FROM public."User" WHERE id=$1', [
        userId,
      ])
    ).rows[0];
    const stale = await encode({
      secret: secrets.rotatedAuthSecret,
      salt: SALT,
      token: {
        sub: userId,
        sessionVersion: Number(current?.sessionVersion) - 1,
        role: "ADMIN",
        tutorId: null,
      },
    });
    operatorAssert(
      (
        await fetch(`${origin}/session`, {
          headers: { authorization: `Bearer ${stale}` },
          signal: AbortSignal.timeout(10000),
        })
      ).status === 401,
      "STALE_GENERATION_ACCEPTED",
    );
    let denied = false;
    try {
      await db.query('UPDATE public."User" SET name=name WHERE id=$1', [
        userId,
      ]);
    } catch {
      denied = true;
    }
    operatorAssert(denied, "ACCEPTANCE_APPLICATION_CAN_WRITE");
    return [
      "FRESH_PASSWORD_LOGIN",
      "FRESH_JWT_SESSION",
      "OLD_CURRENT_SIGNING_KEY_REJECTED",
      ...(proof?.checkpointAuthSecret && proof.checkpointSessionVersion !== null
        ? ["OLD_CHECKPOINT_SIGNING_KEY_REJECTED"]
        : []),
      "STALE_GENERATION_REJECTED",
      "WORKER_AND_DEFERRED_WRITES_DENIED",
    ];
  } finally {
    await new Promise<void>((accept, reject) =>
      server.close((error) => (error ? reject(error) : accept())),
    );
  }
}

export async function applySiteAcceptance(
  data: unknown,
  sourceUrl: string,
  maintenanceUrl: string,
  input: RecoverySigningSecrets & {
    applicationUrl: string;
    freshPassword: string;
    reason: string;
    rejectedPasswords?: string[];
    checkpointAuthSecret?: string;
    nextRuntimeDirectory?: string;
    capabilityProofs?: NextCapabilityProofs;
  },
  dependencies: SiteDependencies,
) {
  const plan = siteAcceptancePlanSchema.parse(data);
  const reconciliation = plan.reconciliationPlan;
  for (const endpoint of [
    reconciliation.stagePlan.source,
    reconciliation.stagePlan.maintenance,
    plan.application,
  ])
    assertIsolatedRehearsalIdentity(endpoint);
  assertRotatedSigningSecrets(input, reconciliation);
  if (input.checkpointAuthSecret)
    operatorAssert(
      signingKeyFingerprint(input.checkpointAuthSecret) !==
        reconciliation.rotatedSigningKeyFingerprint,
      "CHECKPOINT_SIGNING_KEY_WAS_NOT_ROTATED",
    );
  operatorAssert(
    planHash(databaseIdentity(input.applicationUrl)) ===
      planHash(plan.application),
    "WRONG_ACCEPTANCE_APPLICATION_DATABASE",
  );
  operatorAssert(
    input.freshPassword.length >= 12 &&
      input.freshPassword.length <= 1024 &&
      input.reason.trim().length > 0 &&
      input.reason.length <= 1000,
    "INVALID_ACCEPTANCE_INPUT",
  );
  await validateReconciliation(
    reconciliation,
    plan.reconciliationReceipt,
    sourceUrl,
    maintenanceUrl,
  );
  const evidence = join(
    reconciliation.stageReceipt.evidenceDirectory,
    "acceptance",
    plan.id,
  );
  await mkdir(dirname(evidence), { recursive: true, mode: 0o700 });
  const source = await dependencies.connect(sourceUrl);
  try {
    let receipt = await withSealedSiteTarget(
      reconciliation.stagePlan,
      maintenanceUrl,
      dependencies,
      async (target, maintenance) => {
        operatorAssert(
          planHash(await snapshot(source)) ===
            plan.reconciliationReceipt.sourceFingerprint,
          "STALE_SOURCE_SECURITY_FINGERPRINT",
        );
        const marker = await databaseMarker(target);
        const accepted = siteAcceptanceReceiptSchema.safeParse(marker);
        if (accepted.success && accepted.data.planId === plan.id) {
          operatorAssert(
            accepted.data.planHash === planHash(plan),
            "ACCEPTANCE_RECEIPT_MISMATCH",
          );
          return accepted.data;
        }
        const pending = z
          .object({
            kind: z.literal("site-acceptance-pending"),
            planId: z.uuid(),
            planHash: digest,
            targetFingerprint: digest,
          })
          .strict()
          .safeParse(marker);
        const resumed = pending.success && pending.data.planId === plan.id;
        operatorAssert(
          planHash(await snapshot(target)) ===
            (resumed
              ? pending.data.targetFingerprint
              : plan.reconciliationReceipt.targetFingerprint),
          "STALE_RECONCILED_TARGET",
        );
        if (resumed)
          operatorAssert(
            pending.data.planHash === planHash(plan),
            "ACCEPTANCE_RECEIPT_MISMATCH",
          );
        else {
          await mkdir(evidence, { recursive: false, mode: 0o700 });
          await writeOperatorJson(join(evidence, "intent.json"), {
            planHash: planHash(plan),
            reason: input.reason,
          });
        }
        await assertReadOnlyApplicationRole(target, plan.application.user);
        operatorAssert(
          acceptanceAccountAllowed(
            await acceptanceAccount(target, plan.acceptanceUserId),
          ),
          "ACCEPTANCE_ACCOUNT_NOT_AUTHORIZED",
        );
        if (!resumed) {
          await target.query("BEGIN");
          try {
            await setIsolatedAcceptancePassword(
              target,
              plan.acceptanceUserId,
              input.freshPassword,
            );
            await saveDatabaseMarker(target, plan.application.database, {
              kind: "site-acceptance-pending",
              planId: plan.id,
              planHash: planHash(plan),
              targetFingerprint: planHash(
                await readReconciliationSnapshot(target),
              ),
            });
            await target.query("COMMIT");
          } catch (error) {
            await target.query("ROLLBACK");
            throw error;
          }
        }
        return await withReadOnlyAcceptanceApplication(
          maintenance,
          plan.application,
          input.applicationUrl,
          dependencies,
          async (app) => {
            const checks = await runAcceptanceApplication(
              app,
              plan.acceptanceUserId,
              input.freshPassword,
              input,
              input.rejectedPasswords,
              {
                checkpointAuthSecret: input.checkpointAuthSecret,
                checkpointSessionVersion: plan.checkpointSessionVersion,
                currentSessionVersion: plan.currentSessionVersion,
              },
            );
            const after = await snapshot(target);
            const acceptedReceipt = siteAcceptanceReceiptSchema.parse({
              version: 1,
              kind: "site-acceptance-receipt",
              planId: plan.id,
              planHash: planHash(plan),
              reconciliationReceiptHash: planHash(plan.reconciliationReceipt),
              state: "ACCEPTED_ISOLATED_READ_ONLY_SEALED",
              targetFingerprint: planHash(after),
              sourceFingerprint: plan.reconciliationReceipt.sourceFingerprint,
              signingKeyFingerprint:
                reconciliation.rotatedSigningKeyFingerprint,
              retiredSigningKeyFingerprints: [
                ...new Set([
                  reconciliation.previousSigningKeyFingerprint,
                  ...(input.checkpointAuthSecret
                    ? [signingKeyFingerprint(input.checkpointAuthSecret)]
                    : []),
                ]),
              ],
              application: plan.application,
              createdAt: new Date().toISOString(),
              checks,
              nextAcceptance: null,
            });
            await saveDatabaseMarker(
              target,
              plan.application.database,
              acceptedReceipt,
            );
            return acceptedReceipt;
          },
        );
      },
    );
    if (!receipt.nextAcceptance) {
      const account = await withSealedSiteTarget(
        reconciliation.stagePlan,
        maintenanceUrl,
        dependencies,
        async (target) => {
          operatorAssert(
            planHash(await snapshot(target)) === receipt.targetFingerprint,
            "STALE_ACCEPTED_TARGET",
          );
          return (
            await target.query(
              'SELECT email,username FROM public."User" WHERE id=$1',
              [plan.acceptanceUserId],
            )
          ).rows[0];
        },
      );
      operatorAssert(
        typeof account?.email === "string",
        "NEXT_ACCEPTANCE_ACCOUNT_MISSING",
      );
      const nextAcceptance = await runIsolatedNextClone(
        {
          templateDatabase: plan.application.database,
          mode: "after-recovery",
          authSecret: input.rotatedAuthSecret,
          userId: plan.acceptanceUserId,
          identifier:
            typeof account.username === "string"
              ? account.username
              : account.email,
          password: input.freshPassword,
          previousAuthSecret: input.previousAuthSecret,
          checkpointAuthSecret: input.checkpointAuthSecret,
          previousSessionVersion: plan.currentSessionVersion,
          checkpointSessionVersion: plan.checkpointSessionVersion,
          rejectedPasswords: input.rejectedPasswords,
          proofs: input.capabilityProofs,
          runtimeDirectory: input.nextRuntimeDirectory,
        },
        maintenanceUrl,
        dependencies,
      );
      receipt = { ...receipt, nextAcceptance };
      // Only a completed genuine app proof is externally accepted. A crash
      // before this marker is resumable and cannot authorize cutover.
      await withSealedSiteTarget(
        reconciliation.stagePlan,
        maintenanceUrl,
        dependencies,
        async (target) => {
          operatorAssert(
            planHash(await snapshot(source)) === receipt.sourceFingerprint,
            "STALE_SOURCE_SECURITY_FINGERPRINT",
          );
          operatorAssert(
            planHash(await snapshot(target)) === receipt.targetFingerprint,
            "STALE_ACCEPTED_TARGET",
          );
          await saveDatabaseMarker(target, plan.application.database, receipt);
        },
      );
    }
    await writeReceiptOnce(join(evidence, "receipt.json"), receipt);
    return receipt;
  } finally {
    await source.close();
  }
}
