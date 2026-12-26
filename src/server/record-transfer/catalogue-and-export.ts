import { createHmac, timingSafeEqual } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { Prisma } from "../../../generated/prisma";
import { env } from "~/env";
import {
  decodeRecordCell,
  recordCsv,
  TRANSFER_MAX_BYTES,
  TRANSFER_MAX_ROWS,
  type TransferFile,
} from "~/lib/record-transfer";
import { RECORD_TABLES, type RecordTable } from "~/server/imported-records";
import type { TransactionDb } from "~/server/transactions";

export { RECORD_TABLES };

export type Table = RecordTable;
export type Column = {
  table: Table;
  name: string;
  type: string;
  nullable: boolean;
  defaulted: boolean;
  primary: boolean;
  enumValues: string[] | null;
};
export type Row = Record<string, unknown>;
export type TransferSummary = {
  table: string;
  created: number;
  skipped: number;
}[];

export const RECORD_TABLE_SET = new Set<string>(RECORD_TABLES);

export const identifier = (name: string) =>
  Prisma.raw('"' + name.replaceAll('"', '""') + '"');

export function fail(message: string): never {
  throw new TRPCError({ code: "BAD_REQUEST", message });
}

/** Schema metadata comes from the deployed DB, so nullability, enums and primary keys match
 * migrations. Only allowlisted tables and validated columns ever enter SQL identifiers. */
export async function catalogue(tx: TransactionDb) {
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

export function parseValue(cell: string, column: Column): unknown {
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
