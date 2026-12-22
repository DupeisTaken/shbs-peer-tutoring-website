import type { DomainDb } from "~/server/transactions";
import { findSchoolHoursTutorLinkConflict } from "~/server/school-hours";

export type TutorEmailClaimBlocker =
  | "LINKED_TO_OTHER_USER"
  | "RETAINED_BY_OTHER_USER"
  | "HISTORY_OWNED_BY_OTHER_USER"
  | "ACTIVE_CONSOLIDATION_SOURCE"
  | "SCHOOL_HOURS_ACCOUNT_KEY_CONFLICT";

export interface TutorEmailClaimEvidence {
  linkedUserId: string | null;
  retainedOwnerUserId: string | null;
  /** `undefined` when no HistoryRowOwnership row exists; `{ readerUserId }` when a row exists (including quarantined `readerUserId: null`). */
  historyOwnership: { readerUserId: string | null } | null;
  activeConsolidation: boolean;
  schoolHoursConflict?: boolean;
}

/**
 * Pure ownership and consolidation boundary check for claiming an email-matched Tutor row.
 * Email is only a legacy linking hint: an existing live link, retained ownership,
 * reviewed history ownership/quarantine, or an active operational consolidation
 * takes precedence over email matching.
 */
export function tutorEmailClaimBlocker(
  userId: string,
  evidence: TutorEmailClaimEvidence,
): TutorEmailClaimBlocker | null {
  if (evidence.linkedUserId && evidence.linkedUserId !== userId) {
    return "LINKED_TO_OTHER_USER";
  }
  if (evidence.retainedOwnerUserId && evidence.retainedOwnerUserId !== userId) {
    return "RETAINED_BY_OTHER_USER";
  }
  if (
    evidence.historyOwnership &&
    evidence.historyOwnership.readerUserId !== userId
  ) {
    return "HISTORY_OWNED_BY_OTHER_USER";
  }
  if (evidence.activeConsolidation) {
    return "ACTIVE_CONSOLIDATION_SOURCE";
  }
  if (evidence.schoolHoursConflict) {
    return "SCHOOL_HOURS_ACCOUNT_KEY_CONFLICT";
  }
  return null;
}

/** Check whether `userId` is permitted to claim an email-matched `Tutor` row. */
export async function checkTutorEmailClaim(
  db: DomainDb,
  userId: string,
  tutor: {
    id: string;
    user: { id: string } | null;
    retainedOwner: { userId: string } | null;
  },
): Promise<TutorEmailClaimBlocker | null> {
  const early = tutorEmailClaimBlocker(userId, {
    linkedUserId: tutor.user?.id ?? null,
    retainedOwnerUserId: tutor.retainedOwner?.userId ?? null,
    historyOwnership: null,
    activeConsolidation: false,
  });
  if (early) return early;

  // Email is only a legacy linking hint. Reviewed ownership/quarantine and an
  // operational successor take precedence; never follow a successor to claim it.
  const ownership = await db.historyRowOwnership.findUnique({
    where: { entity_recordId: { entity: "Tutor", recordId: tutor.id } },
    select: { readerUserId: true },
  });
  if (ownership && ownership.readerUserId !== userId) {
    return "HISTORY_OWNED_BY_OTHER_USER";
  }
  const consolidation = await db.participantConsolidation.findUnique({
    where: { kind_sourceId: { kind: "TUTOR", sourceId: tutor.id } },
    select: { active: true },
  });
  if (consolidation?.active) {
    return "ACTIVE_CONSOLIDATION_SOURCE";
  }
  const schoolHoursConflict = await findSchoolHoursTutorLinkConflict(db, {
    userId,
    tutorId: tutor.id,
  });
  return schoolHoursConflict ? "SCHOOL_HOURS_ACCOUNT_KEY_CONFLICT" : null;
}

/** Public student signup proves email ownership, not permission to claim a legacy tutor profile. */
export async function resolveTutorLink(
  db: DomainDb,
  userId: string,
  email: string | null,
) {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: {
      role: true,
      tutorId: true,
      emailVerifiedAt: true,
      tutorAccessRevoked: true,
      suspendedAt: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
    },
  });
  if (
    !user ||
    user.suspendedAt != null ||
    user.mergedIntoId != null ||
    user.recoveryVoidedAt != null ||
    user.tutorAccessRevoked
  )
    return null;
  const normalizedEmail =
    typeof email === "string" && email.trim().length > 0
      ? email.trim().toLowerCase()
      : null;
  if (
    user.tutorId ||
    !normalizedEmail ||
    !user.emailVerifiedAt ||
    user.role !== "TUTOR"
  )
    return user.tutorId ?? null;
  const matches = await db.tutor.findMany({
    where: { email: { equals: normalizedEmail, mode: "insensitive" } },
    select: {
      id: true,
      user: { select: { id: true } },
      retainedOwner: { select: { userId: true } },
    },
  });
  if (matches.length !== 1) return null;
  const tutor = matches[0]!;
  const blocker = await checkTutorEmailClaim(db, userId, tutor);
  return blocker ? null : tutor.id;
}
