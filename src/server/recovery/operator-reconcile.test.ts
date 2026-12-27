import { describe, expect, it } from "vitest";
import {
  assertRotatedSigningSecrets,
  DIVERGENCE_AUTHORITIES,
  inspectSiteSecurityReconciliation,
  validateSecurityIdentityClosure,
  readReconciliationSnapshot,
  reconcileSecuritySnapshot,
  type OverlaySnapshot,
} from "./operator-reconcile";
import type { OperatorSql } from "./operator-site";
import { reviewedRecoverySchemaMetadata } from "./operator-schema";
import { RECORD_PRIMARY_KEYS } from "./record-catalog";
import { receiptGuardFixture } from "./receipt-guard-metadata.test-fixtures";
import type {
  ReceiptGuardMetadata,
  ReceiptTable,
} from "./receipt-guard-metadata";

const EMPTY_CAPABILITY_FINGERPRINT =
  "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945";

const isReadOnlySnapshotQuery = (sql: string) =>
  /^(?:SELECT|WITH)\b/.test(sql) &&
  !/\b(?:INSERT|UPDATE|DELETE|ALTER|DROP|TRUNCATE)\b/i.test(sql);

function fixture(
  options: { restriction?: Date; tooLarge?: boolean; fail?: boolean } = {},
) {
  const queries: string[] = [];
  const db: OperatorSql = {
    async query(sql) {
      queries.push(sql);
      if (options.fail && sql.includes("information_schema"))
        throw new Error("Synthetic read failure");
      if (sql.includes("information_schema"))
        return {
          rows: [
            {
              table_name: "User",
              column_name: "id",
              data_type: "text",
              udt_name: "text",
            },
          ],
        };
      if (sql.includes("count(*)")) return { rows: [{ count: "0" }] };
      if (sql.includes('FROM public."User"')) {
        return {
          rows: options.tooLarge
            ? Array.from({ length: 10_001 }, (_, id) => ({ id: String(id) }))
            : [{ id: "synthetic", suspendedAt: options.restriction ?? null }],
        };
      }
      return { rows: [] };
    },
    async close() {
      throw new Error("Inspection must not close caller-owned connections");
    },
  };
  return { db, queries };
}

describe("operator security reconciliation evidence", () => {
  it("reads the saved language on upgraded accounts without selecting nonexistent columns in older backups", async () => {
    const metadata = reviewedRecoverySchemaMetadata;
    const read = async (
      columns: typeof metadata.columns,
      locale: boolean,
      provenance: boolean,
    ) => {
      const queries: string[] = [];
      const db: OperatorSql = {
        async query(sql) {
          queries.push(sql);
          if (sql.includes("information_schema"))
            return {
              rows: [
                ...columns,
                ...(locale ? metadata.emailLocaleColumns : []),
                ...(provenance ? metadata.importProvenanceColumns : []),
              ],
            };
          if (sql.includes("pg_enum")) return { rows: metadata.enums };
          if (sql.includes("pg_trigger"))
            return {
              rows: [
                {
                  tgenabled: "O",
                  tgtype: 19,
                  proname: "advance_account_session_version",
                },
              ],
            };
          if (sql.includes("WITH bounded AS MATERIALIZED"))
            return {
              rows: [
                {
                  count: "0",
                  fingerprint: EMPTY_CAPABILITY_FINGERPRINT,
                },
              ],
            };
          if (sql.includes('FROM public."User" ORDER BY id'))
            return {
              rows: [{ id: "owner", ...(locale ? { emailLocale: "zh" } : {}) }],
            };
          return { rows: [] };
        },
        async close() {
          throw new Error("Caller owns the SQL connection");
        },
      };
      return { state: await readReconciliationSnapshot(db), queries };
    };
    for (const columns of [
      metadata.columns,
      metadata.identityColumns,
      metadata.legacyDeclineColumns,
      metadata.identityLegacyDeclineColumns,
    ])
      for (const locale of [false, true])
        for (const provenance of [false, true]) {
          const result = await read(columns, locale, provenance);
          expect(
            result.queries.some((sql) =>
              /SELECT .*"emailLocale".*FROM public\."User"/.test(sql),
            ),
          ).toBe(locale);
          if (locale) expect(result.state.accounts[0]?.emailLocale).toBe("zh");
          else
            expect(result.state.accounts[0]).not.toHaveProperty("emailLocale");
          expect(result.state.identityVersion).toBe(
            columns.some(
              (column) => column.table_name === "HistoryRowOwnership",
            )
              ? 1
              : 0,
          );
          expect(
            result.queries.some((sql) =>
              sql.includes('FROM public."LegacySignupDecline"'),
            ),
          ).toBe(
            columns.some(
              (column) => column.table_name === "LegacySignupDecline",
            ),
          );
          expect(
            result.queries.some((sql) =>
              sql.includes('FROM public."ImportedRecordProvenance"'),
            ),
          ).toBe(provenance);
        }
  });

  it("fingerprints archive boundaries and refuses an overlay that loses provenance", async () => {
    const snapshot = async (
      known: boolean,
      records: Record<string, unknown>[],
    ) => {
      const queries: string[] = [];
      const db: OperatorSql = {
        async query(sql) {
          queries.push(sql);
          if (sql.includes("information_schema"))
            return {
              rows: [
                ...reviewedRecoverySchemaMetadata.identityColumns,
                ...(known
                  ? reviewedRecoverySchemaMetadata.importProvenanceColumns
                  : []),
              ],
            };
          if (sql.includes("pg_enum"))
            return { rows: reviewedRecoverySchemaMetadata.enums };
          if (sql.includes("pg_trigger"))
            return {
              rows: [
                {
                  tgenabled: "O",
                  tgtype: 19,
                  proname: "advance_account_session_version",
                },
              ],
            };
          if (sql.includes('FROM public."ImportedRecordProvenance"'))
            return { rows: records.map((row) => ({ row })) };
          if (sql.includes("WITH bounded AS MATERIALIZED"))
            return {
              rows: [{ count: "0", fingerprint: EMPTY_CAPABILITY_FINGERPRINT }],
            };
          if (sql.includes("count(*)")) return { rows: [{ count: "0" }] };
          return { rows: [] };
        },
        async close() {
          throw new Error("Caller owns the SQL connection");
        },
      };
      return { state: await readReconciliationSnapshot(db), queries };
    };
    const current = await snapshot(true, [
      {
        entity: "Session",
        recordId: "archived-session",
        importedAt: "2026-11-08T00:00:00Z",
      },
    ]);
    const restored = await snapshot(true, []);
    expect(current.state.authorityFingerprints).not.toEqual(
      restored.state.authorityFingerprints,
    );
    expect(() =>
      validateSecurityIdentityClosure(current.state, restored.state),
    ).toThrow("CURRENT_AUTHORITY_REQUIRES_DOMAIN_RECONCILIATION");
    const old = await snapshot(false, []);
    expect(
      old.queries.some((sql) =>
        sql.includes('FROM public."ImportedRecordProvenance"'),
      ),
    ).toBe(false);
    expect(JSON.stringify(current.state)).not.toContain("archived-session");
  });
  it("fingerprints archive provenance receipts without exposing retry keys and refuses divergence", async () => {
    const snapshot = async (
      known: boolean,
      records: Record<string, unknown>[],
    ) => {
      const queries: string[] = [];
      const db: OperatorSql = {
        async query(sql) {
          queries.push(sql);
          if (sql.includes("information_schema"))
            return {
              rows: [
                ...reviewedRecoverySchemaMetadata.identityColumns,
                ...(known
                  ? [
                      ...reviewedRecoverySchemaMetadata.importProvenanceColumns,
                      ...reviewedRecoverySchemaMetadata.archiveProvenanceReceiptColumns,
                    ]
                  : []),
              ],
            };
          if (sql.includes("pg_enum"))
            return { rows: reviewedRecoverySchemaMetadata.enums };
          if (sql.includes("pg_trigger"))
            return {
              rows: [
                {
                  tgenabled: "O",
                  tgtype: 19,
                  proname: "advance_account_session_version",
                },
              ],
            };
          if (sql.includes('FROM public."ArchiveProvenanceReceipt"'))
            return { rows: records.map((row) => ({ row })) };
          if (sql.includes("WITH bounded AS MATERIALIZED"))
            return {
              rows: [{ count: "0", fingerprint: EMPTY_CAPABILITY_FINGERPRINT }],
            };
          if (sql.includes("count(*)")) return { rows: [{ count: "0" }] };
          return { rows: [] };
        },
        async close() {
          throw new Error("Caller owns the SQL connection");
        },
      };
      return { state: await readReconciliationSnapshot(db), queries };
    };
    const baseRow = {
      id: "apr_1",
      actorId: "head_1",
      clientKey: "11111111-1111-4111-8111-111111111111",
      inputHash: "a".repeat(64),
      planHash: "b".repeat(64),
      fingerprint: "c".repeat(64),
      reason: "Synthetic archive reconciliation",
      channel: "OPERATOR",
      evidence: { version: 1 },
      subjects: [{ entity: "Session", recordId: "sess_1" }],
      createdAt: "2026-11-24T00:00:00Z",
    };
    const current = await snapshot(true, [baseRow]);
    const sameAuthorityDifferentRetryKey = await snapshot(true, [
      {
        ...baseRow,
        clientKey: "22222222-2222-4222-8222-222222222222",
        inputHash: "d".repeat(64),
      },
    ]);
    const restoredMissing = await snapshot(true, []);
    expect(current.state.authorityFingerprints).toEqual(
      sameAuthorityDifferentRetryKey.state.authorityFingerprints,
    );
    expect(current.state.authorityFingerprints).not.toEqual(
      restoredMissing.state.authorityFingerprints,
    );
    expect(() =>
      validateSecurityIdentityClosure(current.state, restoredMissing.state),
    ).toThrow("CURRENT_AUTHORITY_REQUIRES_DOMAIN_RECONCILIATION");
    const old = await snapshot(false, []);
    expect(
      old.queries.some((sql) =>
        sql.includes('FROM public."ArchiveProvenanceReceipt"'),
      ),
    ).toBe(false);
    expect(JSON.stringify(current.state)).not.toContain("apr_1");
  });
  it("fingerprints retained decline authority and reads reviewed older backups without a nonexistent table", async () => {
    const snapshot = async (
      known: boolean,
      contact = "PRIVATE-DECLINE-INTAKE",
      retry = "key",
    ) => {
      const queries: string[] = [];
      const db: OperatorSql = {
        async query(sql) {
          queries.push(sql);
          if (sql.includes("information_schema"))
            return {
              rows: known
                ? reviewedRecoverySchemaMetadata.identityLegacyDeclineColumns
                : reviewedRecoverySchemaMetadata.identityColumns,
            };
          if (sql.includes("pg_enum"))
            return { rows: reviewedRecoverySchemaMetadata.enums };
          if (sql.includes("pg_trigger"))
            return {
              rows: [
                {
                  tgenabled: "O",
                  tgtype: 19,
                  proname: "advance_account_session_version",
                },
              ],
            };
          if (sql.includes('FROM public."LegacySignupDecline"'))
            return {
              rows: [
                {
                  row: {
                    tuteeId: "declined",
                    termId: "old-term",
                    intakeSnapshot: { contact },
                    clientKey: retry,
                    inputHash: retry,
                  },
                },
              ],
            };
          if (sql.includes("WITH bounded AS MATERIALIZED"))
            return {
              rows: [{ count: "0", fingerprint: EMPTY_CAPABILITY_FINGERPRINT }],
            };
          if (sql.includes("count(*)")) return { rows: [{ count: "0" }] };
          return { rows: [] };
        },
        async close() {
          throw new Error("Caller owns the SQL connection");
        },
      };
      return { state: await readReconciliationSnapshot(db), queries };
    };
    const before = await snapshot(true);
    const changedIntake = await snapshot(true, "changed private intake");
    const changedRetry = await snapshot(
      true,
      "PRIVATE-DECLINE-INTAKE",
      "fresh-retry-key",
    );
    const declineAuthority = (state: OverlaySnapshot) =>
      state.authorityFingerprints.find(
        (row) => row.table === "LegacySignupDecline",
      );
    expect(declineAuthority(before.state)).toBeDefined();
    expect(declineAuthority(changedIntake.state)).not.toEqual(
      declineAuthority(before.state),
    );
    expect(declineAuthority(changedRetry.state)).toEqual(
      declineAuthority(before.state),
    );
    expect(JSON.stringify(before.state)).not.toContain(
      "PRIVATE-DECLINE-INTAKE",
    );
    const old = await snapshot(false);
    expect(declineAuthority(old.state)).toBeUndefined();
    expect(
      old.queries.some((sql) =>
        sql.includes('FROM public."LegacySignupDecline"'),
      ),
    ).toBe(false);
  });
  it("compares normalized restriction timestamps in read-only snapshots without clearing cutover blockers", async () => {
    const source = fixture({ restriction: new Date("2026-02-02T00:00:00Z") });
    const restored = fixture({ restriction: new Date("2026-02-01T00:00:00Z") });
    const report = await inspectSiteSecurityReconciliation(
      source.db,
      restored.db,
    );
    expect(
      report.comparison.find(({ table }) => table === "User")?.changed,
    ).toBe(true);
    expect(report.currentFingerprint).not.toBe(report.restoredFingerprint);
    expect(report.state).toBe(
      "BLOCKED_SECURITY_RECONCILIATION_AND_MANUAL_REVIEW",
    );
    expect(report.blockers).toContain(
      "REVIEW_MISSING_IDENTITIES_AND_FOREIGN_KEY_OWNERSHIP",
    );
    for (const { queries } of [source, restored]) {
      expect(queries[0]).toBe(
        "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
      );
      expect(queries.at(-1)).toBe("COMMIT");
      expect(queries.every((sql) => /^(BEGIN|SELECT|COMMIT)/.test(sql))).toBe(
        true,
      );
      expect(queries.some((sql) => sql.includes("SELECT *"))).toBe(false);
      expect(
        queries.some(
          (sql) =>
            /SELECT.*(?:email|passwordHash|tokenHash|codeHash)/s.test(sql) &&
            !sql.includes("count(*)"),
        ),
      ).toBe(false);
    }
  });

  it("equal snapshots remain blocked because equality never authorizes credential revival", async () => {
    const report = await inspectSiteSecurityReconciliation(
      fixture().db,
      fixture().db,
    );
    expect(report.comparison.every(({ changed }) => !changed)).toBe(true);
    expect(report.blockers).toContain(
      "INVALIDATE_ALL_RESTORED_PASSWORDS_SESSIONS_AND_CAPABILITIES",
    );
    expect(report.blockers).toContain(
      "ROTATE_AUTH_SECRET_OR_ESTABLISH_NONREUSABLE_SESSION_EPOCHS",
    );
    expect(JSON.stringify(report)).not.toContain('"synthetic"');
  });

  it("rolls back bounded failures before reading the restored database", async () => {
    for (const options of [{ tooLarge: true }, { fail: true }]) {
      const source = fixture(options);
      const restored = fixture();
      await expect(
        inspectSiteSecurityReconciliation(source.db, restored.db),
      ).rejects.toThrow();
      expect(source.queries.at(-1)).toBe("ROLLBACK");
      expect(restored.queries).toEqual([]);
    }
  });
});

function identitySnapshot(
  accounts: Record<string, unknown>[],
): OverlaySnapshot {
  return {
    identityVersion: 0,
    accounts: accounts.map((row) => ({
      email: `${row.id as string}@example.test`,
      sessionVersion: 0,
      refreshAuthorityRevision: 0,
      tutorId: null,
      studentId: null,
      personId: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      ...row,
    })),
    tables: {
      Tutor: [],
      Tutee: [],
      Person: [],
      AccountEmail: [],
      TutorProfileOwnership: [],
      StudentProfileOwnership: [],
    },
    schema: [],
    trigger: { definition: "synthetic-reviewed-trigger", tgenabled: "O" },
    capabilityFingerprints: [],
    referenceIdentities: {},
    authorityFingerprints: [],
  };
}
describe("reviewed security overlay contracts", () => {
  it("supports current-only account closure and backup-only quarantine without inventing profiles", () => {
    expect(() =>
      validateSecurityIdentityClosure(
        identitySnapshot([{ id: "current" }]),
        identitySnapshot([{ id: "backup" }]),
      ),
    ).not.toThrow();
    expect(() =>
      validateSecurityIdentityClosure(
        identitySnapshot([{ id: "current", tutorId: "missing" }]),
        identitySnapshot([]),
      ),
    ).toThrow("SECURITY_IDENTITY_CLOSURE_MISSING");
  });
  it("blocks contradictory retirement, identifier takeover, missing profile closure and epoch overflow", () => {
    expect(() =>
      validateSecurityIdentityClosure(
        identitySnapshot([{ id: "same", mergedIntoId: null }]),
        identitySnapshot([{ id: "same", mergedIntoId: "survivor" }]),
      ),
    ).toThrow("CONTRADICTORY_RETIRED_IDENTITY");
    expect(() =>
      validateSecurityIdentityClosure(
        identitySnapshot([{ id: "one", email: "taken@example.test" }]),
        identitySnapshot([{ id: "two", email: "taken@example.test" }]),
      ),
    ).toThrow("CONTRADICTORY_ACCOUNT_IDENTIFIER");
    const missing = identitySnapshot([]);
    missing.tables.Tutor = [{ id: "missing-profile" }];
    expect(() =>
      validateSecurityIdentityClosure(missing, identitySnapshot([])),
    ).toThrow("CURRENT_SECURITY_IDENTITY_NOT_IN_CHECKPOINT");
    expect(() =>
      validateSecurityIdentityClosure(
        identitySnapshot([{ id: "epoch", sessionVersion: 2147483647 }]),
        identitySnapshot([{ id: "epoch" }]),
      ),
    ).toThrow("RECOVERY_SECURITY_EPOCH_EXHAUSTED");
    expect(() =>
      validateSecurityIdentityClosure(
        identitySnapshot([{ id: "epoch", sessionVersion: 2000000000 }]),
        identitySnapshot([{ id: "epoch", sessionVersion: 1000000000 }]),
      ),
    ).not.toThrow();
  });
  it("requires a different bounded signing secret and persists only reviewed fingerprints", () => {
    const previous = "synthetic-previous-signing-secret-493",
      rotated = "synthetic-rotated-signing-secret-493";
    expect(() =>
      assertRotatedSigningSecrets({
        previousAuthSecret: previous,
        rotatedAuthSecret: previous,
      }),
    ).toThrow("RECOVERY_SIGNING_SECRET_MUST_ROTATE");
    const keys = assertRotatedSigningSecrets({
      previousAuthSecret: previous,
      rotatedAuthSecret: rotated,
    });
    expect(JSON.stringify(keys)).not.toContain(previous);
    expect(JSON.stringify(keys)).not.toContain(rotated);
    expect(() =>
      assertRotatedSigningSecrets(
        {
          previousAuthSecret: previous,
          rotatedAuthSecret: "different-but-still-long-signing-secret",
        },
        keys,
      ),
    ).toThrow("RECOVERY_SIGNING_SECRET_MISMATCH");
  });
});

function translationReceiptDatabase(
  options: {
    identity?: boolean;
    decline?: boolean;
    receipts?: Record<string, unknown>[];
    receiptPresent?: boolean;
    weakenGuard?: (table: ReceiptTable, guard: ReceiptGuardMetadata) => void;
  } = {},
) {
  const { identity = true, decline = true } = options;
  const metadata = reviewedRecoverySchemaMetadata;
  const baseColumns = identity
    ? decline
      ? metadata.identityLegacyDeclineColumns
      : metadata.identityColumns
    : decline
      ? metadata.legacyDeclineColumns
      : metadata.columns;
  const queries: string[] = [];
  const db: OperatorSql = {
    async query(sql, values) {
      queries.push(sql);
      if (sql.includes("information_schema"))
        return {
          rows: [
            ...baseColumns,
            ...(options.receiptPresent
              ? metadata.translationIntentReceiptColumns
              : []),
          ],
        };
      if (sql.includes("pg_enum")) return { rows: metadata.enums };
      if (sql.includes("receipt_guard_")) {
        const table = values?.[0] as ReceiptTable;
        if (table === "TranslationIntentReceipt" && !options.receiptPresent)
          throw new Error(
            "Guard read must skip a missing translation receipt table",
          );
        const guard = receiptGuardFixture(table);
        options.weakenGuard?.(table, guard);
        return {
          rows: sql.includes("receipt_guard_columns")
            ? guard.columns
            : sql.includes("receipt_guard_constraints")
              ? guard.constraints
              : guard.triggers,
        };
      }
      if (sql.includes("pg_trigger"))
        return {
          rows: [
            {
              tgenabled: "O",
              tgtype: 19,
              proname: "advance_account_session_version",
              definition: "synthetic-reviewed-trigger",
              function: "synthetic-reviewed-function",
            },
          ],
        };
      if (sql.includes('"TranslationIntentReceipt"')) {
        if (!options.receiptPresent)
          throw new Error("The older backup has no translation receipts");
        if (!/^SELECT\b/.test(sql))
          throw new Error("Terminal translation receipts must never be rewritten");
        return { rows: (options.receipts ?? []).map((row) => ({ row })) };
      }
      if (sql.includes("to_regclass"))
        return { rows: [{ dirty: false, maintenance: false }] };
      if (sql.includes("WITH bounded AS MATERIALIZED"))
        return { rows: [{ count: "0", fingerprint: "0".repeat(64) }] };
      if (sql.includes("count(*)")) return { rows: [{ count: "0" }] };
      return { rows: [] };
    },
    async close() {
      throw new Error("Caller owns the synthetic SQL connection");
    },
  };
  return { db, queries };
}

const acceptedTranslation = {
  actorId: "synthetic-private-translator",
  intentId: "00000000-0000-4000-8000-000000000654",
  protocolVersion: 1,
  status: "ACCEPTED",
  operation: "localization.setString",
  mode: "DRAFT",
  inputHash: "e".repeat(64),
  draftId: "synthetic-private-accepted-draft",
  cleared: false,
  createdAt: "2026-11-09T03:00:00.000Z",
};
const stoppedTranslation = {
  ...acceptedTranslation,
  intentId: "00000000-0000-4000-8000-000000000655",
  status: "STOPPED",
  operation: null,
  mode: null,
  inputHash: null,
  draftId: null,
  cleared: null,
};
const translationAuthority = (snapshot: OverlaySnapshot) =>
  snapshot.authorityFingerprints.find(
    (row) => row.table === "TranslationIntentReceipt",
  );

describe("translation terminal evidence in whole-site reconciliation", () => {
  it("inspects all schema combinations and skips catalog/row reads for absent ledgers", async () => {
    for (const identity of [false, true])
      for (const decline of [false, true])
        for (const receiptPresent of [false, true]) {
          const mock = translationReceiptDatabase({
            identity,
            decline,
            receiptPresent,
            receipts: [acceptedTranslation, stoppedTranslation],
          });
          const snapshot = await readReconciliationSnapshot(mock.db);
          expect(Boolean(translationAuthority(snapshot))).toBe(receiptPresent);
          expect(
            mock.queries.filter((sql) => sql.includes("receipt_guard_columns")),
          ).toHaveLength(Number(receiptPresent));
          if (!receiptPresent)
            expect(
              mock.queries.some((sql) =>
                sql.includes('"TranslationIntentReceipt"'),
              ),
            ).toBe(false);
          expect(mock.queries.every(isReadOnlySnapshotQuery)).toBe(true);
        }
  });

  it.each([
    ["actorId", "synthetic-private-different-actor"],
    ["intentId", "00000000-0000-4000-8000-000000000656"],
    ["protocolVersion", 2],
    ["status", "STOPPED"],
    ["operation", "home.setContent"],
    ["mode", "PUBLISH"],
    ["inputHash", "f".repeat(64)],
    ["draftId", "synthetic-different-draft"],
    ["cleared", true],
    ["createdAt", "2026-11-09T04:00:00.000Z"],
  ])(
    "hashes every receipt field (%s) and refuses changed evidence before either overlay direction",
    async (field, value) => {
      const original = await readReconciliationSnapshot(
        translationReceiptDatabase({
          receiptPresent: true,
          receipts: [acceptedTranslation],
        }).db,
      );
      const changed = await readReconciliationSnapshot(
        translationReceiptDatabase({
          receiptPresent: true,
          receipts: [{ ...acceptedTranslation, [String(field)]: value }],
        }).db,
      );
      expect(translationAuthority(original)).not.toEqual(
        translationAuthority(changed),
      );
      for (const [current, restored] of [
        [original, changed],
        [changed, original],
      ] as const)
        expect(() => validateSecurityIdentityClosure(current, restored)).toThrow(
          "CURRENT_AUTHORITY_REQUIRES_DOMAIN_RECONCILIATION",
        );
    },
  );

  it("refuses a missing accepted/stop row or entire optional table in either direction", async () => {
    const original = await readReconciliationSnapshot(
      translationReceiptDatabase({
        receiptPresent: true,
        receipts: [acceptedTranslation, stoppedTranslation],
      }).db,
    );
    for (const receipts of [[acceptedTranslation], [stoppedTranslation], []]) {
      const missing = await readReconciliationSnapshot(
        translationReceiptDatabase({ receiptPresent: true, receipts }).db,
      );
      for (const [current, restored] of [
        [original, missing],
        [missing, original],
      ] as const)
        expect(() => validateSecurityIdentityClosure(current, restored)).toThrow(
          "CURRENT_AUTHORITY_REQUIRES_DOMAIN_RECONCILIATION",
        );
    }
    const absent = await readReconciliationSnapshot(
      translationReceiptDatabase().db,
    );
    for (const [current, restored] of [
      [original, absent],
      [absent, original],
    ] as const)
      expect(() => validateSecurityIdentityClosure(current, restored)).toThrow(
        "RECOVERY_SCHEMA_MISMATCH",
      );
  });

  it("refuses equal-but-weakened TranslationIntentReceipt guards before either direction can write", async () => {
    for (const weaken of [
      (guard: ReceiptGuardMetadata) => {
        guard.triggers[0]!.enabled = "D";
      },
      (guard: ReceiptGuardMetadata) => {
        guard.triggers[0]!.body = "BEGIN RETURN OLD; END";
      },
      (guard: ReceiptGuardMetadata) => {
        guard.constraints[0]!.key_columns = ["inputHash"];
      },
      (guard: ReceiptGuardMetadata) => {
        guard.columns[0]!.not_null = false;
      },
      (guard: ReceiptGuardMetadata) => {
        guard.constraints[0]!.index_opclasses = ["unreviewed.custom_text_ops"];
      },
      (guard: ReceiptGuardMetadata) => {
        guard.constraints[0]!.index_collations = ["pg_catalog.C"];
      },
      (guard: ReceiptGuardMetadata) => {
        const binding = guard.constraints.find(
          (row) => row.name === "translation_intent_receipt_binding",
        )!;
        binding.expression = `${String(binding.expression)} OR true`;
      },
    ]) {
      for (const [weakenSource, weakenRestored] of [
        [true, true],
        [true, false],
        [false, true],
      ]) {
        const fixtures = [weakenSource, weakenRestored].map((bad) =>
          translationReceiptDatabase({
            receiptPresent: true,
            receipts: [acceptedTranslation],
            weakenGuard: (_name, guard) => {
              if (bad) weaken(guard);
            },
          }),
        );
        const source = fixtures[0]!;
        const target = fixtures[1]!;
        const reconcile = async () => {
          const current = await readReconciliationSnapshot(source.db);
          const restored = await readReconciliationSnapshot(target.db);
          validateSecurityIdentityClosure(current, restored);
          return reconcileSecuritySnapshot(target.db, current, restored);
        };
        await expect(reconcile()).rejects.toThrow(
          "UNREVIEWED_RECEIPT_GUARD_METADATA",
        );
        for (const mock of fixtures)
          expect(mock.queries.every(isReadOnlySnapshotQuery)).toBe(true);
      }
    }
  });

  it("keeps matching accepted/stop rows and guard digests out of overlays, expiry and exported private values", async () => {
    const first = translationReceiptDatabase({
      receiptPresent: true,
      receipts: [acceptedTranslation, stoppedTranslation],
    });
    const second = translationReceiptDatabase({
      receiptPresent: true,
      receipts: [acceptedTranslation, stoppedTranslation],
    });
    const original = await readReconciliationSnapshot(first.db);
    const restored = await readReconciliationSnapshot(second.db);
    const fingerprint: unknown = expect.stringMatching(/^[a-f0-9]{64}$/);
    expect(
      original.authorityFingerprints.filter((row) =>
        String(row.table).endsWith(":guard"),
      ),
    ).toEqual([{ table: "TranslationIntentReceipt:guard", fingerprint }]);
    for (const value of [
      acceptedTranslation.actorId,
      acceptedTranslation.intentId,
      stoppedTranslation.intentId,
      acceptedTranslation.inputHash,
      acceptedTranslation.draftId,
      acceptedTranslation.createdAt,
    ])
      expect(JSON.stringify(original)).not.toContain(value);
    expect(original.tables.TranslationIntentReceipt).toBeUndefined();
    expect(
      original.capabilityFingerprints.some(
        (row) => row.table === "TranslationIntentReceipt",
      ),
    ).toBe(false);
    expect(() =>
      validateSecurityIdentityClosure(original, restored),
    ).not.toThrow();
    const applied = await reconcileSecuritySnapshot(
      second.db,
      original,
      restored,
    );
    const rolledBack = await reconcileSecuritySnapshot(
      first.db,
      applied.finalState,
      original,
    );
    expect(translationAuthority(applied.finalState)).toEqual(
      translationAuthority(original),
    );
    expect(translationAuthority(rolledBack.finalState)).toEqual(
      translationAuthority(original),
    );
    for (const mock of [first, second])
      expect(
        mock.queries
          .filter((sql) => sql.includes('"TranslationIntentReceipt"'))
          .every((sql) => /^SELECT\b/.test(sql)),
      ).toBe(true);
  });

  it("refuses an oversized receipt ledger instead of pruning permanent replay/stop evidence", async () => {
    const mock = translationReceiptDatabase({
      receiptPresent: true,
      receipts: Array.from({ length: 10_001 }, (_, index) => ({
        ...stoppedTranslation,
        intentId: `synthetic-${index}`,
      })),
    });
    await expect(readReconciliationSnapshot(mock.db)).rejects.toThrow(
      "SECURITY_MANIFEST_TOO_LARGE",
    );
  });
});

const tuteeExcuseSchemaColumns = [
  {
    table_name: "ProgramSettings",
    column_name: "cardAppealWindowSchoolDays",
    udt_name: "int4",
  },
  {
    table_name: "ProgramSettings",
    column_name: "meetingExcuseCutoffMinutes",
    udt_name: "int4",
  },
  {
    table_name: "ProgramSettings",
    column_name: "optOutCooldownDays",
    udt_name: "int4",
  },
  {
    table_name: "ProgramSettings",
    column_name: "sessionResponseWindowHours",
    udt_name: "int4",
  },
  {
    table_name: "ProgramSettings",
    column_name: "signupVerificationWindowDays",
    udt_name: "int4",
  },
  {
    table_name: "ProgramSettings",
    column_name: "subjectDropCooldownDays",
    udt_name: "int4",
  },
  {
    table_name: "ProgramSettings",
    column_name: "timingIntervalsVersion",
    udt_name: "int4",
  },
  {
    table_name: "ProgramSettings",
    column_name: "tuteeConsecutiveExcuseAlertThreshold",
    udt_name: "int4",
  },
  {
    table_name: "ProgramSettings",
    column_name: "tuteeSessionExcuseCutoffHours",
    udt_name: "int4",
  },
  {
    table_name: "SessionTuteeExcuse",
    column_name: "adminAlertedAt",
    udt_name: "timestamp",
  },
  {
    table_name: "SessionTuteeExcuse",
    column_name: "cancelledAt",
    udt_name: "timestamp",
  },
  {
    table_name: "SessionTuteeExcuse",
    column_name: "cohortId",
    udt_name: "text",
  },
  { table_name: "SessionTuteeExcuse", column_name: "id", udt_name: "text" },
  { table_name: "SessionTuteeExcuse", column_name: "isLate", udt_name: "bool" },
  { table_name: "SessionTuteeExcuse", column_name: "reason", udt_name: "text" },
  {
    table_name: "SessionTuteeExcuse",
    column_name: "reviewedAt",
    udt_name: "timestamp",
  },
  {
    table_name: "SessionTuteeExcuse",
    column_name: "reviewedById",
    udt_name: "text",
  },
  {
    table_name: "SessionTuteeExcuse",
    column_name: "reviewNote",
    udt_name: "text",
  },
  {
    table_name: "SessionTuteeExcuse",
    column_name: "status",
    udt_name: "SessionTuteeExcuseStatus",
  },
  {
    table_name: "SessionTuteeExcuse",
    column_name: "submittedAt",
    udt_name: "timestamp",
  },
  {
    table_name: "SessionTuteeExcuse",
    column_name: "submittedById",
    udt_name: "text",
  },
  {
    table_name: "SessionTuteeExcuse",
    column_name: "tuteeId",
    udt_name: "text",
  },
  {
    table_name: "SessionTuteeExcuse",
    column_name: "updatedAt",
    udt_name: "timestamp",
  },
  {
    table_name: "SessionTuteeExcuse",
    column_name: "version",
    udt_name: "int4",
  },
];
const tuteeExcuseEnums = [
  { type_name: "SessionTuteeExcuseStatus", enum_label: "APPROVED" },
  { type_name: "SessionTuteeExcuseStatus", enum_label: "CANCELLED" },
  { type_name: "SessionTuteeExcuseStatus", enum_label: "EXCUSED" },
  { type_name: "SessionTuteeExcuseStatus", enum_label: "PENDING_TUTOR" },
  { type_name: "SessionTuteeExcuseStatus", enum_label: "REJECTED" },
];
const sampleExcuse = {
  id: "excuse-1394",
  cohortId: "cohort-1",
  tuteeId: "tutee-1",
  submittedById: "user-student-1",
  status: "EXCUSED",
  isLate: false,
  reason: "PRIVATE-EXCUSE-REASON-1394",
  submittedAt: "2026-12-17T08:00:00.000Z",
  reviewedAt: null,
  reviewedById: null,
  reviewNote: "PRIVATE-EXCUSE-REVIEW-NOTE-1394",
  cancelledAt: null,
  adminAlertedAt: null,
  version: 1,
  updatedAt: "2026-12-17T08:00:00.000Z",
};

function excuseReconcileDatabase(
  options: {
    base?: typeof reviewedRecoverySchemaMetadata.columns;
    excusePresent?: boolean;
    excuses?: Record<string, unknown>[];
  } = {},
) {
  const metadata = reviewedRecoverySchemaMetadata;
  const baseColumns = options.base ?? metadata.identityLegacyDeclineColumns;
  const queries: string[] = [];
  const db: OperatorSql = {
    async query(sql) {
      queries.push(sql);
      if (sql.includes("information_schema")) {
        return {
          rows: [
            ...baseColumns,
            ...(options.excusePresent ? tuteeExcuseSchemaColumns : []),
          ],
        };
      }
      if (sql.includes("pg_enum")) {
        return {
          rows: [
            ...metadata.enums,
            ...(options.excusePresent ? tuteeExcuseEnums : []),
          ],
        };
      }
      if (sql.includes("pg_trigger")) {
        return {
          rows: [
            {
              tgenabled: "O",
              tgtype: 19,
              proname: "advance_account_session_version",
              definition: "synthetic-reviewed-trigger",
              function: "synthetic-reviewed-function",
            },
          ],
        };
      }
      if (sql.includes('"SessionTuteeExcuse"')) {
        if (!options.excusePresent)
          throw new Error("Older backup does not have SessionTuteeExcuse");
        if (!/^SELECT\b/.test(sql))
          throw new Error("SessionTuteeExcuse must only be read during snapshot");
        return { rows: (options.excuses ?? []).map((row) => ({ row })) };
      }
      if (sql.includes("WITH bounded AS MATERIALIZED"))
        return { rows: [{ count: "0", fingerprint: "0".repeat(64) }] };
      if (sql.includes("count(*)")) return { rows: [{ count: "0" }] };
      return { rows: [] };
    },
    async close() {
      throw new Error("Caller owns the synthetic SQL connection");
    },
  };
  return { db, queries };
}

const excuseAuthority = (snapshot: OverlaySnapshot) =>
  snapshot.authorityFingerprints.find(
    (row) => row.table === "SessionTuteeExcuse",
  );

describe("SessionTuteeExcuse authority in whole-site reconciliation (#1394)", () => {
  it("lists SessionTuteeExcuse in DIVERGENCE_AUTHORITIES with unique catalog-backed table names", () => {
    expect(DIVERGENCE_AUTHORITIES).toContain("SessionTuteeExcuse");
    expect(new Set(DIVERGENCE_AUTHORITIES).size).toBe(
      DIVERGENCE_AUTHORITIES.length,
    );
    for (const table of DIVERGENCE_AUTHORITIES) {
      expect(RECORD_PRIMARY_KEYS).toHaveProperty(table);
    }
  });

  it("skips SessionTuteeExcuse on reviewed older schemas without the table and fingerprints it when present", async () => {
    const metadata = reviewedRecoverySchemaMetadata;
    for (const base of [
      metadata.columns,
      metadata.identityColumns,
      metadata.legacyDeclineColumns,
      metadata.identityLegacyDeclineColumns,
    ]) {
      const legacy = excuseReconcileDatabase({ base, excusePresent: false });
      const legacySnapshot = await readReconciliationSnapshot(legacy.db);
      expect(excuseAuthority(legacySnapshot)).toBeUndefined();
      expect(
        legacy.queries.some((sql) =>
          sql.includes('FROM public."SessionTuteeExcuse"'),
        ),
      ).toBe(false);

      const upgraded = excuseReconcileDatabase({
        base,
        excusePresent: true,
        excuses: [sampleExcuse],
      });
      const upgradedSnapshot = await readReconciliationSnapshot(upgraded.db);
      const fingerprint: unknown = expect.stringMatching(/^[a-f0-9]{64}$/);
      expect(excuseAuthority(upgradedSnapshot)).toEqual({
        table: "SessionTuteeExcuse",
        fingerprint,
      });
      expect(JSON.stringify(upgradedSnapshot)).not.toContain(
        sampleExcuse.reason,
      );
      expect(JSON.stringify(upgradedSnapshot)).not.toContain(
        sampleExcuse.reviewNote,
      );
      expect(upgraded.queries.every(isReadOnlySnapshotQuery)).toBe(true);
    }
  });

  it.each([
    ["status", "REJECTED"],
    ["isLate", true],
    ["reason", "Changed synthetic excuse reason"],
    ["submittedById", "user-student-2"],
    ["reviewedById", "user-tutor-1"],
    ["reviewNote", "Changed synthetic review note"],
    ["cancelledAt", "2026-12-17T09:00:00.000Z"],
    ["adminAlertedAt", "2026-12-17T10:00:00.000Z"],
    ["version", 2],
  ])(
    "triggers CURRENT_AUTHORITY_REQUIRES_DOMAIN_RECONCILIATION when SessionTuteeExcuse.%s diverges",
    async (field, value) => {
      const original = await readReconciliationSnapshot(
        excuseReconcileDatabase({
          excusePresent: true,
          excuses: [sampleExcuse],
        }).db,
      );
      const identical = await readReconciliationSnapshot(
        excuseReconcileDatabase({
          excusePresent: true,
          excuses: [{ ...sampleExcuse }],
        }).db,
      );
      expect(() =>
        validateSecurityIdentityClosure(original, identical),
      ).not.toThrow();

      const mutated = await readReconciliationSnapshot(
        excuseReconcileDatabase({
          excusePresent: true,
          excuses: [{ ...sampleExcuse, [String(field)]: value }],
        }).db,
      );
      expect(excuseAuthority(original)).not.toEqual(excuseAuthority(mutated));
      for (const [current, restored] of [
        [original, mutated],
        [mutated, original],
      ] as const) {
        expect(() => validateSecurityIdentityClosure(current, restored)).toThrow(
          "CURRENT_AUTHORITY_REQUIRES_DOMAIN_RECONCILIATION",
        );
      }
    },
  );

  it("rejects missing/added SessionTuteeExcuse rows, cross-schema mismatch, and oversized tables", async () => {
    const withRow = await readReconciliationSnapshot(
      excuseReconcileDatabase({
        excusePresent: true,
        excuses: [sampleExcuse],
      }).db,
    );
    const empty = await readReconciliationSnapshot(
      excuseReconcileDatabase({
        excusePresent: true,
        excuses: [],
      }).db,
    );
    for (const [current, restored] of [
      [withRow, empty],
      [empty, withRow],
    ] as const) {
      expect(() => validateSecurityIdentityClosure(current, restored)).toThrow(
        "CURRENT_AUTHORITY_REQUIRES_DOMAIN_RECONCILIATION",
      );
    }

    const absentTable = await readReconciliationSnapshot(
      excuseReconcileDatabase({ excusePresent: false }).db,
    );
    for (const [current, restored] of [
      [withRow, absentTable],
      [absentTable, withRow],
    ] as const) {
      expect(() => validateSecurityIdentityClosure(current, restored)).toThrow(
        "RECOVERY_SCHEMA_MISMATCH",
      );
    }

    const oversized = excuseReconcileDatabase({
      excusePresent: true,
      excuses: Array.from({ length: 10_001 }, (_, idx) => ({
        ...sampleExcuse,
        id: `excuse-${idx}`,
      })),
    });
    await expect(readReconciliationSnapshot(oversized.db)).rejects.toThrow(
      "SECURITY_MANIFEST_TOO_LARGE",
    );
  });

  it("rejects capability tables exceeding 10000 rows from the single-pass bounded CTE", async () => {
    const metadata = reviewedRecoverySchemaMetadata;
    const db: OperatorSql = {
      async query(sql) {
        if (sql.includes("information_schema"))
          return { rows: metadata.identityLegacyDeclineColumns };
        if (sql.includes("pg_enum")) return { rows: metadata.enums };
        if (sql.includes("pg_trigger"))
          return {
            rows: [
              {
                tgenabled: "O",
                tgtype: 19,
                proname: "advance_account_session_version",
                definition: "synthetic-reviewed-trigger",
                function: "synthetic-reviewed-function",
              },
            ],
          };
        if (sql.includes("WITH bounded AS MATERIALIZED")) {
          if (sql.includes('FROM public."PasswordResetToken"'))
            return { rows: [{ count: "10001", fingerprint: null }] };
          return {
            rows: [{ count: "0", fingerprint: EMPTY_CAPABILITY_FINGERPRINT }],
          };
        }
        return { rows: [] };
      },
      async close() {
        throw new Error("Caller owns the synthetic SQL connection");
      },
    };
    await expect(readReconciliationSnapshot(db)).rejects.toThrow(
      "SECURITY_MANIFEST_TOO_LARGE",
    );
  });

  it("excludes only pg_stat_statements extension-owned views when inspecting public schema columns", async () => {
    const metadata = reviewedRecoverySchemaMetadata;
    const schemaQueries: string[] = [];
    const db: OperatorSql = {
      async query(sql) {
        if (sql.includes("information_schema.columns")) {
          schemaQueries.push(sql);
          return { rows: metadata.identityLegacyDeclineColumns };
        }
        if (sql.includes("pg_enum")) return { rows: metadata.enums };
        if (sql.includes("pg_trigger"))
          return {
            rows: [
              {
                tgenabled: "O",
                tgtype: 19,
                proname: "advance_account_session_version",
                definition: "synthetic-reviewed-trigger",
                function: "synthetic-reviewed-function",
              },
            ],
          };
        if (sql.includes("WITH bounded AS MATERIALIZED")) {
          return {
            rows: [{ count: "0", fingerprint: EMPTY_CAPABILITY_FINGERPRINT }],
          };
        }
        if (sql.includes("count(*)")) return { rows: [{ count: "0" }] };
        return { rows: [] };
      },
      async close() {
        throw new Error("Caller owns the synthetic SQL connection");
      },
    };
    await readReconciliationSnapshot(db);
    await inspectSiteSecurityReconciliation(db, db);
    expect(schemaQueries).toHaveLength(3);
    for (const sql of schemaQueries) {
      expect(sql).toContain("pg_catalog.pg_depend");
      expect(sql).toContain("d.classid='pg_catalog.pg_class'::regclass");
      expect(sql).toContain("d.refclassid='pg_catalog.pg_extension'::regclass");
      expect(sql).toContain("d.deptype='e'");
      expect(sql).toContain("c.relkind='v'");
      expect(sql).toContain(
        "c.relname IN ('pg_stat_statements','pg_stat_statements_info')",
      );
      expect(sql).toContain("e.extname='pg_stat_statements'");
    }
  });
});
