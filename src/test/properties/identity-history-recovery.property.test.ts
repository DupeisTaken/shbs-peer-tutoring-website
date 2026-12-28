import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { strToU8, zipSync } from "fflate";
import { csvDecimal, toCsv } from "~/lib/csv";
import {
  decodeRecordCell,
  parseRecordCsv,
  recordCsv,
  transferFilesSchema,
  type TransferFile,
} from "~/lib/record-transfer";
import {
  createRecordArchive,
  readRecordArchive,
} from "~/lib/record-transfer-archive";
import {
  crewStatusRequestTargetError,
  HISTORICAL_TUTOR_STATUSES,
  historicalAcademicRecordTargetError,
  historicalImportError,
  isActiveCrewUser,
  isActiveParticipantUser,
  isCanonicalImportedUsername,
  isHistoricalTutorStatus,
  legacySignupDeclineTargetError,
  normalizeImportedEmail,
  oldestLivePatrolBucketMs,
  recordTransferImportError,
  tutorStatusRequestTargetError,
  type HistoricalUserTargetState,
} from "~/server/record-transfer-boundary";
import {
  PATROL_CREDIT_INTERVAL_MS,
  patrolEvidenceWindows,
} from "~/server/crew/patrol-credit";
import { parseCourseImport } from "~/lib/course-import";
import { tutorSubjectGroups } from "~/lib/tutor-details";
import { matchesPersonSearch } from "~/lib/person-search";
import {
  HISTORICAL_BATCH_LIMIT,
  HISTORICAL_CSV_COLUMNS,
  historicalCorrectionCsv,
  isHistoricalTutor,
  parseHistoricalCorrectionCsv,
  type HistoricalCorrectionRow,
} from "~/lib/historical-academics";
import {
  isHistoricalTutee,
  matchesTuteeHistoryView,
} from "~/lib/tutee-history";
import { departureChange } from "~/lib/school-departure";
import { isPastTutor, visibleTutors } from "~/lib/tutor-visibility";
import {
  tutorDirectoryAnchor,
  tutorIdFromDirectoryHash,
} from "~/lib/tutor-directory-link";
import { studentAbortReasonHash } from "~/lib/student-abort-intent";
import { isStudentAbortReceiptPost } from "~/lib/student-abort-receipt-transport";
import {
  legacySignupDeclineView,
  type LegacySignupDeclineSnapshot,
} from "~/lib/legacy-signup-decline";
import {
  LIVE_HEAD_WHERE,
  resolveBootstrapAdminRole,
  type ExistingBootstrapUser,
} from "../../../scripts/create-admin";
import {
  buildGraduatedWithoutDepartureQuery,
  runBackfillSchoolDepartures,
  shouldSkipBackfillAccount,
  type BackfillAccount,
} from "../../../scripts/backfill-school-departures";
import {
  localizedLegacySignupDeclineError,
  PUBLISHED_SESSION_DECLINE_MESSAGE,
} from "~/lib/legacy-signup-decline-error";
import {
  localizedPatrolCorrectionError,
  PATROL_CHANGED_MESSAGE,
} from "~/lib/patrol-correction-error";
import {
  reconcilePersonSources,
  type PersonReconciliationSnapshot,
} from "~/server/person-reconciliation";
import { collectRetiredOwnershipChangedReaders } from "~/server/person-history-correction";
import {
  assertIdentityAuthorityClosure,
  credentialRetirementOrder,
} from "~/server/recovery/operator-identity";
import { OperatorError } from "~/server/recovery/operator-cli";
import { planAccountProfileLocks } from "~/server/account-profile-lock";
import {
  currentActiveTuteeWhere,
  isCurrentActiveTutee,
  isSurvivingActiveTermPairing,
} from "~/server/participant-execution";
import { tutorEmailClaimBlocker } from "~/server/auth/tutor-link";
import { emailMatchedTutorBlockReason } from "~/server/auth/registration";
import { hashesEqual } from "~/server/auth/timing-safe";
import {
  RECOVERY_EVIDENCE,
  recoveryCoveragePrefix,
  recoveryEvidenceMessage,
  recoveryEventPrefix,
} from "~/lib/recovery-evidence";
import {
  validateAdmissionRootChanges,
  type AdmissionRootChange,
  type AdmissionRootContext,
} from "~/server/recovery/admission-root-policy";
import {
  assertReviewedRecoverySchema,
  reviewedRecoverySchemaMetadata,
} from "~/server/recovery/operator-schema";
import { orderReconciledEmailDeliveries } from "~/server/recovery/operator-delivery-order";
import {
  canonicalJson,
  databaseIdentity,
  planHash,
  postgresClientUrl,
} from "~/server/recovery/operator-plan";
import {
  assertIsolatedEndpoint,
  compareCheckpoints,
  credentials,
} from "~/server/recovery/operator-site";
import {
  assertRotatedSigningSecrets,
  type OverlaySnapshot,
} from "~/server/recovery/operator-reconcile";
import {
  nextQueueDifferences,
  type NextQueueSnapshot,
} from "~/server/recovery/operator-next";
import {
  historicalAcademicSnapshot,
  historicalAcademicSnapshotsBatch,
} from "~/server/historical-academic-snapshot";
import {
  acceptanceAccountAllowed,
  assertIsolatedRehearsalIdentity,
} from "~/server/recovery/operator-cutover";
import { lockAccountProfiles } from "~/server/account-profile-lock";
import {
  afterCommitScope,
  deferUntilCommit,
  flushCommittedEffects,
  runWithAfterCommitScope,
} from "~/server/db-scope";
import { lockCheckpointActorAndProfiles } from "~/server/recovery/checkpoint";
import { readRecoveryReceipt } from "~/server/recovery/receipt";
import { unsupportedDependentTables } from "~/server/recovery/admission";
import type { DomainDb, TransactionDb } from "~/server/transactions";
import {
  boundedDateArb,
  hexStringArb,
  isoDateKeyArb,
  permuteWithKeys,
  PROP_RUNS,
  prototypeKeyArb,
  reverseObjectKeys,
  safeIdArb,
  schoolYearArb,
} from "./helpers";

const FORMULA_LEADERS = ["=", "+", "-", "@", "＝", "＋", "－", "＠"] as const;

const ALPHA_CHARS =
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
const LOWER_ALNUM_UNDERSCORE = "abcdefghijklmnopqrstuvwxyz0123456789_".split(
  "",
);

const alphaStringArb = (minLength: number, maxLength: number) =>
  fc.string({
    unit: fc.constantFrom(...ALPHA_CHARS),
    minLength,
    maxLength,
  });

const lowerSlugArb = (minLength: number, maxLength: number) =>
  fc.string({
    unit: fc.constantFrom(...LOWER_ALNUM_UNDERSCORE),
    minLength,
    maxLength,
  });

const trickyTextArb = fc.oneof(
  fc.string({ maxLength: 32 }),
  fc.constantFrom(
    "",
    "\\N",
    "\\\\N",
    "'",
    "''",
    "\\'",
    "'=1+1",
    "=SUM(A1:A2)",
    "+cmd|' /C calc'!A0",
    "-2+3",
    "@SUM(1+1)",
    "＝1+1",
    "＋1",
    "－1",
    "＠SUM",
    " \t=1+1",
    "\r\n=1+1",
    "\u0000nullbyte",
    "\u001funitsep",
    "\u007fdel",
    'a,"b",c',
    "line1\r\nline2\nline3\rline4",
    "中文姓名 🎓 café",
  ),
  fc
    .tuple(
      fc.constantFrom("", " ", "\t", "\\", "'", "=", "+", "-", "@"),
      fc.string({ maxLength: 20 }),
    )
    .map(([prefix, body]) => `${prefix}${body}`),
);

function parseRfc4180(csv: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  let i = 0;
  while (i < csv.length) {
    const ch = csv[i];
    if (inQuotes) {
      if (ch === '"') {
        if (csv[i + 1] === '"') {
          cell += '"';
          i += 2;
        } else {
          inQuotes = false;
          i += 1;
        }
      } else {
        cell += ch ?? "";
        i += 1;
      }
    } else if (ch === '"') {
      inQuotes = true;
      i += 1;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
      i += 1;
    } else if (ch === "\r" && csv[i + 1] === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      i += 2;
    } else {
      cell += ch ?? "";
      i += 1;
    }
  }
  expect(inQuotes).toBe(false);
  row.push(cell);
  rows.push(row);
  return rows;
}

function isUnsafeCsvString(value: string): boolean {
  const prefix = value.trimStart();
  const isControl = (text: string) =>
    text.length > 0 &&
    (text.charCodeAt(0) <= 0x1f || text.charCodeAt(0) === 0x7f);
  return (
    /^[=+\-@＝＋－＠]/u.test(prefix) || isControl(value) || isControl(prefix)
  );
}

function expectOperatorError(fn: () => unknown, expectedCode: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(OperatorError);
  if (caught instanceof OperatorError) {
    expect(caught.code).toBe(expectedCode);
  }
}

function replaceAsciiBytes(
  buffer: Uint8Array,
  search: string,
  replacement: string,
): Uint8Array {
  const target = strToU8(search);
  const next = strToU8(replacement);
  expect(target.length).toBe(next.length);
  const out = new Uint8Array(buffer);
  for (let i = 0; i <= out.length - target.length; i++) {
    let matched = true;
    for (let j = 0; j < target.length; j++) {
      if (out[i + j] !== target[j]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      out.set(next, i);
      i += target.length - 1;
    }
  }
  return out;
}

describe("Cluster 1: CSV formula-injection neutralization & RFC-4180 integrity (8561a93ce)", () => {
  it("neutralizes OWASP formula-leading strings (with optional leading whitespace/control) and ASCII control prefixes", () => {
    const leadingWsArb = fc.string({
      unit: fc.constantFrom(" ", "\t", "\n", "\r", "\u00a0"),
      minLength: 0,
      maxLength: 4,
    });
    const formulaStringArb = fc
      .tuple(
        leadingWsArb,
        fc.constantFrom(...FORMULA_LEADERS),
        fc.string({ maxLength: 24 }),
      )
      .map(([ws, leader, rest]) => `${ws}${leader}${rest}`);
    const nonWhitespaceControlArb = fc.oneof(
      fc.integer({ min: 0x00, max: 0x08 }),
      fc.integer({ min: 0x0e, max: 0x1f }),
      fc.constant(0x7f),
    );
    const controlStringArb = fc.oneof(
      fc
        .tuple(
          fc.oneof(fc.integer({ min: 0x00, max: 0x1f }), fc.constant(0x7f)),
          fc.string({ maxLength: 20 }),
        )
        .map(([code, rest]) => `${String.fromCharCode(code)}${rest}`),
      fc
        .tuple(
          fc.constantFrom(" ", "  "),
          nonWhitespaceControlArb,
          fc.string({ maxLength: 20 }),
        )
        .map(([ws, code, rest]) => `${ws}${String.fromCharCode(code)}${rest}`),
    );

    fc.assert(
      fc.property(fc.oneof(formulaStringArb, controlStringArb), (cell) => {
        const csv = toCsv([[cell]]);
        expect(csv.startsWith('"') && csv.endsWith('"')).toBe(true);
        const parsed = parseRfc4180(csv);
        expect(parsed).toEqual([[`'${cell}`]]);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("keeps finite numbers (including negative) unprefixed and serializes null as empty string", () => {
    fc.assert(
      fc.property(
        fc.double({ noNaN: true, noDefaultInfinity: true }),
        (num) => {
          expect(toCsv([[num]])).toBe(String(num));
          expect(toCsv([[null, num, null]])).toBe(`,${String(num)},`);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("keeps validated negative/positive exact decimal strings numeric via csvDecimal while still neutralizing formulas", () => {
    const decimalArb = fc
      .tuple(
        fc.boolean(),
        fc.nat({ max: 100_000 }),
        fc.option(fc.stringMatching(/^\d{1,16}$/), { nil: null }),
      )
      .map(
        ([neg, whole, frac]) =>
          `${neg ? "-" : ""}${whole}${frac !== null ? `.${frac}` : ""}`,
      );

    fc.assert(
      fc.property(decimalArb, (dec) => {
        expect(toCsv([[csvDecimal(dec)]])).toBe(dec);
        expect(toCsv([[null, csvDecimal(dec), null]])).toBe(`,${dec},`);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    const formulaBypassArb = fc.constantFrom(
      "-1+1",
      "-SUM(A1:A2)",
      "-cmd|'/C calc'!A0",
      "+0.25",
      "=1-2",
      "@SUM(1,2)",
      " -0.25",
      "\t-0.25",
      "-0.25 ",
      "-.25",
    );
    fc.assert(
      fc.property(formulaBypassArb, (payload) => {
        const csv = toCsv([[csvDecimal(payload)]]);
        expect(csv.startsWith('"\'')).toBe(true);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("preserves exact RFC-4180 row counts, cell counts, and cell semantics across commas, quotes, CR/LF, numbers, and nulls", () => {
    const cellArb: fc.Arbitrary<string | number | null> = fc.oneof(
      trickyTextArb,
      fc.integer({ min: -1_000_000, max: 1_000_000 }),
      fc.constant(null),
    );
    const matrixArb = fc
      .integer({ min: 1, max: 6 })
      .chain((cols) =>
        fc.array(fc.array(cellArb, { minLength: cols, maxLength: cols }), {
          minLength: 1,
          maxLength: 8,
        }),
      );

    fc.assert(
      fc.property(matrixArb, (rows) => {
        const csv = toCsv(rows);
        const parsed = parseRfc4180(csv);
        expect(parsed.length).toBe(rows.length);
        for (let r = 0; r < rows.length; r++) {
          const expectedRow = rows[r] ?? [];
          const actualRow = parsed[r] ?? [];
          expect(actualRow.length).toBe(expectedRow.length);
          for (let c = 0; c < expectedRow.length; c++) {
            const raw = expectedRow[c];
            const expectedText =
              raw === null || raw === undefined
                ? ""
                : typeof raw === "string" && isUnsafeCsvString(raw)
                  ? `'${raw}`
                  : String(raw);
            expect(actualRow[c]).toBe(expectedText);
          }
        }
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

describe("Cluster 2: Record transfer CSV, ZIP archives & historical import boundary (26809fdfd, fa7f2ff50, bd4198324)", () => {
  it("round-trips arbitrary strings and nulls losslessly through recordCsv -> parseRecordCsv -> decodeRecordCell", () => {
    const columnsArb = fc.uniqueArray(alphaStringArb(2, 12), {
      minLength: 2,
      maxLength: 5,
    });
    const cellValueArb = fc.oneof(trickyTextArb, fc.constant(null));

    fc.assert(
      fc.property(
        columnsArb.chain((columns) =>
          fc.tuple(
            fc.constant(columns),
            fc.array(
              fc.array(cellValueArb, {
                minLength: columns.length,
                maxLength: columns.length,
              }),
              { minLength: 1, maxLength: 8 },
            ),
          ),
        ),
        ([columns, valueRows]) => {
          const objects = valueRows.map((values) =>
            Object.fromEntries(columns.map((col, idx) => [col, values[idx]])),
          );
          const encoded = recordCsv(columns, objects);
          expect(encoded.startsWith("\uFEFF")).toBe(true);

          const parsedWithBom = parseRecordCsv(encoded);
          const parsedWithoutBom = parseRecordCsv(encoded.slice(1));
          expect(parsedWithBom).toEqual(parsedWithoutBom);

          const [header, ...dataRows] = parsedWithBom;
          expect(header).toEqual(columns);
          expect(dataRows.length).toBe(valueRows.length);
          for (let r = 0; r < valueRows.length; r++) {
            const decoded = (dataRows[r] ?? []).map((cell) =>
              decodeRecordCell(cell),
            );
            expect(decoded).toEqual(valueRows[r]);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("rejects malformed quoting in parseRecordCsv", () => {
    const safeTokenArb = alphaStringArb(1, 10);
    const malformedCsvArb = fc.oneof(
      // Unclosed quote
      safeTokenArb.map((t) => `a,b\r\n"${t},x`),
      // Quote inside unquoted cell
      fc.tuple(safeTokenArb, safeTokenArb).map(([a, b]) => `col\r\n${a}"${b}`),
      // Trailing characters after closing quote
      fc.tuple(safeTokenArb, safeTokenArb).map(([a, b]) => `col\r\n"${a}"${b}`),
    );

    fc.assert(
      fc.property(malformedCsvArb, (csv) => {
        expect(() => parseRecordCsv(csv)).toThrow();
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("validates transferFilesSchema: rejects duplicate names and invalid filenames", () => {
    const validNameArb = alphaStringArb(1, 16).map((base) => `${base}.csv`);
    const badNameArb = fc.oneof(
      alphaStringArb(1, 10).map((base) => `../${base}.csv`),
      alphaStringArb(1, 10).map((base) => `dir/${base}.csv`),
      alphaStringArb(1, 10).map((base) => `${base}.txt`),
      alphaStringArb(1, 10).map((base) => `${base}.CSV`),
      alphaStringArb(1, 10).map((base) => `${base}1.csv`),
      alphaStringArb(1, 10).map((base) => `${base}_x.csv`),
      fc.constant(".csv"),
      fc.constant(""),
    );

    fc.assert(
      fc.property(validNameArb, fc.string({ maxLength: 40 }), (name, text) => {
        expect(
          transferFilesSchema.safeParse([
            { name, text },
            { name, text: `${text}x` },
          ]).success,
        ).toBe(false);
      }),
      { numRuns: PROP_RUNS.fast },
    );

    fc.assert(
      fc.property(badNameArb, fc.string({ maxLength: 40 }), (name, text) => {
        expect(transferFilesSchema.safeParse([{ name, text }]).success).toBe(
          false,
        );
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("round-trips ZIP archives losslessly via createRecordArchive / readRecordArchive ignoring README.txt", () => {
    const fileListArb = fc
      .uniqueArray(alphaStringArb(2, 12), { minLength: 1, maxLength: 6 })
      .chain((names) =>
        fc.tuple(
          ...names.map((base) =>
            trickyTextArb.map(
              (text): TransferFile => ({ name: `${base}.csv`, text }),
            ),
          ),
        ),
      );

    fc.assert(
      fc.property(fileListArb, (files) => {
        const archive = createRecordArchive(files);
        const extracted = readRecordArchive(archive);
        expect(extracted.some((f) => f.name === "README.txt")).toBe(false);
        const byName = (list: readonly TransferFile[]) =>
          [...list].sort((a, b) => a.name.localeCompare(b.name));
        expect(byName(extracted)).toEqual(byName(files));
      }),
      { numRuns: PROP_RUNS.heavy },
    );
  });

  it("rejects path traversal, unsupported filenames, and duplicate entries in readRecordArchive", () => {
    const badArchiveNameArb = fc.oneof(
      alphaStringArb(1, 8).map((base) => `../${base}.csv`),
      alphaStringArb(1, 8).map((base) => `nested/${base}.csv`),
      alphaStringArb(1, 8).map((base) => `..\\${base}.csv`),
      alphaStringArb(1, 8).map((base) => `${base}.txt`),
      alphaStringArb(1, 8).map((base) => `${base}_1.csv`),
    );

    fc.assert(
      fc.property(badArchiveNameArb, fc.string({ maxLength: 30 }), (name, t) => {
        const bytes = zipSync({ [name]: strToU8(t) }, { level: 0 });
        expect(() => readRecordArchive(bytes)).toThrow(
          "ZIP contains an unsupported or duplicate filename.",
        );
      }),
      { numRuns: PROP_RUNS.heavy },
    );

    fc.assert(
      fc.property(
        alphaStringArb(1, 20),
        alphaStringArb(1, 20),
        (textA, textB) => {
          const rawZip = zipSync(
            {
              "DupEntryA.csv": strToU8(`col\r\n${textA}`),
              "DupEntryB.csv": strToU8(`col\r\n${textB}`),
            },
            { level: 0 },
          );
          const duplicateZip = replaceAsciiBytes(
            rawZip,
            "DupEntryB.csv",
            "DupEntryA.csv",
          );
          expect(() => readRecordArchive(duplicateZip)).toThrow(
            "ZIP contains an unsupported or duplicate filename.",
          );
        },
      ),
      { numRuns: PROP_RUNS.heavy },
    );
  });

  it("enforces inactive/terminal states, past timestamps, inactive announcements, and RoomUnavailability refusal in historicalImportError", () => {
    const terminalTableSpecs = [
      {
        table: "TutorApplication",
        field: "status",
        valid: ["ACCEPTED", "REJECTED", "RECALLED"],
        invalid: ["PENDING", "INTERVIEW"],
      },
      {
        table: "CrewApplication",
        field: "status",
        valid: ["ACCEPTED", "REJECTED"],
        invalid: ["PENDING"],
      },
      {
        table: "TutorQualification",
        field: "status",
        valid: ["APPROVED", "REJECTED"],
        invalid: ["PENDING"],
      },
      {
        table: "TutorStatusRequest",
        field: "state",
        valid: ["APPROVED", "DENIED", "RECALLED"],
        invalid: ["PENDING"],
      },
      {
        table: "TuteeRemovalRequest",
        field: "state",
        valid: ["APPROVED", "DENIED", "RECALLED", "REINSTATED"],
        invalid: ["PENDING"],
      },
      {
        table: "CrewStatusRequest",
        field: "state",
        valid: ["APPROVED", "DENIED", "RECALLED"],
        invalid: ["PENDING"],
      },
      {
        table: "StudentRequestReview",
        field: "state",
        valid: ["APPROVED", "DENIED", "RECALLED", "REINSTATED"],
        invalid: ["PENDING"],
      },
      {
        table: "StudentSignupAppeal",
        field: "state",
        valid: ["ACCEPTED", "REJECTED"],
        invalid: ["PENDING"],
      },
      {
        table: "StudentAppeal",
        field: "state",
        valid: ["UPHELD", "REJECTED"],
        invalid: ["PENDING"],
      },
      {
        table: "SessionFlag",
        field: "state",
        valid: ["DISMISSED", "WARNED", "PENALIZED", "ESCALATED"],
        invalid: ["PENDING"],
      },
      {
        table: "StudentSurvey",
        field: "state",
        valid: ["RECALLED", "DISQUALIFIED", "ABORTED", "INVALID_REJECTED"],
        invalid: ["OPEN"],
      },
      {
        table: "DisciplinaryCard",
        field: "reviewStatus",
        valid: ["VALID", "INVALID"],
        invalid: ["PENDING"],
      },
    ] as const;

    // Tutor & Tutee status boundary
    fc.assert(
      fc.property(
        fc.constantFrom("GRADUATED", "OPTED_OUT", "ARCHIVED", "TRANSFERRED"),
        fc.constantFrom("ACTIVE", "PENDING", "UNKNOWN"),
        (validTutorStatus, invalidTutorStatus) => {
          expect(
            historicalImportError("Tutor", { status: validTutorStatus }),
          ).toBeNull();
          expect(
            historicalImportError("Tutor", { status: invalidTutorStatus }),
          ).not.toBeNull();
          expect(
            historicalImportError("Tutee", { status: "INACTIVE" }),
          ).toBeNull();
          expect(
            historicalImportError("Tutee", { status: invalidTutorStatus }),
          ).not.toBeNull();
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // Workflow terminal tables
    fc.assert(
      fc.property(fc.constantFrom(...terminalTableSpecs), (spec) => {
        for (const validVal of spec.valid) {
          expect(
            historicalImportError(spec.table, { [spec.field]: validVal }),
          ).toBeNull();
        }
        for (const invalidVal of spec.invalid) {
          expect(
            historicalImportError(spec.table, { [spec.field]: invalidVal }),
          ).not.toBeNull();
        }
      }),
      { numRuns: PROP_RUNS.fast },
    );

    // Past vs future timestamps across TutorMeeting, Patrol, PatrolObservation, PatrolCreditWindow, PolicyAcceptance, SchoolCalendarDay
    const nowArb = fc.date({
      min: new Date("2022-01-01T00:00:00.000Z"),
      max: new Date("2032-12-31T00:00:00.000Z"),
      noInvalidDate: true,
    });
    const positiveDeltaArb = fc.integer({ min: 1, max: 365 * 86_400_000 });

    fc.assert(
      fc.property(nowArb, positiveDeltaArb, (now, delta) => {
        const past = new Date(now.getTime() - delta);
        const future = new Date(now.getTime() + delta);
        const patrolCutoff = oldestLivePatrolBucketMs(now);
        const safeHistoricalPatrol = new Date(patrolCutoff - delta);
        const todayUtc = now.toISOString().slice(0, 10);
        const yesterdayUtc = new Date(now.getTime() - 86_400_000)
          .toISOString()
          .slice(0, 10);
        const tomorrowUtc = new Date(now.getTime() + 86_400_000)
          .toISOString()
          .slice(0, 10);

        expect(
          historicalImportError("TutorMeeting", { date: past }, now),
        ).toBeNull();
        expect(
          historicalImportError("TutorMeeting", { date: future }, now),
        ).not.toBeNull();

        // Issue #1159: Patrol / PatrolObservation / PatrolCreditWindow must be strictly before
        // the earliest 20-minute bucket reachable by a live submission, and never omitted.
        expect(
          historicalImportError(
            "Patrol",
            { createdAt: safeHistoricalPatrol, creditAwardedAt: safeHistoricalPatrol },
            now,
          ),
        ).toBeNull();
        expect(
          historicalImportError(
            "Patrol",
            { createdAt: safeHistoricalPatrol, creditAwardedAt: null },
            now,
          ),
        ).toBeNull();
        expect(
          historicalImportError(
            "Patrol",
            { createdAt: future, creditAwardedAt: null },
            now,
          ),
        ).not.toBeNull();
        expect(
          historicalImportError(
            "Patrol",
            { createdAt: safeHistoricalPatrol, creditAwardedAt: future },
            now,
          ),
        ).not.toBeNull();
        expect(
          historicalImportError("Patrol", { creditAwardedAt: null }, now),
        ).not.toBeNull();
        expect(
          historicalImportError(
            "PatrolObservation",
            { observedAt: safeHistoricalPatrol },
            now,
          ),
        ).toBeNull();
        expect(
          historicalImportError(
            "PatrolObservation",
            { observedAt: future },
            now,
          ),
        ).not.toBeNull();
        expect(
          historicalImportError("PatrolObservation", {}, now),
        ).not.toBeNull();
        expect(
          historicalImportError(
            "PatrolCreditWindow",
            { windowStart: safeHistoricalPatrol },
            now,
          ),
        ).toBeNull();
        expect(
          historicalImportError(
            "PatrolCreditWindow",
            { windowStart: future },
            now,
          ),
        ).not.toBeNull();

        expect(
          historicalImportError("PolicyAcceptance", { acceptedAt: past }, now),
        ).toBeNull();
        expect(
          historicalImportError(
            "PolicyAcceptance",
            { acceptedAt: future },
            now,
          ),
        ).not.toBeNull();
        expect(
          historicalImportError("PolicyAcceptance", { acceptedAt: null }, now),
        ).not.toBeNull();

        expect(
          historicalImportError(
            "SchoolCalendarDay",
            { date: yesterdayUtc, updatedAt: past },
            now,
          ),
        ).toBeNull();
        expect(
          historicalImportError("SchoolCalendarDay", { date: todayUtc }, now),
        ).not.toBeNull();
        expect(
          historicalImportError(
            "SchoolCalendarDay",
            { date: tomorrowUtc },
            now,
          ),
        ).not.toBeNull();
        expect(
          historicalImportError(
            "SchoolCalendarDay",
            { date: "2023-02-30" },
            now,
          ),
        ).not.toBeNull();

        expect(
          historicalImportError("AcademicConfirmation", { confirmedAt: past }, now),
        ).toBeNull();
        expect(
          historicalImportError("AcademicConfirmation", { confirmedAt: future }, now),
        ).not.toBeNull();
        expect(
          historicalImportError("AnnouncementAck", { ackedAt: past }, now),
        ).toBeNull();
        expect(
          historicalImportError("AnnouncementAck", { ackedAt: future }, now),
        ).not.toBeNull();
      }),
      { numRuns: PROP_RUNS.standard },
    );

    // Issue #1159: Every Patrol/PatrolObservation/PatrolCreditWindow timestamp inside the
    // 20-minute rolling cooldown or any live submission bucket is rejected, while every
    // accepted timestamp is strictly outside the rolling cooldown and disjoint from all live buckets.
    fc.assert(
      fc.property(
        nowArb,
        fc.integer({ min: 0, max: PATROL_CREDIT_INTERVAL_MS }),
        fc.integer({ min: 0, max: PATROL_CREDIT_INTERVAL_MS }),
        (now, liveObsOffset, recentOffset) => {
          const cutoff = oldestLivePatrolBucketMs(now);
          const inCooldown = new Date(
            now.getTime() - Math.min(recentOffset, PATROL_CREDIT_INTERVAL_MS - 1),
          );
          expect(
            historicalImportError("Patrol", { createdAt: inCooldown }, now),
          ).not.toBeNull();
          expect(
            historicalImportError(
              "PatrolObservation",
              { observedAt: inCooldown },
              now,
            ),
          ).not.toBeNull();
          expect(
            historicalImportError(
              "PatrolCreditWindow",
              { windowStart: new Date(cutoff) },
              now,
            ),
          ).not.toBeNull();

          const acceptedTs = new Date(cutoff - 1 - recentOffset);
          expect(
            historicalImportError("Patrol", { createdAt: acceptedTs }, now),
          ).toBeNull();
          expect(now.getTime() - acceptedTs.getTime()).toBeGreaterThanOrEqual(
            PATROL_CREDIT_INTERVAL_MS,
          );
          const liveObs = new Date(now.getTime() - liveObsOffset);
          const liveBuckets = patrolEvidenceWindows([{ observedAt: liveObs }]).map(
            (d) => d.getTime(),
          );
          const acceptedBucket = patrolEvidenceWindows([
            { observedAt: acceptedTs },
          ])[0]!.getTime();
          expect(liveBuckets).not.toContain(acceptedBucket);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Announcement, RoomUnavailability, RoomAllowedSlot, reference catalogs, and prototype-key table names
    fc.assert(
      fc.property(
        fc.dictionary(
          safeIdArb(1, 10),
          fc.oneof(fc.string(), fc.boolean(), fc.integer()),
          { noNullPrototype: true },
        ),
        boundedDateArb,
        prototypeKeyArb,
        (row, now, protoTable) => {
          expect(
            historicalImportError("Announcement", { ...row, active: false }, now),
          ).toBeNull();
          expect(
            historicalImportError("Announcement", { ...row, active: true }, now),
          ).not.toBeNull();
          expect(
            historicalImportError("RoomUnavailability", row, now),
          ).not.toBeNull();
          expect(
            recordTransferImportError("RoomAllowedSlot", row, now),
          ).not.toBeNull();
          for (const catalogTable of [
            "TimeSlot",
            "Subject",
            "SubjectLevel",
          ] as const) {
            expect(
              recordTransferImportError(catalogTable, { ...row, active: false }, now),
            ).toBeNull();
            expect(
              recordTransferImportError(catalogTable, { ...row, active: true }, now),
            ).not.toBeNull();
            const withoutActive = { ...row };
            delete withoutActive.active;
            expect(
              recordTransferImportError(catalogTable, withoutActive, now),
            ).not.toBeNull();
          }
          expect(
            recordTransferImportError("Term", { ...row, active: false }, now),
          ).toBeNull();
          expect(
            recordTransferImportError("Term", { ...row, active: true }, now),
          ).not.toBeNull();
          // Prototype table names must never throw TypeError via Object.prototype lookup
          expect(historicalImportError(protoTable, row, now)).toBeNull();
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("enforces strict canonical lowercase ASCII Tutor.username and trimmed lowercased email normalization (#1161)", () => {
    const validHandleArb = fc.string({
      unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789".split("")),
      minLength: 1,
      maxLength: 64,
    });
    fc.assert(
      fc.property(validHandleArb, (handle) => {
        expect(isCanonicalImportedUsername(handle)).toBe(true);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    const invalidHandleArb = fc.oneof(
      fc.constant(""),
      validHandleArb.map((h) => ` ${h}`),
      validHandleArb.map((h) => `${h} `),
      validHandleArb
        .filter((h) => /[a-z]/.test(h))
        .map((h) => h.toUpperCase()),
      fc
        .tuple(
          validHandleArb.map((h) => h.slice(0, 10)),
          fc.constantFrom("_", "-", ".", "@", "!", " ", "\t"),
          validHandleArb.map((h) => h.slice(0, 10)),
        )
        .map(([a, sep, b]) => `${a}${sep}${b}`),
      fc.string({
        unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789".split("")),
        minLength: 65,
        maxLength: 96,
      }),
    );
    fc.assert(
      fc.property(invalidHandleArb, (bad) => {
        expect(isCanonicalImportedUsername(bad)).toBe(false);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    const emailLabelArb = fc.string({
      unit: fc.constantFrom(
        ..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789".split(
          "",
        ),
      ),
      minLength: 1,
      maxLength: 12,
    });
    const wsArb = fc.string({
      unit: fc.constantFrom(" ", "\t"),
      minLength: 0,
      maxLength: 3,
    });
    fc.assert(
      fc.property(
        wsArb,
        emailLabelArb,
        emailLabelArb,
        fc.constantFrom("com", "org", "edu", "TEST", "Net"),
        wsArb,
        (lead, local, domain, tld, trail) => {
          const raw = `${lead}${local}@${domain}.${tld}${trail}`;
          const normalized = normalizeImportedEmail(raw);
          expect(normalized).toBe(
            `${local}@${domain}.${tld}`.toLowerCase(),
          );
          expect(normalizeImportedEmail(normalized!)).toBe(normalized);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    const invalidEmailArb = fc.oneof(
      fc.constant(""),
      fc.constant("   \t  "),
      emailLabelArb,
      emailLabelArb.map((s) => `${s}@`),
      emailLabelArb.map((s) => `@${s}.com`),
      emailLabelArb.map((s) => `${s}@invalid`),
      emailLabelArb.map((s) => `${s} space@example.com`),
      fc.constant(`${"a".repeat(250)}@b.com`),
    );
    fc.assert(
      fc.property(invalidEmailArb, (bad) => {
        expect(normalizeImportedEmail(bad)).toBeNull();
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("enforces historical target boundaries for LegacySignupDecline, TutorStatusRequest, CrewStatusRequest, and HistoricalAcademicRecord (#1311)", () => {
    const tutorStatusArb = fc.oneof(
      fc.constantFrom(
        "ACTIVE",
        "PENDING",
        "GRADUATED",
        "OPTED_OUT",
        "ARCHIVED",
        "TRANSFERRED",
      ),
      fc.constant(null),
      alphaStringArb(1, 12),
    );
    const tuteeStatusArb = fc.oneof(
      fc.constantFrom("ACTIVE", "PENDING", "INACTIVE"),
      fc.constant(null),
      alphaStringArb(1, 12),
    );
    const crewStatusArb = fc.oneof(
      fc.constantFrom("ACTIVE", "OPTED_OUT", "INACTIVE"),
      fc.constant(null),
      alphaStringArb(1, 12),
    );
    const userTargetArb: fc.Arbitrary<HistoricalUserTargetState> = fc.record({
      mergedIntoId: fc.oneof(fc.constant(null), safeIdArb(1, 10)),
      recoveryVoidedAt: fc.oneof(fc.constant(null), boundedDateArb),
      crewStatus: crewStatusArb,
      schoolDepartureReason: fc.oneof(
        fc.constant(null),
        fc.constantFrom("GRADUATED", "TRANSFERRED"),
      ),
      tutorStatus: tutorStatusArb,
      studentStatus: tuteeStatusArb,
    });

    // 1. LegacySignupDecline: accepted iff tutee is INACTIVE, decision term exists and is inactive,
    //    intake term is not active, and there are zero surveys and zero active-term pairings.
    fc.assert(
      fc.property(
        tuteeStatusArb,
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.integer({ min: 0, max: 5 }),
        fc.integer({ min: 0, max: 5 }),
        (
          tuteeStatus,
          termExists,
          termActive,
          intakeTermActive,
          surveyCount,
          activePairingCount,
        ) => {
          const err = legacySignupDeclineTargetError({
            tuteeStatus,
            termExists,
            termActive,
            intakeTermActive,
            surveyCount,
            activePairingCount,
          });
          const expectedValid =
            tuteeStatus === "INACTIVE" &&
            termExists &&
            !termActive &&
            !intakeTermActive &&
            surveyCount === 0 &&
            activePairingCount === 0;
          expect(err === null).toBe(expectedValid);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // 2. TutorStatusRequest: rejects ACTIVE, PENDING, and any non-historical status; accepts
    //    GRADUATED/OPTED_OUT/ARCHIVED/TRANSFERRED (and defers missing FK when null).
    fc.assert(
      fc.property(tutorStatusArb, (tutorStatus) => {
        const err = tutorStatusRequestTargetError({ tutorStatus });
        const expectedValid =
          tutorStatus === null || HISTORICAL_TUTOR_STATUSES.has(tutorStatus);
        expect(err === null).toBe(expectedValid);
        if (tutorStatus !== null) {
          expect(isHistoricalTutorStatus(tutorStatus)).toBe(
            HISTORICAL_TUTOR_STATUSES.has(tutorStatus),
          );
        }
      }),
      { numRuns: PROP_RUNS.standard },
    );

    // 3. CrewStatusRequest: rejects live ACTIVE crew (neither merged, voided, nor departed);
    //    accepts OPTED_OUT/INACTIVE/null crewStatus and retired/voided/departed accounts.
    fc.assert(
      fc.property(fc.option(userTargetArb, { nil: null }), (user) => {
        const err = crewStatusRequestTargetError(user);
        const liveCrew =
          user !== null &&
          user.mergedIntoId === null &&
          user.recoveryVoidedAt === null &&
          user.schoolDepartureReason === null &&
          user.crewStatus === "ACTIVE";
        expect(isActiveCrewUser(user)).toBe(liveCrew);
        expect(err !== null).toBe(liveCrew);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    // 4. HistoricalAcademicRecord: rejects active schoolYear, live Tutor/Tutee, active intake term,
    //    or any linked live active participant User; accepts inactive/historical targets.
    fc.assert(
      fc.property(
        fc.option(schoolYearArb, { nil: null }),
        fc.option(schoolYearArb, { nil: null }),
        tutorStatusArb,
        tuteeStatusArb,
        fc.boolean(),
        fc.array(userTargetArb, { minLength: 0, maxLength: 3 }),
        (
          schoolYear,
          activeTermSchoolYear,
          tutorStatus,
          tuteeStatus,
          tuteeIntakeTermActive,
          linkedUsers,
        ) => {
          const err = historicalAcademicRecordTargetError({
            schoolYear,
            activeTermSchoolYear,
            tutorStatus,
            tuteeStatus,
            tuteeIntakeTermActive,
            linkedUsers,
          });
          const sameActiveYear =
            activeTermSchoolYear !== null &&
            schoolYear !== null &&
            schoolYear === activeTermSchoolYear;
          const liveTutor =
            tutorStatus !== null && !HISTORICAL_TUTOR_STATUSES.has(tutorStatus);
          const liveTutee = tuteeStatus !== null && tuteeStatus !== "INACTIVE";
          const liveLinkedUser = linkedUsers.some((u) => {
            const retired =
              u.mergedIntoId !== null ||
              u.recoveryVoidedAt !== null ||
              u.schoolDepartureReason !== null;
            const activeRole =
              (u.tutorStatus !== null &&
                !HISTORICAL_TUTOR_STATUSES.has(u.tutorStatus)) ||
              (u.studentStatus !== null && u.studentStatus !== "INACTIVE") ||
              u.crewStatus === "ACTIVE";
            expect(isActiveParticipantUser(u)).toBe(!retired && activeRole);
            return !retired && activeRole;
          });
          const shouldReject =
            sameActiveYear ||
            liveTutor ||
            liveTutee ||
            tuteeIntakeTermActive ||
            liveLinkedUser;
          expect(err !== null).toBe(shouldReject);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

describe("Cluster 3: Course import & tutor subject details (8561a93ce, 9205c8fe2)", () => {
  const validCoursePayloadArb = fc
    .uniqueArray(alphaStringArb(2, 14), {
      minLength: 1,
      maxLength: 5,
      selector: (s) => s.toLowerCase(),
    })
    .chain((groupNames) =>
      fc.tuple(
        ...groupNames.map((name) =>
          fc
            .uniqueArray(
              fc.oneof(alphaStringArb(1, 10), fc.constant(null)),
              {
                minLength: 1,
                maxLength: 5,
                selector: (lvl) => lvl?.toLowerCase() ?? "__NULL__",
              },
            )
            .chain((levels) =>
              fc
                .tuple(
                  ...levels.map((level) =>
                    alphaStringArb(2, 16).map((baseName) => ({
                      baseName,
                      level,
                    })),
                  ),
                )
                .map((offerings) => ({ name, offerings })),
            ),
        ),
      ),
    )
    .map((groups) => ({ groups }));

  it("round-trips valid payloads and tolerates UTF-8 BOM in parseCourseImport", () => {
    fc.assert(
      fc.property(validCoursePayloadArb, (payload) => {
        const json = JSON.stringify(payload);
        const parsed = parseCourseImport(json);
        const parsedBom = parseCourseImport(`\uFEFF${json}`);
        expect(parsed).toEqual(payload);
        expect(parsedBom).toEqual(parsed);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("rejects case-insensitive duplicate groups/levels, > 500 total offerings, and unknown strict fields", () => {
    // Case-insensitive duplicate group name
    fc.assert(
      fc.property(alphaStringArb(2, 12), (name) => {
        const payload = {
          groups: [
            { name: name.toLowerCase(), offerings: [{ baseName: "A", level: "L1" }] },
            { name: name.toUpperCase(), offerings: [{ baseName: "B", level: "L2" }] },
          ],
        };
        expect(() => parseCourseImport(JSON.stringify(payload))).toThrow(
          "Each group name must appear only once.",
        );
      }),
      { numRuns: PROP_RUNS.fast },
    );

    // Case-insensitive duplicate level within group (including duplicate null)
    fc.assert(
      fc.property(
        fc.oneof(alphaStringArb(1, 8), fc.constant(null)),
        (level) => {
          const payload = {
            groups: [
              {
                name: "Mathematics",
                offerings: [
                  { baseName: "Algebra", level: level?.toLowerCase() ?? null },
                  { baseName: "Geometry", level: level?.toUpperCase() ?? null },
                ],
              },
            ],
          };
          expect(() => parseCourseImport(JSON.stringify(payload))).toThrow(
            "Choose each level only once per group.",
          );
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // > 500 offerings across groups
    fc.assert(
      fc.property(fc.integer({ min: 501, max: 560 }), (totalOfferings) => {
        const groups: {
          name: string;
          offerings: { baseName: string; level: string }[];
        }[] = [];
        let remaining = totalOfferings;
        let groupIndex = 0;
        while (remaining > 0) {
          const count = Math.min(100, remaining);
          groups.push({
            name: `Group${groupIndex}`,
            offerings: Array.from({ length: count }, (_, i) => ({
              baseName: `Course${groupIndex}_${i}`,
              level: `Level${i}`,
            })),
          });
          remaining -= count;
          groupIndex++;
        }
        expect(() => parseCourseImport(JSON.stringify({ groups }))).toThrow(
          "Import at most 500 offerings at a time.",
        );
      }),
      { numRuns: PROP_RUNS.heavy },
    );

    // .strict() unknown fields at root, group, and offering levels
    fc.assert(
      fc.property(
        safeIdArb(1, 10).filter(
          (k) => !["groups", "name", "offerings", "baseName", "level"].includes(k),
        ),
        fc.constantFrom("root", "group", "offering"),
        (extraKey, location) => {
          const offering: Record<string, unknown> = {
            baseName: "Physics",
            level: "AP",
            ...(location === "offering" ? { [extraKey]: "bad" } : {}),
          };
          const group: Record<string, unknown> = {
            name: "Science",
            offerings: [offering],
            ...(location === "group" ? { [extraKey]: "bad" } : {}),
          };
          const payload: Record<string, unknown> = {
            groups: [group],
            ...(location === "root" ? { [extraKey]: "bad" } : {}),
          };
          expect(() => parseCourseImport(JSON.stringify(payload))).toThrow();
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("enforces grant-approval gating, self-exclusion, archived-level activity, willingness retention, and permutation invariance in tutorSubjectGroups", () => {
    const subjectArb = fc.record({
      id: safeIdArb(2, 10),
      name: alphaStringArb(2, 12),
      active: fc.boolean(),
      group: fc.option(
        fc.record({
          id: fc.constantFrom("g1", "g2", "g3"),
          name: fc.constantFrom("Math", "Science", "English"),
          rank: fc.integer({ min: 0, max: 5 }),
        }),
        { nil: null },
      ),
      level: fc.option(
        fc.record({
          id: fc.constantFrom("l1", "l2", "l3"),
          name: fc.constantFrom("Regular", "Honors", "AP"),
          rank: fc.integer({ min: 0, max: 5 }),
          active: fc.option(fc.boolean(), { nil: undefined }),
        }),
        { nil: null },
      ),
    });

    const scenarioArb = fc
      .uniqueArray(subjectArb, {
        minLength: 1,
        maxLength: 8,
        selector: (s) => s.id,
      })
      .chain((subjects) => {
        const ids = subjects.map((s) => s.id);
        return fc.record({
          subjects: fc.constant(subjects),
          qualifications: fc.uniqueArray(
            fc.record({
              subjectId: fc.constantFrom(...ids),
              status: fc.constantFrom("APPROVED", "PENDING", "REJECTED"),
            }),
            { selector: (q) => q.subjectId },
          ),
          grants: fc.array(
            fc.record({
              sourceSubjectId: fc.constantFrom(...ids),
              subjectId: fc.constantFrom(...ids),
            }),
            { maxLength: 12 },
          ),
          willingness: fc.uniqueArray(
            fc.record({
              subjectId: fc.constantFrom(...ids),
              willing: fc.boolean(),
            }),
            { selector: (w) => w.subjectId },
          ),
          permSubj: fc.array(fc.integer({ min: 0, max: 1000 }), {
            minLength: subjects.length,
            maxLength: subjects.length,
          }),
          permOther: fc.array(fc.integer({ min: 0, max: 1000 }), {
            minLength: 12,
            maxLength: 12,
          }),
        });
      });

    fc.assert(
      fc.property(scenarioArb, (sc) => {
        const result = tutorSubjectGroups(
          sc.subjects,
          sc.qualifications,
          sc.grants,
          sc.willingness,
        );
        const flat = result.flatMap((g) => g.subjects);
        const qualById = new Map(
          sc.qualifications.map((q) => [q.subjectId, q.status]),
        );
        const willingById = new Map(
          sc.willingness.map((w) => [w.subjectId, w.willing]),
        );
        const subjectById = new Map(sc.subjects.map((s) => [s.id, s]));

        for (const row of flat) {
          const subject = subjectById.get(row.id);
          expect(subject).toBeDefined();
          // Archived-level activity
          expect(row.active).toBe(
            Boolean(subject?.active) && subject?.level?.active !== false,
          );
          // Self-exclusion from inheritedFrom
          expect(row.inheritedFrom.some((src) => src.id === row.id)).toBe(
            false,
          );
          // Every inheritedFrom source must be APPROVED
          for (const src of row.inheritedFrom) {
            expect(qualById.get(src.id)).toBe("APPROVED");
          }
          // Qualified iff at least one grant from an APPROVED source targets row.id
          const hasApprovedGrant = sc.grants.some(
            (g) =>
              g.subjectId === row.id &&
              qualById.get(g.sourceSubjectId) === "APPROVED",
          );
          expect(row.qualified).toBe(hasApprovedGrant);
        }

        // Unrecorded omission vs explicit willing: false retention
        const presentIds = new Set(flat.map((r) => r.id));
        for (const s of sc.subjects) {
          const hasApprovedGrant = sc.grants.some(
            (g) =>
              g.subjectId === s.id &&
              qualById.get(g.sourceSubjectId) === "APPROVED",
          );
          const hasApproval = qualById.has(s.id);
          const willing = willingById.get(s.id) ?? null;
          if (!hasApprovedGrant && !hasApproval && willing === null) {
            expect(presentIds.has(s.id)).toBe(false);
          } else {
            expect(presentIds.has(s.id)).toBe(true);
            if (willing === false) {
              expect(flat.find((r) => r.id === s.id)?.willing).toBe(false);
            }
          }
        }

        // Permutation invariance across subjects, qualifications, willingness, and grants
        const permuted = tutorSubjectGroups(
          permuteWithKeys(sc.subjects, sc.permSubj),
          permuteWithKeys(sc.qualifications, sc.permOther),
          permuteWithKeys(sc.grants, sc.permOther),
          permuteWithKeys(sc.willingness, sc.permOther),
        );
        const normalizeInherited = (groups: typeof result) =>
          groups.map((g) => ({
            ...g,
            subjects: g.subjects.map((s) => ({
              ...s,
              inheritedFrom: [...s.inheritedFrom].sort((a, b) =>
                a.id.localeCompare(b.id),
              ),
            })),
          }));
        expect(normalizeInherited(permuted)).toEqual(
          normalizeInherited(result),
        );
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

describe("Cluster 4: Person search, historical academics, tutee history, school departure, tutor visibility & directory links (b11d4eb5e, 26809fdfd, fa7f2ff50, eac1d52e1, a60f42131)", () => {
  it("matchesPersonSearch: empty/whitespace queries always match; case, NFC/NFD, and whitespace invariant; matches joined names & identifiers", () => {
    const wordArb = fc.oneof(
      alphaStringArb(1, 10),
      fc.constantFrom("José", "Renée", "Zoë", "Chloé"),
    );
    const personArb = fc.record({
      englishName: fc.option(wordArb, { nil: null }),
      legacyName: fc.option(wordArb, { nil: null }),
      firstName: fc.option(wordArb, { nil: null }),
      lastName: fc.option(wordArb, { nil: null }),
      preferredName: fc.option(wordArb, { nil: null }),
      alternativeNames: fc.option(wordArb, { nil: null }),
    });
    const wsOnlyArb = fc.string({
      unit: fc.constantFrom(" ", "\t", "\n", "\r"),
      minLength: 0,
      maxLength: 8,
    });

    fc.assert(
      fc.property(
        personArb,
        wsOnlyArb,
        fc.array(fc.option(wordArb, { nil: null }), { maxLength: 3 }),
        (person, wsQuery, identifiers) => {
          expect(matchesPersonSearch(person, wsQuery, identifiers)).toBe(true);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    fc.assert(
      fc.property(
        personArb,
        fc.array(wordArb, { minLength: 1, maxLength: 3 }),
        fc.array(wordArb, { maxLength: 3 }),
        (person, queryWords, identifiers) => {
          const base = queryWords.join(" ");
          const padded = `  ${queryWords.join("   \t  ")}  `;
          const upper = base.toUpperCase();
          const lower = base.toLowerCase();
          const nfd = base.normalize("NFD");
          const nfc = base.normalize("NFC");

          const expected = matchesPersonSearch(person, base, identifiers);
          expect(matchesPersonSearch(person, padded, identifiers)).toBe(
            expected,
          );
          expect(matchesPersonSearch(person, upper, identifiers)).toBe(
            expected,
          );
          expect(matchesPersonSearch(person, lower, identifiers)).toBe(
            expected,
          );
          expect(matchesPersonSearch(person, nfd, identifiers)).toBe(expected);
          expect(matchesPersonSearch(person, nfc, identifiers)).toBe(expected);

          // Joined firstName + lastName
          if (person.firstName && person.lastName) {
            expect(
              matchesPersonSearch(
                person,
                `${person.firstName}   ${person.lastName}`.toUpperCase(),
                identifiers,
              ),
            ).toBe(true);
          }
          // Joined preferredName + lastName
          if (person.preferredName && person.lastName) {
            expect(
              matchesPersonSearch(
                person,
                `${person.preferredName} ${person.lastName}`.normalize("NFD"),
                identifiers,
              ),
            ).toBe(true);
          }
          // Extra identifiers
          for (const id of identifiers) {
            expect(matchesPersonSearch(person, id, identifiers)).toBe(true);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("historicalCorrectionCsv & parseHistoricalCorrectionCsv: round-trip, column-permutation invariance, rejection of duplicate recordIds & bad columns, and isHistoricalTutor", () => {
    const trimmedNonEmptyArb = (minLen: number, maxLen: number) =>
      fc
        .tuple(
          alphaStringArb(1, 1),
          fc.string({ minLength: Math.max(0, minLen - 2), maxLength: maxLen - 2 }),
          alphaStringArb(1, 1),
        )
        .map(([a, mid, b]) => `${a}${mid}${b}`);

    const correctionRowArb: fc.Arbitrary<HistoricalCorrectionRow> = fc.record({
      recordId: safeIdArb(1, 24),
      expectedFingerprint: hexStringArb(64),
      rawGrade: fc.oneof(trickyTextArb, fc.constant(null)),
      schoolYear: fc.oneof(schoolYearArb, fc.constant(null)),
      evidence: trimmedNonEmptyArb(2, 40),
      reason: trimmedNonEmptyArb(10, 60),
    });

    const rowsArb = fc.uniqueArray(correctionRowArb, {
      minLength: 1,
      maxLength: 6,
      selector: (r) => r.recordId,
    });

    fc.assert(
      fc.property(
        rowsArb,
        fc.array(fc.integer({ min: 0, max: 1000 }), {
          minLength: HISTORICAL_CSV_COLUMNS.length,
          maxLength: HISTORICAL_CSV_COLUMNS.length,
        }),
        (rows, permKeys) => {
          const csv = historicalCorrectionCsv(rows);
          expect(parseHistoricalCorrectionCsv(csv)).toEqual(rows);

          // Column permutation invariance
          const permutedCols = permuteWithKeys(
            HISTORICAL_CSV_COLUMNS,
            permKeys,
          );
          const permutedCsv = recordCsv(permutedCols, rows);
          expect(parseHistoricalCorrectionCsv(permutedCsv)).toEqual(rows);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Reject duplicate recordIds, missing columns, extra columns
    fc.assert(
      fc.property(
        correctionRowArb,
        fc.integer({ min: 0, max: HISTORICAL_CSV_COLUMNS.length - 1 }),
        alphaStringArb(2, 10).filter(
          (col) => !HISTORICAL_CSV_COLUMNS.includes(col),
        ),
        (row, dropIdx, extraCol) => {
          const dupCsv = historicalCorrectionCsv([row, { ...row }]);
          expect(() => parseHistoricalCorrectionCsv(dupCsv)).toThrow(
            "HISTORICAL_DUPLICATE_ID",
          );

          const missingCols = HISTORICAL_CSV_COLUMNS.filter(
            (_, idx) => idx !== dropIdx,
          );
          expect(() =>
            parseHistoricalCorrectionCsv(recordCsv(missingCols, [row])),
          ).toThrow("HISTORICAL_CSV_COLUMNS");

          const extraCols = [...HISTORICAL_CSV_COLUMNS, extraCol];
          expect(() =>
            parseHistoricalCorrectionCsv(
              recordCsv(extraCols, [{ ...row, [extraCol]: "x" }]),
            ),
          ).toThrow("HISTORICAL_CSV_COLUMNS");
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // Exceeding HISTORICAL_BATCH_LIMIT throws HISTORICAL_CSV_LIMIT
    fc.assert(
      fc.property(correctionRowArb, (template) => {
        const tooMany = Array.from(
          { length: HISTORICAL_BATCH_LIMIT + 1 },
          (_, i) => ({ ...template, recordId: `rec-${i}` }),
        );
        expect(() =>
          parseHistoricalCorrectionCsv(historicalCorrectionCsv(tooMany)),
        ).toThrow("HISTORICAL_CSV_LIMIT");
      }),
      { numRuns: PROP_RUNS.heavy },
    );

    // isHistoricalTutor exact set
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constantFrom(
            "ARCHIVED",
            "GRADUATED",
            "TRANSFERRED",
            "ACTIVE",
            "PENDING",
            "OPTED_OUT",
          ),
          safeIdArb(1, 16),
        ),
        (status) => {
          expect(isHistoricalTutor({ status })).toBe(
            ["ARCHIVED", "GRADUATED", "TRANSFERRED"].includes(status),
          );
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("isHistoricalTutee & matchesTuteeHistoryView: undated non-INACTIVE rows never historical; INACTIVE always historical; exact current/historical partition", () => {
    const statusArb = fc.constantFrom("ACTIVE", "PENDING", "INACTIVE");
    const termIdArb = fc.option(safeIdArb(1, 10), { nil: null });

    fc.assert(
      fc.property(statusArb, termIdArb, termIdArb, (status, intake, active) => {
        const historical = isHistoricalTutee(
          { status, intakeTermId: intake },
          active,
        );
        if (status === "INACTIVE") {
          expect(historical).toBe(true);
        } else if (!intake) {
          expect(historical).toBe(false);
        } else {
          expect(historical).toBe(intake !== active);
        }

        // Exact partition
        const inCurrent = matchesTuteeHistoryView(historical, "current");
        const inHistorical = matchesTuteeHistoryView(historical, "historical");
        expect(inCurrent).not.toBe(inHistorical);
        expect(inCurrent || inHistorical).toBe(true);
        expect(matchesTuteeHistoryView(historical, "all")).toBe(true);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("enforces departureChange schema bounds", () => {
    const validActionArb = fc.constantFrom(
      "GRADUATED",
      "TRANSFERRED",
      "RETURN",
      "REVOKE",
      "RESTORE",
    );

    fc.assert(
      fc.property(
        safeIdArb(1, 20),
        validActionArb,
        fc.integer({ min: 0, max: 10_000 }),
        alphaStringArb(1, 120),
        (userId, action, expectedRevision, explanation) => {
          expect(
            departureChange.safeParse({
              userId,
              action,
              expectedRevision,
              explanation: `  ${explanation}  `,
            }).success,
          ).toBe(true);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    fc.assert(
      fc.property(
        safeIdArb(1, 20),
        validActionArb,
        fc.integer({ min: 0, max: 100 }),
        fc.integer({ min: 1001, max: 1100 }),
        (userId, action, expectedRevision, overLen) => {
          // Empty userId
          expect(
            departureChange.safeParse({
              userId: "",
              action,
              expectedRevision,
              explanation: "valid",
            }).success,
          ).toBe(false);
          // Negative revision
          expect(
            departureChange.safeParse({
              userId,
              action,
              expectedRevision: -(expectedRevision + 1),
              explanation: "valid",
            }).success,
          ).toBe(false);
          // Non-integer revision
          expect(
            departureChange.safeParse({
              userId,
              action,
              expectedRevision: expectedRevision + 0.5,
              explanation: "valid",
            }).success,
          ).toBe(false);
          // Whitespace-only explanation
          expect(
            departureChange.safeParse({
              userId,
              action,
              expectedRevision,
              explanation: "   \t\n  ",
            }).success,
          ).toBe(false);
          // Oversize explanation (> 1000)
          expect(
            departureChange.safeParse({
              userId,
              action,
              expectedRevision,
              explanation: "x".repeat(overLen),
            }).success,
          ).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("isPastTutor and visibleTutors classify ARCHIVED/GRADUATED/TRANSFERRED as past and preserve retainedIds when showPast is false; tutorDirectoryAnchor / tutorIdFromDirectoryHash round-trips and rejects malformed/oversize inputs", () => {
    // Independent specification oracle (never defer to isPastTutor itself; issue #1163 / #1190).
    const PAST_TUTOR_STATUSES = new Set([
      "ARCHIVED",
      "GRADUATED",
      "TRANSFERRED",
    ]);
    const tutorStatusArb = fc.constantFrom(
      "ACTIVE",
      "PENDING",
      "OPTED_OUT",
      "TRANSFERRED",
      "ARCHIVED",
      "GRADUATED",
    );
    const tutorArb = fc.record({
      id: safeIdArb(1, 12),
      status: tutorStatusArb,
    });

    fc.assert(
      fc.property(
        fc.option(tutorStatusArb, { nil: null }),
        (status) => {
          expect(isPastTutor(status)).toBe(
            status !== null && PAST_TUTOR_STATUSES.has(status),
          );
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
    expect(isPastTutor(undefined)).toBe(false);

    fc.assert(
      fc.property(
        fc.uniqueArray(tutorArb, {
          minLength: 1,
          maxLength: 12,
          selector: (t) => t.id,
        }),
        fc.boolean(),
        (tutors, showPast) => {
          for (const tutor of tutors) {
            expect(isPastTutor(tutor.status)).toBe(
              PAST_TUTOR_STATUSES.has(tutor.status),
            );
          }
          const retainedIds = tutors
            .filter((_, idx) => idx % 2 === 0)
            .map((t) => t.id);
          const visible = visibleTutors(tutors, showPast, retainedIds);
          if (showPast) {
            expect(visible).toEqual(tutors);
          } else {
            const retainedSet = new Set(retainedIds);
            const expected = tutors.filter(
              (t) =>
                !PAST_TUTOR_STATUSES.has(t.status) || retainedSet.has(t.id),
            );
            expect(visible).toEqual(expected);
            for (const retainedId of retainedIds) {
              expect(visible.some((t) => t.id === retainedId)).toBe(true);
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    const directoryIdCharArb = fc.constantFrom(
      ..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_/%#? ".split(
        "",
      ),
      "中",
      "é",
    );
    const validTutorIdArb = fc.string({
      unit: directoryIdCharArb,
      minLength: 1,
      maxLength: 200,
    });

    fc.assert(
      fc.property(validTutorIdArb, (tutorId) => {
        const anchor = tutorDirectoryAnchor(tutorId);
        expect(tutorIdFromDirectoryHash(`#${anchor}`)).toBe(tutorId);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        fc.integer({ min: 201, max: 260 }),
        fc.constantFrom("#tutor-", "#other-abc", "tutor-abc", "#tutor-%E0%A4%A", "#tutor-%"),
        (overLen, badHash) => {
          const overId = "a".repeat(overLen);
          expect(
            tutorIdFromDirectoryHash(`#${tutorDirectoryAnchor(overId)}`),
          ).toBeNull();
          expect(tutorIdFromDirectoryHash(badHash)).toBeNull();
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

describe("Cluster 5: Student abort intent, receipt transport, legacy signup decline & patrol correction errors (8561a93ce, ca466d9fd, 5cec90d3a)", () => {
  it("studentAbortReasonHash is trim-invariant and deterministic 64-hex SHA-256", async () => {
    const wsArb = fc.string({
      unit: fc.constantFrom(" ", "\t", "\n", "\r"),
      minLength: 0,
      maxLength: 5,
    });

    await fc.assert(
      fc.asyncProperty(wsArb, fc.string({ maxLength: 64 }), wsArb, async (pre, body, post) => {
        const padded = `${pre}${body}${post}`;
        const h1 = await studentAbortReasonHash(padded);
        const h2 = await studentAbortReasonHash(body.trim());
        expect(h1).toMatch(/^[0-9a-f]{64}$/);
        expect(h1).toBe(h2);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("isStudentAbortReceiptPost accepts only POST /api/trpc/studentWorkflow.abortReceipt without batch=1", () => {
    const hostArb = fc.constantFrom(
      "https://example.org",
      "http://localhost:3000",
      "https://tutoring.school.edu",
    );
    const otherMethodArb = fc.constantFrom("GET", "PUT", "PATCH", "DELETE", "HEAD", "post");
    const nonBatchValueArb = fc.constantFrom("0", "false", "2", "true", "");

    fc.assert(
      fc.property(
        hostArb,
        safeIdArb(1, 10).filter((k) => k !== "batch"),
        safeIdArb(1, 10),
        otherMethodArb,
        nonBatchValueArb,
        (host, extraParam, extraVal, wrongMethod, nonBatchVal) => {
          const base = `${host}/api/trpc/studentWorkflow.abortReceipt`;
          expect(isStudentAbortReceiptPost({ method: "POST", url: base })).toBe(
            true,
          );
          expect(
            isStudentAbortReceiptPost({
              method: "POST",
              url: `${base}?${extraParam}=${extraVal}&batch=${nonBatchVal}`,
            }),
          ).toBe(true);
          expect(
            isStudentAbortReceiptPost({
              method: "POST",
              url: `${base}?batch=1`,
            }),
          ).toBe(false);
          expect(
            isStudentAbortReceiptPost({
              method: "POST",
              url: `${base}?${extraParam}=${extraVal}&batch=1`,
            }),
          ).toBe(false);
          expect(
            isStudentAbortReceiptPost({
              method: wrongMethod,
              url: base,
            }),
          ).toBe(false);
          expect(
            isStudentAbortReceiptPost({
              method: "POST",
              url: `${base}/${extraVal}`,
            }),
          ).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("legacySignupDeclineView strips clientKey, inputHash, and arbitrary extra fields", () => {
    const snapshotArb: fc.Arbitrary<LegacySignupDeclineSnapshot> = fc.record({
      schemaVersion: fc.constant(1 as const),
      source: fc.record({
        id: safeIdArb(1, 12),
        englishName: alphaStringArb(1, 16),
        firstName: fc.option(alphaStringArb(1, 10), { nil: null }),
        lastName: fc.option(alphaStringArb(1, 10), { nil: null }),
        preferredName: fc.option(alphaStringArb(1, 10), { nil: null }),
        legacyName: fc.option(alphaStringArb(1, 10), { nil: null }),
        alternativeNames: fc.option(alphaStringArb(1, 10), { nil: null }),
        email: fc.option(fc.constant("student@example.org"), { nil: null }),
        phone: fc.option(fc.constant("555-0100"), { nil: null }),
        preferredContact: fc.option(fc.constant("email"), { nil: null }),
        notes: fc.option(fc.string({ maxLength: 20 }), { nil: null }),
        gradeLevel: fc.option(fc.constantFrom("9", "10", "11", "12"), {
          nil: null,
        }),
        academicallyGraduated: fc.boolean(),
        signupSource: fc.constantFrom(
          "SELF_SERVICE" as const,
          "STAFF" as const,
          "UNKNOWN" as const,
        ),
        intakeTermId: fc.option(safeIdArb(1, 10), { nil: null }),
        signupSubmittedAt: fc.option(
          boundedDateArb.map((d) => d.toISOString()),
          { nil: null },
        ),
        createdAt: boundedDateArb.map((d) => d.toISOString()),
        status: fc.constantFrom("PENDING" as const, "ACTIVE" as const),
        firstChoice: fc.option(
          fc.record({ id: safeIdArb(1, 8), name: alphaStringArb(1, 10) }),
          { nil: null },
        ),
        secondChoice: fc.option(
          fc.record({ id: safeIdArb(1, 8), name: alphaStringArb(1, 10) }),
          { nil: null },
        ),
        signedRulebook: fc.boolean(),
        signatureName: fc.option(alphaStringArb(1, 12), { nil: null }),
        signedAt: fc.option(
          boundedDateArb.map((d) => d.toISOString()),
          { nil: null },
        ),
      }),
      decisionPeriod: fc.record({
        id: safeIdArb(1, 10),
        name: alphaStringArb(1, 12),
        schoolYear: schoolYearArb,
        quarter: fc.constantFrom("Q1", "Q2", "Q3", "Q4"),
      }),
      availability: fc.array(
        fc.record({
          id: safeIdArb(1, 8),
          label: alphaStringArb(1, 10),
          dayOfWeek: fc.integer({ min: 0, max: 6 }),
          startMin: fc.integer({ min: 0, max: 700 }),
          endMin: fc.integer({ min: 701, max: 1440 }),
        }),
        { maxLength: 3 },
      ),
      ownership: fc.record({
        userId: fc.option(safeIdArb(1, 10), { nil: null }),
        retainedOwnerId: fc.option(safeIdArb(1, 10), { nil: null }),
        personId: fc.option(safeIdArb(1, 10), { nil: null }),
        historyIdentityRevision: fc.integer({ min: 0, max: 100 }),
      }),
      pairings: fc.array(
        fc.record({
          id: safeIdArb(1, 8),
          termId: safeIdArb(1, 8),
          subject: alphaStringArb(1, 12),
          tutorId: safeIdArb(1, 8),
          tutorName: alphaStringArb(1, 12),
          dayOfWeek: fc.integer({ min: 0, max: 6 }),
          startMin: fc.integer({ min: 0, max: 700 }),
          endMin: fc.integer({ min: 701, max: 1440 }),
          scheduleConfirmed: fc.boolean(),
          removed: fc.boolean(),
        }),
        { maxLength: 2 },
      ),
    });

    fc.assert(
      fc.property(
        snapshotArb,
        safeIdArb(1, 12),
        boundedDateArb,
        safeIdArb(1, 12),
        fc.option(alphaStringArb(1, 12), { nil: null }),
        hexStringArb(32),
        hexStringArb(64),
        (snapshot, termId, resolvedAt, resolvedById, resolvedByName, clientKey, inputHash) => {
          const rowWithExtras = {
            termId,
            resolvedAt,
            resolvedById,
            resolvedByName,
            clientKey,
            inputHash,
            intakeSnapshot: {
              ...snapshot,
              clientKey,
              inputHash,
              source: { ...snapshot.source, clientKey, inputHash },
            },
          };
          const view = legacySignupDeclineView(rowWithExtras);
          expect(view.state).toBe("DECLINED");
          expect(view.termId).toBe(termId);
          expect(view.resolvedAt).toBe(resolvedAt);
          expect(view.resolvedById).toBe(resolvedById);
          expect(view.resolvedByName).toBe(resolvedByName);
          expect(view.snapshot).toEqual(snapshot);
          expect("clientKey" in view).toBe(false);
          expect("inputHash" in view).toBe(false);
          expect("clientKey" in view.snapshot).toBe(false);
          expect("inputHash" in view.snapshot).toBe(false);
          expect("clientKey" in view.snapshot.source).toBe(false);
          expect("inputHash" in view.snapshot.source).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("localizedLegacySignupDeclineError & localizedPatrolCorrectionError match exact wire message only", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ maxLength: 80 }),
          fc.constant(undefined),
          fc.constant(` ${PUBLISHED_SESSION_DECLINE_MESSAGE}`),
          fc.constant(`${PUBLISHED_SESSION_DECLINE_MESSAGE} `),
          fc.constant(PUBLISHED_SESSION_DECLINE_MESSAGE.toLowerCase()),
          fc.constant(` ${PATROL_CHANGED_MESSAGE}`),
          fc.constant(PATROL_CHANGED_MESSAGE.toUpperCase()),
        ),
        (candidate) => {
          let declineCalls = 0;
          const declineOut = localizedLegacySignupDeclineError(
            candidate,
            (key) => {
              declineCalls++;
              return `translated:${key}`;
            },
          );
          if (candidate === PUBLISHED_SESSION_DECLINE_MESSAGE) {
            expect(declineOut).toBe("translated:publishedSessionRecords");
            expect(declineCalls).toBe(1);
          } else {
            expect(declineOut).toBeUndefined();
            expect(declineCalls).toBe(0);
          }

          let patrolCalls = 0;
          const patrolOut = localizedPatrolCorrectionError(candidate, (key) => {
            patrolCalls++;
            return `translated:${key}`;
          });
          if (candidate === PATROL_CHANGED_MESSAGE) {
            expect(patrolOut).toBe("translated:patrolChanged");
            expect(patrolCalls).toBe(1);
          } else {
            expect(patrolOut).toBeUndefined();
            expect(patrolCalls).toBe(0);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

describe("Cluster 6: Person reconciliation graph & credential retirement topological ordering (d59a61b9a, a9ecda68b, 7a31ca7ae)", () => {
  it("reconcilePersonSources terminates on arbitrary cyclic/dangling graphs and is permutation-invariant across all 7 input arrays", () => {
    const arbitraryGraphArb = fc
      .record({
        personCount: fc.integer({ min: 1, max: 5 }),
        userCount: fc.integer({ min: 1, max: 6 }),
        tutorCount: fc.integer({ min: 0, max: 4 }),
        tuteeCount: fc.integer({ min: 0, max: 4 }),
      })
      .chain(({ personCount, userCount, tutorCount, tuteeCount }) => {
        const pIds = Array.from({ length: personCount }, (_, i) => `p${i}`);
        const uIds = Array.from({ length: userCount }, (_, i) => `u${i}`);
        const tIds = Array.from({ length: tutorCount }, (_, i) => `t${i}`);
        const sIds = Array.from({ length: tuteeCount }, (_, i) => `s${i}`);

        const maybePersonRef = fc.constantFrom(null, ...pIds, "p_missing");
        const maybeUserRef = fc.constantFrom(null, ...uIds, "u_missing");
        const maybeTutorRef = fc.constantFrom(null, ...tIds, "t_missing");
        const maybeTuteeRef = fc.constantFrom(null, ...sIds, "s_missing");

        const personsArb = fc.tuple(
          ...pIds.map((id) =>
            fc.record({
              id: fc.constant(id),
              mergedIntoId: maybePersonRef,
              primaryUserId: maybeUserRef,
              resolutionState: fc.constantFrom(
                "GROUPED" as const,
                "REVIEW_REQUIRED" as const,
              ),
            }),
          ),
        );
        const usersArb = fc.tuple(
          ...uIds.map((id) =>
            fc.record({
              id: fc.constant(id),
              personId: maybePersonRef,
              mergedIntoId: maybeUserRef,
              tutorId: maybeTutorRef,
              studentId: maybeTuteeRef,
              recoveryVoidedAt: fc.option(fc.constant(new Date("2025-01-01T00:00:00Z")), {
                nil: null,
              }),
            }),
          ),
        );
        const tutorsArb =
          tIds.length === 0
            ? fc.constant([] as { id: string; personId: string | null }[])
            : fc.tuple(
                ...tIds.map((id) =>
                  fc.record({ id: fc.constant(id), personId: maybePersonRef }),
                ),
              );
        const tuteesArb =
          sIds.length === 0
            ? fc.constant([] as { id: string; personId: string | null }[])
            : fc.tuple(
                ...sIds.map((id) =>
                  fc.record({ id: fc.constant(id), personId: maybePersonRef }),
                ),
              );
        const tutorOwnersArb = fc.array(
          fc.record({
            tutorId: fc.constantFrom(...(tIds.length ? tIds : ["t_missing"]), "t_missing"),
            userId: fc.constantFrom(...uIds, "u_missing"),
          }),
          { maxLength: 5 },
        );
        const studentOwnersArb = fc.array(
          fc.record({
            tuteeId: fc.constantFrom(...(sIds.length ? sIds : ["s_missing"]), "s_missing"),
            userId: fc.constantFrom(...uIds, "u_missing"),
          }),
          { maxLength: 5 },
        );
        const retiredArb = fc.uniqueArray(
          fc.record({
            sourceUserId: fc.constantFrom(...uIds, "u_missing"),
            readerUserId: maybeUserRef,
            state: fc.constantFrom("ASSIGNED", "QUARANTINED", "UNKNOWN"),
            revision: fc.integer({ min: 0, max: 5 }),
          }),
          { maxLength: uIds.length, selector: (r) => r.sourceUserId },
        );

        return fc.record({
          snapshot: fc.record({
            persons: personsArb,
            users: usersArb,
            tutors: tutorsArb,
            tutees: tuteesArb,
            tutorOwners: tutorOwnersArb,
            studentOwners: studentOwnersArb,
            retiredHistoryOwnership: retiredArb,
          }),
          keys: fc.array(fc.integer({ min: 0, max: 1000 }), {
            minLength: 10,
            maxLength: 10,
          }),
        });
      });

    fc.assert(
      fc.property(arbitraryGraphArb, ({ snapshot, keys }) => {
        const base = reconcilePersonSources(snapshot);
        const permutedSnapshot: PersonReconciliationSnapshot = {
          persons: permuteWithKeys(snapshot.persons, keys),
          users: permuteWithKeys(snapshot.users, keys),
          tutors: permuteWithKeys(snapshot.tutors, keys),
          tutees: permuteWithKeys(snapshot.tutees, keys),
          tutorOwners: permuteWithKeys(snapshot.tutorOwners, keys),
          studentOwners: permuteWithKeys(snapshot.studentOwners, keys),
          retiredHistoryOwnership: permuteWithKeys(
            snapshot.retiredHistoryOwnership,
            keys,
          ),
        };
        const permuted = reconcilePersonSources(permutedSnapshot);
        expect(permuted).toEqual(base);
        expect(base.counts.findings).toBe(base.findings.length);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("reconcilePersonSources reports 0 findings on clean well-formed graphs and detects all key defect classes", () => {
    const cleanGraphArb = fc
      .integer({ min: 1, max: 4 })
      .chain((n) =>
        fc.array(
          fc.record({
            hasTutor: fc.boolean(),
            hasTutee: fc.boolean(),
            hasRetired: fc.boolean(),
          }),
          { minLength: n, maxLength: n },
        ),
      )
      .map((specs): PersonReconciliationSnapshot => {
        const persons: PersonReconciliationSnapshot["persons"] = [];
        const users: PersonReconciliationSnapshot["users"] = [];
        const tutors: PersonReconciliationSnapshot["tutors"] = [];
        const tutees: PersonReconciliationSnapshot["tutees"] = [];
        const tutorOwners: PersonReconciliationSnapshot["tutorOwners"] = [];
        const studentOwners: PersonReconciliationSnapshot["studentOwners"] = [];
        const retiredHistoryOwnership: NonNullable<
          PersonReconciliationSnapshot["retiredHistoryOwnership"]
        > = [];

        specs.forEach((spec, i) => {
          const pId = `p${i}`;
          const uId = `u${i}`;
          const tId = spec.hasTutor ? `t${i}` : null;
          const sId = spec.hasTutee ? `s${i}` : null;
          persons.push({
            id: pId,
            mergedIntoId: null,
            primaryUserId: uId,
            resolutionState: "GROUPED",
          });
          users.push({
            id: uId,
            personId: pId,
            mergedIntoId: null,
            tutorId: tId,
            studentId: sId,
            recoveryVoidedAt: null,
          });
          if (tId) {
            tutors.push({ id: tId, personId: pId });
            tutorOwners.push({ tutorId: tId, userId: uId });
          }
          if (sId) {
            tutees.push({ id: sId, personId: pId });
            studentOwners.push({ tuteeId: sId, userId: uId });
          }
          if (spec.hasRetired) {
            const rId = `r${i}`;
            users.push({
              id: rId,
              personId: pId,
              mergedIntoId: uId,
              tutorId: null,
              studentId: null,
              recoveryVoidedAt: null,
            });
            retiredHistoryOwnership.push({
              sourceUserId: rId,
              readerUserId: uId,
              state: "ASSIGNED",
              revision: 1,
            });
          }
        });

        return {
          persons,
          users,
          tutors,
          tutees,
          tutorOwners,
          studentOwners,
          retiredHistoryOwnership,
        };
      });

    fc.assert(
      fc.property(cleanGraphArb, (snapshot) => {
        const result = reconcilePersonSources(snapshot);
        expect(result.findings).toEqual([]);
      }),
      { numRuns: PROP_RUNS.fast },
    );

    // Explicit defect detections: cycles, dangling edges, GROUP_REVIEW_STATE_MISMATCH,
    // CONFLICTING_OWNERS, HISTORY_MAPPING_MISSING, HISTORY_QUARANTINED, ORPHAN_PERSON
    fc.assert(
      fc.property(safeIdArb(2, 8), (tag) => {
        // PERSON_CYCLE + RETIREMENT_CYCLE + DANGLING_*
        const cycleReport = reconcilePersonSources({
          persons: [
            {
              id: `pa_${tag}`,
              mergedIntoId: `pb_${tag}`,
              primaryUserId: null,
              resolutionState: "GROUPED",
            },
            {
              id: `pb_${tag}`,
              mergedIntoId: `pa_${tag}`,
              primaryUserId: null,
              resolutionState: "GROUPED",
            },
            {
              id: `pd_${tag}`,
              mergedIntoId: `missing_p_${tag}`,
              primaryUserId: null,
              resolutionState: "GROUPED",
            },
          ],
          users: [
            {
              id: `ua_${tag}`,
              personId: `pa_${tag}`,
              mergedIntoId: `ub_${tag}`,
              tutorId: `missing_t_${tag}`,
              studentId: null,
            },
            {
              id: `ub_${tag}`,
              personId: `pb_${tag}`,
              mergedIntoId: `ua_${tag}`,
              tutorId: null,
              studentId: null,
            },
          ],
          tutors: [],
          tutees: [],
          tutorOwners: [{ tutorId: `missing_t_${tag}`, userId: `missing_u_${tag}` }],
          studentOwners: [],
          retiredHistoryOwnership: [],
        });
        const cycleCodes = new Set(cycleReport.findings.map((f) => f.code));
        expect(cycleCodes.has("PERSON_CYCLE")).toBe(true);
        expect(cycleCodes.has("RETIREMENT_CYCLE")).toBe(true);
        expect(cycleCodes.has("DANGLING_PERSON")).toBe(true);
        expect(cycleCodes.has("DANGLING_SOURCE")).toBe(true);
        expect(cycleCodes.has("DANGLING_OWNER")).toBe(true);

        // Domain invariant defects
        const defectReport = reconcilePersonSources({
          persons: [
            {
              id: `p_multi_${tag}`,
              mergedIntoId: null,
              primaryUserId: `u1_${tag}`,
              resolutionState: "GROUPED",
            },
            {
              id: `p_orphan_${tag}`,
              mergedIntoId: null,
              primaryUserId: null,
              resolutionState: "GROUPED",
            },
          ],
          users: [
            {
              id: `u1_${tag}`,
              personId: `p_multi_${tag}`,
              mergedIntoId: null,
              tutorId: null,
              studentId: null,
              recoveryVoidedAt: null,
            },
            {
              id: `u2_${tag}`,
              personId: `p_multi_${tag}`,
              mergedIntoId: null,
              tutorId: null,
              studentId: null,
              recoveryVoidedAt: null,
            },
            {
              id: `r_missing_${tag}`,
              personId: `p_multi_${tag}`,
              mergedIntoId: `u1_${tag}`,
              tutorId: null,
              studentId: null,
              recoveryVoidedAt: null,
            },
            {
              id: `r_quar_${tag}`,
              personId: `p_multi_${tag}`,
              mergedIntoId: `u1_${tag}`,
              tutorId: null,
              studentId: null,
              recoveryVoidedAt: null,
            },
          ],
          tutors: [{ id: `t_shared_${tag}`, personId: `p_multi_${tag}` }],
          tutees: [],
          tutorOwners: [
            { tutorId: `t_shared_${tag}`, userId: `u1_${tag}` },
            { tutorId: `t_shared_${tag}`, userId: `u2_${tag}` },
          ],
          studentOwners: [],
          retiredHistoryOwnership: [
            {
              sourceUserId: `r_quar_${tag}`,
              readerUserId: null,
              state: "QUARANTINED",
              revision: 1,
            },
          ],
        });
        const defectCodes = new Set(defectReport.findings.map((f) => f.code));
        expect(defectCodes.has("GROUP_REVIEW_STATE_MISMATCH")).toBe(true);
        expect(defectCodes.has("CONFLICTING_OWNERS")).toBe(true);
        expect(defectCodes.has("HISTORY_MAPPING_MISSING")).toBe(true);
        expect(defectCodes.has("HISTORY_QUARANTINED")).toBe(true);
        expect(defectCodes.has("ORPHAN_PERSON")).toBe(true);
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("credentialRetirementOrder topologically orders acyclic forests, is permutation-invariant, and rejects cycles & missing parents", () => {
    // Acyclic forest: node i can point only to null or an earlier node j < i
    const forestArb = fc
      .integer({ min: 1, max: 12 })
      .chain((n) =>
        fc.tuple(
          fc.uniqueArray(safeIdArb(2, 10), { minLength: n, maxLength: n }),
          fc.tuple(
            ...Array.from({ length: n }, (_, i) =>
              i === 0
                ? fc.constant(-1)
                : fc.integer({ min: -1, max: i - 1 }),
            ),
          ),
          fc.array(fc.integer({ min: 0, max: 1000 }), {
            minLength: n,
            maxLength: n,
          }),
        ),
      )
      .map(([ids, parentIndices, permKeys]) => {
        const accounts = ids.map((id, idx) => {
          const parentIdx = parentIndices[idx] ?? -1;
          return {
            id,
            mergedIntoId: parentIdx >= 0 ? (ids[parentIdx] ?? null) : null,
          };
        });
        return { accounts, permKeys };
      });

    fc.assert(
      fc.property(forestArb, ({ accounts, permKeys }) => {
        const ordered = credentialRetirementOrder(accounts);
        const indexOf = new Map(
          ordered.map((row, idx) => [String(row.id), idx]),
        );
        expect(ordered.length).toBe(accounts.length);
        for (const row of ordered) {
          if (typeof row.mergedIntoId === "string") {
            const childIdx = indexOf.get(String(row.id));
            const parentIdx = indexOf.get(row.mergedIntoId);
            expect(childIdx).toBeDefined();
            expect(parentIdx).toBeDefined();
            expect(childIdx!).toBeLessThan(parentIdx!);
          }
        }
        // Permutation invariance
        const permuted = credentialRetirementOrder(
          permuteWithKeys(accounts, permKeys),
        );
        expect(permuted).toEqual(ordered);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    // Cycle detection (length 1..5)
    fc.assert(
      fc.property(
        fc.uniqueArray(safeIdArb(2, 10), { minLength: 1, maxLength: 5 }),
        (ids) => {
          const cyclic = ids.map((id, idx) => ({
            id,
            mergedIntoId: ids[(idx + 1) % ids.length] ?? id,
          }));
          expectOperatorError(
            () => credentialRetirementOrder(cyclic),
            "CYCLIC_CREDENTIAL_RETIREMENT",
          );
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // Missing parent terminal
    fc.assert(
      fc.property(safeIdArb(2, 10), safeIdArb(2, 10), (childId, missingId) => {
        fc.pre(childId !== missingId);
        expectOperatorError(
          () =>
            credentialRetirementOrder([
              { id: childId, mergedIntoId: missingId },
            ]),
          "MISSING_CREDENTIAL_RETIREMENT_TERMINAL",
        );
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("assertIdentityAuthorityClosure enforces RetiredHistoryOwnership source retirement, state/reader alignment, and live reader authorization", () => {
    const makeSnapshot = (
      accounts: Record<string, unknown>[],
      retiredHistoryOwnership: Record<string, unknown>[],
    ): OverlaySnapshot => ({
      identityVersion: 1,
      accounts,
      tables: { RetiredHistoryOwnership: retiredHistoryOwnership },
      schema: [],
      trigger: {},
      capabilityFingerprints: [],
      referenceIdentities: {},
      authorityFingerprints: [],
    });

    fc.assert(
      fc.property(
        fc.uniqueArray(safeIdArb(2, 10), { minLength: 4, maxLength: 4 }),
        (ids) => {
          const [liveId, retiredId, otherRetiredId, voidedId] = ids;
          if (!liveId || !retiredId || !otherRetiredId || !voidedId) return;
          const accounts = [
            { id: liveId, mergedIntoId: null, recoveryVoidedAt: null },
            { id: retiredId, mergedIntoId: liveId, recoveryVoidedAt: null },
            {
              id: otherRetiredId,
              mergedIntoId: liveId,
              recoveryVoidedAt: null,
            },
            {
              id: voidedId,
              mergedIntoId: null,
              recoveryVoidedAt: "2025-01-01T00:00:00.000Z",
            },
          ];
          const restored = makeSnapshot(accounts, []);

          // Valid ASSIGNED + QUARANTINED closure passes
          expect(() =>
            assertIdentityAuthorityClosure(
              makeSnapshot(accounts, [
                {
                  sourceUserId: retiredId,
                  state: "ASSIGNED",
                  readerUserId: liveId,
                },
                {
                  sourceUserId: otherRetiredId,
                  state: "QUARANTINED",
                  readerUserId: null,
                },
              ]),
              restored,
            ),
          ).not.toThrow();

          // Unretired source rejected
          expectOperatorError(
            () =>
              assertIdentityAuthorityClosure(
                makeSnapshot(accounts, [
                  {
                    sourceUserId: liveId,
                    state: "ASSIGNED",
                    readerUserId: liveId,
                  },
                ]),
                restored,
              ),
            "HISTORY_SOURCE_NOT_PERMANENTLY_RETIRED",
          );

          // ASSIGNED without reader rejected
          expectOperatorError(
            () =>
              assertIdentityAuthorityClosure(
                makeSnapshot(accounts, [
                  {
                    sourceUserId: retiredId,
                    state: "ASSIGNED",
                    readerUserId: null,
                  },
                ]),
                restored,
              ),
            "INVALID_EXPLICIT_HISTORY_STATE",
          );

          // QUARANTINED with reader rejected
          expectOperatorError(
            () =>
              assertIdentityAuthorityClosure(
                makeSnapshot(accounts, [
                  {
                    sourceUserId: retiredId,
                    state: "QUARANTINED",
                    readerUserId: liveId,
                  },
                ]),
                restored,
              ),
            "INVALID_EXPLICIT_HISTORY_STATE",
          );

          // Retired reader rejected
          expectOperatorError(
            () =>
              assertIdentityAuthorityClosure(
                makeSnapshot(accounts, [
                  {
                    sourceUserId: retiredId,
                    state: "ASSIGNED",
                    readerUserId: otherRetiredId,
                  },
                ]),
                restored,
              ),
            "IDENTITY_READER_NOT_CURRENTLY_AUTHORIZED",
          );

          // Voided reader rejected
          expectOperatorError(
            () =>
              assertIdentityAuthorityClosure(
                makeSnapshot(accounts, [
                  {
                    sourceUserId: retiredId,
                    state: "ASSIGNED",
                    readerUserId: voidedId,
                  },
                ]),
                restored,
              ),
            "IDENTITY_READER_NOT_CURRENTLY_AUTHORIZED",
          );
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

describe("Cluster 7: Recovery operator schemas, evidence, admission-root policy, delivery order, IPv6 URLs & cutover/reconcile/next checks (8f64eccf1, f56fa568b, b3a0b85b6, c2f1e396c, a89dbab6c, 94dfb21f0)", () => {
  it("recoveryEvidenceMessage round-trips exact constants and prefixes, returning undefined on empty payloads or unknown strings", () => {
    const entries = Object.entries(RECOVERY_EVIDENCE);

    fc.assert(
      fc.property(fc.constantFrom(...entries), ([key, value]) => {
        expect(recoveryEvidenceMessage(value)).toEqual({ key });
      }),
      { numRuns: PROP_RUNS.fast },
    );

    fc.assert(
      fc.property(
        safeIdArb(1, 30),
        safeIdArb(1, 30),
        (tables, kind) => {
          expect(
            recoveryEvidenceMessage(`${recoveryCoveragePrefix}${tables}`),
          ).toEqual({
            key: "missingCoverage",
            values: { tables },
          });
          expect(
            recoveryEvidenceMessage(`${recoveryEventPrefix}${kind}.`),
          ).toEqual({
            key: "unsupportedEvent",
            values: { kind },
          });
          // Missing trailing dot for event prefix
          expect(
            recoveryEvidenceMessage(`${recoveryEventPrefix}${kind}`),
          ).toBeUndefined();
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // Empty payloads & unrelated text
    expect(recoveryEvidenceMessage(recoveryCoveragePrefix)).toBeUndefined();
    expect(recoveryEvidenceMessage(`${recoveryEventPrefix}.`)).toBeUndefined();
    expect(recoveryEvidenceMessage(recoveryEventPrefix)).toBeUndefined();
    fc.assert(
      fc.property(
        safeIdArb(1, 30).filter(
          (s) =>
            !Object.values(RECOVERY_EVIDENCE).includes(
              s as (typeof RECOVERY_EVIDENCE)[keyof typeof RECOVERY_EVIDENCE],
            ),
        ),
        (other) => {
          expect(recoveryEvidenceMessage(other)).toBeUndefined();
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("validateAdmissionRootChanges enforces non-empty changes, unique codeIds, declared deltas, established personId immutability, and coupled refreshAuthorityRevision", () => {
    const idsArb = fc.uniqueArray(safeIdArb(2, 12), {
      minLength: 6,
      maxLength: 6,
    });

    fc.assert(
      fc.property(
        idsArb,
        fc.constantFrom("STUDENT", "VIEWER", "CREW"),
        (ids, prevRole) => {
          const [appId, tutorId, accountId, personId, otherPersonId, codeId] =
            ids;
          if (
            !appId ||
            !tutorId ||
            !accountId ||
            !personId ||
            !otherPersonId ||
            !codeId
          )
            return;

          const baseContext: AdmissionRootContext = {
            applicationId: appId,
            tutorId,
            codeIds: [codeId],
            beforeAccount: { id: accountId, studentId: null, personId },
            afterAccount: { id: accountId, studentId: null, personId },
            beforeTutor: null,
          };

          const validChanges: AdmissionRootChange[] = [
            {
              entity: "TutorApplication",
              operation: "UPDATE",
              recordKey: { id: appId },
              before: { id: appId, status: "PENDING", promotedTutorId: null },
              after: {
                id: appId,
                status: "ACCEPTED",
                promotedTutorId: tutorId,
              },
              changedFields: ["status", "promotedTutorId"],
            },
            {
              entity: "Tutor",
              operation: "INSERT",
              recordKey: { id: tutorId },
              before: null,
              after: { id: tutorId, personId, status: "ACTIVE" },
              changedFields: null,
            },
            {
              entity: "User",
              operation: "UPDATE",
              recordKey: { id: accountId },
              before: {
                id: accountId,
                personId,
                studentId: null,
                tutorId: null,
                role: prevRole,
                refreshAuthorityRevision: 0,
              },
              after: {
                id: accountId,
                personId,
                studentId: null,
                tutorId,
                role: "TUTOR",
                refreshAuthorityRevision: 1,
              },
              changedFields: ["tutorId", "role", "refreshAuthorityRevision"],
            },
          ];

          // Valid ordinary promotion succeeds
          expect(validateAdmissionRootChanges(validChanges, baseContext)).toEqual(
            { supported: true, unsupportedChangeIndexes: [] },
          );

          // Empty changes rejected
          expect(validateAdmissionRootChanges([], baseContext)).toEqual({
            supported: false,
            unsupportedChangeIndexes: [],
          });

          // Duplicate codeIds rejected
          expect(
            validateAdmissionRootChanges(validChanges, {
              ...baseContext,
              codeIds: [codeId, codeId],
            }).supported,
          ).toBe(false);

          // Undeclared delta field rejected
          const undeclaredChange: AdmissionRootChange = {
            entity: "TutorApplication",
            operation: "UPDATE",
            recordKey: { id: appId },
            before: {
              id: appId,
              status: "PENDING",
              decisionComment: "old",
            },
            after: {
              id: appId,
              status: "ACCEPTED",
              decisionComment: "sneaky",
            },
            changedFields: ["status"],
          };
          expect(
            validateAdmissionRootChanges([undeclaredChange], baseContext),
          ).toEqual({ supported: false, unsupportedChangeIndexes: [0] });

          // Moving established personId rejected
          const movePersonChange: AdmissionRootChange = {
            entity: "User",
            operation: "UPDATE",
            recordKey: { id: accountId },
            before: { id: accountId, personId, studentId: null },
            after: { id: accountId, personId: otherPersonId, studentId: null },
            changedFields: ["personId"],
          };
          expect(
            validateAdmissionRootChanges([movePersonChange], baseContext),
          ).toEqual({ supported: false, unsupportedChangeIndexes: [0] });

          // Standalone refreshAuthorityRevision (without role change) rejected
          const standaloneRefreshChange: AdmissionRootChange = {
            entity: "User",
            operation: "UPDATE",
            recordKey: { id: accountId },
            before: {
              id: accountId,
              personId,
              studentId: null,
              refreshAuthorityRevision: 0,
            },
            after: {
              id: accountId,
              personId,
              studentId: null,
              refreshAuthorityRevision: 1,
            },
            changedFields: ["refreshAuthorityRevision"],
          };
          expect(
            validateAdmissionRootChanges([standaloneRefreshChange], baseContext),
          ).toEqual({ supported: false, unsupportedChangeIndexes: [0] });
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("assertReviewedRecoverySchema accepts complete reviewed variants in any permutation and rejects partial bundles, unknown columns, or changed udt_name", () => {
    const baseVariants = [
      {
        cols: reviewedRecoverySchemaMetadata.columns,
        identityVersion: 0 as const,
        legacySignupDecline: false,
      },
      {
        cols: reviewedRecoverySchemaMetadata.identityColumns,
        identityVersion: 1 as const,
        legacySignupDecline: false,
      },
      {
        cols: reviewedRecoverySchemaMetadata.legacyDeclineColumns,
        identityVersion: 0 as const,
        legacySignupDecline: true,
      },
      {
        cols: reviewedRecoverySchemaMetadata.identityLegacyDeclineColumns,
        identityVersion: 1 as const,
        legacySignupDecline: true,
      },
      {
        cols: reviewedRecoverySchemaMetadata.notificationLockColumns,
        identityVersion: 1 as const,
        legacySignupDecline: true,
      },
    ] as const;

    const multiColumnBundles = [
      reviewedRecoverySchemaMetadata.emailLocaleColumns,
      reviewedRecoverySchemaMetadata.schoolRecipientReminderColumns,
      reviewedRecoverySchemaMetadata.importProvenanceColumns,
      reviewedRecoverySchemaMetadata.archiveProvenanceReceiptColumns,
      reviewedRecoverySchemaMetadata.translationIntentReceiptColumns,
    ] as const;

    // Complete variants + optional complete bundles in arbitrary permutations
    fc.assert(
      fc.property(
        fc.constantFrom(...baseVariants),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.integer({ min: 1, max: 997 }),
        (
          variant,
          withEmailLocale,
          withReminder,
          withProvenance,
          withProvenanceReceipt,
          withTranslationIntent,
          stride,
        ) => {
          const combined = [
            ...variant.cols,
            ...(withEmailLocale
              ? reviewedRecoverySchemaMetadata.emailLocaleColumns
              : []),
            ...(withReminder
              ? reviewedRecoverySchemaMetadata.schoolRecipientReminderColumns
              : []),
            ...(withProvenance
              ? reviewedRecoverySchemaMetadata.importProvenanceColumns
              : []),
            ...(withProvenanceReceipt
              ? reviewedRecoverySchemaMetadata.archiveProvenanceReceiptColumns
              : []),
            ...(withTranslationIntent
              ? reviewedRecoverySchemaMetadata.translationIntentReceiptColumns
              : []),
          ];
          // Deterministic fast permutation using modular stride
          const permutedCols = combined
            .map((item, idx) => ({ item, key: (idx * stride) % combined.length }))
            .sort((a, b) => a.key - b.key)
            .map((x) => x.item);
          const enums = reviewedRecoverySchemaMetadata.enums;
          const permutedEnums = enums
            .map((item, idx) => ({ item, key: (idx * stride) % enums.length }))
            .sort((a, b) => a.key - b.key)
            .map((x) => x.item);

          expect(assertReviewedRecoverySchema(permutedCols, permutedEnums)).toEqual(
            {
              emailLocale: withEmailLocale,
              identityVersion: variant.identityVersion,
              legacySignupDecline: variant.legacySignupDecline,
            },
          );
        },
      ),
      { numRuns: PROP_RUNS.heavy },
    );

    // Dropping ANY single column from a multi-column bundle throws
    fc.assert(
      fc.property(
        fc.constantFrom(...multiColumnBundles).chain((bundle) =>
          fc.tuple(
            fc.constant(bundle),
            fc.integer({ min: 0, max: bundle.length - 1 }),
          ),
        ),
        ([bundle, dropIdx]) => {
          const partial = bundle.filter((_, idx) => idx !== dropIdx);
          const cols = [
            ...reviewedRecoverySchemaMetadata.identityColumns,
            ...partial,
          ];
          expectOperatorError(
            () =>
              assertReviewedRecoverySchema(
                cols,
                reviewedRecoverySchemaMetadata.enums,
              ),
            "UNREVIEWED_PUBLIC_RECOVERY_SCHEMA",
          );
        },
      ),
      { numRuns: PROP_RUNS.heavy },
    );

    // Adding an unknown column or changing any column's udt_name throws
    fc.assert(
      fc.property(
        alphaStringArb(3, 12),
        fc.integer({
          min: 0,
          max: reviewedRecoverySchemaMetadata.columns.length - 1,
        }),
        (unknownColName, mutateIdx) => {
          const baseCols = reviewedRecoverySchemaMetadata.columns;
          const withUnknown = [
            ...baseCols,
            {
              table_name: "User",
              column_name: `unreviewed_${unknownColName}`,
              udt_name: "text",
            },
          ];
          expectOperatorError(
            () =>
              assertReviewedRecoverySchema(
                withUnknown,
                reviewedRecoverySchemaMetadata.enums,
              ),
            "UNREVIEWED_PUBLIC_RECOVERY_SCHEMA",
          );

          const mutated = baseCols.map((col, idx) =>
            idx === mutateIdx
              ? {
                  ...col,
                  udt_name: col.udt_name === "text" ? "int4" : "text",
                }
              : col,
          );
          expectOperatorError(
            () =>
              assertReviewedRecoverySchema(
                mutated,
                reviewedRecoverySchemaMetadata.enums,
              ),
            "UNREVIEWED_PUBLIC_RECOVERY_SCHEMA",
          );
        },
      ),
      { numRuns: PROP_RUNS.heavy },
    );
  });

  it("orderReconciledEmailDeliveries puts all originals before all reminders preserving relative order and rejects missing/chained/cross-scope reminders (f56fa568b)", () => {
    const validDeliveryBatchArb = fc
      .integer({ min: 1, max: 6 })
      .chain((origCount) =>
        fc.tuple(
          fc.array(
            fc.record({
              reportId: fc.constantFrom("rep1", "rep2", "rep3"),
              recipient: fc.constantFrom(
                "a@school.test",
                "b@school.test",
                "c@school.test",
              ),
              useUndefined: fc.boolean(),
            }),
            { minLength: origCount, maxLength: origCount },
          ),
          fc.array(fc.integer({ min: 0, max: origCount - 1 }), {
            minLength: 0,
            maxLength: 6,
          }),
          fc.array(fc.integer({ min: 0, max: 1000 }), {
            minLength: origCount + 6,
            maxLength: origCount + 6,
          }),
        ),
      )
      .map(([origSpecs, remTargets, shuffleKeys]) => {
        const originals: Record<string, unknown>[] = origSpecs.map(
          (spec, i) => ({
            id: `orig_${i}`,
            category: "school_hours",
            schoolHoursReportId: spec.reportId,
            recipient: spec.recipient,
            ...(spec.useUndefined ? {} : { schoolHoursReminderSourceId: null }),
          }),
        );
        const reminders: Record<string, unknown>[] = remTargets.map(
          (targetIdx, j) => {
            const src = origSpecs[targetIdx]!;
            return {
              id: `rem_${j}`,
              category: "school_hours",
              schoolHoursReportId: src.reportId,
              recipient: src.recipient,
              schoolHoursReminderSourceId: `orig_${targetIdx}`,
            };
          },
        );
        const interleaved = permuteWithKeys(
          [...originals, ...reminders],
          shuffleKeys,
        );
        return interleaved;
      });

    fc.assert(
      fc.property(validDeliveryBatchArb, (rows) => {
        const ordered = orderReconciledEmailDeliveries(rows);
        expect(ordered.length).toBe(rows.length);

        const isOrig = (row: Record<string, unknown>) =>
          row.schoolHoursReminderSourceId === null ||
          row.schoolHoursReminderSourceId === undefined;

        const inputOriginals = rows.filter(isOrig);
        const inputReminders = rows.filter((r) => !isOrig(r));
        const firstReminderIdx = ordered.findIndex((r) => !isOrig(r));
        if (firstReminderIdx !== -1) {
          for (let i = 0; i < firstReminderIdx; i++) {
            expect(isOrig(ordered[i]!)).toBe(true);
          }
          for (let i = firstReminderIdx; i < ordered.length; i++) {
            expect(isOrig(ordered[i]!)).toBe(false);
          }
        }
        // Relative order preserved within originals and within reminders
        expect(ordered.filter(isOrig)).toEqual(inputOriginals);
        expect(ordered.filter((r) => !isOrig(r))).toEqual(inputReminders);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    // Reject missing source, chained reminder, and cross-scope reminder
    fc.assert(
      fc.property(safeIdArb(2, 10), (suffix) => {
        const orig = {
          id: `o_${suffix}`,
          category: "school_hours",
          schoolHoursReportId: `r_${suffix}`,
          recipient: `u_${suffix}@school.test`,
          schoolHoursReminderSourceId: null,
        };
        const rem1 = {
          id: `rem1_${suffix}`,
          category: "school_hours",
          schoolHoursReportId: `r_${suffix}`,
          recipient: `u_${suffix}@school.test`,
          schoolHoursReminderSourceId: orig.id,
        };

        // Missing source
        expectOperatorError(
          () =>
            orderReconciledEmailDeliveries([
              { ...rem1, schoolHoursReminderSourceId: `missing_${suffix}` },
            ]),
          "RECONCILIATION_DELIVERY_SOURCE_MISSING",
        );

        // Chained reminder (reminder -> reminder)
        expectOperatorError(
          () =>
            orderReconciledEmailDeliveries([
              orig,
              rem1,
              {
                ...rem1,
                id: `rem2_${suffix}`,
                schoolHoursReminderSourceId: rem1.id,
              },
            ]),
          "RECONCILIATION_DELIVERY_SOURCE_NOT_ORIGINAL",
        );

        // Cross-scope: mismatched reportId
        expectOperatorError(
          () =>
            orderReconciledEmailDeliveries([
              orig,
              { ...rem1, schoolHoursReportId: `other_r_${suffix}` },
            ]),
          "RECONCILIATION_DELIVERY_SOURCE_SCOPE_MISMATCH",
        );

        // Cross-scope: mismatched recipient
        expectOperatorError(
          () =>
            orderReconciledEmailDeliveries([
              orig,
              { ...rem1, recipient: `other_${suffix}@school.test` },
            ]),
          "RECONCILIATION_DELIVERY_SOURCE_SCOPE_MISMATCH",
        );

        // Cross-scope: wrong category
        expectOperatorError(
          () =>
            orderReconciledEmailDeliveries([
              orig,
              { ...rem1, category: "security" },
            ]),
          "RECONCILIATION_DELIVERY_SOURCE_SCOPE_MISMATCH",
        );
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("canonicalJson & planHash are key-order invariant; databaseIdentity & postgresClientUrl handle IPv6 brackets and reject forbidden query params (b3a0b85b6)", () => {
    fc.assert(
      fc.property(fc.jsonValue(), (value) => {
        const reversed = reverseObjectKeys(value);
        expect(canonicalJson(value)).toBe(canonicalJson(reversed));
        const h1 = planHash(value);
        const h2 = planHash(reversed);
        expect(h1).toMatch(/^[0-9a-f]{64}$/);
        expect(h1).toBe(h2);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    const ipv6HostArb = fc.constantFrom("::1", "2001:db8::1", "fe80::1");
    const portArb = fc.integer({ min: 1024, max: 65535 }).map(String);
    const forbiddenParamArb = fc.constantFrom(
      "options",
      "host",
      "hostaddr",
      "service",
      "passfile",
      "target_session_attrs",
    );

    fc.assert(
      fc.property(
        ipv6HostArb,
        portArb,
        lowerSlugArb(2, 10),
        lowerSlugArb(2, 10),
        lowerSlugArb(2, 10),
        forbiddenParamArb,
        (ipv6, port, user, pass, db, forbiddenKey) => {
          const ipv6Url = `postgresql://${user}:${pass}@[${ipv6}]:${port}/${db}?sslmode=disable`;
          const id = databaseIdentity(ipv6Url);
          expect(id).toEqual({
            host: `[${ipv6}]`,
            port,
            database: db,
            user,
          });

          const clientUrl = postgresClientUrl(ipv6Url);
          const parsedClientUrl = new URL(clientUrl);
          expect(parsedClientUrl.searchParams.get("host")).toBe(ipv6);

          // Non-IPv6 URL passes through unchanged
          const ipv4Url = `postgres://${user}:${pass}@127.0.0.1:${port}/${db}`;
          expect(postgresClientUrl(ipv4Url)).toBe(ipv4Url);

          // Forbidden query parameters rejected
          expectOperatorError(
            () =>
              databaseIdentity(
                `postgresql://${user}:${pass}@[${ipv6}]:${port}/${db}?${forbiddenKey}=evil`,
              ),
            "UNSUPPORTED_DATABASE_URL_OPTIONS",
          );
          expectOperatorError(
            () =>
              postgresClientUrl(
                `postgresql://${user}:${pass}@[${ipv6}]:${port}/${db}?${forbiddenKey}=evil`,
              ),
            "UNSUPPORTED_DATABASE_URL_OPTIONS",
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("assertIsolatedEndpoint, credentials (unbracketed PGHOST & timezone=UTC), and compareCheckpoints enforce site isolation invariants", () => {
    const loopbackArb = fc.constantFrom("localhost", "127.0.0.1", "[::1]", "::1");
    const remoteHostArb = fc.constantFrom("db.example.com", "10.0.0.5", "192.168.1.10");

    fc.assert(
      fc.property(
        loopbackArb,
        remoteHostArb,
        fc.integer({ min: 5400, max: 5499 }).map(String),
        fc.integer({ min: 5500, max: 5599 }).map(String),
        lowerSlugArb(2, 10),
        lowerSlugArb(2, 10),
        (loopHost, remoteHost, portA, portB, userA, userB) => {
          fc.pre(userA !== userB);
          // Valid: loopback maintenance + remote source + distinct roles
          expect(() =>
            assertIsolatedEndpoint(
              { host: remoteHost, port: portA, database: "prod", user: userA },
              { host: loopHost, port: portA, database: "maint", user: userB },
            ),
          ).not.toThrow();

          // Valid: both loopback on different ports + distinct roles
          expect(() =>
            assertIsolatedEndpoint(
              { host: loopHost, port: portA, database: "prod", user: userA },
              { host: loopHost, port: portB, database: "maint", user: userB },
            ),
          ).not.toThrow();

          // Invalid: non-loopback maintenance
          expectOperatorError(
            () =>
              assertIsolatedEndpoint(
                { host: remoteHost, port: portA, database: "prod", user: userA },
                { host: remoteHost, port: portB, database: "maint", user: userB },
              ),
            "RECOVERY_REQUIRES_LOOPBACK_MAINTENANCE",
          );

          // Invalid: loopback source on same port as maintenance
          expectOperatorError(
            () =>
              assertIsolatedEndpoint(
                { host: loopHost, port: portA, database: "prod", user: userA },
                { host: loopHost, port: portA, database: "maint", user: userB },
              ),
            "RECOVERY_REQUIRES_SEPARATE_POSTGRES_INSTANCE",
          );

          // Invalid: identical operator role
          expectOperatorError(
            () =>
              assertIsolatedEndpoint(
                { host: remoteHost, port: portA, database: "prod", user: userA },
                { host: loopHost, port: portB, database: "maint", user: userA },
              ),
            "RECOVERY_REQUIRES_SEPARATE_OPERATOR_ROLE",
          );
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // credentials: unbracketed PGHOST and timezone=UTC
    fc.assert(
      fc.property(
        fc.constantFrom("::1", "2001:db8::2"),
        fc.integer({ min: 5400, max: 6000 }).map(String),
        lowerSlugArb(2, 10),
        lowerSlugArb(2, 10),
        lowerSlugArb(2, 10),
        (ipv6, port, user, pass, db) => {
          const env = credentials(
            `postgresql://${user}:${pass}@[${ipv6}]:${port}/${db}`,
          );
          expect(env.PGHOST).toBe(ipv6);
          expect(env.PGPORT).toBe(port);
          expect(env.PGUSER).toBe(user);
          expect(env.PGDATABASE).toBe(db);
          expect(env.PGOPTIONS).toContain("timezone=UTC");
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // compareCheckpoints: sorted union, exact changed flag, reflexive equality
    const tableEntryArb = fc.record({
      table: alphaStringArb(2, 12),
      count: fc.integer({ min: 0, max: 1000 }).map(String),
    });
    const checkpointArb = fc.record({
      database: fc.constant("db"),
      serverVersion: fc.constant("16.0"),
      tables: fc.uniqueArray(tableEntryArb, {
        maxLength: 8,
        selector: (t) => t.table,
      }),
    });

    fc.assert(
      fc.property(checkpointArb, checkpointArb, (before, restored) => {
        const diff = compareCheckpoints(before, restored);
        const names = diff.map((d) => d.table);
        expect(names).toEqual([...names].sort());

        const beforeMap = new Map(before.tables.map((t) => [t.table, t.count]));
        const restoredMap = new Map(
          restored.tables.map((t) => [t.table, t.count]),
        );
        const expectedTables = new Set([
          ...beforeMap.keys(),
          ...restoredMap.keys(),
        ]);
        expect(diff.length).toBe(expectedTables.size);
        for (const entry of diff) {
          expect(entry.before).toBe(beforeMap.get(entry.table) ?? null);
          expect(entry.restored).toBe(restoredMap.get(entry.table) ?? null);
          expect(entry.changed).toBe(entry.before !== entry.restored);
        }
        expect(
          compareCheckpoints(before, before).every((entry) => !entry.changed),
        ).toBe(true);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("assertRotatedSigningSecrets rejects short (< 32) or unrotated identical secrets", () => {
    fc.assert(
      fc.property(
        safeIdArb(0, 31),
        safeIdArb(32, 64),
        (shortSecret, longSecret) => {
          expectOperatorError(
            () =>
              assertRotatedSigningSecrets({
                previousAuthSecret: shortSecret,
                rotatedAuthSecret: longSecret,
              }),
            "INVALID_RECOVERY_SIGNING_SECRET",
          );
          expectOperatorError(
            () =>
              assertRotatedSigningSecrets({
                previousAuthSecret: longSecret,
                rotatedAuthSecret: shortSecret,
              }),
            "INVALID_RECOVERY_SIGNING_SECRET",
          );
          expectOperatorError(
            () =>
              assertRotatedSigningSecrets({
                previousAuthSecret: longSecret,
                rotatedAuthSecret: longSecret,
              }),
            "RECOVERY_SIGNING_SECRET_MUST_ROTATE",
          );
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    fc.assert(
      fc.property(safeIdArb(32, 64), safeIdArb(32, 64), (prev, next) => {
        fc.pre(prev !== next);
        const fingerprints = assertRotatedSigningSecrets({
          previousAuthSecret: prev,
          rotatedAuthSecret: next,
        });
        expect(fingerprints.previousSigningKeyFingerprint).toMatch(
          /^[0-9a-f]{64}$/,
        );
        expect(fingerprints.rotatedSigningKeyFingerprint).toMatch(
          /^[0-9a-f]{64}$/,
        );
        expect(fingerprints.previousSigningKeyFingerprint).not.toBe(
          fingerprints.rotatedSigningKeyFingerprint,
        );
        expect(
          assertRotatedSigningSecrets(
            { previousAuthSecret: prev, rotatedAuthSecret: next },
            fingerprints,
          ),
        ).toEqual(fingerprints);
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("nextQueueDifferences computes exact counts, masks non-diagnostic columns as '[other column]', and is permutation-invariant", () => {
    const queueTables = [
      "EmailDelivery",
      "SessionNotice",
      "StudentSignupNotice",
      "ScheduledProgramRefresh",
      "MonthlyHoursSchedule",
      "SchoolHoursSchedule",
    ] as const;

    const rowArb = fc.record({
      id: fc.constantFrom("r1", "r2", "r3", "r4", "r5"),
      status: fc.constantFrom("PENDING", "SENT", "FAILED"),
      attempts: fc.integer({ min: 0, max: 5 }),
      recipientEmail: fc.constantFrom("a@x.test", "b@x.test"),
      secretToken: fc.constantFrom("tok1", "tok2"),
    });

    const snapshotPairArb = fc
      .tuple(
        fc.tuple(
          ...queueTables.map((table) =>
            fc
              .uniqueArray(rowArb, { maxLength: 5, selector: (r) => r.id })
              .map((rows) => ({ table, rows })),
          ),
        ),
        fc.tuple(
          ...queueTables.map((table) =>
            fc
              .uniqueArray(rowArb, { maxLength: 5, selector: (r) => r.id })
              .map((rows) => ({ table, rows })),
          ),
        ),
        fc.array(fc.integer({ min: 0, max: 1000 }), {
          minLength: 6,
          maxLength: 6,
        }),
        fc.array(fc.integer({ min: 0, max: 1000 }), {
          minLength: 5,
          maxLength: 5,
        }),
      )
      .map(([before, after, tableKeys, rowKeys]) => ({
        before,
        after,
        tableKeys,
        rowKeys,
      }));

    fc.assert(
      fc.property(snapshotPairArb, ({ before, after, tableKeys, rowKeys }) => {
        const diff = nextQueueDifferences(before, after);
        expect(diff.length).toBe(queueTables.length);

        for (const entry of diff) {
          expect(entry.after).toBe(entry.before + entry.added - entry.removed);
          expect(entry.changed).toBeLessThanOrEqual(
            Math.min(entry.before, entry.after),
          );
          // Non-diagnostic columns never leak raw names
          expect(entry.changedFields.includes("recipientEmail")).toBe(false);
          expect(entry.changedFields.includes("secretToken")).toBe(false);
          expect(entry.changedFields).toEqual([...entry.changedFields].sort());
          if (entry.changed === 0) {
            expect(entry.changedFields).toEqual([]);
          }
        }

        // Verify non-diagnostic change produces "[other column]"
        const beforeEmail = before.find((e) => e.table === "EmailDelivery");
        const afterEmail = after.find((e) => e.table === "EmailDelivery");
        if (beforeEmail && afterEmail) {
          const oldMap = new Map(
            beforeEmail.rows.map((r) => [String(r.id), r]),
          );
          const hasNonDiagDiff = afterEmail.rows.some((r) => {
            const prev = oldMap.get(String(r.id));
            return (
              prev !== undefined &&
              (prev.recipientEmail !== r.recipientEmail ||
                prev.secretToken !== r.secretToken)
            );
          });
          const emailDiff = diff.find((d) => d.table === "EmailDelivery");
          expect(emailDiff?.changedFields.includes("[other column]")).toBe(
            hasNonDiagDiff,
          );
        }

        // Permutation invariance across both tables and rows
        const permBefore: NextQueueSnapshot = permuteWithKeys(
          before.map((entry) => ({
            table: entry.table,
            rows: permuteWithKeys(entry.rows, rowKeys),
          })),
          tableKeys,
        );
        const permAfter: NextQueueSnapshot = permuteWithKeys(
          after.map((entry) => ({
            table: entry.table,
            rows: permuteWithKeys(entry.rows, rowKeys),
          })),
          tableKeys,
        );
        expect(nextQueueDifferences(permBefore, permAfter)).toEqual(diff);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("acceptanceAccountAllowed rejects suspended/merged/voided/2FA/departed/revoked accounts and assertIsolatedRehearsalIdentity enforces loopback + shbs_*_test", () => {
    const validRoleArb = fc.constantFrom(
      "HEAD",
      "ADMIN",
      "COORDINATOR",
      "TUTOR",
      "CREW",
      "STUDENT",
      "VIEWER",
    );

    const makeCleanAccount = (role: string): Record<string, unknown> => ({
      role,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      twoFactorEnabled: false,
      tutorAccessRevoked: false,
      tutorStatus: "ACTIVE",
      crewStatus: "ACTIVE",
      tuteeMember: true,
      departurePresent: false,
      observerRevoked: false,
    });

    fc.assert(
      fc.property(validRoleArb, isoDateKeyArb, safeIdArb(2, 10), (role, dateKey, otherId) => {
        const clean = makeCleanAccount(role);
        expect(acceptanceAccountAllowed(clean)).toBe(true);
        expect(acceptanceAccountAllowed(undefined)).toBe(false);
        expect(
          acceptanceAccountAllowed({ ...clean, suspendedAt: dateKey }),
        ).toBe(false);
        expect(
          acceptanceAccountAllowed({ ...clean, mergedIntoId: otherId }),
        ).toBe(false);
        expect(
          acceptanceAccountAllowed({ ...clean, recoveryVoidedAt: dateKey }),
        ).toBe(false);
        expect(
          acceptanceAccountAllowed({ ...clean, twoFactorEnabled: true }),
        ).toBe(false);

        if (role === "TUTOR") {
          expect(
            acceptanceAccountAllowed({ ...clean, tutorAccessRevoked: true }),
          ).toBe(false);
          expect(
            acceptanceAccountAllowed({ ...clean, tutorStatus: "GRADUATED" }),
          ).toBe(false);
          expect(
            acceptanceAccountAllowed({ ...clean, departurePresent: true }),
          ).toBe(false);
        }
        if (role === "CREW") {
          expect(
            acceptanceAccountAllowed({ ...clean, crewStatus: "INACTIVE" }),
          ).toBe(false);
          expect(
            acceptanceAccountAllowed({ ...clean, departurePresent: true }),
          ).toBe(false);
        }
        if (role === "STUDENT") {
          expect(
            acceptanceAccountAllowed({ ...clean, tuteeMember: false }),
          ).toBe(false);
          expect(
            acceptanceAccountAllowed({ ...clean, departurePresent: true }),
          ).toBe(false);
        }
        if (role === "VIEWER") {
          expect(
            acceptanceAccountAllowed({ ...clean, observerRevoked: true }),
          ).toBe(false);
        }
      }),
      { numRuns: PROP_RUNS.fast },
    );

    const loopbackArb = fc.constantFrom("127.0.0.1", "localhost", "::1", "[::1]");
    const nonLoopbackArb = fc.constantFrom(
      "db.prod.example",
      "10.0.0.1",
      "172.16.0.2",
      "[2001:db8::1]",
    );
    const badDbArb = fc.oneof(
      lowerSlugArb(1, 10).map((s) => `shbs_${s}`),
      lowerSlugArb(1, 10).map((s) => `other_${s}_test`),
      fc.constant("shbs__"),
      fc.constant("shbs_test"),
      fc.constant("SHBS_rehearsal_test"),
    );

    fc.assert(
      fc.property(
        loopbackArb,
        nonLoopbackArb,
        lowerSlugArb(1, 16),
        badDbArb,
        (loopHost, remoteHost, slug, badDb) => {
          expect(() =>
            assertIsolatedRehearsalIdentity({
              host: loopHost,
              port: "5432",
              database: `shbs_${slug}_test`,
              user: "recovery_test",
            }),
          ).not.toThrow();

          expectOperatorError(
            () =>
              assertIsolatedRehearsalIdentity({
                host: remoteHost,
                port: "5432",
                database: `shbs_${slug}_test`,
                user: "recovery_test",
              }),
            "CUTOVER_REQUIRES_ISOLATED_TEST_DATABASE",
          );

          expectOperatorError(
            () =>
              assertIsolatedRehearsalIdentity({
                host: loopHost,
                port: "5432",
                database: badDb,
                user: "recovery_test",
              }),
            "CUTOVER_REQUIRES_ISOLATED_TEST_DATABASE",
          );
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("historicalImportError(SchoolCalendarDay): out-of-range ISO-shaped dates fail closed without throwing RangeError (#1095)", () => {
    const invalidIsoDateArb = fc.oneof(
      fc
        .tuple(
          fc.integer({ min: 1900, max: 2100 }),
          fc.oneof(fc.constant(0), fc.integer({ min: 13, max: 99 })),
          fc.integer({ min: 1, max: 28 }),
        )
        .map(
          ([y, m, d]) =>
            `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`,
        ),
      fc
        .tuple(
          fc.integer({ min: 1900, max: 2100 }),
          fc.integer({ min: 1, max: 12 }),
          fc.oneof(fc.constant(0), fc.integer({ min: 32, max: 99 })),
        )
        .map(
          ([y, m, d]) =>
            `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`,
        ),
    );

    fc.assert(
      fc.property(invalidIsoDateArb, (badDate) => {
        const result = historicalImportError("SchoolCalendarDay", {
          date: badDate,
          active: false,
        });
        expect(typeof result).toBe("string");
        expect(result!.length).toBeGreaterThan(0);
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("plans canonical account-profile and User row locks in strict sorted order without self-upgrades (#1058, #1073)", () => {
    const idArb = fc.oneof(
      lowerSlugArb(1, 10),
      fc.constant(""),
    );
    fc.assert(
      fc.property(
        fc.array(idArb, { maxLength: 10 }),
        fc.array(idArb, { maxLength: 6 }),
        (updateIds, shareIds) => {
          const plan = planAccountProfileLocks(updateIds, shareIds);
          const expectedUpdate = new Set(updateIds.filter((id) => id.length > 0));
          const expectedShare = new Set(shareIds.filter((id) => id.length > 0));
          const expectedAll = new Set([...expectedUpdate, ...expectedShare]);

          // Profile advisory locks: strictly sorted, deduplicated, non-empty, exact match with update set.
          expect(plan.profileLockIds).toEqual([...expectedUpdate].sort());
          expect(new Set(plan.profileLockIds).size).toBe(plan.profileLockIds.length);
          for (let i = 1; i < plan.profileLockIds.length; i++) {
            expect(plan.profileLockIds[i - 1]! < plan.profileLockIds[i]!).toBe(true);
          }

          // User row locks: strictly sorted, deduplicated, UPDATE dominates SHARE on overlap (zero self-upgrade).
          const rowIds = plan.userRowLocks.map((r) => r.id);
          expect(rowIds).toEqual([...expectedAll].sort());
          expect(new Set(rowIds).size).toBe(rowIds.length);
          for (let i = 1; i < rowIds.length; i++) {
            expect(rowIds[i - 1]! < rowIds[i]!).toBe(true);
          }
          for (const row of plan.userRowLocks) {
            expect(row.mode).toBe(expectedUpdate.has(row.id) ? "UPDATE" : "SHARE");
          }

          // Order independence: shuffling inputs yields the exact same lock plan.
          const reversed = planAccountProfileLocks(
            [...updateIds].reverse(),
            [...shareIds].reverse(),
          );
          expect(reversed).toEqual(plan);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("enforces the canonical surviving-active-term pairing eligibility predicate (#1036)", () => {
    const roleArb = fc.constantFrom(
      "VIEWER",
      "STUDENT",
      "CREW",
      "TUTOR",
      "COORDINATOR",
      "ADMIN",
      "HEAD",
    );
    const statusArb = fc.constantFrom("ACTIVE", "INACTIVE", "OPTED_OUT", "ARCHIVED", "GRADUATED", "TRANSFERRED");
    const maybeDateArb = fc.option(fc.constant(new Date("2026-05-01T00:00:00Z")), { nil: null });
    const maybeReasonArb = fc.option(fc.constantFrom("GRADUATED", "TRANSFERRED"), { nil: null });

    fc.assert(
      fc.property(
        lowerSlugArb(1, 8),
        fc.array(lowerSlugArb(1, 8), { maxLength: 6 }),
        fc.boolean(),
        statusArb,
        fc.option(
          fc.record({
            role: roleArb,
            tutorAccessRevoked: fc.boolean(),
            suspendedAt: maybeDateArb,
            mergedIntoId: fc.option(lowerSlugArb(1, 6), { nil: null }),
            recoveryVoidedAt: maybeDateArb,
            schoolDepartureReason: maybeReasonArb,
          }),
          { nil: null },
        ),
        (pairingId, supersededList, termActive, tutorStatus, tutorUser) => {
          const superseded = new Set(supersededList);
          const result = isSurvivingActiveTermPairing(
            { pairingId, termActive, tutorStatus, tutorUser },
            superseded,
          );
          const expected =
            termActive &&
            !superseded.has(pairingId) &&
            tutorStatus === "ACTIVE" &&
            (tutorUser === null ||
              (tutorUser.role !== "VIEWER" &&
                !tutorUser.tutorAccessRevoked &&
                tutorUser.suspendedAt === null &&
                tutorUser.mergedIntoId === null &&
                tutorUser.recoveryVoidedAt === null &&
                tutorUser.schoolDepartureReason === null));
          expect(result).toBe(expected);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("excludes all INACTIVE archive rows and stale unpaired prior-term rows from current active tutees", () => {
    const termIdArb = fc.constantFrom(
      "term-active",
      "term-active-other",
      "term-past-1",
      "term-past-2",
    );
    const pairingArb = fc.record({
      pairingId: fc.constantFrom("p1", "p2", "p3", "p4"),
      termId: termIdArb,
      termActive: fc.boolean(),
      tutorStatus: fc.constantFrom("ACTIVE", "INACTIVE", "GRADUATED", "PENDING"),
      tutorUser: fc.option(
        fc.record({
          role: fc.constantFrom("TUTOR", "ADMIN", "VIEWER"),
          tutorAccessRevoked: fc.boolean(),
          suspendedAt: fc.option(fc.constant(new Date("2026-01-01T00:00:00Z")), {
            nil: null,
          }),
          mergedIntoId: fc.option(fc.constant("user-survivor"), { nil: null }),
          recoveryVoidedAt: fc.option(
            fc.constant(new Date("2026-01-02T00:00:00Z")),
            { nil: null },
          ),
          schoolDepartureReason: fc.option(
            fc.constantFrom("GRADUATED", "TRANSFERRED"),
            { nil: null },
          ),
        }),
        { nil: null },
      ),
    });

    type CandidateRow = {
      status: string;
      intakeTermId: string | null;
      pairings: readonly {
        pairingId: string;
        termId: string;
        termActive: boolean;
        tutorStatus: string;
        tutorUser: {
          role: string;
          tutorAccessRevoked: boolean;
          suspendedAt: Date | null;
          mergedIntoId: string | null;
          recoveryVoidedAt: Date | null;
          schoolDepartureReason: string | null;
        } | null;
      }[];
    };

    // Evaluate the actual production Prisma `where` object produced by
    // `currentActiveTuteeWhere` against a synthetic row so any drift between
    // the Prisma query and `isCurrentActiveTutee` fails immediately.
    const matchesProductionWhere = (
      where: ReturnType<typeof currentActiveTuteeWhere>,
      row: CandidateRow,
    ): boolean => {
      if (where.status && row.status !== where.status) return false;
      if ("intakeTermId" in where && row.intakeTermId !== where.intakeTermId) {
        return false;
      }
      const branches = Array.isArray(where.OR) ? where.OR : null;
      if (!branches) return true;
      return branches.some((branch) => {
        if ("intakeTermId" in branch) {
          return row.intakeTermId === branch.intakeTermId;
        }
        const pairingFilter = branch.pairings?.some?.pairing as
          | {
              id?: { notIn?: string[] };
              termId?: string;
              term?: { active?: boolean };
              tutor?: {
                status?: string;
                OR?: {
                  user?:
                    | null
                    | {
                        role?: { not?: string };
                        tutorAccessRevoked?: boolean;
                        suspendedAt?: null;
                        mergedIntoId?: null;
                        recoveryVoidedAt?: null;
                        OR?: {
                          schoolDeparture?: { is: null | { reason: null } };
                        }[];
                      };
                }[];
              };
            }
          | undefined;
        if (!pairingFilter) return false;
        const excluded = new Set(pairingFilter.id?.notIn ?? []);
        return row.pairings.some((p) => {
          if (excluded.has(p.pairingId)) return false;
          if (pairingFilter.termId && p.termId !== pairingFilter.termId) {
            return false;
          }
          if (
            pairingFilter.term?.active !== undefined &&
            p.termActive !== pairingFilter.term.active
          ) {
            return false;
          }
          if (
            pairingFilter.tutor?.status &&
            p.tutorStatus !== pairingFilter.tutor.status
          ) {
            return false;
          }
          const userBranches = pairingFilter.tutor?.OR ?? [];
          return userBranches.some((uBranch) => {
            if (uBranch.user === null) return p.tutorUser === null;
            if (!uBranch.user || !p.tutorUser) return false;
            const u = p.tutorUser;
            if (
              uBranch.user.role?.not &&
              u.role === uBranch.user.role.not
            ) {
              return false;
            }
            if (
              uBranch.user.tutorAccessRevoked !== undefined &&
              u.tutorAccessRevoked !== uBranch.user.tutorAccessRevoked
            ) {
              return false;
            }
            if (uBranch.user.suspendedAt === null && u.suspendedAt !== null) {
              return false;
            }
            if (uBranch.user.mergedIntoId === null && u.mergedIntoId !== null) {
              return false;
            }
            if (
              uBranch.user.recoveryVoidedAt === null &&
              u.recoveryVoidedAt !== null
            ) {
              return false;
            }
            const departureBranches = uBranch.user.OR;
            if (departureBranches) {
              return departureBranches.some((dBranch) => {
                const isCond = dBranch.schoolDeparture?.is;
                if (isCond === null) return u.schoolDepartureReason === null;
                if (isCond && "reason" in isCond && isCond.reason === null) {
                  return u.schoolDepartureReason === null;
                }
                return false;
              });
            }
            return true;
          });
        });
      });
    };

    // Deterministic term-pinning regression: a prior-term ACTIVE tutee whose
    // only eligible pairing belongs to a *different* active term must not be
    // counted for the selected `term-active`.
    const crossActiveTermRow: CandidateRow = {
      status: "ACTIVE",
      intakeTermId: "term-past-1",
      pairings: [
        {
          pairingId: "p1",
          termId: "term-active-other",
          termActive: true,
          tutorStatus: "ACTIVE",
          tutorUser: null,
        },
      ],
    };
    const pinnedWhere = currentActiveTuteeWhere("term-active", []);
    expect(isCurrentActiveTutee(crossActiveTermRow, "term-active", new Set())).toBe(
      false,
    );
    expect(matchesProductionWhere(pinnedWhere, crossActiveTermRow)).toBe(false);

    // Deterministic school-departure regression: an ACTIVE tutor whose linked
    // account has a recorded SchoolDeparture is not a surviving active pairing.
    const departedTutorRow: CandidateRow = {
      status: "ACTIVE",
      intakeTermId: "term-past-1",
      pairings: [
        {
          pairingId: "p2",
          termId: "term-active",
          termActive: true,
          tutorStatus: "ACTIVE",
          tutorUser: {
            role: "TUTOR",
            tutorAccessRevoked: false,
            suspendedAt: null,
            mergedIntoId: null,
            recoveryVoidedAt: null,
            schoolDepartureReason: "GRADUATED",
          },
        },
      ],
    };
    expect(isCurrentActiveTutee(departedTutorRow, "term-active", new Set())).toBe(
      false,
    );
    expect(matchesProductionWhere(pinnedWhere, departedTutorRow)).toBe(false);

    fc.assert(
      fc.property(
        fc.constantFrom("ACTIVE", "PENDING", "INACTIVE"),
        fc.option(termIdArb, { nil: null }),
        fc.option(fc.constant("term-active"), { nil: null }),
        fc.array(pairingArb, { maxLength: 5 }),
        fc.array(fc.constantFrom("p1", "p2", "p3", "p4"), { maxLength: 3 }),
        fc.integer({ min: 0, max: 300 }),
        (
          status,
          intakeTermId,
          activeTermId,
          pairings,
          supersededList,
          historicalInactiveCount,
        ) => {
          const superseded = new Set(supersededList);
          const row: CandidateRow = { status, intakeTermId, pairings };
          const productionWhere = currentActiveTuteeWhere(
            activeTermId,
            supersededList,
          );
          const counted = isCurrentActiveTutee(row, activeTermId, superseded);
          const matchedByPrisma = matchesProductionWhere(productionWhere, row);

          const hasSurvivingPairing = pairings.some(
            (p) =>
              p.termId === activeTermId &&
              isSurvivingActiveTermPairing(p, superseded),
          );
          const expected =
            status === "ACTIVE" &&
            (intakeTermId === null ||
              (activeTermId !== null &&
                (intakeTermId === activeTermId || hasSurvivingPairing)));
          expect(counted).toBe(expected);
          expect(matchedByPrisma).toBe(expected);

          // Adding arbitrary numbers of historical INACTIVE rows must never change
          // the count of current active tutees.
          const historicalInactive = Array.from(
            { length: historicalInactiveCount },
            (_, idx) => ({
              status: "INACTIVE",
              intakeTermId: idx % 2 === 0 ? "term-past-1" : activeTermId,
              pairings,
            }),
          );
          expect(
            historicalInactive.filter(
              (r) =>
                isCurrentActiveTutee(r, activeTermId, superseded) ||
                matchesProductionWhere(productionWhere, r),
            ),
          ).toHaveLength(0);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("refuses email-matched tutor claims on any foreign link, retained owner, foreign/quarantined history, or active consolidation (#1067)", () => {
    const userIdArb = lowerSlugArb(1, 8);
    fc.assert(
      fc.property(
        userIdArb,
        fc.option(userIdArb, { nil: null }),
        fc.option(userIdArb, { nil: null }),
        fc.option(
          fc.record({ readerUserId: fc.option(userIdArb, { nil: null }) }),
          { nil: null },
        ),
        fc.boolean(),
        (userId, linkedUserId, retainedOwnerUserId, historyOwnership, activeConsolidation) => {
          const blocker = tutorEmailClaimBlocker(userId, {
            linkedUserId,
            retainedOwnerUserId,
            historyOwnership,
            activeConsolidation,
          });
          const foreignLink = linkedUserId !== null && linkedUserId !== userId;
          const foreignRetained =
            retainedOwnerUserId !== null && retainedOwnerUserId !== userId;
          const foreignOrQuarantinedHistory =
            historyOwnership !== null && historyOwnership.readerUserId !== userId;
          const shouldBlock =
            foreignLink ||
            foreignRetained ||
            foreignOrQuarantinedHistory ||
            activeConsolidation;

          expect(blocker !== null).toBe(shouldBlock);
          if (foreignLink) expect(blocker).toBe("LINKED_TO_OTHER_USER");
          else if (foreignRetained) expect(blocker).toBe("RETAINED_BY_OTHER_USER");
          else if (foreignOrQuarantinedHistory)
            expect(blocker).toBe("HISTORY_OWNED_BY_OTHER_USER");
          else if (activeConsolidation)
            expect(blocker).toBe("ACTIVE_CONSOLIDATION_SOURCE");
          else expect(blocker).toBeNull();
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("emailMatchedTutorBlockReason enforces ownership, quarantine, consolidation, and source-restriction invariants (#1109)", () => {
    const userIdArb = fc.constantFrom("u1", "u2", "u3");
    const blockerArb = fc.record({
      userId: userIdArb,
      reason: fc.constantFrom(
        "MISSING_SOURCE" as const,
        "SUSPENDED" as const,
        "VOIDED" as const,
        "SCHOOL_DEPARTURE" as const,
      ),
    });
    fc.assert(
      fc.property(
        fc.option(userIdArb, { nil: null }),
        fc.option(userIdArb, { nil: null }),
        fc.option(userIdArb, { nil: null }),
        fc.option(
          fc.record({
            readerUserId: fc.option(userIdArb, { nil: null }),
            quarantineUserIds: fc.array(userIdArb, { maxLength: 3 }),
          }),
          { nil: null },
        ),
        fc.boolean(),
        fc.array(blockerArb, { maxLength: 4 }),
        fc.option(userIdArb, { nil: null }),
        (
          targetUserId,
          linkedUserId,
          retainedOwnerUserId,
          ownership,
          consolidationActive,
          restrictionBlockers,
          allowVoidedUserId,
        ) => {
          const reason = emailMatchedTutorBlockReason({
            targetUserId,
            linkedUserId,
            retainedOwnerUserId,
            ownership,
            consolidationActive,
            restrictionBlockers,
            allowVoidedUserId,
          });
          const hasEffectiveBlocker = restrictionBlockers.some(
            (b) =>
              !(
                allowVoidedUserId &&
                b.userId === allowVoidedUserId &&
                b.reason === "VOIDED"
              ),
          );
          const shouldAllow =
            (!linkedUserId || linkedUserId === targetUserId) &&
            (!retainedOwnerUserId || retainedOwnerUserId === targetUserId) &&
            (!ownership ||
              (targetUserId !== null &&
                !ownership.quarantineUserIds.includes(targetUserId) &&
                ownership.readerUserId === targetUserId)) &&
            !consolidationActive &&
            !hasEffectiveBlocker;
          expect(reason === null).toBe(shouldAllow);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("hashesEqual returns exact string equality across arbitrary lengths without throwing (#1136)", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 128 }), fc.string({ maxLength: 128 }), (a, b) => {
        expect(hashesEqual(a, a)).toBe(true);
        expect(hashesEqual(a, b)).toBe(a === b);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });
  it("create-admin bootstrap role resolution rejects retired/voided/suspended targets and only skips HEAD when a live HEAD exists (#1075)", () => {
    const existingArb: fc.Arbitrary<ExistingBootstrapUser | null> = fc.option(
      fc.record({
        role: fc.constantFrom(
          "HEAD",
          "ADMIN",
          "COORDINATOR",
          "TUTOR",
          "CREW",
          "STUDENT",
          "VIEWER",
        ),
        mergedIntoId: fc.option(safeIdArb(2, 10), { nil: null }),
        recoveryVoidedAt: fc.option(
          fc.constant(new Date("2026-01-01T00:00:00Z")),
          { nil: null },
        ),
        suspendedAt: fc.option(
          fc.constant(new Date("2026-02-01T00:00:00Z")),
          { nil: null },
        ),
      }),
      { nil: null },
    );

    expect(LIVE_HEAD_WHERE).toEqual({
      role: "HEAD",
      mergedIntoId: null,
      recoveryVoidedAt: null,
    });

    fc.assert(
      fc.property(
        existingArb,
        fc.integer({ min: 0, max: 5 }),
        (existing, liveHeadCount) => {
          const unusable =
            existing !== null &&
            (existing.mergedIntoId !== null ||
              existing.recoveryVoidedAt !== null ||
              existing.suspendedAt !== null);
          if (unusable) {
            expect(() =>
              resolveBootstrapAdminRole(existing, liveHeadCount),
            ).toThrow();
            return;
          }
          const role = resolveBootstrapAdminRole(existing, liveHeadCount);
          const expected =
            existing?.role === "HEAD" || liveHeadCount === 0 ? "HEAD" : "ADMIN";
          expect(role).toBe(expected);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("backfill-school-departures keyset pagination visits every eligible live row exactly once under mid-run mutations (#1151)", async () => {
    const rowArb = fc.record({
      id: safeIdArb(2, 12),
      studentId: fc.option(safeIdArb(2, 8), { nil: null }),
      suspendedAt: fc.option(fc.constant(new Date("2026-01-01T00:00:00Z")), {
        nil: null,
      }),
      mergedIntoId: fc.option(safeIdArb(2, 8), { nil: null }),
      recoveryVoidedAt: fc.option(
        fc.constant(new Date("2026-02-01T00:00:00Z")),
        { nil: null },
      ),
      tutorAccessRevoked: fc.boolean(),
      role: fc.constantFrom("TUTOR", "COORDINATOR", "ADMIN", "VIEWER"),
      activeStudents: fc.integer({ min: 0, max: 2 }),
    });

    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(rowArb, {
          minLength: 0,
          maxLength: 35,
          selector: (r) => r.id,
        }),
        fc.integer({ min: 1, max: 7 }),
        async (rawRows, pageSize) => {
          type StatefulRow = BackfillAccount & {
            activeStudents: number;
            hasDeparture: boolean;
          };
          const rows: StatefulRow[] = rawRows.map((r) => ({
            ...r,
            hasDeparture: false,
          }));
          const activeById = new Map(rows.map((r) => [r.id, r.activeStudents]));
          const exactEligible = rows
            .filter(
              (r) =>
                r.mergedIntoId === null &&
                r.recoveryVoidedAt === null &&
                !shouldSkipBackfillAccount(r, activeById.get(r.id) ?? 0),
            )
            .map((r) => r.id)
            .sort();

          const applied: string[] = [];
          const summary = await runBackfillSchoolDepartures(
            {
              findGraduatedWithoutDeparture: async (cursor) => {
                const query = buildGraduatedWithoutDepartureQuery(cursor);
                expect("cursor" in query).toBe(false);
                expect("skip" in query).toBe(false);
                const gt =
                  "id" in query.where &&
                  query.where.id &&
                  "gt" in query.where.id
                    ? query.where.id.gt
                    : undefined;
                return rows
                  .filter(
                    (r) =>
                      !r.hasDeparture &&
                      r.mergedIntoId === null &&
                      r.recoveryVoidedAt === null &&
                      (gt === undefined || r.id > gt),
                  )
                  .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
                  .slice(0, pageSize);
              },
              findOwnedStudentIds: async (userId) => [userId],
              countActiveStudents: async ({ ownedIds }) =>
                activeById.get(ownedIds[0] ?? "") ?? 0,
              applyDeparture: async (input) => {
                const target = rows.find((r) => r.id === input.userId)!;
                expect(target.mergedIntoId).toBeNull();
                expect(target.recoveryVoidedAt).toBeNull();
                expect(target.hasDeparture).toBe(false);
                target.hasDeparture = true;
                applied.push(input.userId);
              },
              log: () => undefined,
            },
            { apply: true },
          );

          expect([...applied].sort()).toEqual(exactEligible);
          expect(summary.confirmed).toBe(exactEligible.length);
          expect(summary.eligible).toBe(exactEligible.length);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

describe("Cluster 11: Historical academic snapshot ownershipConflict & fingerprint sensitivity to recoveryVoidedAt (#1174)", () => {
  type SyntheticOwner = {
    id: string;
    name: string | null;
    profileVersion: number;
    academicProfile: null;
    mergedIntoId: string | null;
    recoveryVoidedAt: Date | null;
  };

  function makeMockSnapshotDb(params: {
    participantId: string;
    kind: "TUTEE" | "TUTOR";
    directOwnerId: string | null;
    retainedOwnerId: string | null;
    owners: SyntheticOwner[];
    schoolYear: string | null;
  }): DomainDb {
    const participant =
      params.kind === "TUTEE"
        ? {
            id: params.participantId,
            englishName: "Synthetic Tutee",
            status: "INACTIVE",
            intakeTermId: params.schoolYear ? "term-1" : null,
            gradeLevel: "G10",
            academicallyGraduated: false,
            user: params.directOwnerId ? { id: params.directOwnerId } : null,
          }
        : {
            id: params.participantId,
            englishName: "Synthetic Tutor",
            status: "GRADUATED",
            gradeLevel: 12,
            academicallyGraduated: true,
            gradeSchoolYear: params.schoolYear,
            gradeConfirmedAt: null,
            user: params.directOwnerId ? { id: params.directOwnerId } : null,
          };
    const retained = params.retainedOwnerId
      ? {
          ...(params.kind === "TUTEE"
            ? { tuteeId: params.participantId }
            : { tutorId: params.participantId }),
          userId: params.retainedOwnerId,
        }
      : null;
    const term = params.schoolYear
      ? { id: "term-1", schoolYear: params.schoolYear }
      : null;

    return {
      historicalAcademicRecord: {
        findUnique: async () => null,
        findMany: async () => [],
      },
      tutee: {
        findUnique: async () => (params.kind === "TUTEE" ? participant : null),
        findMany: async () => (params.kind === "TUTEE" ? [participant] : []),
      },
      tutor: {
        findUnique: async () => (params.kind === "TUTOR" ? participant : null),
        findMany: async () => (params.kind === "TUTOR" ? [participant] : []),
      },
      studentProfileOwnership: {
        findUnique: async () => (params.kind === "TUTEE" ? retained : null),
        findMany: async () =>
          params.kind === "TUTEE" && retained ? [retained] : [],
      },
      tutorProfileOwnership: {
        findUnique: async () => (params.kind === "TUTOR" ? retained : null),
        findMany: async () =>
          params.kind === "TUTOR" && retained ? [retained] : [],
      },
      term: {
        findUnique: async () => term,
        findMany: async () => (term ? [term] : []),
      },
      user: {
        findMany: async ({
          where,
          select,
        }: {
          where: { id: { in: string[] } };
          select?: Record<string, boolean>;
        }) =>
          params.owners
            .filter((owner) => where.id.in.includes(owner.id))
            .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
            .map((owner) =>
              select
                ? Object.fromEntries(
                    Object.entries(owner).filter(
                      ([key]) => select[key] === true,
                    ),
                  )
                : { ...owner },
            ),
      },
    } as unknown as DomainDb;
  }

  it("matches single and batch snapshots, sets ownershipConflict iff multi-owner/merged/recovery-voided, and changes fingerprint on recoveryVoidedAt transitions", async () => {
    const ownerStateArb = fc.record({
      mergedIntoId: fc.option(safeIdArb(4, 12), { nil: null }),
      recoveryVoidedAt: fc.option(boundedDateArb, { nil: null }),
    });

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("TUTEE" as const, "TUTOR" as const),
        safeIdArb(4, 14),
        fc.uniqueArray(safeIdArb(4, 12), { minLength: 2, maxLength: 2 }),
        fc.constantFrom(
          "none" as const,
          "direct-only" as const,
          "retained-only" as const,
          "same-owner" as const,
          "split-owners" as const,
        ),
        ownerStateArb,
        ownerStateArb,
        fc.option(schoolYearArb, { nil: null }),
        boundedDateArb,
        boundedDateArb,
        async (
          kind,
          participantId,
          [ownerA, ownerB],
          linkMode,
          stateA,
          stateB,
          schoolYear,
          voidDate1,
          voidDate2,
        ) => {
          const directOwnerId =
            linkMode === "direct-only" ||
            linkMode === "same-owner" ||
            linkMode === "split-owners"
              ? ownerA!
              : null;
          const retainedOwnerId =
            linkMode === "retained-only" || linkMode === "same-owner"
              ? ownerA!
              : linkMode === "split-owners"
                ? ownerB!
                : null;
          const activeOwnerIds = [
            ...new Set(
              [directOwnerId, retainedOwnerId].filter((id): id is string => !!id),
            ),
          ];
          const owners: SyntheticOwner[] = [
            {
              id: ownerA!,
              name: "Owner A",
              profileVersion: 1,
              academicProfile: null,
              mergedIntoId: stateA.mergedIntoId,
              recoveryVoidedAt: stateA.recoveryVoidedAt,
            },
            {
              id: ownerB!,
              name: "Owner B",
              profileVersion: 1,
              academicProfile: null,
              mergedIntoId: stateB.mergedIntoId,
              recoveryVoidedAt: stateB.recoveryVoidedAt,
            },
          ];
          const recordId = `legacy-${kind.toLowerCase()}:${participantId}`;
          const db = makeMockSnapshotDb({
            participantId,
            kind,
            directOwnerId,
            retainedOwnerId,
            owners,
            schoolYear,
          });

          const single = await historicalAcademicSnapshot(db, recordId);
          const batch = (
            await historicalAcademicSnapshotsBatch(db, [recordId])
          ).get(recordId)!;

          expect(batch.fingerprint).toBe(single.fingerprint);
          expect(batch.ownershipConflict).toBe(single.ownershipConflict);

          const activeOwners = owners.filter((o) =>
            activeOwnerIds.includes(o.id),
          );
          const expectedConflict =
            activeOwnerIds.length > 1 ||
            activeOwners.some(
              (owner) => !!owner.mergedIntoId || !!owner.recoveryVoidedAt,
            );
          expect(single.ownershipConflict).toBe(expectedConflict);

          // Whenever at least one owner is linked, toggling recoveryVoidedAt from
          // null -> Date (or between distinct timestamps) must strictly invalidate
          // the snapshot fingerprint in both single and batch implementations.
          if (activeOwnerIds.length > 0) {
            const targetId = activeOwnerIds[0]!;
            const baselineOwners = owners.map((o) =>
              o.id === targetId ? { ...o, recoveryVoidedAt: null } : o,
            );
            const voidedOwners1 = owners.map((o) =>
              o.id === targetId ? { ...o, recoveryVoidedAt: voidDate1 } : o,
            );
            const baseDb = makeMockSnapshotDb({
              participantId,
              kind,
              directOwnerId,
              retainedOwnerId,
              owners: baselineOwners,
              schoolYear,
            });
            const voidedDb1 = makeMockSnapshotDb({
              participantId,
              kind,
              directOwnerId,
              retainedOwnerId,
              owners: voidedOwners1,
              schoolYear,
            });

            const baseSingle = await historicalAcademicSnapshot(
              baseDb,
              recordId,
            );
            const voidedSingle1 = await historicalAcademicSnapshot(
              voidedDb1,
              recordId,
            );
            const voidedBatch1 = (
              await historicalAcademicSnapshotsBatch(voidedDb1, [recordId])
            ).get(recordId)!;

            expect(voidedSingle1.ownershipConflict).toBe(true);
            expect(voidedBatch1.ownershipConflict).toBe(true);
            expect(voidedSingle1.fingerprint).not.toBe(baseSingle.fingerprint);
            expect(voidedBatch1.fingerprint).toBe(voidedSingle1.fingerprint);

            if (voidDate1.toISOString() !== voidDate2.toISOString()) {
              const voidedOwners2 = owners.map((o) =>
                o.id === targetId ? { ...o, recoveryVoidedAt: voidDate2 } : o,
              );
              const voidedDb2 = makeMockSnapshotDb({
                participantId,
                kind,
                directOwnerId,
                retainedOwnerId,
                owners: voidedOwners2,
                schoolYear,
              });
              const voidedSingle2 = await historicalAcademicSnapshot(
                voidedDb2,
                recordId,
              );
              expect(voidedSingle2.fingerprint).not.toBe(
                voidedSingle1.fingerprint,
              );
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

describe("Cluster 8: RetiredHistoryOwnership reader invalidation (#1076)", () => {
  it("always includes every changed old/new non-null reader, stays sorted/unique/permutation-invariant, and is empty when unchanged", () => {
    const readerArb = fc.option(safeIdArb(2, 10), { nil: null });
    const sourceArb = fc.record({
      id: safeIdArb(2, 10),
      readerUserId: readerArb,
      storedReaderUserId: fc.option(readerArb, { nil: undefined }),
    });
    fc.assert(
      fc.property(
        fc.uniqueArray(sourceArb, {
          minLength: 0,
          maxLength: 8,
          selector: (s) => s.id,
        }),
        readerArb,
        fc.array(fc.integer(), { minLength: 8, maxLength: 8 }),
        (sources, nextReader, permKeys) => {
          const result = collectRetiredOwnershipChangedReaders(
            sources,
            nextReader,
          );
          // Sorted & unique
          expect(result).toEqual([...new Set(result)].sort());
          // Permutation-invariant
          const permuted = permuteWithKeys(
            sources,
            permKeys.slice(0, sources.length),
          );
          expect(
            collectRetiredOwnershipChangedReaders(permuted, nextReader),
          ).toEqual(result);

          const expected = new Set<string>();
          for (const source of sources) {
            const prevEff = source.readerUserId ?? null;
            const prevStored =
              source.storedReaderUserId !== undefined
                ? (source.storedReaderUserId ?? null)
                : prevEff;
            if (prevEff !== nextReader) {
              if (prevEff) expected.add(prevEff);
              if (nextReader) expected.add(nextReader);
            }
            if (prevStored !== nextReader) {
              if (prevStored) expected.add(prevStored);
              if (nextReader) expected.add(nextReader);
            }
          }
          expect(result).toEqual([...expected].sort());

          // Unchanged mapping always yields empty array
          const unchangedSources = sources.map((s) => ({
            id: s.id,
            readerUserId: nextReader,
            storedReaderUserId: nextReader,
          }));
          expect(
            collectRetiredOwnershipChangedReaders(unchangedSources, nextReader),
          ).toEqual([]);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

describe("Cluster 11: Recovery lock order, post-commit deferral & missing receipts (#1093, #1094, #1125, #1141)", () => {
  it("lockCheckpointActorAndProfiles enforces two-phase sorted locking with zero User FOR SHARE -> FOR UPDATE upgrade", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.option(safeIdArb(1, 16), { nil: null }),
        fc.array(safeIdArb(1, 16), { minLength: 0, maxLength: 10 }),
        async (actorId, targetOwnerIds) => {
          const ops: Array<{ kind: "advisory" | "update" | "share"; id: string }> =
            [];
          const tx = {
            $executeRaw: async (
              _strings: TemplateStringsArray,
              ...values: unknown[]
            ) => {
              ops.push({ kind: "advisory", id: String(values[0]) });
              return 0;
            },
            $queryRaw: async (
              strings: TemplateStringsArray,
              ...values: unknown[]
            ) => {
              const sql = strings.join("?");
              ops.push({
                kind: sql.includes("FOR UPDATE") ? "update" : "share",
                id: String(values[0]),
              });
              return [];
            },
          } as unknown as TransactionDb;

          await lockCheckpointActorAndProfiles(tx, actorId, targetOwnerIds);

          const expectedTargets = [...new Set(targetOwnerIds)].sort();
          const targetSet = new Set(expectedTargets);
          const expectedUsers = [
            ...new Set([
              ...(actorId ? [actorId] : []),
              ...expectedTargets,
            ]),
          ].sort();

          const advisoryOps = ops.filter((o) => o.kind === "advisory");
          const rowOps = ops.filter((o) => o.kind !== "advisory");

          // All account-profile:* advisory locks strictly precede all User row locks
          expect(ops.slice(0, advisoryOps.length)).toEqual(advisoryOps);
          expect(advisoryOps.map((o) => o.id)).toEqual(
            expectedTargets.map((id) => `account-profile:${id}`),
          );

          // User row locks are strictly sorted, deduplicated, and never upgraded
          expect(rowOps.map((o) => o.id)).toEqual(expectedUsers);
          for (const op of rowOps) {
            expect(op.kind).toBe(targetSet.has(op.id) ? "update" : "share");
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("lockAccountProfiles is permutation-invariant and always acquires namespace -> sorted advisory -> sorted FOR UPDATE", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(safeIdArb(1, 16), { minLength: 0, maxLength: 8 }),
        async (ids) => {
          const runFor = async (input: string[]) => {
            const ops: string[] = [];
            const tx = {
              $executeRaw: async (
                strings: TemplateStringsArray,
                ...values: unknown[]
              ) => {
                const sql = strings.join("?");
                const arg0 = typeof values[0] === "string" ? values[0] : "";
                if (
                  arg0.includes("username") ||
                  sql.includes("UsernameNamespaceGuard")
                ) {
                  ops.push("namespace");
                } else {
                  ops.push(`advisory:${arg0}`);
                }
                return 0;
              },
              $queryRaw: async (
                strings: TemplateStringsArray,
                ...values: unknown[]
              ) => {
                const sql = strings.join("?");
                if (sql.includes("UsernameNamespaceGuard")) {
                  ops.push("namespace");
                } else if (sql.includes('FROM "User"')) {
                  ops.push(`user:FOR_UPDATE:${String(values[0])}`);
                }
                return [];
              },
            } as unknown as TransactionDb;
            await lockAccountProfiles(tx, input);
            return ops;
          };

          const forward = await runFor(ids);
          const reversed = await runFor([...ids].reverse());
          expect(forward).toEqual(reversed);

          const sorted = [...new Set(ids)].sort();
          const firstAdvisory = forward.findIndex((o) => o.startsWith("advisory:"));
          const firstUser = forward.findIndex((o) => o.startsWith("user:FOR_UPDATE:"));
          if (sorted.length > 0) {
            expect(firstAdvisory).toBeGreaterThan(0);
            expect(firstUser).toBeGreaterThan(firstAdvisory);
            expect(
              forward.filter((o) => o.startsWith("advisory:")),
            ).toEqual(sorted.map((id) => `advisory:account-profile:${id}`));
            expect(
              forward.filter((o) => o.startsWith("user:FOR_UPDATE:")),
            ).toEqual(sorted.map((id) => `user:FOR_UPDATE:${id}`));
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("runWithAfterCommitScope executes deferred effects strictly post-commit in FIFO order and never pre-commit or on rollback", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(safeIdArb(1, 10), { minLength: 1, maxLength: 8 }),
        fc.boolean(),
        fc.boolean(),
        async (labels, shouldThrow, hasOuterScope) => {
          const ran: string[] = [];
          const fakeDb = { $transaction: async () => undefined } as unknown as DomainDb;

          const runWork = () =>
            runWithAfterCommitScope(fakeDb, async () => {
              for (const label of labels) {
                expect(
                  deferUntilCommit(async () => {
                    ran.push(label);
                  }),
                ).toBe(true);
              }
              // Never flushed pre-commit
              expect(ran).toEqual([]);
              if (shouldThrow) throw new Error("abort");
              return "ok";
            });

          if (hasOuterScope) {
            const outerQueue = {
              effects: [] as Array<() => Promise<void>>,
              committed: false,
              onFailure: async () => undefined,
            };
            if (shouldThrow) {
              await expect(
                afterCommitScope.run(outerQueue, runWork),
              ).rejects.toThrow("abort");
              expect(ran).toEqual([]);
            } else {
              await afterCommitScope.run(outerQueue, runWork);
              // Still deferred until outer scope flushes
              expect(ran).toEqual([]);
              await afterCommitScope.run(outerQueue, flushCommittedEffects);
              expect(ran).toEqual(labels);
            }
          } else if (shouldThrow) {
            await expect(runWork()).rejects.toThrow("abort");
            expect(ran).toEqual([]);
          } else {
            expect(await runWork()).toBe("ok");
            expect(ran).toEqual(labels);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("readRecoveryReceipt returns null for any unknown receipt ID without querying downstream tables", async () => {
    await fc.assert(
      fc.asyncProperty(safeIdArb(1, 64), async (receiptId) => {
        let downstreamQueries = 0;
        const db = {
          recoveryReceipt: {
            findUnique: async () => null,
          },
          recoveryCheckpoint: {
            findUnique: async () => {
              downstreamQueries++;
              return null;
            },
          },
          recoveryWorkflowDraft: {
            findMany: async () => {
              downstreamQueries++;
              return [];
            },
          },
        } as unknown as DomainDb;

        expect(await readRecoveryReceipt(db, receiptId)).toBeNull();
        expect(downstreamQueries).toBe(0);
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("keeps SessionTuteeExcuse planning recovery SQL allowlist, reference tracing, and admission unsupportedDependentTables in sync while excluding private free-text (#1447)", () => {
    const migrationSql = readFileSync(
      path.resolve(
        process.cwd(),
        "prisma/migrations/20261222020000_session_tutee_excuse_recovery/migration.sql",
      ),
      "utf8",
    );
    const planningTables = [
      "SessionPlan",
      "SessionPlanAssignment",
      "SessionPlanCohort",
      "SessionPlanParticipant",
      "SessionTuteeExcuse",
      "SessionPlanningSuggestion",
      "SessionPlanningRequest",
      "SessionPlanningOffer",
      "SessionPlanningResponse",
      "SessionPlanningReceipt",
      "SessionNotice",
      "SessionCalendarToken",
    ] as const;

    const safeRowMatch =
      /CREATE OR REPLACE FUNCTION public\.recovery_planning_safe_row[\s\S]*?WHERE key IN \(([\s\S]*?)\);/.exec(
        migrationSql,
      );
    expect(safeRowMatch).not.toBeNull();
    const safeRowKeys = new Set(
      [...safeRowMatch![1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!),
    );

    const requiredExcuseSafeKeys = [
      "id",
      "cohortId",
      "tuteeId",
      "submittedById",
      "status",
      "isLate",
      "submittedAt",
      "reviewedAt",
      "reviewedById",
      "cancelledAt",
      "adminAlertedAt",
      "version",
      "updatedAt",
    ] as const;
    const forbiddenExcusePrivateKeys = ["reason", "reviewNote"] as const;

    fc.assert(
      fc.property(
        fc.constantFrom(...planningTables),
        fc.constantFrom(...requiredExcuseSafeKeys),
        fc.constantFrom(...forbiddenExcusePrivateKeys),
        (tableName, safeKey, privateKey) => {
          expect(unsupportedDependentTables.has(tableName)).toBe(true);
          expect(migrationSql).toContain(`'${tableName}'`);
          expect(safeRowKeys.has(safeKey)).toBe(true);
          expect(safeRowKeys.has(privateKey)).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});
