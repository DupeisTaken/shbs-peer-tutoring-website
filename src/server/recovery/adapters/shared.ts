import { TRPCError } from "@trpc/server";
import { z } from "zod";
import type { Prisma } from "../../../../generated/prisma";
import type { TransactionDb } from "~/server/transactions";
import { participantSourceRestrictions } from "~/server/participant-source-restrictions";
import { preservedRecoveryChange } from "../independent-changes";
import type { CheckpointJournalChange } from "../checkpoint-contract";

const combineTransfersSchema = z.array(
  z.object({
    entity: z.enum(["Tutor", "Tutee"]),
    recordId: z.string(),
    sourceUserId: z.string(),
    readerUserId: z.string(),
  }),
);

export function fieldsOnly(
  change: CheckpointJournalChange,
  entity: string,
  allowed: readonly string[],
) {
  return (
    change.entity === entity &&
    change.operation === "UPDATE" &&
    Array.isArray(change.changedFields) &&
    change.changedFields.length > 0 &&
    change.changedFields.every(
      (field) => typeof field === "string" && allowed.includes(field),
    )
  );
}

const DISBANDED_RELEASE_FIELDS = [
  "groupId",
  "scheduleConfirmed",
  "roomId",
  "roomNeedsAssignment",
  "roomShortageKey",
  "roomVersion",
] as const;

/** `releaseDisbandedPairingReservations` journals Pairing UPDATEs that only clear
 * the schedule/room/group of an emptied assignment, plus DELETEs of the empty
 * PairingGroup. Callers still require the change to belong to the causal event.
 * Restoring membership afterwards fails closed on the changed schedule hash, so
 * accepting the release never silently re-reserves a room or slot. */
export function disbandedReservationRelease(
  change: CheckpointJournalChange,
  capturedPairingIds?: ReadonlySet<string>,
) {
  if (change.entity === "PairingGroup") {
    const before =
      change.before && typeof change.before === "object" && !Array.isArray(change.before)
        ? change.before
        : null;
    return (
      change.operation === "DELETE" &&
      (!capturedPairingIds ||
        (typeof before?.primaryPairingId === "string" &&
          capturedPairingIds.has(before.primaryPairingId)))
    );
  }
  if (!fieldsOnly(change, "Pairing", DISBANDED_RELEASE_FIELDS)) return false;
  const after =
    change.after && typeof change.after === "object" && !Array.isArray(change.after)
      ? change.after
      : null;
  return (
    !!after &&
    after.groupId === null &&
    after.scheduleConfirmed === false &&
    after.roomId === null &&
    after.roomNeedsAssignment === false &&
    after.roomShortageKey === null
  );
}
/** These facts remain live. Preserving them never grants access or copies a
 * signature; current eligibility is separately checked before activation. */
export function preservedCheckpointChange(change: CheckpointJournalChange) {
  if (change.entity === "ApprovalRequest") return true;
  if (preservedRecoveryChange(change)) return true;
  if (
    fieldsOnly(change, "User", [
      "tutorAccessRevoked",
      "sessionVersion",
      "refreshAuthorityRevision",
      "suspendedAt",
      "suspendedReason",
    ])
  )
    return true;
  if (
    change.operation === "INSERT" &&
    [
      "PolicyAcceptance",
      "AcademicConfirmation",
      "HistoricalAcademicRecord",
      "SchoolDepartureEvent",
    ].includes(change.entity)
  )
    return true;
  if (
    fieldsOnly(change, "AcademicProfile", [
      "status",
      "gradeLevel",
      "schoolYear",
      "confirmedAt",
      "reconfirmRequired",
      "updatedAt",
    ])
  )
    return true;
  if (
    change.entity === "AccountEmail" &&
    ["INSERT", "DELETE"].includes(change.operation)
  )
    return true;
  if (change.entity === "StudentActionConfirmation")
    return (
      ["INSERT", "DELETE"].includes(change.operation) ||
      fieldsOnly(change, "StudentActionConfirmation", ["usedAt", "expiresAt"])
    );
  return false;
}
export async function eligibilityBlocker(
  work: () => Promise<unknown>,
): Promise<string | null> {
  try {
    await work();
    return null;
  } catch (error) {
    if (
      error instanceof TRPCError &&
      ["FORBIDDEN", "PRECONDITION_FAILED", "BAD_REQUEST", "CONFLICT"].includes(
        error.code,
      )
    )
      return error.message;
    throw error;
  }
}

/** Exact sources own restoration. Person metadata supplies a monotonic conflict
 * fence, never additional accounts, participants, consent or history authority. */
export async function participantIdentity(
  tx: TransactionDb,
  kind: "TUTOR" | "TUTEE",
  sourceId: string,
) {
  const source =
    kind === "TUTOR"
      ? await tx.tutor.findUnique({
          where: { id: sourceId },
          select: { id: true, personId: true, historyIdentityRevision: true },
        })
      : await tx.tutee.findUnique({
          where: { id: sourceId },
          select: { id: true, personId: true, historyIdentityRevision: true },
        });
  if (!source) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: kind === "TUTOR" ? "Tutor not found." : "Tutee not found.",
    });
  }
  const direct = await tx.user.findMany({
    where: kind === "TUTOR" ? { tutorId: sourceId } : { studentId: sourceId },
    select: { id: true },
    orderBy: { id: "asc" },
  });
  const retained =
    kind === "TUTOR"
      ? await tx.tutorProfileOwnership.findUnique({
          where: { tutorId: sourceId },
          select: { userId: true },
        })
      : await tx.studentProfileOwnership.findUnique({
          where: { tuteeId: sourceId },
          select: { userId: true },
        });
  const person = source.personId
    ? await tx.person.findUnique({
        where: { id: source.personId },
        select: {
          id: true,
          revision: true,
          mergedIntoId: true,
          primaryUserId: true,
          resolutionState: true,
        },
      })
    : null;
  const ownerIds = [
    ...new Set([
      ...direct.map((owner) => owner.id),
      ...(retained ? [retained.userId] : []),
    ]),
  ].sort();
  const owners = await tx.user.findMany({
    where: { id: { in: ownerIds } },
    select: {
      id: true,
      role: true,
      tutorId: true,
      studentId: true,
      tuteeMember: true,
      mergedIntoId: true,
      suspendedAt: true,
      tutorAccessRevoked: true,
      recoveryVoidedAt: true,
      sessionVersion: true,
      academicProfile: {
        select: {
          status: true,
          gradeLevel: true,
          schoolYear: true,
          reconfirmRequired: true,
          confirmedAt: true,
        },
      },
      schoolDeparture: {
        select: { reason: true, revision: true, observerRevoked: true },
      },
    },
    orderBy: { id: "asc" },
  });
  // Retired original-source accounts restrict participation only. They never
  // become owners, authorize consent or change captured ownership bindings.
  const sourceRestrictions = await participantSourceRestrictions(tx, kind, sourceId);
  return {
    binding: { source, direct, retained, person },
    owners,
    ownerIds,
    sourceRestrictions,
  };
}

export type ParticipantIdentityResult = Awaited<
  ReturnType<typeof participantIdentity>
>;

/** Batched equivalent of `participantIdentity` that preserves the exact binding,
 * owner, and source-restriction shape in O(1) queries instead of N+1 loops. */
export async function participantIdentitiesBatch(
  tx: TransactionDb,
  kind: "TUTOR" | "TUTEE",
  ids: readonly string[],
): Promise<Map<string, ParticipantIdentityResult>> {
  const uniqueIds = [...new Set(ids)];
  const result = new Map<string, ParticipantIdentityResult>();
  if (uniqueIds.length === 0) return result;

  const entity = kind === "TUTOR" ? "Tutor" : "Tutee";
  const [sources, directUsers, retainedRows, overrides, receipts] =
    await Promise.all([
      kind === "TUTOR"
        ? tx.tutor.findMany({
            where: { id: { in: uniqueIds } },
            select: {
              id: true,
              personId: true,
              historyIdentityRevision: true,
            },
          })
        : tx.tutee.findMany({
            where: { id: { in: uniqueIds } },
            select: {
              id: true,
              personId: true,
              historyIdentityRevision: true,
            },
          }),
      tx.user.findMany({
        where:
          kind === "TUTOR"
            ? { tutorId: { in: uniqueIds } }
            : { studentId: { in: uniqueIds } },
        select: { id: true, tutorId: true, studentId: true },
        orderBy: { id: "asc" },
      }),
      kind === "TUTOR"
        ? tx.tutorProfileOwnership.findMany({
            where: { tutorId: { in: uniqueIds } },
            select: { tutorId: true, userId: true, revision: true },
          })
        : tx.studentProfileOwnership.findMany({
            where: { tuteeId: { in: uniqueIds } },
            select: { tuteeId: true, userId: true, revision: true },
          }),
      tx.historyRowOwnership.findMany({
        where: { entity, recordId: { in: uniqueIds } },
      }),
      tx.personCombineReceipt.findMany({
        select: { id: true, ownershipTransfers: true },
        orderBy: { id: "asc" },
      }),
    ]);

  const sourceById = new Map(sources.map((row) => [row.id, row]));
  for (const sourceId of uniqueIds) {
    if (!sourceById.has(sourceId)) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: kind === "TUTOR" ? "Tutor not found." : "Tutee not found.",
      });
    }
  }

  const personIds = [
    ...new Set(
      sources
        .map((row) => row.personId)
        .filter((personId): personId is string => personId !== null),
    ),
  ];
  const persons =
    personIds.length > 0
      ? await tx.person.findMany({
          where: { id: { in: personIds } },
          select: {
            id: true,
            revision: true,
            mergedIntoId: true,
            primaryUserId: true,
            resolutionState: true,
          },
        })
      : [];
  const personById = new Map(persons.map((row) => [row.id, row]));

  const directBySourceId = new Map<string, Array<{ id: string }>>();
  for (const user of directUsers) {
    const key = kind === "TUTOR" ? user.tutorId : user.studentId;
    if (!key) continue;
    const list = directBySourceId.get(key);
    if (list) list.push({ id: user.id });
    else directBySourceId.set(key, [{ id: user.id }]);
  }

  const retainedBySourceId = new Map<
    string,
    { userId: string; revision: number }
  >();
  for (const row of retainedRows) {
    const key =
      "tutorId" in row ? row.tutorId : (row as { tuteeId: string }).tuteeId;
    retainedBySourceId.set(key, { userId: row.userId, revision: row.revision });
  }

  const overrideBySourceId = new Map(
    overrides.map((row) => [row.recordId, row]),
  );

  const idSet = new Set(uniqueIds);
  const receiptsBySourceId = new Map<
    string,
    Array<{ id: string; sourceUserIds: string[] }>
  >();
  for (const receipt of receipts) {
    const parsedTransfers = combineTransfersSchema.parse(
      receipt.ownershipTransfers,
    );
    const matchedByRecord = new Map<string, string[]>();
    for (const row of parsedTransfers) {
      if (row.entity !== entity || !idSet.has(row.recordId)) continue;
      const list = matchedByRecord.get(row.recordId);
      if (list) list.push(row.sourceUserId);
      else matchedByRecord.set(row.recordId, [row.sourceUserId]);
    }
    for (const [recordId, sourceUserIds] of matchedByRecord) {
      const list = receiptsBySourceId.get(recordId);
      if (list) list.push({ id: receipt.id, sourceUserIds });
      else receiptsBySourceId.set(recordId, [{ id: receipt.id, sourceUserIds }]);
    }
  }

  const ownerIdsBySourceId = new Map<string, string[]>();
  const sourceUserIdsBySourceId = new Map<string, string[]>();
  const allUserIds = new Set<string>();

  for (const sourceId of uniqueIds) {
    const direct = directBySourceId.get(sourceId) ?? [];
    const retainedRow = retainedBySourceId.get(sourceId) ?? null;
    const override = overrideBySourceId.get(sourceId) ?? null;
    const matchedReceipts = receiptsBySourceId.get(sourceId) ?? [];

    const ownerIds = [
      ...new Set([
        ...direct.map((owner) => owner.id),
        ...(retainedRow ? [retainedRow.userId] : []),
      ]),
    ].sort();
    ownerIdsBySourceId.set(sourceId, ownerIds);
    for (const userId of ownerIds) allUserIds.add(userId);

    const directSingle = direct[0] ?? null;
    const sourceUserIds = [
      ...new Set([
        ...(override?.sourceUserIds ?? []),
        ...matchedReceipts.flatMap((r) => r.sourceUserIds),
        ...(retainedRow ? [retainedRow.userId] : []),
        ...(directSingle ? [directSingle.id] : []),
      ]),
    ].sort();
    sourceUserIdsBySourceId.set(sourceId, sourceUserIds);
    for (const userId of sourceUserIds) allUserIds.add(userId);
  }

  const allUsers =
    allUserIds.size > 0
      ? await tx.user.findMany({
          where: { id: { in: [...allUserIds] } },
          select: {
            id: true,
            role: true,
            tutorId: true,
            studentId: true,
            tuteeMember: true,
            mergedIntoId: true,
            suspendedAt: true,
            tutorAccessRevoked: true,
            recoveryVoidedAt: true,
            sessionVersion: true,
            academicProfile: {
              select: {
                status: true,
                gradeLevel: true,
                schoolYear: true,
                reconfirmRequired: true,
                confirmedAt: true,
              },
            },
            schoolDeparture: {
              select: { reason: true, revision: true, observerRevoked: true },
            },
          },
          orderBy: { id: "asc" },
        })
      : [];
  const userById = new Map(allUsers.map((row) => [row.id, row]));
  const userOrderIndex = new Map(allUsers.map((row, idx) => [row.id, idx]));

  for (const sourceId of uniqueIds) {
    const source = sourceById.get(sourceId)!;
    const direct = directBySourceId.get(sourceId) ?? [];
    const retainedRow = retainedBySourceId.get(sourceId) ?? null;
    const retained = retainedRow ? { userId: retainedRow.userId } : null;
    const person = source.personId
      ? (personById.get(source.personId) ?? null)
      : null;
    const ownerIds = ownerIdsBySourceId.get(sourceId) ?? [];
    const owners = ownerIds
      .map((userId) => userById.get(userId))
      .filter((row): row is NonNullable<typeof row> => Boolean(row))
      .sort(
        (a, b) =>
          (userOrderIndex.get(a.id) ?? 0) - (userOrderIndex.get(b.id) ?? 0),
      );

    const override = overrideBySourceId.get(sourceId) ?? null;
    const matchedReceipts = receiptsBySourceId.get(sourceId) ?? [];
    const sourceUserIds = sourceUserIdsBySourceId.get(sourceId) ?? [];
    const accounts = sourceUserIds
      .map((userId) => userById.get(userId))
      .filter((row): row is NonNullable<typeof row> => Boolean(row))
      .sort(
        (a, b) =>
          (userOrderIndex.get(a.id) ?? 0) - (userOrderIndex.get(b.id) ?? 0),
      )
      .map((account) => ({
        id: account.id,
        suspendedAt: account.suspendedAt,
        recoveryVoidedAt: account.recoveryVoidedAt,
        schoolDeparture: account.schoolDeparture,
      }));
    const blockers: {
      userId: string;
      reason: "MISSING_SOURCE" | "SUSPENDED" | "VOIDED" | "SCHOOL_DEPARTURE";
    }[] = [];
    for (const userId of sourceUserIds) {
      const account = userById.get(userId);
      if (!account) {
        blockers.push({ userId, reason: "MISSING_SOURCE" });
        continue;
      }
      if (account.suspendedAt) blockers.push({ userId, reason: "SUSPENDED" });
      if (account.recoveryVoidedAt) blockers.push({ userId, reason: "VOIDED" });
      if (account.schoolDeparture?.reason)
        blockers.push({ userId, reason: "SCHOOL_DEPARTURE" });
    }
    const sourceRestrictions: ParticipantIdentityResult["sourceRestrictions"] =
      {
        kind,
        sourceId,
        sourceUserIds,
        ownershipRevision: override?.revision ?? null,
        retained: retainedRow
          ? { userId: retainedRow.userId, revision: retainedRow.revision }
          : null,
        direct: direct[0] ?? null,
        receiptIds: matchedReceipts.map((row) => row.id),
        accounts,
        blockers,
      };
    result.set(sourceId, {
      binding: { source, direct, retained, person },
      owners,
      ownerIds,
      sourceRestrictions,
    });
  }

  return result;
}

/** Refresh may reverse only its own exactly captured graduation. All other
 * original-source restrictions still require their owning workflow. */
export function recoverySourceRestrictionBlockers(
  evidence: Awaited<ReturnType<typeof participantSourceRestrictions>>,
  reversedDepartureUserIds: readonly string[] = [],
) {
  const unresolved = evidence.blockers.some(
    (blocker) =>
      !(
        blocker.reason === "SCHOOL_DEPARTURE" &&
        reversedDepartureUserIds.includes(blocker.userId) &&
        evidence.accounts.find((account) => account.id === blocker.userId)
          ?.schoolDeparture?.reason === "GRADUATED"
      ),
  );
  return unresolved
    ? [
        "Resolve this participant source's original account suspension or school departure through its owning workflow before restoring participation.",
      ]
    : [];
}
export function snapshotObject(value: Prisma.JsonValue) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "Unsupported checkpoint snapshot.",
    });
  return value;
}
