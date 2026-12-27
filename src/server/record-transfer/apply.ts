import { randomBytes } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { Prisma } from "../../../generated/prisma";
import {
  decodeRecordCell,
  parseRecordCsv,
  TRANSFER_MAX_ROWS,
  type TransferFile,
} from "~/lib/record-transfer";
import {
  canonicalUsername,
  lockUsernameNamespace,
} from "~/server/auth/username";
import {
  lockPatrolCreditOwner,
  reservePatrolEvidence,
} from "~/server/crew/patrol-credit";
import { historicalAcademicSnapshot } from "~/server/historical-academics";
import { importedRecordKey } from "~/server/imported-records";
import type { PersonSource } from "~/server/person-identity";
import { initializePersonSource } from "~/server/person-source-initialization";
import {
  isCanonicalImportedUsername,
  normalizeImportedEmail,
} from "~/server/record-transfer-boundary";
import { lockImportedSessionSources } from "~/server/record-transfer-session-lock";
import { LockDagViolationError } from "~/server/lock-dag";
import {
  findDatabaseErrorCode,
  isDeadlockError,
  isLockNotAvailableError,
} from "~/server/pg-errors";
import { lockApplicationReview } from "~/server/request-review";
import {
  isSerializationOrSnapshotConflict,
  lockEntity,
  type TransactionDb,
} from "~/server/transactions";
import {
  catalogue,
  fail,
  identifier,
  parseValue,
  RECORD_TABLE_SET,
  RECORD_TABLES,
  type Column,
  type Row,
  type Table,
  type TransferSummary,
} from "./catalogue-and-export";
import {
  validateDomainRow,
  validateHistoricalTargets,
} from "./historical-validation";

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
    let parsedCsv: string[][];
    try {
      parsedCsv = parseRecordCsv(file.text);
    } catch (error) {
      fail(
        `${file.name}: ${error instanceof Error ? error.message : "Invalid CSV."}`,
      );
    }
    const [header, ...rows] = parsedCsv;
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
                ? Prisma.sql`(current_row."creditAwardedAt" IS NULL OR current_row."creditAwardedAt" IS NOT DISTINCT FROM CASE WHEN current_row.hours > 0 THEN COALESCE(incoming."creditAwardedAt", current_row."createdAt") ELSE NULL END)`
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
        if (table === "Tutor" || table === "Tutee") {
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
        if (table === "Patrol") insertedPatrolIds.add(String(row.id));
        if (table === "Session") insertedSessionIds.add(String(row.id));
      } catch (error) {
        if (error instanceof TRPCError) {
          fail(`${table}.csv, row ${index + 2}: ${error.message}`);
        }
        if (isNonDataTransferError(error)) throw error;
        const detail = databaseError(error);
        if (detail === null) throw error;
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
  // Initialize only newly inserted identity/ownership rows after all explicit owner
  // references pass validation. Skipped existing rows are never rewritten, and any
  // database constraint/trigger failure maps cleanly to BAD_REQUEST instead of 500.
  try {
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
  } catch (error) {
    if (error instanceof TRPCError || isNonDataTransferError(error)) throw error;
    const detail = databaseError(error);
    if (detail === null) throw error;
    fail(detail);
  }
  return summary;
}

function errorCodeChain(error: unknown): string[] {
  const codes: string[] = [];
  let cur: unknown = error;
  for (let depth = 0; depth < 6 && cur && typeof cur === "object"; depth++) {
    const rec = cur as Record<string, unknown>;
    if (typeof rec.code === "string") codes.push(rec.code);
    if (
      rec.cause &&
      typeof rec.cause === "object" &&
      typeof (rec.cause as Record<string, unknown>).originalCode === "string"
    ) {
      codes.push(String((rec.cause as Record<string, unknown>).originalCode));
    }
    if (typeof rec.originalCode === "string") codes.push(rec.originalCode);
    cur = rec.cause;
  }
  return codes;
}

function isNonDataTransferError(error: unknown): boolean {
  if (error instanceof LockDagViolationError) return true;
  if (isSerializationOrSnapshotConflict(error)) return true;
  if (
    isDeadlockError(error) ||
    isLockNotAvailableError(error) ||
    findDatabaseErrorCode(error, ["57014", "P2028"]) !== null
  ) {
    return true;
  }
  const codes = errorCodeChain(error);
  return codes.some((c) => c === "40P01" || c === "55P03" || c === "57014");
}

function isDataConstraintError(error: unknown): boolean {
  const codes = errorCodeChain(error);
  if (
    codes.some(
      (c) =>
        /^2[23][0-9A-Z]{3}$/i.test(c) ||
        c === "P0001" ||
        /^P20(?:0[0-9]|1[0-9])$/.test(c),
    )
  ) {
    return true;
  }
  const message = error instanceof Error ? error.message : "";
  return /23505|23503|23502|23514|22P02|unique constraint|duplicate key|foreign key|check constraint|not-null constraint/i.test(
    message,
  );
}

function databaseError(error: unknown): string | null {
  if (!isDataConstraintError(error)) return null;
  // Driver errors can echo private values. Keep the diagnostic actionable without raw SQL.
  const message = error instanceof Error ? error.message : "";
  const codes = errorCodeChain(error);
  if (
    codes.includes("23505") ||
    codes.includes("P2002") ||
    /23505|unique constraint|duplicate key/i.test(message)
  )
    return "A unique value already belongs to another record; check IDs, names and email addresses.";
  if (
    codes.includes("23503") ||
    codes.includes("P2003") ||
    /23503|foreign key/i.test(message)
  )
    return "A referenced record is missing. Include its CSV or use an existing ID.";
  return "The row violates a database constraint. Check required values and referenced IDs.";
}
