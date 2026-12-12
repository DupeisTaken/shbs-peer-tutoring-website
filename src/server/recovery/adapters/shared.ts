import { TRPCError } from "@trpc/server";
import type { Prisma } from "../../../../generated/prisma";
import type { TransactionDb } from "~/server/transactions";
import { participantSourceRestrictions } from "~/server/participant-source-restrictions";
import { preservedRecoveryChange } from "../independent-changes";
import type { CheckpointJournalChange } from "../checkpoint-contract";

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
      ? await tx.tutor.findUniqueOrThrow({
          where: { id: sourceId },
          select: { id: true, personId: true, historyIdentityRevision: true },
        })
      : await tx.tutee.findUniqueOrThrow({
          where: { id: sourceId },
          select: { id: true, personId: true, historyIdentityRevision: true },
        });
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
