import { AsyncLocalStorage } from "node:async_hooks";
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

export type RequestUserRow = NonNullable<
  Awaited<ReturnType<typeof getRequestUser>>
>;

/**
 * Server-only request-scoped capture for transferring the verified `REQUEST_USER_SELECT`
 * row from Auth.js's `jwt` callback into `createTRPCContext` without serializing it
 * into cookies, sessions, or client headers.
 */
const requestUserCaptureScope = new AsyncLocalStorage<
  Map<string, RequestUserRow>
>();

/** Per-RSC-render companion store so when a parent Server Component layout calls
 * `auth()` first (and `React.cache` short-circuits `auth()` inside `createTRPCContext`),
 * `createTRPCContext` can still reuse that exact verified row within the same render.
 * In Route Handlers and Vitest, `React.cache` does not persist across calls. */
const getRscVerifiedUsers = cache(() => new Map<string, RequestUserRow>());

export function recordVerifiedRequestUser(user: RequestUserRow): void {
  requestUserCaptureScope.getStore()?.set(user.id, user);
  getRscVerifiedUsers().set(user.id, user);
}

export async function runWithRequestUserCapture<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; getVerifiedUser: (userId: string) => RequestUserRow | undefined }> {
  const captured = new Map<string, RequestUserRow>();
  const result = await requestUserCaptureScope.run(captured, fn);
  return {
    result,
    getVerifiedUser: (userId: string) =>
      captured.get(userId) ?? getRscVerifiedUsers().get(userId),
  };
}
