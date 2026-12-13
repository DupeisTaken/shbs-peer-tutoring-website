/** These are the only management operations that can introduce a tutor/course assignment. */
export const assignmentOperations = [
  "admin.createPairing",
  "admin.updatePairing",
  "admin.assignSignup",
  "admin.assignTuteeToTutor",
  "studentWorkflow.assign",
] as const;
export type AssignmentOperation = (typeof assignmentOperations)[number];
export const isAssignmentOperation = (
  value: string,
): value is AssignmentOperation =>
  assignmentOperations.some((operation) => operation === value);

export type QualificationOption = {
  id: string;
  englishName: string;
  /** Existing projected handle is display-only; assignment authority still uses IDs. */
  username?: string | null;
};
export type RecordedGrant = { tutorId: string; subjectId: string };

/** A roster tutor need not have a login. When linked to an account, revoked,
 * Viewer-only, suspended, retired, recovery-voided, or departed accounts cannot
 * receive new assignments merely because Tutor.status remains ACTIVE. */
export function isAssignableTutor(tutor: {
  status: string;
  user?: {
    role?: string | null;
    tutorAccessRevoked: boolean;
    suspendedAt?: Date | string | null;
    mergedIntoId?: string | null;
    recoveryVoidedAt?: Date | string | null;
    schoolDeparture?: { reason?: string | null } | null;
  } | null;
}) {
  if (tutor.status !== "ACTIVE") return false;
  const user = tutor.user;
  if (!user) return true;
  return (
    !user.tutorAccessRevoked &&
    user.role !== "VIEWER" &&
    !user.suspendedAt &&
    !user.mergedIntoId &&
    !user.recoveryVoidedAt &&
    !user.schoolDeparture?.reason
  );
}

/** Grants have already been filtered to approved sources by the server. Never infer rank. */
export function groupAssignmentTutors<T extends QualificationOption>(
  tutors: T[],
  subjectId: string | string[],
  grants: RecordedGrant[],
) {
  // Interview panels may cover any requested subject; assignment callers still
  // pass one exact subject. Only explicit approved grants establish either match.
  const subjects = new Set(Array.isArray(subjectId) ? subjectId : [subjectId]);
  const qualifiedIds = new Set(
    grants.filter((g) => subjects.has(g.subjectId)).map((g) => g.tutorId),
  );
  return {
    qualified: tutors.filter((tutor) => qualifiedIds.has(tutor.id)),
    unqualified: tutors.filter((tutor) => !qualifiedIds.has(tutor.id)),
  };
}

/** Stable identity includes the complete assignment, including schedule and request version.
 * Confirmation tokens are evidence, not part of the assignment being acknowledged. */
export function assignmentIdentity(value: unknown): string {
  const normalize = (item: unknown): unknown => {
    if (item instanceof Date) return item.toISOString();
    if (Array.isArray(item)) return item.map(normalize);
    if (item && typeof item === "object")
      return Object.fromEntries(
        Object.entries(item)
          .filter(
            ([key, val]) =>
              !["ticket", "overrideTicket"].includes(key) && val !== undefined,
          )
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, val]) => [key, normalize(val)]),
      );
    return item;
  };
  return JSON.stringify(normalize(value));
}
