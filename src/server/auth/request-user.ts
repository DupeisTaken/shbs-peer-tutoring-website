import { cache } from "react";
import { db } from "~/server/db";

/**
 * Superset of lightweight account fields needed by `auth()`, workspace layouts,
 * navigation switchers, and portal access guards during a single SSR request.
 */
export const REQUEST_USER_SELECT = {
  id: true,
  name: true,
  email: true,
  username: true,
  role: true,
  emailVerifiedAt: true,
  mustChangePassword: true,
  tuteeMember: true,
  studentId: true,
  tutorId: true,
  tutorAccessRevoked: true,
  crewStatus: true,
  canTranslate: true,
  suspendedAt: true,
  mergedIntoId: true,
  recoveryVoidedAt: true,
  sessionVersion: true,
  historyAccessRevision: true,
  schoolDeparture: true,
  tutor: { select: { id: true, username: true, status: true } },
} as const;

/**
 * Request-scoped live User lookup deduplicated via `React.cache`.
 *
 * Never cached across HTTP requests: every request hits PostgreSQL once on the
 * first call (`auth()` or layout guard) and reuses that exact live snapshot
 * across `RootLayout`, workspace layouts, headers, and page guards — cutting
 * 2–4 redundant sequential `User` primary-key round-trips per SSR navigation to 1.
 */
export const getRequestUser = cache(async (userId: string) => {
  if (typeof db?.user?.findUnique !== "function") return null;
  return db.user.findUnique({
    where: { id: userId },
    select: REQUEST_USER_SELECT,
  });
});
