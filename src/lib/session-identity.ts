const ACCESS_BOUNDARY_KEYS = [
  "suspended",
  "departed",
  "observerRevoked",
  "crewStatus",
  "canTranslate",
  "tuteeMember",
  "mustChangePassword",
  "emailVerified",
] as const;

/** Server-owned access/credential generations and live access-boundary state
 * partition private cached data, even when a corrected or restricted account keeps
 * the same role. Display changes do not remount forms. */
export function sessionIdentity(session: unknown): string {
  if (!session || typeof session !== "object" || !("user" in session))
    return "anonymous";
  const user = session.user;
  if (
    !user ||
    typeof user !== "object" ||
    !("id" in user) ||
    typeof user.id !== "string"
  )
    return "anonymous";
  const record = session as Record<string, unknown>;
  const tuple: unknown[] = [
    user.id,
    "role" in record ? record.role : null,
    "tutorId" in record ? record.tutorId : null,
    "sessionVersion" in record ? record.sessionVersion : null,
    "historyAccessRevision" in record ? record.historyAccessRevision : 0,
  ];
  const hasAccessBoundary = ACCESS_BOUNDARY_KEYS.some(
    (key) => record[key] !== undefined,
  );
  if (hasAccessBoundary) {
    tuple.push(
      Boolean(record.suspended),
      Boolean(record.departed),
      Boolean(record.observerRevoked),
      typeof record.crewStatus === "string" ? record.crewStatus : null,
      Boolean(record.canTranslate),
      Boolean(record.tuteeMember),
      Boolean(record.mustChangePassword),
      Boolean(record.emailVerified),
    );
  }
  return JSON.stringify(tuple);
}
