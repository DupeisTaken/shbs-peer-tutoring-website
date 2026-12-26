import { randomBytes, createHmac, timingSafeEqual } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { Prisma } from "../../generated/prisma";
import { env } from "~/env";
import {
  decodeRecordCell,
  parseRecordCsv,
  recordCsv,
  TRANSFER_MAX_BYTES,
  TRANSFER_MAX_ROWS,
  type TransferFile,
} from "~/lib/record-transfer";
import { lockEntity, type TransactionDb } from "~/server/transactions";
import {
  canonicalUsername,
  lockUsernameNamespace,
} from "~/server/auth/username";
import {
  lockPatrolCreditOwner,
  reservePatrolEvidence,
} from "~/server/crew/patrol-credit";
import {
  historicalYear,
  legacyAcademicRecordId,
} from "~/lib/historical-academics";
import { historicalAcademicSnapshot } from "~/server/historical-academics";
import { legacySignupDeclineSnapshotSchema } from "~/lib/legacy-signup-decline";
import { initializePersonSource } from "~/server/person-source-initialization";
import type { PersonSource } from "~/server/person-identity";
import {
  crewStatusRequestTargetError,
  historicalAcademicRecordTargetError,
  isActiveParticipantUser,
  isCanonicalImportedUsername,
  legacySignupDeclineTargetError,
  normalizeImportedEmail,
  oldestLivePatrolBucketMs,
  recordTransferImportError,
  tutorStatusRequestTargetError,
} from "~/server/record-transfer-boundary";
import { importedRecordKey } from "~/server/imported-records";
import { lockApplicationReview } from "~/server/request-review";
import { lockImportedSessionSources } from "~/server/record-transfer-session-lock";
import { publishedPolicy } from "~/server/policy-acceptance";
import { getProgramTimeZone } from "~/server/program/time-zone-reader";
import { programDateKey } from "~/lib/program-time";

// Explicit domain allowlist, in dependency order. Never expand this to every database table:
// executable approvals, account privileges, credentials and private messages are not archives.
export const RECORD_TABLES = [
  "User",
  "SubjectLevel",
  "CourseGroup",
  "Subject",
  "Term",
  "Tutor",
  "Tutee",
  "TuteeRequestInvalidity",
  "HistoricalAcademicRecord",
  "Room",
  "TimeSlot",
  "RoomAllowedSlot",
  "RoomUnavailability",
  "TutorAvailability",
  "TuteeAvailability",
  "TutorSubjectWillingness",
  "PairingGroup",
  "Pairing",
  "PairingTutee",
  "Session",
  "SessionTutee",
  "TutorMeeting",
  "MeetingAttendance",
  "ServiceHourAdjustment",
  "TutorApplication",
  "ApplicationSubjectIntent",
  "InterviewAssignment",
  "InterviewVote",
  "TutorStatusRequest",
  "TuteeRemovalRequest",
  "CrewApplication",
  "CrewStatusRequest",
  "Patrol",
  "PatrolObservation",
  "PatrolCreditWindow",
  "SessionFlag",
  "DisciplinaryCard",
  "StudentSurvey",
  "StudentSignupRevision",
  "StudentSignupAppeal",
  "StudentRequestReview",
  "StudentQuarterBlock",
  // Historical memberships restore before the exact-source terminal decision.
  "LegacySignupDecline",
  "StudentProfileOwnership",
  "PolicyAcceptance",
  "StudentFeedback",
  "StudentAppeal",
  "TutorQualification",
  "QualificationGrant",
  "AcademicProfile",
  "AcademicConfirmation",
  "SchoolCalendarDay",
  "Announcement",
  "AnnouncementAck",
] as const;
type Table = (typeof RECORD_TABLES)[number];
type Column = {
  table: Table;
  name: string;
  type: string;
  nullable: boolean;
  defaulted: boolean;
  primary: boolean;
  enumValues: string[] | null;
};
type Row = Record<string, unknown>;
export type TransferSummary = {
  table: string;
  created: number;
  skipped: number;
}[];
const identifier = (name: string) =>
  Prisma.raw('"' + name.replaceAll('"', '""') + '"');
function fail(message: string): never {
  throw new TRPCError({ code: "BAD_REQUEST", message });
}

/** Schema metadata comes from the deployed DB, so nullability, enums and primary keys match
 * migrations. Only allowlisted tables and validated columns ever enter SQL identifiers. */
async function catalogue(tx: TransactionDb) {
  const columns = await tx.$queryRaw<Column[]>(Prisma.sql`
    SELECT c.relname AS "table", a.attname AS name, t.typname AS type,
      NOT a.attnotnull AS nullable, a.atthasdef AS defaulted,
      EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid=c.oid AND i.indisprimary AND a.attnum=ANY(i.indkey)) AS "primary",
      (SELECT array_agg(e.enumlabel::text ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid=t.oid) AS "enumValues"
    FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
      JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_type t ON t.oid=a.atttypid
    WHERE n.nspname='public' AND c.relname IN (${Prisma.join(RECORD_TABLES)})
      AND a.attnum>0 AND NOT a.attisdropped ORDER BY c.relname,a.attnum`);
  return new Map(
    RECORD_TABLES.map((table) => [
      table,
      columns.filter(
        (c) =>
          c.table === table &&
          // Canonical identity is reviewed operational state, never archive data.
          // Imported sources receive identity metadata inside this transaction.
          c.name !== "personId" &&
          c.name !== "historyIdentityRevision" &&
          // Actual-opening and refresh provenance is operational evidence, never CSV input.
          !(
            table === "Term" &&
            [
              "signupOpeningStateSince",
              "signupFirstOpenedAt",
              "continuationSourceTermId",
              "continuationQuarterTransition",
            ].includes(c.name)
          ) &&
          (table !== "User" || ["id", "email", "name"].includes(c.name)) &&
          // Dated-plan identity/consent is operational state, not historical archive data.
          // Imported attendance retains actual evidence without claiming a live cohort.
          !(table === "Session" && c.name === "planningCohortId") &&
          // Dated-plan self-excuses are operational state, not historical archive data.
          // Imported disciplinary cards retain their evidence without claiming a live excuse.
          !(table === "DisciplinaryCard" && c.name === "excuseId") &&
          !(table === "StudentSurvey" && c.name === "tokenHash") &&
          // Retry keys are operational capabilities, not archival answer/consent evidence.
          // The database gives imported revisions a fresh key without changing their evidence.
          !(table === "StudentSignupRevision" && c.name === "clientKey") &&
          !(
            table === "LegacySignupDecline" &&
            ["clientKey", "inputHash"].includes(c.name)
          ) &&
          !(
            table === "StudentSignupAppeal" &&
            ["clientKey", "decisionKey", "decisionHash"].includes(c.name)
          ),
      ),
    ]),
  );
}

function parseValue(cell: string, column: Column): unknown {
  const value = decodeRecordCell(cell);
  if (value === null) {
    if (!column.nullable) fail(`${column.name} cannot be null.`);
    return null;
  }
  if (column.enumValues) {
    if (!column.enumValues.includes(value))
      fail(`${column.name}: choose ${column.enumValues.join(", ")}.`);
    return value;
  }
  if (column.type === "bool") {
    if (!["true", "false"].includes(value))
      fail(`${column.name}: use true or false.`);
    return value === "true";
  }
  if (["int4", "float8"].includes(column.type)) {
    const n = Number(value);
    if (
      !value.trim() ||
      !Number.isFinite(n) ||
      (column.type === "int4" &&
        (!Number.isInteger(n) || n < -2147483648 || n > 2147483647))
    )
      fail(`${column.name}: invalid number.`);
    return n;
  }
  if (column.type === "timestamp" || column.type === "timestamptz") {
    if (
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(
        value,
      ) ||
      !Number.isFinite(Date.parse(value))
    )
      fail(`${column.name}: use an ISO timestamp with Z or an offset.`);
    const datePart = value.slice(0, 10);
    if (
      new Date(`${datePart}T00:00:00Z`).toISOString().slice(0, 10) !== datePart
    )
      fail(`${column.name}: invalid calendar date.`);
    return new Date(value).toISOString();
  }
  if (column.type === "jsonb" || column.type === "_text") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      fail(`${column.name}: invalid JSON.`);
    }
    if (
      column.type === "_text" &&
      (!Array.isArray(parsed) || !parsed.every((v) => typeof v === "string"))
    )
      fail(`${column.name}: use a JSON array of strings.`);
    return parsed;
  }
  if (column.primary && !value.trim())
    fail(`${column.name}: an ID is required.`);
  return value;
}

export async function exportRecords(tx: TransactionDb, templates = false) {
  const schema = await catalogue(tx);
  const files: TransferFile[] = [];
  let total = 0,
    bytes = 0;
  for (const table of RECORD_TABLES) {
    const columns = schema.get(table)!;
    const names = columns.map((c) => c.name);
    // JSONB provides consistent ISO timestamp/list representations independent of pg parsers.
    const result = templates
      ? []
      : await tx.$queryRaw<{ row: Row }[]>(Prisma.sql`
      SELECT to_jsonb(records) AS row FROM (SELECT ${Prisma.join(columns.map((c) => (c.type === "jsonb" ? Prisma.sql`${identifier(c.name)}::text AS ${identifier(c.name)}` : identifier(c.name))))}
      FROM ${identifier(table)} ORDER BY ${Prisma.join(columns.filter((c) => c.primary).map((c) => identifier(c.name)))}
      LIMIT ${TRANSFER_MAX_ROWS - total + 1}) records`);
    total += result.length;
    if (total > TRANSFER_MAX_ROWS)
      fail(
        "Export exceeds 5,000 records. Ask an operator for a database backup.",
      );
    // PostgreSQL timestamp-without-zone JSON lacks Z; the project's DB stores UTC.
    for (const { row } of result)
      for (const c of columns) {
        const value = row[c.name];
        if (c.type === "timestamp" && typeof value === "string")
          row[c.name] = new Date(value + "Z").toISOString();
      }
    const text = recordCsv(
      names,
      result.map((r) => r.row),
    );
    bytes += Buffer.byteLength(text);
    if (bytes > TRANSFER_MAX_BYTES)
      fail("Export exceeds 5 MiB. Ask an operator for a database backup.");
    files.push({ name: `${table}.csv`, text });
  }
  return { files, total };
}

const RECORD_TABLE_SET = new Set<string>(RECORD_TABLES);

/** Every table in RECORD_TABLES whose rows reference a User ID (via FK, scalar ownership,
 * or patrol credit ledger) that may acquire User row locks or account-profile:* locks during
 * insertion, identity initialization, or patrol evidence reservation. */
const USER_REFERENCE_COLUMNS: Partial<Record<Table, readonly string[]>> = {
  User: ["id"],
  CrewStatusRequest: ["userId"],
  Patrol: ["crewUserId"],
  PatrolCreditWindow: ["crewUserId"],
  DisciplinaryCard: ["reviewedById"],
  StudentProfileOwnership: ["userId"],
  PolicyAcceptance: ["userId"],
  AcademicProfile: ["userId"],
  AcademicConfirmation: ["userId", "actorId"],
  Announcement: ["createdById"],
  AnnouncementAck: ["userId"],
  StudentQuarterBlock: ["userId"],
};

const EMAIL_NORMALIZED_TABLES = new Set<Table>([
  "Tutor",
  "Tutee",
  "TutorApplication",
  "CrewApplication",
  "StudentSurvey",
  "StudentQuarterBlock",
]);

/** Collect all User IDs referenced or initialized by an archive batch (plus optional actor),
 * expand through retirement chains and history readers, and acquire canonical two-phase locks:
 * sorted `account-profile:*` advisory locks -> `lockPatrolCreditOwner` verification -> sorted
 * `User FOR UPDATE` row locks. Caller MUST already hold `program:period` and
 * `identity:username-namespace`, and MUST call this BEFORE `program-record-transfer` and
 * before any domain locks. Malformed CSV rows are tolerated here so authorization checks and
 * exact per-row diagnostics run in their normal order. */
export async function lockRecordTransferUserProfiles(
  tx: TransactionDb,
  files: TransferFile[],
  actorId?: string,
): Promise<void> {
  const userIds = new Set<string>();
  const patrolAuthorIds = new Set<string>();
  const referencedPatrolIds = new Set<string>();
  const tutorIds = new Set<string>();
  const tuteeIds = new Set<string>();
  if (actorId) userIds.add(actorId);

  for (const file of files) {
    if (!file.name.endsWith(".csv")) continue;
    const rawTable = file.name.slice(0, -4);
    if (!RECORD_TABLE_SET.has(rawTable)) continue;
    const table = rawTable as Table;
    let parsed: string[][];
    try {
      parsed = parseRecordCsv(file.text);
    } catch {
      continue;
    }
    const [header, ...rows] = parsed;
    if (!header?.length || !rows.length) continue;
    const colIndex = (name: string) => header.indexOf(name);
    const readCell = (cells: string[], index: number): string | null => {
      if (index < 0 || index >= cells.length) return null;
      const decoded = decodeRecordCell(cells[index] ?? "");
      return decoded?.trim() ? decoded : null;
    };

    const userCols = (USER_REFERENCE_COLUMNS[table] ?? []).map((col) => ({
      col,
      index: colIndex(col),
    }));
    const idIdx = colIndex("id");
    const tuteeIdIdx = colIndex("tuteeId");
    const patrolIdIdx = colIndex("patrolId");

    for (const cells of rows) {
      for (const { col, index } of userCols) {
        const value = readCell(cells, index);
        if (!value) continue;
        userIds.add(value);
        if (
          (table === "Patrol" || table === "PatrolCreditWindow") &&
          col === "crewUserId"
        ) {
          patrolAuthorIds.add(value);
        }
      }
      if (table === "Tutor") {
        const id = readCell(cells, idIdx);
        if (id) tutorIds.add(id);
      } else if (table === "Tutee") {
        const id = readCell(cells, idIdx);
        if (id) tuteeIds.add(id);
      } else if (table === "StudentProfileOwnership") {
        const id = readCell(cells, tuteeIdIdx);
        if (id) tuteeIds.add(id);
      } else if (
        table === "PatrolObservation" ||
        table === "PatrolCreditWindow"
      ) {
        const id = readCell(cells, patrolIdIdx);
        if (id) referencedPatrolIds.add(id);
      }
    }
  }

  if (referencedPatrolIds.size) {
    const patrols = await tx.patrol.findMany({
      where: { id: { in: [...referencedPatrolIds] } },
      select: { crewUserId: true },
    });
    for (const patrol of patrols) {
      patrolAuthorIds.add(patrol.crewUserId);
      userIds.add(patrol.crewUserId);
    }
  }

  if (tutorIds.size || tuteeIds.size) {
    const [linkedUsers, retainedTutors, retainedStudents] = await Promise.all([
      tx.user.findMany({
        where: {
          OR: [
            ...(tutorIds.size ? [{ tutorId: { in: [...tutorIds] } }] : []),
            ...(tuteeIds.size ? [{ studentId: { in: [...tuteeIds] } }] : []),
          ],
        },
        select: { id: true },
      }),
      tutorIds.size
        ? tx.tutorProfileOwnership.findMany({
            where: { tutorId: { in: [...tutorIds] } },
            select: { userId: true },
          })
        : Promise.resolve([]),
      tuteeIds.size
        ? tx.studentProfileOwnership.findMany({
            where: { tuteeId: { in: [...tuteeIds] } },
            select: { userId: true },
          })
        : Promise.resolve([]),
    ]);
    for (const row of linkedUsers) userIds.add(row.id);
    for (const row of retainedTutors) userIds.add(row.userId);
    for (const row of retainedStudents) userIds.add(row.userId);
  }

  if (!userIds.size) return;

  // Expand through permanent credential retirement chains (needed by lockPatrolCreditOwner)
  // and assigned history readers (needed by initializePersonSource).
  const existingUsers = new Set<string>();
  const expanded = new Set<string>(userIds);
  let frontier = [...userIds];
  while (frontier.length) {
    const [users, ownerships] = await Promise.all([
      tx.user.findMany({
        where: { id: { in: frontier } },
        select: { id: true, mergedIntoId: true },
      }),
      tx.retiredHistoryOwnership.findMany({
        where: {
          sourceUserId: { in: frontier },
          state: "ASSIGNED",
          readerUserId: { not: null },
        },
        select: { readerUserId: true },
      }),
    ]);
    const next: string[] = [];
    for (const user of users) {
      existingUsers.add(user.id);
      if (user.mergedIntoId && !expanded.has(user.mergedIntoId)) {
        expanded.add(user.mergedIntoId);
        next.push(user.mergedIntoId);
      }
    }
    for (const row of ownerships) {
      if (row.readerUserId && !expanded.has(row.readerUserId)) {
        expanded.add(row.readerUserId);
        next.push(row.readerUserId);
      }
    }
    frontier = next;
  }

  const sortedUserIds = [...expanded].sort();
  for (const id of sortedUserIds) {
    await lockEntity(tx, `account-profile:${id}`);
  }
  // Verify patrol author retirement chains under the already-held account-profile:* locks
  // before acquiring User row locks or any domain fences.
  for (const authorId of [...patrolAuthorIds].sort()) {
    if (existingUsers.has(authorId)) {
      await lockPatrolCreditOwner(tx, authorId, true);
    }
  }
  for (const id of sortedUserIds) {
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${id} FOR UPDATE`;
  }
}

/** Validate and insert in one rollback-capable transaction. A preview calls the same code and
 * deliberately rolls back: DB uniqueness/FKs are checked, with no partial imports or side effects. */
export async function applyRecords(
  tx: TransactionDb,
  files: TransferFile[],
  options?: { prelockedUsers?: boolean },
) {
  if (!options?.prelockedUsers) {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await lockRecordTransferUserProfiles(tx, files);
  }
  const schema = await catalogue(tx);
  const summary: TransferSummary = [];
  let count = 0;
  const byTable = new Map<Table, { columns: Column[]; rows: string[][] }>();
  const inserted: { table: Table; row: Row; line: number }[] = [];
  const insertedPatrolIds = new Set<string>();
  const insertedSessionIds = new Set<string>();
  const identitySources = new Map<string, PersonSource>();
  for (const file of files) {
    const table = file.name.slice(0, -4) as Table;
    const columns = schema.get(table);
    if (!columns) fail(`${file.name}: unsupported record type.`);
    const [header, ...rows] = parseRecordCsv(file.text);
    if (
      !header?.length ||
      new Set(header).size !== header.length ||
      header.some((h) => !columns.some((c) => c.name === h))
    )
      fail(
        `${file.name}: unknown or duplicate columns. Download the templates for column names.`,
      );
    const required = columns.filter(
      (c) => c.primary || (!c.nullable && !c.defaulted),
    );
    if (rows.length && required.some((c) => !header.includes(c.name)))
      fail(
        `${file.name}: required columns: ${required.map((c) => c.name).join(", ")}.`,
      );
    byTable.set(table, {
      columns: header.map((h) => columns.find((c) => c.name === h)!),
      rows,
    });
    count += rows.length;
  }
  if (count > TRANSFER_MAX_ROWS)
    fail("Import at most 5,000 records at a time.");
  if (!count) fail("The selected CSV files contain no records.");
  // Share the native meeting writer's parent -> tutor fences. Provenance and
  // source insertion must be atomic against deletion and deduction rebuilding.
  const meetingIds = new Set<string>();
  const meetingTutorIds = new Set<string>();
  for (const table of [
    "TutorMeeting",
    "MeetingAttendance",
    "ServiceHourAdjustment",
  ] as const) {
    const file = byTable.get(table);
    if (!file) continue;
    const read = (cells: string[], field: string) => {
      const index = file.columns.findIndex((column) => column.name === field);
      return index < 0 ? null : decodeRecordCell(cells[index] ?? "");
    };
    for (const cells of file.rows) {
      const meetingId = read(
        cells,
        table === "TutorMeeting" ? "id" : "meetingId",
      );
      const tutorId = read(cells, "tutorId");
      if (meetingId) meetingIds.add(meetingId);
      if (tutorId) meetingTutorIds.add(tutorId);
    }
  }
  for (const id of [...meetingIds].sort())
    await lockEntity(tx, `meeting-record:${id}`);
  for (const id of [...meetingTutorIds].sort())
    await lockEntity(tx, `meeting-hours:${id}`);
  const applicationIds = new Set<string>();
  for (const table of [
    "TutorApplication",
    "ApplicationSubjectIntent",
    "InterviewAssignment",
    "InterviewVote",
  ] as const) {
    const file = byTable.get(table);
    if (!file) continue;
    const index = file.columns.findIndex(
      (column) =>
        column.name === (table === "TutorApplication" ? "id" : "applicationId"),
    );
    if (index < 0) continue;
    for (const cells of file.rows) {
      const id = decodeRecordCell(cells[index] ?? "");
      if (id) applicationIds.add(id);
    }
  }
  for (const id of [...applicationIds].sort())
    await lockApplicationReview(tx, id);
  // A reserved archive can list Tutee before Tutor, while a dual-linked account's
  // academic/name mirrors lock Tutor before Tutee, and correctAttendance /
  // operator-provenance acquire tutee:* strictly before session-flag:*. Take reserved
  // participant advisory and row locks in that shared order before session-flag locks.
  const academics = byTable.get("HistoricalAcademicRecord");
  const academicIdIndex =
    academics?.columns.findIndex((column) => column.name === "id") ?? -1;
  const participants = new Map<string, "tutor" | "tutee">();
  if (academics && academicIdIndex >= 0) {
    for (const cells of academics.rows) {
      const recordId = decodeRecordCell(cells[academicIdIndex] ?? "");
      const reserved = /^legacy-(tutor|tutee):(.+)$/.exec(recordId ?? "");
      if (reserved) {
        const kind = reserved[1] as "tutor" | "tutee";
        participants.set(`${kind}:${reserved[2]!}`, kind);
      }
    }
  }
  for (const [key, kind] of [...participants].sort(
    ([left, leftKind], [right, rightKind]) =>
      leftKind === rightKind
        ? left.localeCompare(right)
        : leftKind === "tutor"
          ? -1
          : 1,
  )) {
    await lockEntity(tx, key);
    const table = kind === "tutor" ? "Tutor" : "Tutee";
    const id = key.slice(kind.length + 1);
    await tx.$queryRaw(
      Prisma.sql`SELECT id FROM ${identifier(table)} WHERE id=${id} FOR NO KEY UPDATE`,
    );
  }
  const sessionIds = new Set<string>();
  const incomingPrimaryIds = new Set<string>();
  for (const table of ["Session", "SessionTutee", "SessionFlag"] as const) {
    const file = byTable.get(table);
    if (!file) continue;
    const index = file.columns.findIndex(
      (column) => column.name === (table === "Session" ? "id" : "sessionId"),
    );
    if (index < 0) continue;
    for (const cells of file.rows) {
      const id = decodeRecordCell(cells[index] ?? "");
      if (id) sessionIds.add(id);
      if (table === "Session") {
        const primaryIndex = file.columns.findIndex(
          (column) => column.name === "mergeGroupId",
        );
        const primaryId =
          primaryIndex < 0 ? null : decodeRecordCell(cells[primaryIndex] ?? "");
        if (primaryId) incomingPrimaryIds.add(primaryId);
      }
    }
  }
  const amendmentFile = byTable.get("ServiceHourAdjustment");
  const amendmentId =
    amendmentFile?.columns.findIndex((column) => column.name === "id") ?? -1;
  if (amendmentFile && amendmentId >= 0) {
    for (const cells of amendmentFile.rows) {
      const id = decodeRecordCell(cells[amendmentId] ?? "");
      if (!id?.startsWith("flag:")) continue;
      const flag = await tx.sessionFlag.findUnique({
        where: { id: id.slice(5) },
        select: { sessionId: true },
      });
      if (flag) sessionIds.add(flag.sessionId);
    }
  }
  const batchTuteeOwnerIds = new Map<string, Set<string>>();
  const ownershipFile = byTable.get("StudentProfileOwnership");
  if (ownershipFile) {
    const tuteeIdIndex = ownershipFile.columns.findIndex(
      (column) => column.name === "tuteeId",
    );
    const userIdIndex = ownershipFile.columns.findIndex(
      (column) => column.name === "userId",
    );
    if (tuteeIdIndex >= 0 && userIdIndex >= 0) {
      for (const cells of ownershipFile.rows) {
        const tuteeId = decodeRecordCell(cells[tuteeIdIndex] ?? "");
        const userId = decodeRecordCell(cells[userIdIndex] ?? "");
        if (!tuteeId || !userId) continue;
        let owners = batchTuteeOwnerIds.get(tuteeId);
        if (!owners) {
          owners = new Set<string>();
          batchTuteeOwnerIds.set(tuteeId, owners);
        }
        owners.add(userId);
      }
    }
  }
  await lockImportedSessionSources(tx, sessionIds, incomingPrimaryIds);
  for (const table of RECORD_TABLES) {
    const file = byTable.get(table);
    if (!file?.rows.length) continue;
    const result = { table, created: 0, skipped: 0 };
    summary.push(result);
    const keys = schema
      .get(table)!
      .filter((c) => c.primary)
      .map((c) => c.name);
    const seen = new Set<string>();
    for (const [index, cells] of file.rows.entries()) {
      try {
        if (cells.length !== file.columns.length)
          fail("The number of cells must match the header.");
        const row = Object.fromEntries(
          file.columns.map((c, i) => [c.name, parseValue(cells[i]!, c)]),
        );
        if (table === "User" || table === "Tutor" || table === "Tutee") {
          const kind = table.toUpperCase() as PersonSource["kind"];
          identitySources.set(`${kind}:${String(row.id)}`, {
            kind,
            id: String(row.id),
          });
        }
        if (table === "StudentProfileOwnership") {
          identitySources.set(`TUTEE:${String(row.tuteeId)}`, {
            kind: "TUTEE",
            id: String(row.tuteeId),
          });
          identitySources.set(`USER:${String(row.userId)}`, {
            kind: "USER",
            id: String(row.userId),
          });
        }
        // JSON null and SQL NULL have different meanings. jsonb_populate_record alone
        // collapses them; retain explicit JSON nulls in both comparison and insertion.
        const jsonNulls = new Set(
          file.columns.flatMap((c, i) =>
            c.type === "jsonb" &&
            row[c.name] === null &&
            decodeRecordCell(cells[i]!) !== null
              ? [c.name]
              : [],
          ),
        );
        const key = JSON.stringify(keys.map((k) => row[k]));
        if (seen.has(key)) fail("Duplicate primary key in this file.");
        seen.add(key);
        // Legacy positive credit uses its creation time as award evidence. Apply the
        // same normalization before comparison and insertion; omitted creation times
        // use the stored row's creation time on retry and the DB default on first import.
        const legacyPatrolCredit =
          table === "Patrol" &&
          row.creditAwardedAt === null &&
          Number(row.hours ?? 0.5) > 0;
        if (legacyPatrolCredit && row.createdAt != null)
          row.creditAwardedAt = row.createdAt;
        // Compare typed JSON through PostgreSQL so equivalent dates/JSON key order are equal.
        const rawEmail = typeof row.email === "string" ? row.email : null;
        const normalizedEmail =
          EMAIL_NORMALIZED_TABLES.has(table) && rawEmail !== null
            ? normalizeImportedEmail(rawEmail)
            : null;
        const queryExisting = (candidate: Row) =>
          tx.$queryRaw<{ matches: boolean }[]>(Prisma.sql`
          SELECT ${Prisma.join(
            file.columns.map((c) =>
              legacyPatrolCredit && c.name === "creditAwardedAt"
                ? Prisma.sql`current_row."creditAwardedAt" IS NOT DISTINCT FROM CASE WHEN current_row.hours > 0 THEN COALESCE(incoming."creditAwardedAt", current_row."createdAt") ELSE NULL END`
                : Prisma.sql`current_row.${identifier(c.name)} IS NOT DISTINCT FROM incoming.${identifier(c.name)}`,
            ),
            " AND ",
          )} AS matches
          FROM ${identifier(table)} current_row,
          LATERAL (SELECT ${Prisma.join(file.columns.map((c) => (jsonNulls.has(c.name) ? Prisma.sql`'null'::jsonb AS ${identifier(c.name)}` : Prisma.sql`r.${identifier(c.name)}`)))}
            FROM jsonb_populate_record(NULL::${identifier(table)}, ${JSON.stringify(candidate)}::jsonb) r) incoming
          WHERE ${Prisma.join(
            keys.map(
              (k) =>
                Prisma.sql`current_row.${identifier(k)} = ${candidate[k] as string}`,
            ),
            " AND ",
          )}`);
        const existing = await queryExisting(row);
        if (existing.length) {
          let matched = existing[0]!.matches;
          // Retrying the same CSV after first-import email normalization stays idempotent.
          if (
            !matched &&
            normalizedEmail !== null &&
            normalizedEmail !== rawEmail
          ) {
            const normalizedExisting = await queryExisting({
              ...row,
              email: normalizedEmail,
            });
            matched = Boolean(normalizedExisting[0]?.matches);
          }
          if (!matched)
            fail(
              "This ID already exists with different values. Existing records are never overwritten.",
            );
          result.skipped++;
          continue;
        }
        if (table === "User")
          fail(
            "Account reference not found. Create/link accounts through the normal account workflow first.",
          );
        if (EMAIL_NORMALIZED_TABLES.has(table) && rawEmail !== null) {
          if (normalizedEmail === null)
            fail("email: enter a valid email address.");
          row.email = normalizedEmail;
        }
        validateDomainRow(table, row);
        await validateHistoricalTargets(
          tx,
          table,
          row,
          insertedPatrolIds,
          insertedSessionIds,
          batchTuteeOwnerIds,
        );
        if (
          table === "HistoricalAcademicRecord" &&
          String(row.id).startsWith("legacy-")
        ) {
          const kind = row.tuteeId ? "TUTEE" : "TUTOR";
          const participantId = String(row.tuteeId ?? row.tutorId);
          const participantTable = kind === "TUTEE" ? "Tutee" : "Tutor";
          // A newly restored participant may have a newer roster mirror than its
          // preserved original. Existing participants already have virtual evidence,
          // which an additive archive must not replace by materializing different values.
          if (
            !inserted.some(
              (entry) =>
                entry.table === participantTable &&
                entry.row.id === participantId,
            )
          ) {
            // The caller holds the username namespace before acquiring participant
            // and evidence locks, matching corrections and profile/link workflows.
            await lockEntity(tx, `${kind.toLowerCase()}:${participantId}`);
            await tx.$queryRaw(
              Prisma.sql`SELECT id FROM ${identifier(participantTable)} WHERE id=${participantId} FOR NO KEY UPDATE`,
            );
            await lockEntity(tx, `historical-academic:${String(row.id)}`);
            const { original } = await historicalAcademicSnapshot(
              tx,
              String(row.id),
            );
            if (
              (row.rawGrade ?? null) !== original.rawGrade ||
              (row.schoolYear ?? null) !== original.schoolYear ||
              (row.academicallyGraduated ?? false) !==
                original.academicallyGraduated ||
              row.source !== original.source ||
              (row.originalConfirmedAt ?? null) !==
                (original.originalConfirmedAt?.toISOString() ?? null)
            )
              fail(
                "Reserved legacy academic evidence must match the participant's original grade, year, graduation, source and confirmation. Use Academic Corrections for changes.",
              );
          }
        }
        if (table === "Tutor") {
          if (typeof row.username === "string") {
            if (!isCanonicalImportedUsername(row.username))
              fail(
                "username must be 1 to 64 lowercase ASCII letters or digits with no spaces or punctuation.",
              );
            row.username = await canonicalUsername(tx, row.username, {
              tutorUsername: row.username,
            });
          }
          if (typeof row.email === "string") {
            const [account, secondary, existingTutor] = await Promise.all([
              tx.user.findFirst({
                where: { email: { equals: row.email, mode: "insensitive" } },
                select: { id: true },
              }),
              tx.accountEmail.findFirst({
                where: { email: { equals: row.email, mode: "insensitive" } },
                select: { email: true },
              }),
              tx.tutor.findFirst({
                where: { email: { equals: row.email, mode: "insensitive" } },
                select: { id: true },
              }),
            ]);
            if (account || secondary)
              fail(
                "This email belongs to an account. Reconcile its tutor profile through account management before importing.",
              );
            if (existingTutor)
              fail(
                "A unique value already belongs to another record; check IDs, names and email addresses.",
              );
          }
        }
        if (
          table === "Pairing" ||
          table === "PairingGroup" ||
          table === "Session"
        ) {
          const active =
            table !== "Session"
              ? await tx.term.findUnique({
                  where: { id: String(row.termId) },
                  select: { active: true },
                })
              : await tx.pairing.findUnique({
                  where: { id: String(row.pairingId) },
                  select: {
                    term: {
                      select: { active: true, schoolYear: true, quarter: true },
                    },
                    tutorId: true,
                  },
                });
          if (
            !active ||
            ("term" in active ? active.term.active : active.active)
          )
            fail(
              "Historical pairings/sessions require an existing inactive term.",
            );
          if ("tutorId" in active && active.tutorId !== row.tutorId)
            fail("Session tutor must match its pairing.");
          if (
            "term" in active &&
            (row.schoolYear !== active.term.schoolYear ||
              row.quarter !== active.term.quarter)
          )
            fail(
              "Session schoolYear and quarter must match its pairing's term.",
            );
        }
        // Original links can never be revived by an archive, even on a fresh database.
        if (table === "StudentSurvey")
          row.tokenHash = randomBytes(32).toString("hex");
        const names = Object.keys(row);
        await tx.$executeRaw(Prisma.sql`INSERT INTO ${identifier(table)} (${Prisma.join(names.map(identifier))})
          SELECT ${Prisma.join(names.map((name) => (jsonNulls.has(name) ? Prisma.sql`'null'::jsonb` : identifier(name))))} FROM jsonb_populate_record(NULL::${identifier(table)}, ${JSON.stringify(row)}::jsonb)`);
        result.created++;
        inserted.push({ table, row, line: index + 2 });
        if (table === "Patrol") insertedPatrolIds.add(String(row.id));
        if (table === "Session") insertedSessionIds.add(String(row.id));
      } catch (error) {
        const detail =
          error instanceof TRPCError ? error.message : databaseError(error);
        fail(`${table}.csv, row ${index + 2}: ${detail}`);
      }
    }
  }
  // Provenance is local admission authority, never CSV input. Exact existing
  // rows above remain native; importing an archive cannot quarantine live work.
  const provenance = inserted.map(({ table, row }) => ({
    entity: table,
    recordId: importedRecordKey(
      row,
      schema
        .get(table)!
        .filter((column) => column.primary)
        .map((column) => column.name),
    ),
  }));
  if (provenance.length)
    await tx.importedRecordProvenance.createMany({
      data: provenance,
      skipDuplicates: true,
    });
  // These historical links are scalar-only in Prisma. Validate the live references explicitly;
  // denormalized actor snapshots remain allowed to refer to accounts that were later deleted.
  const references: Partial<Record<Table, Record<string, Table>>> = {
    Tutee: { intakeTermId: "Term" },
    TuteeRequestInvalidity: { tuteeId: "Tutee" },
    StudentSurvey: { intakeTermId: "Term", tuteeId: "Tutee" },
    StudentQuarterBlock: { intakeTermId: "Term" },
    StudentProfileOwnership: { tuteeId: "Tutee", userId: "User" },
    PolicyAcceptance: { userId: "User" },
    StudentFeedback: { studentId: "Tutee", sessionId: "Session" },
    StudentAppeal: { studentId: "Tutee", cardId: "DisciplinaryCard" },
    TutorQualification: { tutorId: "Tutor", subjectId: "Subject" },
  };
  for (const { table, row, line } of inserted) {
    if (table === "PatrolCreditWindow") {
      const patrol = await tx.patrol.findUniqueOrThrow({
        where: { id: String(row.patrolId) },
        select: { crewUserId: true },
      });
      if (patrol.crewUserId !== row.crewUserId)
        fail(
          `${table}.csv, row ${line}: credit owner must match the patrol author.`,
        );
    }
    for (const [field, target] of Object.entries(references[table] ?? {})) {
      if (row[field] == null) continue;
      const found = await tx.$queryRaw<{ id: string }[]>(
        Prisma.sql`SELECT id FROM ${identifier(target)} WHERE id=${row[field]}`,
      );
      if (!found.length)
        fail(
          `${table}.csv, row ${line}: ${field} references a missing ${target} record.`,
        );
    }
    if (table === "StudentProfileOwnership") {
      const linked = await tx.user.findUnique({
        where: { studentId: row.tuteeId as string },
        select: { id: true },
      });
      if (linked && linked.id !== row.userId)
        fail(
          `${table}.csv, row ${line}: this student profile belongs to another account.`,
        );
    }
  }
  // Initialize only after all explicit owner references pass validation. This is
  // also safe on identical archive retries: established groups and source edit
  // versions remain untouched, and preview/audit failure rolls everything back.
  for (const source of identitySources.values())
    await initializePersonSource(tx, source);
  // Older archives have no credit ledger. Preserve their awarded hours and timestamps,
  // but reserve their evidence just as the migration does; restoring cannot reopen credit.
  const patrolIds = [
    ...new Set(
      inserted.flatMap(({ table, row }) =>
        table === "Patrol"
          ? [String(row.id)]
          : table === "PatrolObservation"
            ? [String(row.patrolId)]
            : [],
      ),
    ),
  ];
  if (patrolIds.length) {
    const patrols = await tx.patrol.findMany({
      where: { id: { in: patrolIds }, hours: { gt: 0 } },
      include: { observations: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    for (const patrol of patrols) {
      if (!patrol.creditAwardedAt)
        await tx.$executeRaw`UPDATE "Patrol" SET "creditAwardedAt" = "createdAt" WHERE id = ${patrol.id} AND "creditAwardedAt" IS NULL`;
      await reservePatrolEvidence(
        tx,
        patrol,
        patrol.observations.length
          ? patrol.observations
          : [{ observedAt: patrol.createdAt }],
        true,
      );
    }
  }
  return summary;
}

function databaseError(error: unknown) {
  // Driver errors can echo private values. Keep the diagnostic actionable without raw SQL.
  const message = error instanceof Error ? error.message : "";
  if (/23505|unique constraint|duplicate key/i.test(message))
    return "A unique value already belongs to another record; check IDs, names and email addresses.";
  if (/23503|foreign key/i.test(message))
    return "A referenced record is missing. Include its CSV or use an existing ID.";
  return "The row violates a database constraint. Check required values and referenced IDs.";
}

function validateDomainRow(table: Table, row: Row) {
  if (table === "LegacySignupDecline") {
    const snapshot = legacySignupDeclineSnapshotSchema.safeParse(
      row.intakeSnapshot,
    );
    if (
      !snapshot.success ||
      snapshot.data.source.id !== row.tuteeId ||
      snapshot.data.decisionPeriod.id !== row.termId
    )
      fail(
        "Legacy decline history requires its exact source and decision-period snapshot.",
      );
  }
  if (table === "HistoricalAcademicRecord") {
    if (!!row.tuteeId === !!row.tutorId)
      fail(
        "Historical academics require exactly one stable tuteeId or tutorId.",
      );
    if (!historicalYear.safeParse(row.schoolYear ?? null).success)
      fail("Historical schoolYear must be an adjacent reference year or null.");
    if (
      typeof row.source !== "string" ||
      !row.source.trim() ||
      row.source.length > 500
    )
      fail(
        "Historical academics require original source evidence (at most 500 characters).",
      );
    if (
      row.rawGrade != null &&
      (typeof row.rawGrade !== "string" || row.rawGrade.length > 200)
    )
      fail(
        "Historical rawGrade must be text (at most 200 characters) or null.",
      );
    if (
      typeof row.originalConfirmedAt === "string" &&
      Date.parse(row.originalConfirmedAt) > Date.now()
    )
      fail("Original confirmation evidence cannot be in the future.");
    if (
      String(row.id).startsWith("legacy-") &&
      row.id !==
        legacyAcademicRecordId(
          row.tuteeId ? "TUTEE" : "TUTOR",
          String(row.tuteeId ?? row.tutorId),
        )
    )
      fail(
        "Reserved legacy academic IDs must identify their exact participant.",
      );
  }
  if (table === "Term" && row.active === true)
    fail("Imported terms must be inactive (active=false).");
  for (const field of ["englishName", "name", "title"])
    if (field in row && typeof row[field] === "string" && !row[field].trim())
      fail(`${field} cannot be empty.`);
  if (
    "schoolYear" in row &&
    row.schoolYear !== null &&
    (typeof row.schoolYear !== "string" ||
      !/^\d{2}-\d{2}$/.test(row.schoolYear))
  )
    fail("schoolYear must use YY-YY.");
  if ("month" in row && !/^\d{4}-(0[1-9]|1[0-2])$/.test(String(row.month)))
    fail("month must use YYYY-MM.");
  const isZeroNoSessionWindow =
    table === "Session" &&
    Number(row.startMin) === 0 &&
    Number(row.endMin) === 0 &&
    (row.tutorStatus === "TUTOR_ABSENT" || Number(row.shFactor) <= 1);
  if (
    "startMin" in row &&
    !isZeroNoSessionWindow &&
    (!(Number(row.startMin) >= 0) ||
      !(Number(row.endMin) > Number(row.startMin)) ||
      Number(row.endMin) > 1440)
  )
    fail("Times must satisfy 0 <= startMin < endMin <= 1440.");
  if (
    "dayOfWeek" in row &&
    (Number(row.dayOfWeek) < 1 || Number(row.dayOfWeek) > 7)
  )
    fail("dayOfWeek must be between 1 and 7.");
  for (const field of ["amount", "hours", "shCount", "shFactor", "durationMin"])
    if (field in row && Number(row[field]) < 0)
      fail(`${field} cannot be negative.`);
  if (
    table === "Session" &&
    (new Date(String(row.date)).getTime() > Date.now() ||
      Number(row.durationMin) !== Number(row.endMin) - Number(row.startMin))
  )
    fail(
      "Sessions must be in the past and durationMin must match start/end times.",
    );
  for (const [field, value] of Object.entries(row))
    if (
      field.startsWith("rating") &&
      value !== null &&
      (Number(value) < 1 || Number(value) > 5)
    )
      fail(`${field} must be between 1 and 5.`);
  const historicalError = recordTransferImportError(table, row);
  if (historicalError) fail(historicalError);
}

async function assertHistoricalSurveyTarget(
  tx: TransactionDb,
  surveyId: string,
) {
  const survey = await tx.studentSurvey.findUnique({
    where: { id: surveyId },
    select: { state: true, intakeTermId: true, tuteeId: true },
  });
  if (!survey) return;
  if (survey.state === "OPEN")
    fail(
      "Historical student signup records require a closed (terminal) StudentSurvey.",
    );
  const [term, tutee] = await Promise.all([
    tx.term.findUnique({
      where: { id: survey.intakeTermId },
      select: { active: true },
    }),
    survey.tuteeId
      ? tx.tutee.findUnique({
          where: { id: survey.tuteeId },
          select: { status: true },
        })
      : Promise.resolve(null),
  ]);
  if (term?.active)
    fail(
      "Historical student signup records require a survey in an inactive term.",
    );
  if (tutee && tutee.status !== "INACTIVE")
    fail("Historical student signup records require an inactive tutee.");
}

async function assertHistoricalAcademicUserTarget(
  tx: TransactionDb,
  userId: string,
  schoolYear: unknown,
  checkExistingProfile: boolean,
) {
  const [activeTerm, user, existingProfile] = await Promise.all([
    tx.term.findFirst({
      where: { active: true },
      select: { schoolYear: true },
    }),
    tx.user.findUnique({
      where: { id: userId },
      select: {
        mergedIntoId: true,
        recoveryVoidedAt: true,
        crewStatus: true,
        schoolDeparture: { select: { reason: true } },
        tutor: { select: { status: true } },
        student: { select: { status: true } },
      },
    }),
    checkExistingProfile
      ? tx.academicProfile.findUnique({
          where: { userId },
          select: {
            schoolYear: true,
            status: true,
            reconfirmRequired: true,
          },
        })
      : Promise.resolve(null),
  ]);
  if (
    activeTerm &&
    typeof schoolYear === "string" &&
    schoolYear === activeTerm.schoolYear
  )
    fail(
      "Historical academic records cannot target the active school year. Use the academic workflow for current standing.",
    );
  if (
    existingProfile &&
    ((activeTerm?.schoolYear != null &&
      existingProfile.schoolYear === activeTerm.schoolYear) ||
      (!["GRADUATED", "NOT_APPLICABLE"].includes(existingProfile.status) &&
        !existingProfile.reconfirmRequired))
  )
    fail(
      "Historical academic confirmations require an inactive or reconfirmation-pending academic profile outside the active school year.",
    );
  const activeParticipant = isActiveParticipantUser(
    user
      ? {
          mergedIntoId: user.mergedIntoId,
          recoveryVoidedAt: user.recoveryVoidedAt,
          crewStatus: user.crewStatus,
          schoolDepartureReason: user.schoolDeparture?.reason ?? null,
          tutorStatus: user.tutor?.status ?? null,
          studentStatus: user.student?.status ?? null,
        }
      : null,
  );
  if (activeParticipant)
    fail(
      "Historical academic records require an inactive, departed, or retired account. Use the academic workflow for current participants.",
    );
}

/** Child-only archives must not bypass the lifecycle boundary of their parent.
 * Parents earlier in RECORD_TABLES include this batch's inserted rows. */
async function validateHistoricalTargets(
  tx: TransactionDb,
  table: Table,
  row: Row,
  insertedPatrolIds: ReadonlySet<string>,
  insertedSessionIds: ReadonlySet<string>,
  batchTuteeOwnerIds: ReadonlyMap<string, ReadonlySet<string>>,
) {
  const now = new Date();
  if (table === "Tutee" && typeof row.intakeTermId === "string") {
    const term = await tx.term.findUnique({
      where: { id: row.intakeTermId },
      select: { active: true },
    });
    if (term?.active)
      fail(
        "Historical tutees require an inactive intake term. Use the signup or roster workflow for current participation.",
      );
  }
  if (table === "PairingTutee") {
    const [pairing, tutee] = await Promise.all([
      typeof row.pairingId === "string"
        ? tx.pairing.findUnique({
            where: { id: row.pairingId },
            select: { term: { select: { active: true } } },
          })
        : Promise.resolve(null),
      typeof row.tuteeId === "string"
        ? tx.tutee.findUnique({
            where: { id: row.tuteeId },
            select: { status: true },
          })
        : Promise.resolve(null),
    ]);
    if (pairing?.term.active)
      fail(
        "Historical pairing memberships require a pairing in an inactive term. Use Pairings to manage current assignments.",
      );
    if (tutee && tutee.status !== "INACTIVE")
      fail(
        "Historical pairing memberships require an inactive tutee. Use Pairings to manage current assignments.",
      );
  }
  if (table === "Session" && typeof row.mergeGroupId === "string") {
    const mergeSiblings = await tx.session.findMany({
      where: {
        OR: [{ id: row.mergeGroupId }, { mergeGroupId: row.mergeGroupId }],
      },
      select: {
        id: true,
        pairing: { select: { term: { select: { active: true } } } },
      },
    });
    for (const sibling of mergeSiblings) {
      if (sibling.pairing.term.active)
        fail(
          "Historical sessions cannot share a mergeGroupId with a session in an active term.",
        );
      if (!insertedSessionIds.has(sibling.id)) {
        const importedSibling = await tx.importedRecordProvenance.findUnique({
          where: {
            entity_recordId: { entity: "Session", recordId: sibling.id },
          },
          select: { recordId: true },
        });
        if (!importedSibling)
          fail(
            "Historical sessions cannot share a mergeGroupId with a native session record.",
          );
      }
    }
  }
  if (table === "SessionTutee") {
    const [session, tutee] = await Promise.all([
      typeof row.sessionId === "string"
        ? tx.session.findUnique({
            where: { id: row.sessionId },
            select: { pairing: { select: { term: { select: { active: true } } } } },
          })
        : Promise.resolve(null),
      typeof row.tuteeId === "string"
        ? tx.tutee.findUnique({
            where: { id: row.tuteeId },
            select: { status: true },
          })
        : Promise.resolve(null),
    ]);
    if (session?.pairing.term.active)
      fail(
        "Historical session attendance requires a session in an inactive term. Use Attendance for current sessions.",
      );
    if (tutee && tutee.status !== "INACTIVE")
      fail(
        "Historical session attendance requires an inactive tutee. Use Attendance for current participation.",
      );
  }
  if (table === "SessionFlag" && typeof row.sessionId === "string") {
    const session = await tx.session.findUnique({
      where: { id: row.sessionId },
      select: {
        tutorId: true,
        pairing: { select: { term: { select: { active: true } } } },
      },
    });
    if (session?.pairing.term.active)
      fail(
        "Historical session flags require a session in an inactive term. Use Session Flags for current discrepancies.",
      );
    if (
      session &&
      typeof row.tutorId === "string" &&
      session.tutorId !== row.tutorId
    )
      fail("Session flag tutor must match its session.");
  }
  if (table === "ServiceHourAdjustment") {
    const [activeTerm, tutor] = await Promise.all([
      tx.term.findFirst({
        where: { active: true },
        select: { schoolYear: true, quarter: true },
      }),
      typeof row.tutorId === "string"
        ? tx.tutor.findUnique({
            where: { id: row.tutorId },
            select: { status: true },
          })
        : Promise.resolve(null),
    ]);
    if (
      activeTerm &&
      row.schoolYear === activeTerm.schoolYear &&
      row.quarter === activeTerm.quarter
    )
      fail(
        "Historical service-hour adjustments cannot target the active term. Use Service Hours to manage current adjustments.",
      );
    if (tutor && ["ACTIVE", "PENDING"].includes(tutor.status))
      fail(
        "Historical service-hour adjustments require an inactive tutor. Use Service Hours for current tutors.",
      );
    if (typeof row.id === "string" && row.id.startsWith("flag:")) {
      const flag = await tx.sessionFlag.findUnique({
        where: { id: row.id.slice(5) },
        select: {
          id: true,
          tutorId: true,
          session: {
            select: {
              pairing: { select: { term: { select: { active: true } } } },
            },
          },
        },
      });
      if (flag) {
        if (flag.session.pairing.term.active)
          fail(
            "Historical flag penalty adjustments cannot reference a session flag in an active term.",
          );
        if (typeof row.tutorId === "string" && flag.tutorId !== row.tutorId)
          fail("Flag penalty adjustment tutor must match its session flag.");
        const importedFlag = await tx.importedRecordProvenance.findUnique({
          where: {
            entity_recordId: { entity: "SessionFlag", recordId: flag.id },
          },
          select: { recordId: true },
        });
        if (!importedFlag)
          fail(
            "Historical flag penalty adjustments cannot attach to a live native session flag.",
          );
      }
    }
  }
  if (
    [
      "DisciplinaryCard",
      "TuteeAvailability",
      "TuteeRequestInvalidity",
    ].includes(table) &&
    typeof row.tuteeId === "string"
  ) {
    const target = await tx.tutee.findUnique({
      where: { id: row.tuteeId },
      select: { status: true, intakeTermId: true },
    });
    if (target && target.status !== "INACTIVE")
      fail(
        "Historical discipline, availability and signup screening require an inactive tutee. Use the current workflow to change current participation.",
      );
    if (table === "TuteeRequestInvalidity" && target?.intakeTermId) {
      const term = await tx.term.findUnique({
        where: { id: target.intakeTermId },
        select: { active: true },
      });
      if (term?.active)
        fail(
          "Historical signup screening requires an inactive intake term. Use the current signup review workflow for this term.",
        );
    }
    if (table === "DisciplinaryCard" && typeof row.sessionId === "string") {
      const session = await tx.session.findUnique({
        where: { id: row.sessionId },
        select: { pairing: { select: { term: { select: { active: true } } } } },
      });
      if (session?.pairing.term.active)
        fail(
          "Historical disciplinary cards cannot reference a session in an active term.",
        );
    }
  }
  if (table === "HistoricalAcademicRecord") {
    const tutorId = typeof row.tutorId === "string" ? row.tutorId : null;
    const tuteeId = typeof row.tuteeId === "string" ? row.tuteeId : null;
    const [
      activeTerm,
      tutor,
      tutee,
      linkedUsers,
      retainedTutors,
      retainedStudents,
    ] = await Promise.all([
      tx.term.findFirst({
        where: { active: true },
        select: { schoolYear: true },
      }),
      tutorId
        ? tx.tutor.findUnique({
            where: { id: tutorId },
            select: { status: true },
          })
        : Promise.resolve(null),
      tuteeId
        ? tx.tutee.findUnique({
            where: { id: tuteeId },
            select: { status: true, intakeTermId: true },
          })
        : Promise.resolve(null),
      tutorId || tuteeId
        ? tx.user.findMany({
            where: {
              OR: [
                ...(tutorId ? [{ tutorId: { in: [tutorId] } }] : []),
                ...(tuteeId ? [{ studentId: { in: [tuteeId] } }] : []),
              ],
            },
            select: { id: true },
          })
        : Promise.resolve([]),
      tutorId
        ? tx.tutorProfileOwnership.findMany({
            where: { tutorId: { in: [tutorId] } },
            select: { userId: true },
          })
        : Promise.resolve([]),
      tuteeId
        ? tx.studentProfileOwnership.findMany({
            where: { tuteeId: { in: [tuteeId] } },
            select: { userId: true },
          })
        : Promise.resolve([]),
    ]);
    const tuteeIntakeTerm = tutee?.intakeTermId
      ? await tx.term.findUnique({
          where: { id: tutee.intakeTermId },
          select: { active: true },
        })
      : null;
    const ownerIds = [
      ...new Set([
        ...linkedUsers.map((u) => u.id),
        ...retainedTutors.map((r) => r.userId),
        ...retainedStudents.map((r) => r.userId),
        ...(tuteeId ? [...(batchTuteeOwnerIds.get(tuteeId) ?? [])] : []),
      ]),
    ];
    const ownerUsers = ownerIds.length
      ? await tx.user.findMany({
          where: { id: { in: ownerIds } },
          select: {
            mergedIntoId: true,
            recoveryVoidedAt: true,
            crewStatus: true,
            schoolDeparture: { select: { reason: true } },
            tutor: { select: { status: true } },
            student: { select: { status: true } },
          },
        })
      : [];
    const academicTargetError = historicalAcademicRecordTargetError({
      schoolYear: row.schoolYear,
      activeTermSchoolYear: activeTerm?.schoolYear ?? null,
      tutorStatus: tutor?.status ?? null,
      tuteeStatus: tutee?.status ?? null,
      tuteeIntakeTermActive: Boolean(tuteeIntakeTerm?.active),
      linkedUsers: ownerUsers.map((owner) => ({
        mergedIntoId: owner.mergedIntoId,
        recoveryVoidedAt: owner.recoveryVoidedAt,
        crewStatus: owner.crewStatus,
        schoolDepartureReason: owner.schoolDeparture?.reason ?? null,
        tutorStatus: owner.tutor?.status ?? null,
        studentStatus: owner.student?.status ?? null,
      })),
    });
    if (academicTargetError) fail(academicTargetError);
  }
  if (table === "TutorStatusRequest" && typeof row.tutorId === "string") {
    const target = await tx.tutor.findUnique({
      where: { id: row.tutorId },
      select: { status: true },
    });
    const statusError = tutorStatusRequestTargetError({
      tutorStatus: target?.status ?? null,
    });
    if (statusError) fail(statusError);
  }
  if (table === "CrewStatusRequest" && typeof row.userId === "string") {
    const target = await tx.user.findUnique({
      where: { id: row.userId },
      select: {
        crewStatus: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
        schoolDeparture: { select: { reason: true } },
      },
    });
    const crewError = crewStatusRequestTargetError(
      target
        ? {
            crewStatus: target.crewStatus,
            mergedIntoId: target.mergedIntoId,
            recoveryVoidedAt: target.recoveryVoidedAt,
            schoolDepartureReason: target.schoolDeparture?.reason ?? null,
          }
        : null,
    );
    if (crewError) fail(crewError);
  }
  if (table === "LegacySignupDecline") {
    const tuteeId = typeof row.tuteeId === "string" ? row.tuteeId : "";
    const termId = typeof row.termId === "string" ? row.termId : "";
    const [source, term, surveyCount, activeLinks] = await Promise.all([
      tuteeId
        ? tx.tutee.findUnique({
            where: { id: tuteeId },
            select: { status: true, intakeTermId: true },
          })
        : Promise.resolve(null),
      termId
        ? tx.term.findUnique({
            where: { id: termId },
            select: { active: true },
          })
        : Promise.resolve(null),
      tuteeId
        ? tx.studentSurvey.count({ where: { tuteeId } })
        : Promise.resolve(0),
      tuteeId
        ? tx.pairingTutee.count({
            where: {
              tuteeId,
              pairing: { term: { active: true } },
            },
          })
        : Promise.resolve(0),
    ]);
    const intakeTerm = source?.intakeTermId
      ? await tx.term.findUnique({
          where: { id: source.intakeTermId },
          select: { active: true },
        })
      : null;
    // CSV restores retained history; it cannot decline live enrollment.
    const declineError = legacySignupDeclineTargetError({
      tuteeStatus: source?.status ?? null,
      termExists: term != null,
      termActive: Boolean(term?.active),
      intakeTermActive: Boolean(intakeTerm?.active),
      surveyCount,
      activePairingCount: activeLinks,
    });
    if (declineError) fail(declineError);
  }
  if (table === "TuteeRemovalRequest") {
    const [tutee, activeTerm] = await Promise.all([
      typeof row.tuteeId === "string"
        ? tx.tutee.findUnique({
            where: { id: row.tuteeId },
            select: { status: true },
          })
        : Promise.resolve(null),
      tx.term.findFirst({
        where: { active: true },
        select: { schoolYear: true, quarter: true },
      }),
    ]);
    if (tutee && tutee.status !== "INACTIVE")
      fail(
        "Historical tutee removal requests require an inactive tutee. Use the removal workflow for current participants.",
      );
    if (
      activeTerm &&
      typeof row.removedPeriodKey === "string" &&
      row.removedPeriodKey.trim() ===
        `${activeTerm.schoolYear} ${activeTerm.quarter}`
    )
      fail(
        "Historical tutee removal requests cannot target the active term's period.",
      );
  }
  if (
    [
      "TutorAvailability",
      "TutorSubjectWillingness",
      "TutorQualification",
      "QualificationGrant",
    ].includes(table) &&
    typeof row.tutorId === "string"
  ) {
    const target = await tx.tutor.findUnique({
      where: { id: row.tutorId },
      select: { status: true },
    });
    if (target && ["ACTIVE", "PENDING"].includes(target.status))
      fail(
        "Historical availability, subject willingness and qualifications require an inactive tutor. Use the tutor workflow for current preferences and qualification decisions.",
      );
  }
  if (
    [
      "ApplicationSubjectIntent",
      "InterviewAssignment",
      "InterviewVote",
    ].includes(table) &&
    typeof row.applicationId === "string"
  ) {
    const target = await tx.tutorApplication.findUnique({
      where: { id: row.applicationId },
      select: { status: true },
    });
    if (target && ["PENDING", "INTERVIEW"].includes(target.status))
      fail(
        "Historical interview records require a completed application. Use Interviews to change a current application or panel.",
      );
  }
  if (table === "TutorMeeting" && typeof row.termId === "string") {
    const term = await tx.term.findUnique({
      where: { id: row.termId },
      select: { active: true },
    });
    if (term?.active)
      fail(
        "Historical meetings cannot belong to the active term. Create current meetings in Meetings.",
      );
  }
  if (table === "MeetingAttendance" && typeof row.meetingId === "string") {
    const meeting = await tx.tutorMeeting.findUnique({
      where: { id: row.meetingId },
      select: { date: true, term: { select: { active: true } } },
    });
    if (meeting && (meeting.date > now || meeting.term?.active))
      fail(
        "Historical meeting attendance requires a past meeting in an inactive term. Use Meetings for current and upcoming attendance and excuses.",
      );
  }
  if (table === "Patrol" && typeof row.termId === "string") {
    const term = await tx.term.findUnique({
      where: { id: row.termId },
      select: { active: true },
    });
    if (term?.active)
      fail(
        "Historical patrols cannot belong to the active term. Submit current observations through Patrol.",
      );
  }
  if (
    (table === "PatrolObservation" || table === "PatrolCreditWindow") &&
    typeof row.patrolId === "string"
  ) {
    const patrol = await tx.patrol.findUnique({
      where: { id: row.patrolId },
      select: {
        id: true,
        crewUserId: true,
        createdAt: true,
        creditAwardedAt: true,
        term: { select: { active: true } },
      },
    });
    if (patrol) {
      if (table === "PatrolCreditWindow" && patrol.crewUserId !== row.crewUserId)
        fail("credit owner must match the patrol author.");
      if (patrol.term?.active)
        fail(
          "Historical patrol evidence requires a patrol in an inactive term. Submit current observations through Patrol.",
        );
      const patrolCutoff = oldestLivePatrolBucketMs(now);
      if (
        patrol.createdAt.getTime() >= patrolCutoff ||
        (patrol.creditAwardedAt != null &&
          patrol.creditAwardedAt.getTime() >= patrolCutoff)
      )
        fail(
          "Historical patrol evidence cannot attach to a patrol inside the active 20-minute patrol credit cooldown window.",
        );
      if (!insertedPatrolIds.has(patrol.id)) {
        const importedParent = await tx.importedRecordProvenance.findUnique({
          where: {
            entity_recordId: { entity: "Patrol", recordId: patrol.id },
          },
          select: { recordId: true },
        });
        if (!importedParent)
          fail(
            "Historical patrol evidence cannot attach to a live native patrol record. Use Patrol Corrections to adjust native sweeps.",
          );
      }
    }
  }
  if (
    ["StudentSurvey", "StudentQuarterBlock"].includes(table) &&
    typeof row.intakeTermId === "string"
  ) {
    const term = await tx.term.findUnique({
      where: { id: row.intakeTermId },
      select: { active: true },
    });
    if (term?.active)
      fail(
        "Historical signup records and quarter restrictions require an inactive term. Use the current signup review workflow for this term.",
      );
    if (table === "StudentSurvey" && typeof row.tuteeId === "string") {
      const tutee = await tx.tutee.findUnique({
        where: { id: row.tuteeId },
        select: { status: true },
      });
      if (tutee && tutee.status !== "INACTIVE")
        fail("Historical student surveys require an inactive tutee.");
    }
    if (table === "StudentQuarterBlock") {
      if (typeof row.surveyId === "string")
        await assertHistoricalSurveyTarget(tx, row.surveyId);
      if (typeof row.legacyTuteeId === "string") {
        const tutee = await tx.tutee.findUnique({
          where: { id: row.legacyTuteeId },
          select: { status: true },
        });
        if (tutee && tutee.status !== "INACTIVE")
          fail("Historical quarter restrictions require an inactive tutee.");
      }
    }
  }
  if (
    (table === "StudentSignupRevision" || table === "StudentSignupAppeal") &&
    typeof row.surveyId === "string"
  ) {
    await assertHistoricalSurveyTarget(tx, row.surveyId);
  }
  if (table === "StudentRequestReview") {
    if (typeof row.surveyId === "string")
      await assertHistoricalSurveyTarget(tx, row.surveyId);
    if (typeof row.legacyIntakeTermId === "string") {
      const term = await tx.term.findUnique({
        where: { id: row.legacyIntakeTermId },
        select: { active: true },
      });
      if (!term || term.active)
        fail(
          "Historical student request reviews require an existing inactive legacyIntakeTermId.",
        );
    }
    if (typeof row.legacyTuteeId === "string") {
      const tutee = await tx.tutee.findUnique({
        where: { id: row.legacyTuteeId },
        select: { status: true },
      });
      if (tutee?.status !== "INACTIVE")
        fail(
          "Historical student request reviews require an existing inactive legacyTuteeId.",
        );
    }
    if (typeof row.pairingId === "string") {
      const pairing = await tx.pairing.findUnique({
        where: { id: row.pairingId },
        select: { term: { select: { active: true } } },
      });
      if (pairing?.term.active)
        fail(
          "Historical student request reviews cannot reference a pairing in an active term.",
        );
    }
  }
  if (table === "StudentFeedback") {
    const [tutee, session] = await Promise.all([
      typeof row.studentId === "string"
        ? tx.tutee.findUnique({
            where: { id: row.studentId },
            select: { status: true },
          })
        : Promise.resolve(null),
      typeof row.sessionId === "string"
        ? tx.session.findUnique({
            where: { id: row.sessionId },
            select: {
              pairing: { select: { term: { select: { active: true } } } },
            },
          })
        : Promise.resolve(null),
    ]);
    if (tutee && tutee.status !== "INACTIVE")
      fail("Historical student feedback requires an inactive tutee.");
    if (session?.pairing.term.active)
      fail(
        "Historical student feedback requires a session in an inactive term.",
      );
  }
  if (table === "StudentAppeal") {
    const [tutee, card] = await Promise.all([
      typeof row.studentId === "string"
        ? tx.tutee.findUnique({
            where: { id: row.studentId },
            select: { status: true },
          })
        : Promise.resolve(null),
      typeof row.cardId === "string"
        ? tx.disciplinaryCard.findUnique({
            where: { id: row.cardId },
            select: {
              tuteeId: true,
              reviewStatus: true,
              tutee: { select: { status: true } },
              session: {
                select: {
                  pairing: { select: { term: { select: { active: true } } } },
                },
              },
              excuse: {
                select: {
                  cohort: {
                    select: {
                      plan: { select: { term: { select: { active: true } } } },
                    },
                  },
                },
              },
            },
          })
        : Promise.resolve(null),
    ]);
    if (tutee && tutee.status !== "INACTIVE")
      fail("Historical student appeals require an inactive tutee.");
    if (card) {
      if (card.tuteeId !== row.studentId)
        fail(
          "Historical student appeals must match the disciplinary card's tutee.",
        );
      if (card.reviewStatus === "PENDING")
        fail(
          "Historical student appeals require a reviewed disciplinary card.",
        );
      if (card.tutee.status !== "INACTIVE")
        fail("Historical student appeals require an inactive tutee.");
      if (
        card.session?.pairing.term.active ||
        card.excuse?.cohort.plan.term.active
      )
        fail(
          "Historical student appeals cannot reference a disciplinary card from an active term.",
        );
    }
  }
  if (
    table === "StudentProfileOwnership" &&
    typeof row.tuteeId === "string"
  ) {
    const [linked, tutee] = await Promise.all([
      tx.user.findUnique({
        where: { studentId: row.tuteeId },
        select: { id: true },
      }),
      tx.tutee.findUnique({
        where: { id: row.tuteeId },
        select: { status: true },
      }),
    ]);
    if (linked && linked.id !== row.userId)
      fail("this student profile belongs to another account.");
    if (tutee && tutee.status !== "INACTIVE")
      fail(
        "Historical student profile ownership requires an inactive tutee.",
      );
  }
  if (table === "SchoolCalendarDay" && typeof row.date === "string") {
    const timeZone = await getProgramTimeZone(tx);
    const programToday = programDateKey(now, timeZone);
    if (row.date >= programToday)
      fail(
        "Historical school calendar days must be strictly before today in the program time zone. Manage current and upcoming overrides in School Calendar.",
      );
  }
  if (
    (table === "AcademicProfile" || table === "AcademicConfirmation") &&
    typeof row.userId === "string"
  ) {
    await assertHistoricalAcademicUserTarget(
      tx,
      row.userId,
      row.schoolYear,
      table === "AcademicConfirmation",
    );
  }
  if (table === "AnnouncementAck" && typeof row.announcementId === "string") {
    const announcement = await tx.announcement.findUnique({
      where: { id: row.announcementId },
      select: { active: true },
    });
    if (announcement && announcement.active !== false)
      fail(
        "Historical announcement acknowledgements require an inactive announcement (active=false).",
      );
  }
  if (
    table === "PolicyAcceptance" &&
    typeof row.slug === "string" &&
    typeof row.revision === "string"
  ) {
    const current = await publishedPolicy(tx, row.slug);
    if (current?.revision === row.revision)
      fail(
        "Historical policy acceptance cannot match the current published policy revision. Participants must accept current policies directly.",
      );
  }
}

function previewTicketSecret(): string {
  const raw = process.env.AUTH_SECRET ?? env.AUTH_SECRET;
  const secret = raw?.trim();
  if (secret) return secret;
  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "AUTH_SECRET must be set in production (it signs record-transfer preview tickets).",
    );
  }
  return "local-development-record-transfer";
}

/** Preview tickets bind exact bytes, actor and expiry; preview cannot authorize edited files. */
export function previewTicket(
  files: TransferFile[],
  actorId: string,
  expires = Date.now() + 15 * 60_000,
) {
  const hash = createHmac("sha256", previewTicketSecret())
    .update(JSON.stringify([actorId, expires, files]))
    .digest("hex");
  return `${expires}.${hash}`;
}
export function verifyPreviewTicket(
  files: TransferFile[],
  actorId: string,
  ticket: string,
) {
  const expires = Number(ticket.split(".")[0]);
  const expected = previewTicket(files, actorId, expires);
  if (
    !Number.isFinite(expires) ||
    expires < Date.now() ||
    ticket.length !== expected.length ||
    !timingSafeEqual(Buffer.from(ticket), Buffer.from(expected))
  )
    fail("The preview expired or the files changed. Preview the files again.");
}
