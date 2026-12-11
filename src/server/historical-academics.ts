import { createHmac, timingSafeEqual } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { env } from "~/env";
import {
  historicalCorrectionInput,
  type HistoricalCorrectionInput,
} from "~/lib/historical-academics";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "./transactions";
import { lockUsernameNamespace } from "./auth/username-namespace";
import { approvalScope, databaseScope } from "./db-scope";
import { Prisma } from "../../generated/prisma";

import { historicalAcademicSnapshotsBatch } from "./historical-academic-snapshot";
export {
  historicalAcademicSnapshot,
  historicalAcademicSnapshotsBatch,
  preserveHistoricalAcademics,
} from "./historical-academic-snapshot";
export const historicalListInput = z.object({
  kind: z.enum(["TUTEE", "TUTOR"]).default("TUTEE"),
  search: z.string().trim().max(100).default(""),
  page: z.number().int().min(0).max(10000).default(0),
});

export async function listHistoricalAcademics(
  db: DomainDb,
  input: z.infer<typeof historicalListInput>,
) {
  return inTransaction(
    db,
    async (tx) => {
      // Page academic records, not people: one participant can have many reference years.
      // SQL identifiers are a fixed server allowlist; search text is always parameterized.
      const participantTable = Prisma.raw(
        input.kind === "TUTEE" ? '"Tutee"' : '"Tutor"',
      );
      const participantKey = Prisma.raw(
        input.kind === "TUTEE" ? '"tuteeId"' : '"tutorId"',
      );
      const prefix = input.kind === "TUTEE" ? "legacy-tutee:" : "legacy-tutor:";
      const keys = await tx.$queryRaw<{ recordId: string }[]>(Prisma.sql`
    SELECT "recordId" FROM (
      SELECT ${prefix} || p.id AS "recordId", p.id AS "participantId", p."englishName" AS name FROM ${participantTable} p
      UNION
      SELECT h.id AS "recordId", p.id AS "participantId", p."englishName" AS name
      FROM "HistoricalAcademicRecord" h JOIN ${participantTable} p ON h.${participantKey}=p.id
    ) records WHERE position(lower(${input.search}) in lower(name)) > 0
      OR "participantId"=${input.search} OR "recordId"=${input.search}
    ORDER BY "recordId" LIMIT 21 OFFSET ${input.page * 20}`);
      const pageKeys = keys.slice(0, 20).map((key) => key.recordId);
      const snapshots = await historicalAcademicSnapshotsBatch(tx, pageKeys);
      const records = pageKeys.map((recordId) => {
        const { preserved, ...snapshot } = snapshots.get(recordId)!;
        void preserved;
        return snapshot;
      });
      return { records, hasNext: keys.length > 20 };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

/** Locked writers and approval snapshots reuse their enclosing transaction;
 * standalone previews take a RepeatableRead snapshot so fingerprints cannot skew. */
export async function previewHistoricalCorrectionsInTransaction(
  tx: TransactionDb,
  input: HistoricalCorrectionInput,
) {
  const parsed = historicalCorrectionInput.parse(input);
  const snapshots = await historicalAcademicSnapshotsBatch(
    tx,
    parsed.rows.map((row) => row.recordId),
  );
  const records = [];
  for (const row of parsed.rows) {
    const { preserved, ...record } = snapshots.get(row.recordId)!;
    void preserved;
    if (record.fingerprint !== row.expectedFingerprint)
      throw new TRPCError({ code: "CONFLICT", message: "HISTORICAL_STALE" });
    if (record.ownershipConflict)
      throw new TRPCError({
        code: "CONFLICT",
        message: "HISTORICAL_OWNERSHIP_CONFLICT",
      });
    records.push({
      ...record,
      proposed: { rawGrade: row.rawGrade, schoolYear: row.schoolYear },
      evidence: row.evidence,
      reason: row.reason,
    });
  }
  return records;
}

export async function previewHistoricalCorrections(
  db: DomainDb,
  input: HistoricalCorrectionInput,
) {
  if (!("$transaction" in db) || databaseScope.getStore()) {
    return previewHistoricalCorrectionsInTransaction(db, input);
  }
  return inTransaction(
    db,
    (tx) => previewHistoricalCorrectionsInTransaction(tx, input),
    { isolationLevel: "RepeatableRead" },
  );
}

/** A preview signature attests to the exact validated proposal, not permission to write.
 * It remains reviewable in the approval queue; live snapshots and roles are always rechecked.
 * Replaying a successfully applied ticket fails because its revision is now stale. */
export function historicalPreviewTicket(input: HistoricalCorrectionInput) {
  if (!env.AUTH_SECRET)
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message:
        "Historical previews require the configured authentication secret.",
    });
  return createHmac("sha256", env.AUTH_SECRET)
    .update("historical-academics-v1:")
    .update(JSON.stringify(historicalCorrectionInput.parse(input)))
    .digest("hex");
}
export function verifyHistoricalPreview(
  input: HistoricalCorrectionInput,
  ticket: string,
) {
  const expected = Buffer.from(historicalPreviewTicket(input));
  const actual = Buffer.from(ticket);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "HISTORICAL_PREVIEW_REQUIRED",
    });
}

export const historicalApplyInput = historicalCorrectionInput.extend({
  ticket: z.string().regex(/^[a-f0-9]{64}$/),
});

/** Match the identity/link lock order before reading ownership. Row locks also fence
 * regular roster edits, and sorted keys serialize overlapping batches across instances. */
export async function lockHistoricalCorrections(
  tx: TransactionDb,
  input: HistoricalCorrectionInput,
  actorId?: string,
  options?: { prelockedProfiles?: boolean },
) {
  if (!options?.prelockedProfiles) {
    await lockUsernameNamespace(tx);
  }
  const sortedRows = [...input.rows].sort((a, b) =>
    a.recordId.localeCompare(b.recordId),
  );
  const snapshots = await historicalAcademicSnapshotsBatch(
    tx,
    sortedRows.map((row) => row.recordId),
  );
  const initial = sortedRows.map((row) => snapshots.get(row.recordId)!);
  if (!options?.prelockedProfiles) {
    const ownerIds = [
      ...new Set([
        ...initial.flatMap((row) => row.owners.map((owner) => owner.id)),
        ...(actorId ? [actorId] : []),
      ]),
    ].sort();
    for (const id of ownerIds) await lockEntity(tx, `account-profile:${id}`);
    for (const id of ownerIds)
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${id} FOR UPDATE`;
  }
  // Lock all Tutor records before Tutee records (each sorted) to prevent cross-batch deadlock.
  const tutorIds = [
    ...new Set(
      initial.flatMap((record) => (record.tutorId ? [record.tutorId] : [])),
    ),
  ].sort();
  const tuteeIds = [
    ...new Set(
      initial.flatMap((record) => (record.tuteeId ? [record.tuteeId] : [])),
    ),
  ].sort();
  for (const tutorId of tutorIds) {
    await lockEntity(tx, `tutor:${tutorId}`);
    await tx.$queryRaw`SELECT id FROM "Tutor" WHERE id=${tutorId} FOR UPDATE`;
  }
  for (const tuteeId of tuteeIds) {
    await lockEntity(tx, `tutee:${tuteeId}`);
    await tx.$queryRaw`SELECT id FROM "Tutee" WHERE id=${tuteeId} FOR UPDATE`;
  }
  for (const record of initial) {
    await lockEntity(tx, `historical-academic:${record.recordId}`);
  }
}

/** Atomic validation and append-only audit share the caller's approval transaction.
 * Original evidence, enrollment grades, current academic profiles and ownership are untouched. */
export async function applyHistoricalCorrections(
  db: DomainDb,
  actorId: string,
  value: z.infer<typeof historicalApplyInput>,
) {
  const { ticket, ...input } = historicalApplyInput.parse(value);
  verifyHistoricalPreview(input, ticket);
  return inTransaction(db, async (tx) => {
    await lockHistoricalCorrections(tx, input, actorId);
    const actor = await tx.user.findUniqueOrThrow({ where: { id: actorId } });
    if (
      actor.suspendedAt ||
      actor.mergedIntoId ||
      actor.recoveryVoidedAt ||
      !["ADMIN", "HEAD"].includes(actor.role)
    )
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "HISTORICAL_MANAGER_REQUIRED",
      });
    const records = await previewHistoricalCorrectionsInTransaction(tx, input);
    // Validate the entire batch before writing its first row. Transaction rollback also
    // covers late constraints/audit failures, including execution inside an approval.
    for (const record of records) {
      await tx.historicalAcademicRecord.upsert({
        where: { id: record.recordId },
        update: {},
        create: {
          id: record.recordId,
          tuteeId: record.tuteeId,
          tutorId: record.tutorId,
          ...record.original,
        },
      });
      await tx.historicalAcademicCorrection.create({
        data: {
          recordId: record.recordId,
          revision: record.revision + 1,
          ...record.proposed,
          evidence: record.evidence,
          reason: record.reason,
          actorId,
          actorName: actor.name ?? actor.username ?? actorId,
          approvalId: approvalScope.getStore() ?? null,
          method: input.method,
          before: record.current,
        },
      });
    }
    await tx.auditLog.create({
      data: {
        userId: actorId,
        userName: actor.name ?? actor.username ?? actorId,
        entity: "HistoricalAcademicRecord",
        operation: "historicalAcademics.correctBatch",
        action: "Corrected historical academic evidence",
        approvalId: approvalScope.getStore(),
        details: {
          recordIds: records.map((row) => row.recordId),
          method: input.method,
          count: records.length,
        },
      },
    });
    return { count: records.length };
  });
}
