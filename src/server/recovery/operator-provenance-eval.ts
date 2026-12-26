/** Pure evaluation, candidate extraction, and read-only snapshot helpers for
 * operator-only reviewed archive provenance reconciliation.
 * Never imports Next, environment loading, or shared application DB singletons. */
import { createHash } from "node:crypto";
import { open, stat } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";
import { z } from "zod";
import { Prisma } from "../../../generated/prisma";
import { programDateKey } from "~/lib/program-time";
import {
  decodeRecordCell,
  parseRecordCsv,
  TRANSFER_MAX_BYTES,
  TRANSFER_MAX_ROWS,
  type TransferFile,
} from "~/lib/record-transfer";
import { readRecordArchive } from "~/lib/record-transfer-archive";
import {
  directProvenanceRecoveryReferences,
  isProvenanceRecordTable,
  normalizeProvenanceKey,
  type ProvenanceKey,
  type ProvenanceKeyKind,
  type ProvenanceRecordTable,
  type ProvenanceRecoveryReference,
} from "~/server/imported-records";
import { getProgramTimeZone } from "~/server/program/time-zone-reader";
import type { SchoolHoursComponents } from "~/server/school-hours-input";
import { quantizeSchoolHours } from "~/server/school-hours-posting";
import {
  buildSchoolHoursOwnershipIndex,
  detectDuplicateSchoolAccountKeys,
  emptySchoolHoursBaseline,
  foldSchoolHoursPreviousPeople,
  minusSchoolHoursDecimal,
  parseSchoolHoursBaseline,
  resolveSchoolHoursConsumedOpeningIds,
  sumSchoolHoursDecimal,
  validateSchoolHoursBaselineSources,
  zeroSchoolHoursComponents,
  type SCHOOL_HOURS_KEYS,
  type SchoolHoursBaseline,
  type SchoolHoursBaselinePerson,
  type SchoolHoursBlocker,
} from "../school-hours/accounting";
import type { TransactionDb } from "~/server/transactions";
import { OperatorError, operatorAssert } from "./operator-cli";
import { canonicalJson, planHash } from "./operator-plan";
import { RECORD_PRIMARY_KEYS } from "./record-catalog";

const MAX_CANDIDATES = 2_000;

const DATE_KEY_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  PatrolCreditWindow: new Set(["windowStart"]),
};

export const REFERENCE_CONFIGURATION_TABLES = new Set<string>([
  "SubjectLevel",
  "CourseGroup",
  "Subject",
  "Term",
  "Room",
  "TimeSlot",
  "RoomAllowedSlot",
  "RoomUnavailability",
  "SchoolCalendarDay",
]);

export const FINANCIAL_TABLES = new Set<string>([
  "Session",
  "ServiceHourAdjustment",
  "Patrol",
]);

export const SAFE_SUMMARY_FIELDS: Readonly<Record<string, readonly string[]>> = {
  Session: [
    "id",
    "tutorId",
    "pairingId",
    "mergeGroupId",
    "timeSlotId",
    "date",
    "startMin",
    "endMin",
    "durationMin",
    "shCount",
    "shFactor",
    "tutorStatus",
    "online",
  ],
  SessionTutee: ["sessionId", "tuteeId", "status"],
  ServiceHourAdjustment: [
    "id",
    "tutorId",
    "type",
    "amount",
    "month",
    "schoolYear",
    "quarter",
    "createdAt",
  ],
  Patrol: ["id", "crewUserId", "hours", "creditAwardedAt", "createdAt"],
  PatrolObservation: ["id", "patrolId", "roomId", "headcount", "observedAt"],
  PatrolCreditWindow: ["crewUserId", "windowStart", "patrolId"],
  SessionFlag: ["id", "sessionId", "tutorId", "expected", "observed", "state", "createdAt"],
  TutorMeeting: ["id", "date", "termId", "createdAt"],
  MeetingAttendance: ["id", "meetingId", "tutorId", "status", "excusedAt"],
  TutorApplication: [
    "id",
    "type",
    "status",
    "promotedTutorId",
    "requestedTutorId",
    "interviewCompletedAt",
    "createdAt",
  ],
  ApplicationSubjectIntent: ["id", "applicationId", "subjectId", "taken"],
  InterviewAssignment: ["applicationId", "tutorId", "isHead", "attended"],
  InterviewVote: ["applicationId", "tutorId", "accept", "createdAt"],
  Tutor: ["id", "status", "personId", "createdAt"],
  Tutee: ["id", "status", "intakeTermId", "personId", "createdAt"],
  TuteeRemovalRequest: [
    "id",
    "tuteeId",
    "pairingId",
    "kind",
    "state",
    "createdAt",
  ],
  DisciplinaryCard: [
    "id",
    "tuteeId",
    "sessionId",
    "color",
    "source",
    "reviewStatus",
    "createdAt",
  ],
  Pairing: ["id", "tutorId", "termId", "timeSlotId", "roomId", "groupId"],
  PairingGroup: ["id", "termId", "tutorId", "primaryPairingId"],
  PairingTutee: ["pairingId", "tuteeId"],
  Term: ["id", "schoolYear", "quarter", "active", "startDate", "endDate"],
  TimeSlot: ["id", "label", "dayOfWeek", "startMin", "endMin", "active"],
  Subject: ["id", "name", "levelId", "groupId", "active"],
  CourseGroup: ["id", "name", "rank"],
  SubjectLevel: ["id", "name", "rank", "active"],
  Room: ["id", "name", "restrictToAllowedSlots"],
  RoomAllowedSlot: ["roomId", "slotId"],
  RoomUnavailability: ["id", "roomId", "dayOfWeek", "startMin", "endMin"],
  SchoolCalendarDay: ["date", "isSchoolDay", "timetableWeekday", "active"],
  TutorQualification: ["tutorId", "subjectId", "status"],
  QualificationGrant: ["tutorId", "sourceSubjectId", "subjectId", "grantedAt"],
  Announcement: ["id", "active", "pinned", "createdAt"],
  AnnouncementAck: ["announcementId", "userId", "ackedAt"],
};

const dmmfModels = new Map(
  Prisma.dmmf.datamodel.models.map((model) => [
    model.name,
    new Map(
      model.fields
        .filter((field) => field.kind !== "object")
        .map((field) => [field.name, field]),
    ),
  ]),
);

const scalarValueSchema = z.union([
  z.string().min(1).max(512),
  z.number().finite(),
  z.boolean(),
]);

export const provenanceActionSchema = z.enum([
  "MARK_IMPORTED",
  "RELEASE_IMPORTED",
]);
export type ProvenanceAction = z.infer<typeof provenanceActionSchema>;

export const provenanceCandidateSchema = z
  .object({
    entity: z.string().min(1).max(100),
    key: z.record(z.string().min(1).max(100), scalarValueSchema),
    action: provenanceActionSchema.default("MARK_IMPORTED"),
    expectedColumnNames: z
      .array(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,99}$/))
      .min(1)
      .max(200)
      .optional(),
    expectedRowHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .strict()
  .superRefine((item, ctx) => {
    if (
      (item.expectedColumnNames && !item.expectedRowHash) ||
      (!item.expectedColumnNames && item.expectedRowHash)
    ) {
      ctx.addIssue({
        code: "custom",
        message:
          "expectedColumnNames and expectedRowHash must be provided together.",
      });
    }
  });

export const provenanceCandidateFileSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("archive-provenance-candidates"),
    evidenceLabel: z.string().trim().min(1).max(200),
    sourceRevision: z.string().trim().min(1).max(120).optional(),
    extractedFrom: z
      .object({
        format: z.enum(["zip", "csv"]),
        fileCount: z.number().int().positive(),
        skippedTables: z.array(z.string().max(100)).max(20),
      })
      .strict()
      .optional(),
    candidates: z.array(provenanceCandidateSchema).min(1).max(MAX_CANDIDATES),
  })
  .strict();

export type ProvenanceCandidateFile = z.infer<
  typeof provenanceCandidateFileSchema
>;

export type ProvenanceBlocker = {
  code: string;
  message: string;
};

export type SchoolHoursOverlap = {
  stage: "OPENING" | "COMMITTED";
  sourceKey: string;
  entity: "Session" | "ServiceHourAdjustment" | "Patrol";
  recordId: string;
  beneficiaryId: string;
  anchoredOwnerKind: "user" | "tutor";
  anchoredOwnerId: string;
  anchoredComponent: (typeof SCHOOL_HOURS_KEYS)[number];
  anchoredAmount: number;
  currentAmount: number | null;
  currentBeneficiaryId: string | null;
  headReportId: string | null;
};

export type ProvenanceCandidatePreview = {
  entity: ProvenanceRecordTable;
  keyKind: ProvenanceKeyKind;
  key: ProvenanceKey;
  recordId: string;
  requestedAction: ProvenanceAction;
  proposedAction: ProvenanceAction | "NO_OP";
  exists: boolean;
  currentProvenance: {
    marked: boolean;
    importedAt: string | null;
  };
  currentRowHash: string | null;
  safeSummary: Record<string, unknown> | null;
  importValueMatch:
    | "EXACT_MATCH"
    | "VALUE_MISMATCH"
    | "NO_IMPORT_HASH_PROVIDED"
    | "ROW_MISSING";
  classificationKind:
    | "EXACT_HISTORICAL_IMPORT"
    | "NATIVE_LATE_CORRECTION_OR_LIVE"
    | "CURRENT_REFERENCE_CONFIGURATION"
    | "MISSING_RECORD";
  nativeSignals: string[];
  recoveryReferences: ProvenanceRecoveryReference[];
  trackedRecoveryActionIds: string[];
  automationEffects: string[];
  warnings: string[];
  blockers: ProvenanceBlocker[];
};

export type ArchiveProvenancePreview = {
  version: 1;
  evidenceLabel: string;
  sourceRevision: string | null;
  schemaRevision: {
    latestMigration: string | null;
    appliedMigrationCount: number;
  };
  coverage: {
    replicationMode: string;
    provenanceTriggerOk: boolean;
    receiptTriggerOk: boolean;
    receiptImmutableOk: boolean;
  };
  summary: {
    totalCandidates: number;
    markCount: number;
    releaseCount: number;
    noOpCount: number;
    blockedCount: number;
    trackedRecoveryRootCount: number;
  };
  schoolHours: {
    headReportId: string | null;
    baselineVersion: number;
    scheduleEnabled: boolean;
    beforeContentHash: string;
    afterContentHash: string;
    beforeBlockers: Array<{
      code: string;
      beneficiaryId?: string;
      message: string;
    }>;
    afterBlockers: Array<{
      code: string;
      beneficiaryId?: string;
      message: string;
    }>;
    overlaps: SchoolHoursOverlap[];
    beneficiaryImpacts: Array<{
      beneficiaryId: string;
      reviewed: boolean;
      before: SchoolHoursComponents;
      after: SchoolHoursComponents;
      alreadyReported: SchoolHoursComponents | null;
      beforeRawChange: number | null;
      afterRawChange: number | null;
      beforeHoursToAdd: number | null;
      afterHoursToAdd: number | null;
    }>;
  };
  blockers: ProvenanceBlocker[];
  applicable: boolean;
  fingerprint: string;
  candidates: ProvenanceCandidatePreview[];
};

export type ValidatedCandidate = {
  entity: ProvenanceRecordTable;
  key: ProvenanceKey;
  keyKind: ProvenanceKeyKind;
  recordId: string;
  pkFields: readonly string[];
  action: ProvenanceAction;
  expectedColumnNames?: readonly string[];
  expectedRowHash?: string;
};

export type SchoolHoursData = {
  config: {
    enabled: boolean;
    baselineVersion: number;
    headReportId: string | null;
    openingBaseline: unknown;
  } | null;
  head: { id: string; sourceBaseline: unknown } | null;
  users: Array<{
    id: string;
    tutorId: string | null;
    mergedIntoId: string | null;
  }>;
  tutors: Array<{
    id: string;
    retainedOwner: { userId: string } | null;
  }>;
  sessions: Array<{ id: string; tutorId: string; shCount: number }>;
  adjustments: Array<{
    id: string;
    tutorId: string;
    type: string;
    amount: number;
  }>;
  patrols: Array<{ id: string; crewUserId: string; hours: number }>;
  importedFinancial: Array<{ entity: string; recordId: string }>;
};

export type ActiveTermWindow = {
  id: string;
  startDate: Date | null;
  endDate: Date | null;
};

export type AppliedProvenanceReceipt = {
  version: 1;
  receiptId: string;
  actorId: string;
  planHash: string;
  fingerprint: string;
  reason: string;
  channel: string;
  createdAt: string;
  replayed: boolean;
  summary: {
    markedCount: number;
    releasedCount: number;
    noOpCount: number;
    entityCounts: Record<string, number>;
  };
  subjects: ProvenanceRecoveryReference[];
};

const receiptEvidenceSchema = z.object({
  version: z.literal(1),
  evidenceLabel: z.string(),
  sourceRevision: z.string().nullable(),
  markedCount: z.number().int().min(0),
  releasedCount: z.number().int().min(0),
  noOpCount: z.number().int().min(0),
  entityCounts: z.record(z.string(), z.number().int().min(0)),
});

const sha256 = (value: unknown) =>
  createHash("sha256").update(canonicalJson(value)).digest("hex");

function quoteIdent(name: string) {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Normalize a scalar/list/JSON field value identically for offline CSV rows
 * and live PostgreSQL rows so exact-value hashes match without leaking PII. */
export function canonicalFieldValue(
  entity: string,
  fieldName: string,
  value: unknown,
): unknown {
  if (value === null || value === undefined) return null;
  const model = dmmfModels.get(entity);
  const field = model?.get(fieldName);
  if (!field) return value;
  if (field.isList) {
    let list: unknown[];
    if (Array.isArray(value)) list = value;
    else if (typeof value === "string") {
      try {
        const parsed: unknown = JSON.parse(value);
        list = Array.isArray(parsed) ? parsed : [value];
      } catch {
        list = [value];
      }
    } else list = [value];
    return list.map((item) =>
      canonicalScalarValue(field.type, item),
    );
  }
  return canonicalScalarValue(field.type, value);
}

function scalarString(value: unknown): string {
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  )
    return String(value);
  return canonicalJson(value);
}

function canonicalScalarValue(type: string, value: unknown): unknown {
  if (value === null || value === undefined) return null;
  switch (type) {
    case "Boolean":
      if (typeof value === "boolean") return value;
      if (value === "true" || value === "t") return true;
      if (value === "false" || value === "f") return false;
      return Boolean(value);
    case "Int":
    case "BigInt": {
      const text = scalarString(value);
      const n = typeof value === "number" ? value : Number(text);
      return Number.isFinite(n) ? Math.trunc(n) : text;
    }
    case "Float":
    case "Decimal": {
      const text = scalarString(value);
      try {
        return new Prisma.Decimal(text).toString();
      } catch {
        return text;
      }
    }
    case "DateTime": {
      if (value instanceof Date) return value.toISOString();
      if (typeof value === "string") {
        // PostgreSQL to_jsonb(timestamp) emits ISO without trailing Z (UTC session).
        const normalized =
          /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value)
            ? `${value}Z`
            : value;
        const date = new Date(normalized);
        return Number.isFinite(date.getTime()) ? date.toISOString() : value;
      }
      return scalarString(value);
    }
    case "Json": {
      if (typeof value === "string") {
        try {
          return JSON.parse(value) as unknown;
        } catch {
          return value;
        }
      }
      return value;
    }
    default:
      return scalarString(value);
  }
}

export function computeSelectedColumnsHash(
  entity: string,
  row: Record<string, unknown>,
  columnNames: readonly string[],
): string {
  const sorted = [...columnNames].sort();
  return planHash(
    sorted.map((col) => [col, canonicalFieldValue(entity, col, row[col])]),
  );
}

/** Offline extraction of explicit candidate keys + privacy-preserving row hashes
 * from original Program Records CSV/ZIP import files. Never queries a database
 * and never infers origin from names, dates, status, totals, or emails. */
export function extractProvenanceCandidatesFromFiles(
  files: readonly TransferFile[],
  options: {
    format: "zip" | "csv";
    evidenceLabel: string;
    sourceRevision?: string;
  },
): ProvenanceCandidateFile {
  const label = options.evidenceLabel.trim();
  operatorAssert(label.length > 0 && label.length <= 200, "INVALID_EVIDENCE_LABEL");
  const candidates: ProvenanceCandidateFile["candidates"] = [];
  const seen = new Set<string>();
  const skippedTables: string[] = [];

  for (const file of files) {
    const entity = file.name.replace(/\.csv$/, "");
    if (entity === "User") {
      skippedTables.push("User");
      continue;
    }
    operatorAssert(
      isProvenanceRecordTable(entity),
      "UNSUPPORTED_IMPORT_TABLE",
    );
    const model = dmmfModels.get(entity);
    const pkFields = RECORD_PRIMARY_KEYS[entity];
    operatorAssert(model && pkFields?.length, "UNSUPPORTED_IMPORT_TABLE");
    const [headers, ...rows] = parseRecordCsv(file.text);
    operatorAssert(headers && headers.length > 0, "INVALID_IMPORT_CSV");
    const uniqueHeaders = new Set(headers);
    operatorAssert(uniqueHeaders.size === headers.length, "DUPLICATE_CSV_COLUMN");
    for (const col of headers)
      operatorAssert(model.has(col), "UNKNOWN_IMPORT_COLUMN");
    for (const pk of pkFields)
      operatorAssert(uniqueHeaders.has(pk), "MISSING_PRIMARY_KEY_COLUMN");
    const sortedColumns = [...headers].sort();
    const dateFields = DATE_KEY_FIELDS[entity] ?? new Set<string>();

    for (const rawRow of rows) {
      operatorAssert(
        rawRow.length === headers.length,
        "INVALID_IMPORT_CSV",
      );
      operatorAssert(
        candidates.length < MAX_CANDIDATES,
        "TOO_MANY_CANDIDATES",
      );
      const decoded: Record<string, unknown> = {};
      for (let i = 0; i < headers.length; i++) {
        decoded[headers[i]!] = decodeRecordCell(rawRow[i] ?? "");
      }
      const rawKey: Record<string, unknown> = {};
      for (const pk of pkFields) {
        rawKey[pk] = canonicalFieldValue(entity, pk, decoded[pk]);
      }
      let normalized: ReturnType<typeof normalizeProvenanceKey>;
      try {
        normalized = normalizeProvenanceKey(rawKey, pkFields, dateFields);
      } catch {
        throw new OperatorError("INVALID_PRIMARY_KEY_VALUE");
      }
      const dedupeKey = `${entity}\0${normalized.recordId}`;
      operatorAssert(!seen.has(dedupeKey), "DUPLICATE_CANDIDATE_KEY");
      seen.add(dedupeKey);
      candidates.push({
        entity,
        key: normalized.key,
        action: "MARK_IMPORTED",
        expectedColumnNames: sortedColumns,
        expectedRowHash: computeSelectedColumnsHash(
          entity,
          decoded,
          sortedColumns,
        ),
      });
    }
  }
  operatorAssert(candidates.length > 0, "NO_PROVENANCE_CANDIDATES");
  candidates.sort((a, b) => {
    const entityCmp = a.entity.localeCompare(b.entity);
    if (entityCmp !== 0) return entityCmp;
    const pkA = RECORD_PRIMARY_KEYS[a.entity]!;
    const pkB = RECORD_PRIMARY_KEYS[b.entity]!;
    const keyA = normalizeProvenanceKey(
      a.key,
      pkA,
      DATE_KEY_FIELDS[a.entity],
    ).recordId;
    const keyB = normalizeProvenanceKey(
      b.key,
      pkB,
      DATE_KEY_FIELDS[b.entity],
    ).recordId;
    return keyA.localeCompare(keyB);
  });
  return provenanceCandidateFileSchema.parse({
    version: 1,
    kind: "archive-provenance-candidates",
    evidenceLabel: label,
    ...(options.sourceRevision ? { sourceRevision: options.sourceRevision } : {}),
    extractedFrom: {
      format: options.format,
      fileCount: files.length,
      skippedTables: [...new Set(skippedTables)].sort(),
    },
    candidates,
  });
}

/** Read a local ZIP archive or single <Entity>.csv file with bounded size checks. */
export async function extractProvenanceCandidatesFromPath(
  inputPath: string,
  options: { evidenceLabel?: string; sourceRevision?: string } = {},
): Promise<ProvenanceCandidateFile> {
  const resolved = resolve(inputPath);
  const info = await stat(resolved);
  operatorAssert(
    info.isFile() && info.size > 0 && info.size <= TRANSFER_MAX_BYTES,
    "INVALID_IMPORT_INPUT",
  );
  const ext = extname(resolved).toLowerCase();
  operatorAssert(ext === ".zip" || ext === ".csv", "UNSUPPORTED_IMPORT_FORMAT");
  const file = await open(resolved, "r");
  let bytes: Buffer;
  try {
    bytes = await file.readFile();
  } finally {
    await file.close();
  }
  operatorAssert(bytes.length <= TRANSFER_MAX_BYTES, "INVALID_IMPORT_INPUT");
  const label = options.evidenceLabel ?? basename(resolved);
  if (ext === ".zip") {
    let files: TransferFile[];
    try {
      files = readRecordArchive(new Uint8Array(bytes));
    } catch {
      throw new OperatorError("INVALID_IMPORT_ARCHIVE");
    }
    return extractProvenanceCandidatesFromFiles(files, {
      format: "zip",
      evidenceLabel: label,
      sourceRevision: options.sourceRevision,
    });
  }
  const name = basename(resolved);
  operatorAssert(/^[A-Za-z]+\.csv$/.test(name), "INVALID_IMPORT_FILENAME");
  const text = bytes.toString("utf8");
  const parsed = parseRecordCsv(text);
  operatorAssert(
    parsed.length - 1 <= TRANSFER_MAX_ROWS,
    "TOO_MANY_CANDIDATES",
  );
  return extractProvenanceCandidatesFromFiles([{ name, text }], {
    format: "csv",
    evidenceLabel: label,
    sourceRevision: options.sourceRevision,
  });
}

export function validateCandidates(
  raw: ProvenanceCandidateFile,
): ValidatedCandidate[] {
  const parsed = provenanceCandidateFileSchema.parse(raw);
  const seen = new Set<string>();
  const validated: ValidatedCandidate[] = [];
  for (const item of parsed.candidates) {
    operatorAssert(
      isProvenanceRecordTable(item.entity),
      "UNSUPPORTED_PROVENANCE_ENTITY",
    );
    const pkFields = RECORD_PRIMARY_KEYS[item.entity];
    const model = dmmfModels.get(item.entity);
    operatorAssert(pkFields?.length && model, "UNSUPPORTED_PROVENANCE_ENTITY");
    if (item.expectedColumnNames) {
      const colSet = new Set(item.expectedColumnNames);
      operatorAssert(
        colSet.size === item.expectedColumnNames.length,
        "DUPLICATE_EXPECTED_COLUMN",
      );
      for (const col of item.expectedColumnNames)
        operatorAssert(model.has(col), "UNKNOWN_EXPECTED_COLUMN");
    }
    let normalized: ReturnType<typeof normalizeProvenanceKey>;
    try {
      normalized = normalizeProvenanceKey(
        item.key,
        pkFields,
        DATE_KEY_FIELDS[item.entity],
      );
    } catch {
      throw new OperatorError("INVALID_CANDIDATE_KEY");
    }
    const token = `${item.entity}\0${normalized.recordId}`;
    operatorAssert(!seen.has(token), "DUPLICATE_CANDIDATE_KEY");
    seen.add(token);
    validated.push({
      entity: item.entity,
      key: normalized.key,
      keyKind: normalized.keyKind,
      recordId: normalized.recordId,
      pkFields,
      action: item.action,
      expectedColumnNames: item.expectedColumnNames,
      expectedRowHash: item.expectedRowHash,
    });
  }
  validated.sort((a, b) => {
    const cmp = a.entity.localeCompare(b.entity);
    return cmp !== 0 ? cmp : a.recordId.localeCompare(b.recordId);
  });
  return validated;
}

export async function fetchRowByKey(
  tx: TransactionDb,
  entity: ProvenanceRecordTable,
  key: ProvenanceKey,
  pkFields: readonly string[],
): Promise<Record<string, unknown> | null> {
  const model = dmmfModels.get(entity);
  operatorAssert(model, "UNSUPPORTED_PROVENANCE_ENTITY");
  const clauses = pkFields.map((field) => {
    const meta = model.get(field);
    const val = key[field];
    const colSql = Prisma.raw(quoteIdent(field));
    if (meta?.type === "DateTime") {
      return Prisma.sql`${colSql} = ${new Date(String(val))}`;
    }
    return Prisma.sql`${colSql} = ${val}`;
  });
  const tableSql = Prisma.raw(`public.${quoteIdent(entity)}`);
  const rows = await tx.$queryRaw<Array<{ row: Record<string, unknown> }>>(
    Prisma.sql`SELECT to_jsonb(t) AS row FROM ${tableSql} t WHERE ${Prisma.join(clauses, " AND ")} LIMIT 1`,
  );
  return rows[0]?.row ?? null;
}

export function buildSafeSummary(
  entity: ProvenanceRecordTable,
  row: Record<string, unknown>,
  pkFields: readonly string[],
): Record<string, unknown> {
  const fields = SAFE_SUMMARY_FIELDS[entity] ?? pkFields;
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    if (Object.hasOwn(row, field)) {
      out[field] = canonicalFieldValue(entity, field, row[field]);
    }
  }
  return out;
}

export function fullRowHash(
  entity: ProvenanceRecordTable,
  row: Record<string, unknown>,
): string {
  const model = dmmfModels.get(entity);
  const cols = model ? [...model.keys()].sort() : Object.keys(row).sort();
  return computeSelectedColumnsHash(entity, row, cols);
}

/** Resolve exact typed recovery references for a candidate, including immediate
 * parent rows in the database, mirroring SQL `imported_provenance_references`. */
export async function resolveTypedRecoveryReferences(
  tx: TransactionDb,
  candidate: ValidatedCandidate,
  row: Record<string, unknown> | null,
): Promise<ProvenanceRecoveryReference[]> {
  const refs = directProvenanceRecoveryReferences(
    candidate.entity,
    candidate.key,
    candidate.recordId,
  );
  const seen = new Set(refs.map((r) => `${r.entity}\0${r.recordId}`));
  const add = (entity: string, recordId: unknown) => {
    if (typeof recordId !== "string" || !recordId) return;
    const token = `${entity}\0${recordId}`;
    if (seen.has(token)) return;
    seen.add(token);
    refs.push({ entity, recordId });
  };

  if (candidate.entity === "Session" && row) {
    add("Session", row.mergeGroupId);
    add("Pairing", row.pairingId);
    add("Tutor", row.tutorId);
    const tutees = await tx.sessionTutee.findMany({
      where: { sessionId: candidate.recordId },
      select: { tuteeId: true },
    });
    for (const item of tutees) add("Tutee", item.tuteeId);
  } else if (candidate.entity === "SessionTutee") {
    const session = await tx.session.findUnique({
      where: { id: String(candidate.key.sessionId) },
      select: { mergeGroupId: true, pairingId: true, tutorId: true },
    });
    if (session) {
      add("Session", session.mergeGroupId);
      add("Pairing", session.pairingId);
      add("Tutor", session.tutorId);
    }
  } else if (candidate.entity === "PairingTutee") {
    const pairing = await tx.pairing.findUnique({
      where: { id: String(candidate.key.pairingId) },
      select: { tutorId: true, termId: true },
    });
    if (pairing) {
      add("Tutor", pairing.tutorId);
      add("Term", pairing.termId);
    }
  } else if (candidate.entity === "SessionFlag" && row) {
    add("Session", row.sessionId);
    add("Tutor", row.tutorId);
  } else if (candidate.entity === "ServiceHourAdjustment") {
    if (row) add("Tutor", row.tutorId);
    if (candidate.recordId.startsWith("flag:")) {
      const flagId = candidate.recordId.slice(5);
      add("SessionFlag", flagId);
      const flag = await tx.sessionFlag.findUnique({
        where: { id: flagId },
        select: { sessionId: true },
      });
      if (flag) add("Session", flag.sessionId);
    } else if (candidate.recordId.startsWith("interview_")) {
      const matches = await tx.$queryRaw<
        Array<{ app_id: string; tutor_id: string }>
      >(Prisma.sql`
        SELECT a.id AS app_id, t.id AS tutor_id
        FROM "TutorApplication" a
        JOIN "Tutor" t ON t.id = substring(${candidate.recordId} FROM length('interview_' || a.id || '_') + 1)
        WHERE ${candidate.recordId} LIKE 'interview_' || a.id || '_%'
      `);
      for (const m of matches) {
        add("TutorApplication", m.app_id);
        add("Tutor", m.tutor_id);
      }
    } else if (candidate.recordId.startsWith("mtgabs_")) {
      const matches = await tx.$queryRaw<
        Array<{ meeting_id: string; tutor_id: string }>
      >(Prisma.sql`
        SELECT m.id AS meeting_id, t.id AS tutor_id
        FROM "TutorMeeting" m
        JOIN "Tutor" t ON t.id = substring(${candidate.recordId} FROM length('mtgabs_' || m.id || '_') + 1)
        WHERE ${candidate.recordId} LIKE 'mtgabs_' || m.id || '_%'
      `);
      for (const m of matches) {
        add("TutorMeeting", m.meeting_id);
        add("Tutor", m.tutor_id);
      }
    }
  } else if (candidate.entity === "MeetingAttendance" && row) {
    add("TutorMeeting", row.meetingId);
    add("Tutor", row.tutorId);
  } else if (candidate.entity === "Patrol" && row) {
    add("User", row.crewUserId);
  } else if (candidate.entity === "PatrolObservation" && row) {
    add("Patrol", row.patrolId);
  } else if (candidate.entity === "PatrolCreditWindow" && row) {
    add("Patrol", row.patrolId);
  } else if (candidate.entity === "ApplicationSubjectIntent" && row) {
    add("TutorApplication", row.applicationId);
  } else if (candidate.entity === "DisciplinaryCard" && row) {
    add("Tutee", row.tuteeId);
    add("Session", row.sessionId);
  } else if (candidate.entity === "TuteeRemovalRequest" && row) {
    add("Tutee", row.tuteeId);
    add("Pairing", row.pairingId);
  } else if (candidate.entity === "TutorStatusRequest" && row) {
    add("Tutor", row.tutorId);
  } else if (candidate.entity === "CrewStatusRequest" && row) {
    add("User", row.userId);
  } else if (candidate.entity === "Pairing" && row) {
    add("Tutor", row.tutorId);
    add("Term", row.termId);
  } else if (candidate.entity === "StudentSurvey" && row) {
    add("Tutee", row.tuteeId);
    add("Term", row.intakeTermId);
  } else if (candidate.entity === "StudentRequestReview" && row) {
    add("StudentSurvey", row.surveyId);
    add("Tutee", row.legacyTuteeId);
    add("Pairing", row.pairingId);
  } else if (candidate.entity === "StudentQuarterBlock" && row) {
    add("StudentSurvey", row.surveyId);
    add("Tutee", row.legacyTuteeId);
    add("User", row.userId);
  } else if (candidate.entity === "StudentProfileOwnership" && row) {
    add("User", row.userId);
  } else if (candidate.entity === "HistoricalAcademicRecord" && row) {
    add("Tutor", row.tutorId);
    add("Tutee", row.tuteeId);
  } else if (candidate.entity === "AcademicConfirmation" && row) {
    add("User", row.userId);
  } else if (candidate.entity === "StudentAppeal" && row) {
    add("Tutee", row.studentId);
    add("DisciplinaryCard", row.cardId);
  } else if (candidate.entity === "StudentFeedback" && row) {
    add("Tutee", row.studentId);
    add("Session", row.sessionId);
  }

  refs.sort((a, b) => {
    const cmp = a.entity.localeCompare(b.entity);
    return cmp !== 0 ? cmp : a.recordId.localeCompare(b.recordId);
  });
  return refs;
}

export function describeAutomationEffects(
  entity: ProvenanceRecordTable,
  proposedAction: ProvenanceAction | "NO_OP",
  recordId: string,
): string[] {
  if (proposedAction === "NO_OP")
    return ["No provenance write; current workflow and reporting boundaries remain unchanged."];
  const effects: string[] = [];
  if (proposedAction === "MARK_IMPORTED") {
    switch (entity) {
      case "Session":
        effects.push(
          "Excludes session hours from School Month Reports and opening review while preserving stored shCount and roster/history visibility.",
          "Freezes propagateSlotAttendance, reconcileFlag, and reconsiderSessionFlag across the session's merged block.",
        );
        break;
      case "SessionTutee":
        effects.push(
          "Freezes propagateSlotAttendance, reconcileFlag, and reconsiderSessionFlag across the parent session's merged block.",
        );
        break;
      case "ServiceHourAdjustment":
        effects.push(
          "Excludes adjustment from School Month Reports and opening review while preserving stored amount and roster/history visibility.",
        );
        if (recordId.startsWith("mtgabs_"))
          effects.push(
            "Preserves frozen meeting-absence deduction in reconcileMeetingHours and blocks native recreation on the same logical key.",
          );
        else if (recordId.startsWith("interview_"))
          effects.push(
            "Blocks native writeInterviewCompletion and clearInterviewHours on the linked interview.",
          );
        else if (recordId.startsWith("flag:"))
          effects.push(
            "Freezes flag reconsideration and reconciliation for the linked SessionFlag's merged block.",
          );
        break;
      case "Patrol":
        effects.push(
          "Excludes patrol hours from School Month Reports and opening review while preserving stored hours and crew history.",
          "Excludes patrol observations from SessionFlag discrepancy matching.",
        );
        break;
      case "PatrolObservation":
        effects.push(
          "Excludes observation from SessionFlag discrepancy matching in reconcileFlag.",
        );
        break;
      case "SessionFlag":
        effects.push(
          "Freezes reconcileFlag and reconsiderSessionFlag across the linked session's merged block.",
        );
        break;
      case "TutorMeeting":
      case "MeetingAttendance":
        effects.push(
          "Skips imported attendance in reconcileMeetingHours (never consumes the 3-absence semester allowance or generates new deductions).",
          "Blocks native deleteMeeting and recordMeetingAttendance mutations.",
        );
        break;
      case "TutorApplication":
        effects.push(
          "Blocks native promoteApplicantToTutor, reconcileApplication, writeInterviewCompletion, and clearInterviewHours.",
          "Excludes imported INITIAL acceptance from blocking revocation of a separate native admission.",
        );
        break;
      case "InterviewAssignment":
        effects.push(
          "Blocks native writeInterviewCompletion and clearInterviewHours on the linked interview.",
        );
        break;
      case "TuteeRemovalRequest":
        effects.push(
          "Prevents syncPunishmentRemoval from auto-reinstating the tutee or restoring pairings after later card reviews.",
        );
        break;
      default:
        effects.push(
          `Marks ${entity} as archive-imported evidence while preserving stored values and current memberships.`,
        );
        break;
    }
  } else {
    if (FINANCIAL_TABLES.has(entity)) {
      effects.push(
        "Removes archive marker so an already-anchored opening/committed source resumes matching its school-hours baseline without manufacturing a reversal or new credit.",
      );
    } else {
      effects.push(
        `Removes archive provenance marker on ${entity}; native maintenance guards no longer treat this row as imported evidence.`,
      );
    }
  }
  return effects;
}

export async function loadSchoolHoursData(
  tx: TransactionDb,
): Promise<SchoolHoursData> {
  const [config, users, tutors, sessions, adjustments, patrols, importedFinancial] =
    await Promise.all([
      tx.schoolHoursSchedule.findUnique({
        where: { id: "program" },
        select: {
          enabled: true,
          baselineVersion: true,
          headReportId: true,
          openingBaseline: true,
        },
      }),
      tx.user.findMany({
        select: { id: true, tutorId: true, mergedIntoId: true },
      }),
      tx.tutor.findMany({
        select: { id: true, retainedOwner: { select: { userId: true } } },
      }),
      tx.session.findMany({
        select: { id: true, tutorId: true, shCount: true },
        orderBy: { id: "asc" },
      }),
      tx.serviceHourAdjustment.findMany({
        select: { id: true, tutorId: true, type: true, amount: true },
        orderBy: { id: "asc" },
      }),
      tx.patrol.findMany({
        select: { id: true, crewUserId: true, hours: true },
        orderBy: { id: "asc" },
      }),
      tx.importedRecordProvenance.findMany({
        where: {
          entity: { in: ["Session", "ServiceHourAdjustment", "Patrol"] },
        },
        select: { entity: true, recordId: true },
      }),
    ]);
  const head = config?.headReportId
    ? await tx.schoolHoursReport.findUniqueOrThrow({
        where: { id: config.headReportId },
        select: { id: true, sourceBaseline: true },
      })
    : null;
  return {
    config,
    head,
    users,
    tutors,
    sessions,
    adjustments,
    patrols,
    importedFinancial,
  };
}

export function evaluateSchoolHoursState(
  data: SchoolHoursData,
  importedKeysSet: ReadonlySet<string>,
) {
  const importedSourceKeys = new Set<string>();
  for (const key of importedKeysSet) {
    const idx = key.indexOf(":");
    const entity = key.slice(0, idx);
    const id = key.slice(idx + 1);
    const prefix =
      entity === "Session"
        ? "session"
        : entity === "Patrol"
          ? "patrol"
          : "adjustment";
    importedSourceKeys.add(`${prefix}:${id}`);
  }
  const { tutorKey, resolveBeneficiary, hasOwner } =
    buildSchoolHoursOwnershipIndex(data.users, data.tutors);

  const blockers: SchoolHoursBlocker[] = [];
  const archivedSourceKeys = new Set<string>();
  const componentTotals = new Map<
    string,
    Record<(typeof SCHOOL_HOURS_KEYS)[number], Prisma.Decimal>
  >();
  const sources: SchoolHoursBaseline["sources"] = [];

  const addSource = (
    kind: "user" | "tutor",
    ownerId: string,
    key: string,
    component: (typeof SCHOOL_HOURS_KEYS)[number],
    value: number,
  ) => {
    const beneficiaryId =
      kind === "user" ? resolveBeneficiary(`user:${ownerId}`) : tutorKey(ownerId);
    if (!beneficiaryId) {
      blockers.push({
        code: "OWNERSHIP_CONFLICT",
        message: "A source has missing or conflicting explicit ownership.",
      });
      return;
    }
    if (!Number.isFinite(value) || value < 0) {
      blockers.push({
        code: "SOURCE_VALUE_INVALID",
        beneficiaryId,
        message: "A stored credit or deduction has an invalid amount.",
      });
      return;
    }
    let totals = componentTotals.get(beneficiaryId);
    if (!totals) {
      totals = {
        earned: new Prisma.Decimal(0),
        extras: new Prisma.Decimal(0),
        deductions: new Prisma.Decimal(0),
        crew: new Prisma.Decimal(0),
      };
      componentTotals.set(beneficiaryId, totals);
    }
    totals[component] = totals[component].plus(value);
    sources.push({
      key,
      beneficiaryId,
      component,
      value,
      ownerKind: kind,
      ownerId,
    });
  };

  for (const row of data.sessions) {
    const key = `session:${row.id}`;
    if (importedKeysSet.has(`Session:${row.id}`)) archivedSourceKeys.add(key);
    else addSource("tutor", row.tutorId, key, "earned", row.shCount);
  }
  for (const row of data.adjustments) {
    const key = `adjustment:${row.id}`;
    if (importedKeysSet.has(`ServiceHourAdjustment:${row.id}`))
      archivedSourceKeys.add(key);
    else
      addSource(
        "tutor",
        row.tutorId,
        key,
        row.type === "EXTRA" ? "extras" : "deductions",
        row.amount,
      );
  }
  for (const row of data.patrols) {
    const key = `patrol:${row.id}`;
    if (importedKeysSet.has(`Patrol:${row.id}`)) archivedSourceKeys.add(key);
    else addSource("user", row.crewUserId, key, "crew", row.hours);
  }

  sources.sort((a, b) => a.key.localeCompare(b.key));
  const currentPeople = new Map<string, SchoolHoursComponents>();
  for (const [id, totals] of componentTotals.entries()) {
    currentPeople.set(id, {
      earned: totals.earned.toNumber(),
      extras: totals.extras.toNumber(),
      deductions: totals.deductions.toNumber(),
      crew: totals.crew.toNumber(),
    });
  }

  const opening = parseSchoolHoursBaseline(data.config?.openingBaseline);
  const committed = data.head
    ? parseSchoolHoursBaseline(data.head.sourceBaseline)
    : emptySchoolHoursBaseline();

  for (const source of [...committed.sources, ...opening.sources]) {
    if (
      importedSourceKeys.has(source.key) &&
      !blockers.some(
        (b) =>
          b.code === "IMPORTED_SOURCE_REQUIRES_RECONCILIATION" &&
          b.beneficiaryId === source.beneficiaryId,
      )
    ) {
      blockers.push({
        code: "IMPORTED_SOURCE_REQUIRES_RECONCILIATION",
        beneficiaryId: source.beneficiaryId,
        message:
          "Previously reviewed school-reporting evidence was restored as an archive. Reconcile its reporting boundary before issuing.",
      });
    }
  }

  const consumedOpeningIds = resolveSchoolHoursConsumedOpeningIds({
    committed,
    openingPeople: opening.people,
    resolveBeneficiary,
  });
  const folded = foldSchoolHoursPreviousPeople({
    committedPeople: committed.people,
    openingPeople: opening.people,
    consumedOpeningIds,
    accountKeyReconciliations: opening.accountKeyReconciliations,
    headReportId: data.head?.id ?? null,
    resolveBeneficiary,
  });
  const { previous, conflictingKeysByBeneficiary } = folded;
  blockers.push(...folded.blockers);
  blockers.push(
    ...validateSchoolHoursBaselineSources({
      committedSources: committed.sources,
      openingSources: opening.sources,
      consumedOpeningIds,
      currentSources: sources,
      resolveBeneficiary,
      hasOwner,
    }),
  );
  blockers.push(
    ...detectDuplicateSchoolAccountKeys(previous, conflictingKeysByBeneficiary),
  );

  const ids = [
    ...new Set([...currentPeople.keys(), ...previous.keys()]),
  ].sort();
  for (const id of ids) {
    if (!previous.has(id)) {
      blockers.push({
        code: "BASELINE_REQUIRED",
        beneficiaryId: id,
        message:
          "Review this participant's school identifier and opening already-reported balances.",
      });
    }
  }

  const contentHash = sha256({
    baselineVersion: data.config?.baselineVersion ?? 0,
    head: data.head?.id ?? null,
    people: ids.map((id) => ({
      beneficiaryId: id,
      current: currentPeople.get(id) ?? zeroSchoolHoursComponents(),
      previous: previous.get(id)?.components ?? null,
      carryHours: previous.get(id)?.carryHours ?? "0",
    })),
    sources,
    archivedSourceKeys: [...archivedSourceKeys].sort(),
    blockers,
  });

  return {
    opening,
    committed,
    previous,
    currentPeople,
    sources,
    archivedSourceKeys,
    blockers,
    contentHash,
    resolveBeneficiary,
    tutorKey,
  };
}

export function rawChangeFor(
  live: SchoolHoursComponents,
  old: SchoolHoursBaselinePerson | undefined,
): { rawChange: number | null; hoursToAdd: number | null } {
  if (!old) return { rawChange: null, hoursToAdd: null };
  const earned = minusSchoolHoursDecimal(live.earned, old.components.earned);
  const extras = minusSchoolHoursDecimal(live.extras, old.components.extras);
  const deductions = minusSchoolHoursDecimal(
    live.deductions,
    old.components.deductions,
  );
  const crew = minusSchoolHoursDecimal(live.crew, old.components.crew);
  const tutoringChange = minusSchoolHoursDecimal(
    sumSchoolHoursDecimal(earned, extras),
    deductions,
  );
  const rawChange = sumSchoolHoursDecimal(tutoringChange, crew);
  const { hoursToAdd } = quantizeSchoolHours(rawChange, old.carryHours);
  return { rawChange, hoursToAdd };
}

export async function checkRecoveryCoverage(tx: TransactionDb) {
  const [replication] = await tx.$queryRaw<
    Array<{ mode: string }>
  >`SELECT current_setting('session_replication_role') AS mode`;
  const triggers = await tx.$queryRaw<
    Array<{ tableName: string; triggerName: string; valid: boolean }>
  >`
    SELECT c.relname AS "tableName", t.tgname AS "triggerName",
      (
        t.tgenabled IN ('O','A')
        AND NOT t.tgisinternal
        AND t.tgconstraint = 0
        AND NOT t.tgdeferrable
        AND NOT t.tginitdeferred
        AND t.tgqual IS NULL
        AND t.tgattr::text = ''
        AND t.tgnargs = 0
        AND (
          (c.relname = 'ImportedRecordProvenance' AND t.tgname = 'recovery_change_journal' AND t.tgtype = 29 AND t.tgfoid = to_regprocedure('recovery_capture_imported_provenance()'))
          OR (c.relname = 'ArchiveProvenanceReceipt' AND t.tgname = 'recovery_change_journal' AND t.tgtype = 29 AND t.tgfoid = to_regprocedure('recovery_capture_archive_provenance_receipt()'))
          OR (c.relname = 'ArchiveProvenanceReceipt' AND t.tgname = 'archive_provenance_receipt_immutable' AND t.tgtype = 27 AND t.tgfoid = to_regprocedure('archive_provenance_receipt_immutable()'))
        )
      ) AS valid
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname IN ('ImportedRecordProvenance', 'ArchiveProvenanceReceipt')
      AND t.tgname IN ('recovery_change_journal', 'archive_provenance_receipt_immutable')
  `;
  const has = (table: string, trigger: string) =>
    triggers.some(
      (row) => row.tableName === table && row.triggerName === trigger && row.valid,
    );
  return {
    replicationMode: replication?.mode ?? "unknown",
    provenanceTriggerOk: has("ImportedRecordProvenance", "recovery_change_journal"),
    receiptTriggerOk: has("ArchiveProvenanceReceipt", "recovery_change_journal"),
    receiptImmutableOk: has(
      "ArchiveProvenanceReceipt",
      "archive_provenance_receipt_immutable",
    ),
  };
}

export async function readSchemaRevision(tx: TransactionDb) {
  const rows = await tx.$queryRaw<
    Array<{ migration_name: string }>
  >`SELECT migration_name FROM public._prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY finished_at DESC, migration_name DESC`;
  return {
    latestMigration: rows[0]?.migration_name ?? null,
    appliedMigrationCount: rows.length,
  };
}

export async function isActiveReferenceConfiguration(
  tx: TransactionDb,
  entity: ProvenanceRecordTable,
  row: Record<string, unknown>,
  activeTerms: readonly ActiveTermWindow[],
  activeTermIds: ReadonlySet<string>,
  now: Date,
): Promise<boolean> {
  if (row.active === true) return true;
  if (entity === "Term") return activeTermIds.has(String(row.id));
  if (entity === "TimeSlot") {
    if (!activeTermIds.size) return false;
    const used = await tx.pairing.count({
      where: {
        timeSlotId: String(row.id),
        termId: { in: [...activeTermIds] },
      },
    });
    return used > 0;
  }
  if (entity === "Room") {
    if (!activeTermIds.size) return false;
    const used = await tx.pairing.count({
      where: { roomId: String(row.id), termId: { in: [...activeTermIds] } },
    });
    return used > 0;
  }
  if (entity === "RoomAllowedSlot") {
    const roomId = typeof row.roomId === "string" ? row.roomId : null;
    const slotId = typeof row.slotId === "string" ? row.slotId : null;
    if (!roomId || !slotId) return true;
    const [room, slot] = await Promise.all([
      tx.room.findUnique({
        where: { id: roomId },
        select: { id: true },
      }),
      tx.timeSlot.findUnique({
        where: { id: slotId },
        select: { active: true },
      }),
    ]);
    if (!room || !slot || slot.active) return true;
    if (!activeTermIds.size) return false;
    const used = await tx.pairing.count({
      where: {
        termId: { in: [...activeTermIds] },
        OR: [{ roomId }, { timeSlotId: slotId }],
      },
    });
    return used > 0;
  }
  if (entity === "RoomUnavailability") {
    // RoomUnavailability models recurring weekly room blackouts (dayOfWeek/startMin/endMin)
    // with no active flag or date column; every blackout governs live recurring scheduling.
    return true;
  }
  if (entity === "Subject") {
    if (!activeTermIds.size) return false;
    const used = await tx.pairing.count({
      where: {
        subject: String(row.name),
        termId: { in: [...activeTermIds] },
      },
    });
    return used > 0;
  }
  if (entity === "CourseGroup") {
    const subjects = await tx.subject.findMany({
      where: { groupId: String(row.id) },
      select: { name: true, active: true },
    });
    if (subjects.some((s) => s.active)) return true;
    if (!subjects.length || !activeTermIds.size) return false;
    const used = await tx.pairing.count({
      where: {
        subject: { in: subjects.map((s) => s.name) },
        termId: { in: [...activeTermIds] },
      },
    });
    return used > 0;
  }
  if (entity === "SubjectLevel") {
    const subjects = await tx.subject.findMany({
      where: { levelId: String(row.id) },
      select: { name: true, active: true },
    });
    if (subjects.some((s) => s.active)) return true;
    if (!subjects.length || !activeTermIds.size) return false;
    const used = await tx.pairing.count({
      where: {
        subject: { in: subjects.map((s) => s.name) },
        termId: { in: [...activeTermIds] },
      },
    });
    return used > 0;
  }
  if (entity === "SchoolCalendarDay") {
    if (
      typeof row.date !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(row.date)
    ) {
      return true;
    }
    const parsed = new Date(`${row.date}T00:00:00Z`);
    if (
      !Number.isFinite(parsed.getTime()) ||
      parsed.toISOString().slice(0, 10) !== row.date
    ) {
      return true;
    }
    const todayUtc = now.toISOString().slice(0, 10);
    if (row.date >= todayUtc) return true;
    const timeZone = await getProgramTimeZone(tx);
    const programToday = programDateKey(now, timeZone);
    if (row.date >= programToday) return true;
    for (const term of activeTerms) {
      if (!term.startDate) continue;
      const startKey = term.startDate.toISOString().slice(0, 10);
      const endKey = term.endDate
        ? term.endDate.toISOString().slice(0, 10)
        : null;
      if (row.date >= startKey && (!endKey || row.date <= endKey)) {
        return true;
      }
    }
    return false;
  }
  return false;
}

export async function checkLiveParentBoundaries(
  tx: TransactionDb,
  candidate: ValidatedCandidate,
  row: Record<string, unknown>,
  activeTermIds: ReadonlySet<string>,
  batchMarkingSessions: ReadonlySet<string>,
  now: Date,
): Promise<{
  isLiveNative: boolean;
  signals: string[];
  warnings: string[];
  blockers: ProvenanceBlocker[];
}> {
  const signals: string[] = [];
  const warnings: string[] = [];
  const blockers: ProvenanceBlocker[] = [];
  let isLiveNative = false;

  if (candidate.entity === "Session") {
    const pairing =
      typeof row.pairingId === "string"
        ? await tx.pairing.findUnique({
            where: { id: row.pairingId },
            select: { termId: true },
          })
        : null;
    if (pairing && activeTermIds.has(pairing.termId)) {
      isLiveNative = true;
      signals.push("ACTIVE_TERM_SESSION");
      blockers.push({
        code: "ACTIVE_TERM_RECORD_CANNOT_BE_ARCHIVED",
        message:
          "Session belongs to an active term; classify only historical archive sessions.",
      });
    }
    const blockPrimary = String(row.mergeGroupId ?? row.id);
    const siblings = await tx.session.findMany({
      where: { OR: [{ id: blockPrimary }, { mergeGroupId: blockPrimary }] },
      select: { id: true },
    });
    if (siblings.length > 1) {
      const otherIds = siblings
        .map((s) => s.id)
        .filter((id) => id !== candidate.recordId);
      const otherImported = await tx.importedRecordProvenance.findMany({
        where: { entity: "Session", recordId: { in: otherIds } },
        select: { recordId: true },
      });
      const markedSet = new Set([
        ...otherImported.map((r) => r.recordId),
        ...batchMarkingSessions,
      ]);
      if (otherIds.some((id) => !markedSet.has(id))) {
        signals.push("MIXED_ORIGIN_MERGED_BLOCK");
        warnings.push(
          "Merged session block contains unclassified sibling sessions; classifying this session freezes slot propagation and flag reconsideration for the whole merged block.",
        );
      }
    }
  } else if (candidate.entity === "SessionTutee") {
    const session = await tx.session.findUnique({
      where: { id: String(candidate.key.sessionId) },
      select: { pairing: { select: { termId: true } } },
    });
    if (session?.pairing && activeTermIds.has(session.pairing.termId)) {
      isLiveNative = true;
      signals.push("ACTIVE_TERM_SESSION");
      blockers.push({
        code: "ACTIVE_TERM_RECORD_CANNOT_BE_ARCHIVED",
        message:
          "SessionTutee belongs to a session in an active term; classify only historical archive records.",
      });
    }
  } else if (candidate.entity === "Pairing" || candidate.entity === "PairingGroup") {
    if (typeof row.termId === "string" && activeTermIds.has(row.termId)) {
      isLiveNative = true;
      signals.push("ACTIVE_TERM_PAIRING");
      blockers.push({
        code: "ACTIVE_TERM_RECORD_CANNOT_BE_ARCHIVED",
        message: `${candidate.entity} belongs to an active term and cannot be archived.`,
      });
    }
  } else if (candidate.entity === "PairingTutee") {
    const pairing = await tx.pairing.findUnique({
      where: { id: String(candidate.key.pairingId) },
      select: { termId: true },
    });
    if (pairing && activeTermIds.has(pairing.termId)) {
      isLiveNative = true;
      signals.push("ACTIVE_TERM_PAIRING");
      blockers.push({
        code: "ACTIVE_TERM_RECORD_CANNOT_BE_ARCHIVED",
        message: "PairingTutee belongs to an active term and cannot be archived.",
      });
    }
  } else if (candidate.entity === "MeetingAttendance") {
    const meeting = await tx.tutorMeeting.findUnique({
      where: { id: String(row.meetingId) },
      select: { date: true },
    });
    if (meeting && meeting.date.getTime() > now.getTime()) {
      isLiveNative = true;
      signals.push("UPCOMING_MEETING_ATTENDANCE");
      blockers.push({
        code: "ACTIVE_OR_LIVE_RECORD_CANNOT_BE_ARCHIVED",
        message: "MeetingAttendance belongs to an upcoming meeting.",
      });
    }
  } else if (
    candidate.entity === "InterviewAssignment" ||
    candidate.entity === "InterviewVote" ||
    candidate.entity === "ApplicationSubjectIntent"
  ) {
    const appId =
      candidate.entity === "ApplicationSubjectIntent"
        ? String(row.applicationId)
        : String(candidate.key.applicationId);
    const app = await tx.tutorApplication.findUnique({
      where: { id: appId },
      select: { status: true },
    });
    if (app && !["ACCEPTED", "REJECTED", "RECALLED"].includes(app.status)) {
      isLiveNative = true;
      signals.push("PENDING_APPLICATION_CHILD");
      blockers.push({
        code: "ACTIVE_OR_LIVE_RECORD_CANNOT_BE_ARCHIVED",
        message: `${candidate.entity} belongs to an active/pending TutorApplication.`,
      });
    }
  } else if (
    candidate.entity === "TutorQualification" ||
    candidate.entity === "QualificationGrant"
  ) {
    const tutor = await tx.tutor.findUnique({
      where: { id: String(candidate.key.tutorId) },
      select: { status: true },
    });
    if (tutor?.status === "ACTIVE") {
      isLiveNative = true;
      signals.push("ACTIVE_TUTOR_MEMBERSHIP");
      blockers.push({
        code: "ACTIVE_MEMBERSHIP_RECORD_CANNOT_BE_ARCHIVED",
        message: `${candidate.entity} belongs to an ACTIVE tutor; preserve current memberships.`,
      });
    }
  }

  return { isLiveNative, signals, warnings, blockers };
}

export function projectReceipt(
  row: {
    id: string;
    actorId: string;
    planHash: string;
    fingerprint: string;
    reason: string;
    channel: string;
    evidence: unknown;
    subjects: unknown;
    createdAt: Date;
  },
  replayed: boolean,
): AppliedProvenanceReceipt {
  const parsedEvidence = receiptEvidenceSchema.safeParse(row.evidence);
  const subjects = z
    .array(z.object({ entity: z.string(), recordId: z.string() }))
    .safeParse(row.subjects);
  return {
    version: 1,
    receiptId: row.id,
    actorId: row.actorId,
    planHash: row.planHash,
    fingerprint: row.fingerprint,
    reason: row.reason,
    channel: row.channel,
    createdAt: row.createdAt.toISOString(),
    replayed,
    summary: parsedEvidence.success
      ? {
          markedCount: parsedEvidence.data.markedCount,
          releasedCount: parsedEvidence.data.releasedCount,
          noOpCount: parsedEvidence.data.noOpCount,
          entityCounts: parsedEvidence.data.entityCounts,
        }
      : { markedCount: 0, releasedCount: 0, noOpCount: 0, entityCounts: {} },
    subjects: subjects.success ? subjects.data : [],
  };
}
