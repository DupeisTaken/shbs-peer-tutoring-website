import { describe, expect, it } from "vitest";
import {
  assertReviewedRecoverySchema,
  reviewedRecoverySchemaMetadata,
} from "./operator-schema";

const schemaMetadata = reviewedRecoverySchemaMetadata;
const optionalNotificationLock = {
  table_name: "ProgramSettings",
  column_name: "notificationLocks",
  udt_name: "jsonb",
};

function reviewedSchemaPhases() {
  const versions = [
    {
      columns: schemaMetadata.columns,
      identityVersion: 0,
      legacySignupDecline: false,
    },
    {
      columns: schemaMetadata.identityColumns,
      identityVersion: 1,
      legacySignupDecline: false,
    },
    {
      columns: schemaMetadata.legacyDeclineColumns,
      identityVersion: 0,
      legacySignupDecline: true,
    },
    {
      columns: schemaMetadata.identityLegacyDeclineColumns,
      identityVersion: 1,
      legacySignupDecline: true,
    },
  ];
  return versions.flatMap(({ columns, ...expected }) => {
    const beforeHistory = columns.filter(
      (column) => column.table_name !== "ProgramCalendarPolicyRevision",
    );
    const beforePolicy = beforeHistory.filter(
      (column) =>
        !(
          column.table_name === "ProgramCalendarDay" &&
          column.column_name === "schedulingEffect"
        ) &&
        !(
          column.table_name === "SessionPlanParticipant" &&
          column.column_name === "tutoringPauseSuppressed"
        ),
    );
    return [columns, beforeHistory, beforePolicy].flatMap((phase) =>
      [false, true].flatMap((withLabels) =>
        [false, true].map((withLocks) => ({
          expected,
          columns: [
            ...phase.filter(
              (column) =>
                withLabels ||
                column.table_name !== "SchoolHoursSchedule" ||
                column.column_name !== "recipientLabels",
            ),
            ...(withLocks ? [optionalNotificationLock] : []),
          ],
        })),
      ),
    );
  });
}

describe("static operator recovery schema review", () => {
  it("composes complete optional language, import and translation-intent bundles across every reviewed policy and identity phase", () => {
    expect(schemaMetadata.emailLocaleColumns).toHaveLength(10);
    expect(schemaMetadata.importProvenanceColumns).toHaveLength(3);
    expect(schemaMetadata.translationIntentReceiptColumns).toHaveLength(10);
    for (const { columns, expected } of reviewedSchemaPhases())
      for (const withLocale of [false, true])
        for (const withProvenance of [false, true])
          for (const withTranslation of [false, true])
            expect(
              assertReviewedRecoverySchema(
                [
                  ...columns,
                  ...(withLocale ? schemaMetadata.emailLocaleColumns : []),
                  ...(withProvenance
                    ? schemaMetadata.importProvenanceColumns
                    : []),
                  ...(withTranslation
                    ? schemaMetadata.translationIntentReceiptColumns
                    : []),
                ],
                schemaMetadata.enums,
              ),
            ).toEqual({
              emailLocale: withLocale,
              ...expected,
            });
  });
  it("refuses incomplete, duplicated, mistyped and widened optional bundles in every reviewed phase", () => {
    const bundles = [
      schemaMetadata.emailLocaleColumns,
      schemaMetadata.importProvenanceColumns,
    ];
    for (const { columns } of reviewedSchemaPhases())
      for (const [index, bundle] of bundles.entries()) {
        const companion = bundles[1 - index]!;
        const invalidBundles = [
          ...bundle.map((_, omitted) =>
            bundle.filter((__, position) => position !== omitted),
          ),
          ...bundle.map((_, changed) =>
            bundle.map((column, position) =>
              position === changed ? { ...column, udt_name: "jsonb" } : column,
            ),
          ),
          ...bundle.map((column) => [...bundle, column]),
          [
            ...bundle,
            {
              table_name: "ImportedRecordProvenance",
              column_name: "liveAuthority",
              udt_name: "bool",
            },
          ],
          [
            ...bundle,
            {
              table_name: "SchoolHoursSchedule",
              column_name: "emailLocale",
              udt_name: "text",
            },
          ],
          [
            ...bundle,
            {
              table_name: "UnreviewedGrant",
              column_name: "tokenHash",
              udt_name: "text",
            },
          ],
        ];
        for (const optionalCompanion of [[], companion])
          for (const invalid of invalidBundles)
            expect(() =>
              assertReviewedRecoverySchema(
                [...columns, ...optionalCompanion, ...invalid],
                schemaMetadata.enums,
              ),
            ).toThrow("UNREVIEWED_PUBLIC_RECOVERY_SCHEMA");
      }
  });
  it("refuses incomplete, duplicated, mistyped and widened TranslationIntentReceipt columns across reviewed schemas", () => {
    const receipt = schemaMetadata.translationIntentReceiptColumns;
    for (const base of [
      schemaMetadata.columns,
      schemaMetadata.legacyDeclineColumns,
      schemaMetadata.identityColumns,
      schemaMetadata.identityLegacyDeclineColumns,
    ]) {
      expect(
        assertReviewedRecoverySchema([...base, ...receipt], schemaMetadata.enums),
      ).toEqual(assertReviewedRecoverySchema(base, schemaMetadata.enums));
      for (const invalid of [
        receipt.slice(1),
        [...receipt, receipt[0]!],
        [
          ...receipt,
          {
            table_name: "TranslationIntentReceipt",
            column_name: "privateBody",
            udt_name: "jsonb",
          },
        ],
        receipt.map((row) =>
          row.column_name === "intentId" ? { ...row, udt_name: "uuid" } : row,
        ),
        receipt.map((row) =>
          row.column_name === "cleared" ? { ...row, udt_name: "text" } : row,
        ),
      ]) {
        expect(() =>
          assertReviewedRecoverySchema([...base, ...invalid], schemaMetadata.enums),
        ).toThrow("UNREVIEWED_PUBLIC_RECOVERY_SCHEMA");
      }
    }
  });
  it("keeps notification-lock compatibility independent from reviewed history, labels and complete archive provenance", () => {
    const metadata = reviewedRecoverySchemaMetadata;
    const notificationLock = {
      table_name: "ProgramSettings",
      column_name: "notificationLocks",
      udt_name: "jsonb",
    };
    for (const columns of [
      metadata.columns,
      metadata.identityColumns,
      metadata.legacyDeclineColumns,
      metadata.identityLegacyDeclineColumns,
    ]) {
      const expected = assertReviewedRecoverySchema(columns, metadata.enums);
      const beforeHistory = columns.filter(
        (column) => column.table_name !== "ProgramCalendarPolicyRevision",
      );
      const beforePolicy = beforeHistory.filter(
        (column) =>
          !(
            column.table_name === "ProgramCalendarDay" &&
            column.column_name === "schedulingEffect"
          ) &&
          !(
            column.table_name === "SessionPlanParticipant" &&
            column.column_name === "tutoringPauseSuppressed"
          ),
      );
      for (const phase of [columns, beforeHistory, beforePolicy])
        for (const withLabels of [true, false]) {
          const labeled = withLabels
            ? phase
            : phase.filter(
                (column) =>
                  column.table_name !== "SchoolHoursSchedule" ||
                  column.column_name !== "recipientLabels",
              );
          for (const notificationColumns of [[], [notificationLock]])
            for (const provenance of [[], metadata.importProvenanceColumns])
              expect(
                assertReviewedRecoverySchema(
                  [...labeled, ...notificationColumns, ...provenance],
                  metadata.enums,
                ),
              ).toEqual(expected);
          const combined = [
            ...labeled,
            notificationLock,
            ...metadata.importProvenanceColumns,
          ];
          for (const invalid of [
            [...combined, notificationLock],
            [
              ...labeled,
              { ...notificationLock, udt_name: "text" },
              ...metadata.importProvenanceColumns,
            ],
            [
              ...labeled,
              notificationLock,
              ...metadata.importProvenanceColumns.slice(1),
            ],
            [
              ...combined,
              {
                table_name: "ProgramSettings",
                column_name: "unreviewedPolicy",
                udt_name: "jsonb",
              },
            ],
          ])
            expect(() =>
              assertReviewedRecoverySchema(invalid, metadata.enums),
            ).toThrow("UNREVIEWED_PUBLIC_RECOVERY_SCHEMA");
        }
    }
  });
  it("composes reviewed policy phases, recipient labels and archive provenance without hiding malformed boundaries", () => {
    const metadata = reviewedRecoverySchemaMetadata;
    for (const columns of [
      metadata.columns,
      metadata.identityColumns,
      metadata.legacyDeclineColumns,
      metadata.identityLegacyDeclineColumns,
    ]) {
      const expected = assertReviewedRecoverySchema(columns, metadata.enums);
      const beforeHistory = columns.filter(
        (column) => column.table_name !== "ProgramCalendarPolicyRevision",
      );
      const beforePolicy = beforeHistory.filter(
        (column) =>
          !(
            column.table_name === "ProgramCalendarDay" &&
            column.column_name === "schedulingEffect"
          ) &&
          !(
            column.table_name === "SessionPlanParticipant" &&
            column.column_name === "tutoringPauseSuppressed"
          ),
      );
      for (const phase of [columns, beforeHistory, beforePolicy]) {
        for (const withLabels of [true, false]) {
          const labeled = withLabels
            ? phase
            : phase.filter(
                (column) =>
                  column.table_name !== "SchoolHoursSchedule" ||
                  column.column_name !== "recipientLabels",
              );
          for (const provenance of [[], metadata.importProvenanceColumns])
            expect(
              assertReviewedRecoverySchema(
                [...labeled, ...provenance],
                metadata.enums,
              ),
            ).toEqual(expected);
          expect(() =>
            assertReviewedRecoverySchema(
              [...labeled, ...metadata.importProvenanceColumns.slice(1)],
              metadata.enums,
            ),
          ).toThrow("UNREVIEWED_PUBLIC_RECOVERY_SCHEMA");
          expect(() =>
            assertReviewedRecoverySchema(
              [
                ...labeled,
                ...metadata.importProvenanceColumns,
                {
                  table_name: "SchoolHoursSchedule",
                  column_name: "recipientGrant",
                  udt_name: "text",
                },
              ],
              metadata.enums,
            ),
          ).toThrow("UNREVIEWED_PUBLIC_RECOVERY_SCHEMA");
          const wrongLabelType = labeled.filter(
            (column) =>
              column.table_name !== "SchoolHoursSchedule" ||
              column.column_name !== "recipientLabels",
          );
          expect(() =>
            assertReviewedRecoverySchema(
              [
                ...wrongLabelType,
                ...metadata.importProvenanceColumns,
                {
                  table_name: "SchoolHoursSchedule",
                  column_name: "recipientLabels",
                  udt_name: "text",
                },
              ],
              metadata.enums,
            ),
          ).toThrow("UNREVIEWED_PUBLIC_RECOVERY_SCHEMA");
        }
      }
    }
  });
  it("reviews tutoring policy columns together while retaining complete older backups", () => {
    const { columns, enums } = reviewedRecoverySchemaMetadata;
    const old = columns.filter(
      (row) =>
        row.table_name !== "ProgramCalendarPolicyRevision" &&
        !(
          row.table_name === "ProgramCalendarDay" &&
          row.column_name === "schedulingEffect"
        ) &&
        !(
          row.table_name === "SessionPlanParticipant" &&
          row.column_name === "tutoringPauseSuppressed"
        ),
    );
    for (const provenance of [
      [],
      reviewedRecoverySchemaMetadata.importProvenanceColumns,
    ]) {
      expect(() =>
        assertReviewedRecoverySchema([...old, ...provenance], enums),
      ).not.toThrow();
      expect(() =>
        assertReviewedRecoverySchema(
          [
            ...columns.filter(
              (row) => row.table_name !== "ProgramCalendarPolicyRevision",
            ),
            ...provenance,
          ],
          enums,
        ),
      ).not.toThrow();
      expect(() =>
        assertReviewedRecoverySchema(
          [
            ...columns.filter(
              (row) =>
                !(
                  row.table_name === "ProgramCalendarPolicyRevision" &&
                  row.column_name === "effectiveAt"
                ),
            ),
            ...provenance,
          ],
          enums,
        ),
      ).toThrow("UNREVIEWED_PUBLIC_RECOVERY_SCHEMA");
      expect(() =>
        assertReviewedRecoverySchema(
          [
            ...columns.filter(
              (row) =>
                !(
                  row.table_name === "ProgramCalendarDay" &&
                  row.column_name === "schedulingEffect"
                ),
            ),
            ...provenance,
          ],
          enums,
        ),
      ).toThrow("UNREVIEWED_PUBLIC_RECOVERY_SCHEMA");
    }
  });
  it("accepts complete import-boundary metadata across reviewed schema versions and refuses partial or widened tables", () => {
    const metadata = reviewedRecoverySchemaMetadata;
    for (const columns of [
      metadata.columns,
      metadata.identityColumns,
      metadata.legacyDeclineColumns,
      metadata.identityLegacyDeclineColumns,
    ]) {
      expect(() =>
        assertReviewedRecoverySchema(
          [...columns, ...metadata.importProvenanceColumns],
          metadata.enums,
        ),
      ).not.toThrow();
      expect(() =>
        assertReviewedRecoverySchema(
          [...columns, ...metadata.importProvenanceColumns.slice(1)],
          metadata.enums,
        ),
      ).toThrow("UNREVIEWED_PUBLIC_RECOVERY_SCHEMA");
    }
    expect(() =>
      assertReviewedRecoverySchema(
        [
          ...metadata.columns,
          ...metadata.importProvenanceColumns,
          {
            table_name: "ImportedRecordProvenance",
            column_name: "liveAuthority",
            udt_name: "bool",
          },
        ],
        metadata.enums,
      ),
    ).toThrow("UNREVIEWED_PUBLIC_RECOVERY_SCHEMA");
  });
  it("accepts complete archive-provenance receipt metadata across reviewed schema versions and refuses partial or widened tables", () => {
    const metadata = reviewedRecoverySchemaMetadata;
    for (const columns of [
      metadata.columns,
      metadata.identityColumns,
      metadata.legacyDeclineColumns,
      metadata.identityLegacyDeclineColumns,
    ]) {
      expect(() =>
        assertReviewedRecoverySchema(
          [
            ...columns,
            ...metadata.importProvenanceColumns,
            ...metadata.archiveProvenanceReceiptColumns,
          ],
          metadata.enums,
        ),
      ).not.toThrow();
      expect(() =>
        assertReviewedRecoverySchema(
          [
            ...columns,
            ...metadata.importProvenanceColumns,
            ...metadata.archiveProvenanceReceiptColumns.slice(1),
          ],
          metadata.enums,
        ),
      ).toThrow("UNREVIEWED_PUBLIC_RECOVERY_SCHEMA");
    }
    expect(() =>
      assertReviewedRecoverySchema(
        [
          ...metadata.columns,
          ...metadata.archiveProvenanceReceiptColumns,
          {
            table_name: "ArchiveProvenanceReceipt",
            column_name: "bypassToken",
            udt_name: "text",
          },
        ],
        metadata.enums,
      ),
    ).toThrow("UNREVIEWED_PUBLIC_RECOVERY_SCHEMA");
  });
  it("accepts the reviewed catalog and refuses a matching-but-unreviewed bearer table or column", () => {
    const { columns, enums } = reviewedRecoverySchemaMetadata;
    expect(() => assertReviewedRecoverySchema(columns, enums)).not.toThrow();
    expect(
      assertReviewedRecoverySchema(
        reviewedRecoverySchemaMetadata.identityColumns,
        enums,
      ).identityVersion,
    ).toBe(1);
    expect(() =>
      assertReviewedRecoverySchema(
        [
          ...columns,
          {
            table_name: "NewBearerCapability",
            column_name: "tokenHash",
            udt_name: "text",
          },
        ],
        enums,
      ),
    ).toThrow("UNREVIEWED_PUBLIC_RECOVERY_SCHEMA");
    expect(() =>
      assertReviewedRecoverySchema(
        [
          ...columns,
          {
            table_name: "StudentSurvey",
            column_name: "replacementGrant",
            udt_name: "text",
          },
        ],
        enums,
      ),
    ).toThrow("UNREVIEWED_PUBLIC_RECOVERY_SCHEMA");
  });
  it("refuses changed credential storage type, missing columns and new authority enum labels", () => {
    const { columns, enums } = reviewedRecoverySchemaMetadata;
    expect(() =>
      assertReviewedRecoverySchema(
        columns.map((row) =>
          row.table_name === "User" && row.column_name === "passwordHash"
            ? { ...row, udt_name: "jsonb" }
            : row,
        ),
        enums,
      ),
    ).toThrow("UNREVIEWED_PUBLIC_RECOVERY_SCHEMA");
    expect(() => assertReviewedRecoverySchema(columns.slice(1), enums)).toThrow(
      "UNREVIEWED_PUBLIC_RECOVERY_SCHEMA",
    );
    expect(() =>
      assertReviewedRecoverySchema(columns, [
        ...enums,
        { type_name: "Role", enum_label: "UNREVIEWED_AUTHORITY" },
      ]),
    ).toThrow("UNREVIEWED_RECOVERY_ENUM_SCHEMA");
  });
  it("recognizes the manual published-release source without dropping older backup support", () => {
    const metadata = reviewedRecoverySchemaMetadata;
    const field = {
      table_name: "SessionPlanContinuationMember",
      column_name: "sourceTuteeId",
      udt_name: "text",
    };
    const base = metadata.identityLegacyDeclineColumns;
    expect(assertReviewedRecoverySchema([...base, field], metadata.enums))
      .toEqual(assertReviewedRecoverySchema(base, metadata.enums));
    expect(() => assertReviewedRecoverySchema(
      [...base, { ...field, udt_name: "uuid" }],
      metadata.enums,
    )).toThrow("UNREVIEWED_PUBLIC_RECOVERY_SCHEMA");
  });
  it("accepts the complete per-room allowed-slots bundle while rejecting partial or mistyped additions", () => {
    const metadata = reviewedRecoverySchemaMetadata;
    const bundle = [
      { table_name: "Room", column_name: "restrictToAllowedSlots", udt_name: "bool" },
      { table_name: "RoomAllowedSlot", column_name: "createdAt", udt_name: "timestamp" },
      { table_name: "RoomAllowedSlot", column_name: "roomId", udt_name: "text" },
      { table_name: "RoomAllowedSlot", column_name: "slotId", udt_name: "text" },
    ];
    for (const base of [
      metadata.columns,
      metadata.identityColumns,
      metadata.legacyDeclineColumns,
      metadata.identityLegacyDeclineColumns,
    ]) {
      expect(assertReviewedRecoverySchema([...base, ...bundle], metadata.enums))
        .toEqual(assertReviewedRecoverySchema(base, metadata.enums));
      expect(() =>
        assertReviewedRecoverySchema([...base, ...bundle.slice(1)], metadata.enums),
      ).toThrow("UNREVIEWED_PUBLIC_RECOVERY_SCHEMA");
      expect(() =>
        assertReviewedRecoverySchema(
          [
            ...base,
            ...bundle.map((col) =>
              col.column_name === "restrictToAllowedSlots"
                ? { ...col, udt_name: "text" }
                : col,
            ),
          ],
          metadata.enums,
        ),
      ).toThrow("UNREVIEWED_PUBLIC_RECOVERY_SCHEMA");
    }
  });
  it("accepts the additive Pairing.scheduleEffectiveFrom column while rejecting mistyped or duplicated copies", () => {
    const metadata = reviewedRecoverySchemaMetadata;
    const field = {
      table_name: "Pairing",
      column_name: "scheduleEffectiveFrom",
      udt_name: "text",
    };
    for (const base of [
      metadata.columns,
      metadata.identityColumns,
      metadata.legacyDeclineColumns,
      metadata.identityLegacyDeclineColumns,
    ]) {
      expect(assertReviewedRecoverySchema([...base, field], metadata.enums))
        .toEqual(assertReviewedRecoverySchema(base, metadata.enums));
      expect(() =>
        assertReviewedRecoverySchema(
          [...base, { ...field, udt_name: "date" }],
          metadata.enums,
        ),
      ).toThrow("UNREVIEWED_PUBLIC_RECOVERY_SCHEMA");
      expect(() =>
        assertReviewedRecoverySchema([...base, field, field], metadata.enums),
      ).toThrow("UNREVIEWED_PUBLIC_RECOVERY_SCHEMA");
    }
  });
  it("accepts the complete single-subject drop column bundle and enum label while rejecting partial, mistyped, or duplicated additions", () => {
    const metadata = reviewedRecoverySchemaMetadata;
    const bundle = [
      { table_name: "StudentRequestReview", column_name: "reopenEligibleAt", udt_name: "timestamp" },
      { table_name: "StudentRequestReview", column_name: "reopenedAt", udt_name: "timestamp" },
      { table_name: "StudentRequestReview", column_name: "subjectId", udt_name: "text" },
      { table_name: "StudentSurvey", column_name: "priorityAt", udt_name: "timestamp" },
    ];
    const dropEnum = {
      type_name: "StudentReviewKind",
      enum_label: "SUBJECT_DROP",
    };
    const enumsWithDrop = [...metadata.enums, dropEnum];
    for (const base of [
      metadata.columns,
      metadata.identityColumns,
      metadata.legacyDeclineColumns,
      metadata.identityLegacyDeclineColumns,
    ]) {
      expect(
        assertReviewedRecoverySchema([...base, ...bundle], enumsWithDrop),
      ).toEqual(assertReviewedRecoverySchema(base, metadata.enums));
      expect(() =>
        assertReviewedRecoverySchema([...base, ...bundle.slice(1)], enumsWithDrop),
      ).toThrow("UNREVIEWED_PUBLIC_RECOVERY_SCHEMA");
      expect(() =>
        assertReviewedRecoverySchema(
          [
            ...base,
            ...bundle.map((col) =>
              col.column_name === "priorityAt" ? { ...col, udt_name: "text" } : col,
            ),
          ],
          enumsWithDrop,
        ),
      ).toThrow("UNREVIEWED_PUBLIC_RECOVERY_SCHEMA");
      expect(() =>
        assertReviewedRecoverySchema([...base, ...bundle], [
          ...enumsWithDrop,
          dropEnum,
        ]),
      ).toThrow("UNREVIEWED_RECOVERY_ENUM_SCHEMA");
    }
  });
  it("accepts historical schemas and the complete security-hardening auth bundle while rejecting incomplete, mistyped, or duplicated bundles", () => {
    const metadata = reviewedRecoverySchemaMetadata;
    const bundle = [
      {
        table_name: "AccountInvitation",
        column_name: "createdCredentialsAt",
        udt_name: "timestamp",
      },
      {
        table_name: "PasswordResetToken",
        column_name: "purpose",
        udt_name: "text",
      },
      {
        table_name: "User",
        column_name: "sessionRevokedAt",
        udt_name: "timestamp",
      },
    ];
    for (const base of [
      metadata.columns,
      metadata.identityColumns,
      metadata.legacyDeclineColumns,
      metadata.identityLegacyDeclineColumns,
    ]) {
      // Historical schema (without the additive bundle) remains valid.
      const expected = assertReviewedRecoverySchema(base, metadata.enums);
      // Migrated schema (with the complete additive bundle) is accepted.
      expect(
        assertReviewedRecoverySchema([...base, ...bundle], metadata.enums),
      ).toEqual(expected);

      // Every incomplete subset (missing any 1 or 2 columns) is rejected.
      for (const omittedIndex of [0, 1, 2]) {
        expect(() =>
          assertReviewedRecoverySchema(
            [...base, ...bundle.filter((_, i) => i !== omittedIndex)],
            metadata.enums,
          ),
        ).toThrow("UNREVIEWED_PUBLIC_RECOVERY_SCHEMA");
        expect(() =>
          assertReviewedRecoverySchema(
            [...base, bundle[omittedIndex]!],
            metadata.enums,
          ),
        ).toThrow("UNREVIEWED_PUBLIC_RECOVERY_SCHEMA");
      }

      // Mistyped columns are rejected.
      for (const [index, wrongType] of [
        [0, "text"],
        [1, "varchar"],
        [2, "timestamptz"],
      ] as const) {
        expect(() =>
          assertReviewedRecoverySchema(
            [
              ...base,
              ...bundle.map((col, i) =>
                i === index ? { ...col, udt_name: wrongType } : col,
              ),
            ],
            metadata.enums,
          ),
        ).toThrow("UNREVIEWED_PUBLIC_RECOVERY_SCHEMA");
      }

      // Duplicated columns are rejected.
      for (const col of bundle) {
        expect(() =>
          assertReviewedRecoverySchema(
            [...base, ...bundle, col],
            metadata.enums,
          ),
        ).toThrow("UNREVIEWED_PUBLIC_RECOVERY_SCHEMA");
      }
    }
  });

  it("accepts the complete additive email-delivery outcome-review bundle while rejecting partial, duplicated, or mistyped columns", () => {
    const metadata = reviewedRecoverySchemaMetadata;
    const bundle = [
      {
        table_name: "EmailDelivery",
        column_name: "outcomeReviewedAt",
        udt_name: "timestamp",
      },
      {
        table_name: "EmailDelivery",
        column_name: "outcomeReviewedById",
        udt_name: "text",
      },
    ];
    for (const base of [
      metadata.columns,
      metadata.identityColumns,
      metadata.legacyDeclineColumns,
      metadata.identityLegacyDeclineColumns,
    ]) {
      const expected = assertReviewedRecoverySchema(base, metadata.enums);
      expect(
        assertReviewedRecoverySchema([...base, ...bundle], metadata.enums),
      ).toEqual(expected);

      // Partial subsets are rejected.
      for (const col of bundle) {
        expect(() =>
          assertReviewedRecoverySchema([...base, col], metadata.enums),
        ).toThrow("UNREVIEWED_PUBLIC_RECOVERY_SCHEMA");
      }

      // Mistyped columns are rejected.
      for (const [index, wrongType] of [
        [0, "timestamptz"],
        [1, "varchar"],
      ] as const) {
        expect(() =>
          assertReviewedRecoverySchema(
            [
              ...base,
              ...bundle.map((col, i) =>
                i === index ? { ...col, udt_name: wrongType } : col,
              ),
            ],
            metadata.enums,
          ),
        ).toThrow("UNREVIEWED_PUBLIC_RECOVERY_SCHEMA");
      }

      // Duplicated columns are rejected.
      for (const col of bundle) {
        expect(() =>
          assertReviewedRecoverySchema(
            [...base, ...bundle, col],
            metadata.enums,
          ),
        ).toThrow("UNREVIEWED_PUBLIC_RECOVERY_SCHEMA");
      }
    }
  });
});
