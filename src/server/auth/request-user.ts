import { AsyncLocalStorage } from "node:async_hooks";
import { cache } from "react";
import type {
  CrewStatus,
  Prisma,
  Role,
  TutorStatus,
} from "../../../generated/prisma";
import { db } from "~/server/db";
import { isLivePrismaClient } from "~/server/db-scope";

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

type RequestUserPayload = Prisma.UserGetPayload<{
  select: typeof REQUEST_USER_SELECT;
}>;

/**
 * Request-scoped live User lookup deduplicated via `React.cache`.
 *
 * Never cached across HTTP requests: every request hits PostgreSQL once on the
 * first call (`auth()` or layout guard) and reuses that exact live snapshot
 * across `RootLayout`, workspace layouts, headers, and page guards — cutting
 * 2–4 redundant sequential `User` primary-key round-trips per SSR navigation to 1.
 */
export const getRequestUser = cache(
  async (userId: string): Promise<RequestUserPayload | null> => {
    if (typeof db?.user?.findUnique !== "function") return null;
    if (isLivePrismaClient(db)) {
      // Single LEFT JOIN replaces Prisma's 3-query relation hydrate (User +
      // SchoolDeparture + Tutor) on every authenticated SSR/tRPC request.
      const rows = await db.$queryRaw<
        Array<{
          id: string;
          name: string | null;
          email: string;
          username: string | null;
          role: Role;
          emailVerifiedAt: Date | null;
          mustChangePassword: boolean;
          tuteeMember: boolean;
          studentId: string | null;
          tutorId: string | null;
          tutorAccessRevoked: boolean;
          crewStatus: CrewStatus | null;
          canTranslate: boolean;
          suspendedAt: Date | null;
          mergedIntoId: string | null;
          recoveryVoidedAt: Date | null;
          sessionVersion: number;
          historyAccessRevision: number;
          sdUserId: string | null;
          sdReason: string | null;
          sdEffectiveAt: Date | null;
          sdConfirmedAt: Date | null;
          sdConfirmedById: string | null;
          sdSource: string | null;
          sdRevision: number | null;
          sdObserverRevoked: boolean | null;
          sdTutorDerived: boolean | null;
          tutorJoinId: string | null;
          tutorUsername: string | null;
          tutorStatus: TutorStatus | null;
        }>
      >`
        SELECT
          u.id,
          u.name,
          u.email,
          u.username,
          u.role,
          u."emailVerifiedAt",
          u."mustChangePassword",
          u."tuteeMember",
          u."studentId",
          u."tutorId",
          u."tutorAccessRevoked",
          u."crewStatus",
          u."canTranslate",
          u."suspendedAt",
          u."mergedIntoId",
          u."recoveryVoidedAt",
          u."sessionVersion",
          u."historyAccessRevision",
          sd."userId" AS "sdUserId",
          sd.reason AS "sdReason",
          sd."effectiveAt" AS "sdEffectiveAt",
          sd."confirmedAt" AS "sdConfirmedAt",
          sd."confirmedById" AS "sdConfirmedById",
          sd.source AS "sdSource",
          sd.revision AS "sdRevision",
          sd."observerRevoked" AS "sdObserverRevoked",
          sd."tutorDerived" AS "sdTutorDerived",
          t.id AS "tutorJoinId",
          t.username AS "tutorUsername",
          t.status AS "tutorStatus"
        FROM "User" u
        LEFT JOIN "SchoolDeparture" sd ON sd."userId" = u.id
        LEFT JOIN "Tutor" t ON t.id = u."tutorId"
        WHERE u.id = ${userId}
        LIMIT 1
      `;
      const row = rows[0];
      if (!row) return null;
      return {
        id: row.id,
        name: row.name,
        email: row.email,
        username: row.username,
        role: row.role,
        emailVerifiedAt: row.emailVerifiedAt,
        mustChangePassword: row.mustChangePassword,
        tuteeMember: row.tuteeMember,
        studentId: row.studentId,
        tutorId: row.tutorId,
        tutorAccessRevoked: row.tutorAccessRevoked,
        crewStatus: row.crewStatus,
        canTranslate: row.canTranslate,
        suspendedAt: row.suspendedAt,
        mergedIntoId: row.mergedIntoId,
        recoveryVoidedAt: row.recoveryVoidedAt,
        sessionVersion: row.sessionVersion,
        historyAccessRevision: row.historyAccessRevision,
        schoolDeparture:
          row.sdUserId !== null &&
          row.sdConfirmedAt !== null &&
          row.sdSource !== null &&
          row.sdRevision !== null &&
          row.sdObserverRevoked !== null &&
          row.sdTutorDerived !== null
            ? {
                userId: row.sdUserId,
                reason: row.sdReason,
                effectiveAt: row.sdEffectiveAt,
                confirmedAt: row.sdConfirmedAt,
                confirmedById: row.sdConfirmedById,
                source: row.sdSource,
                revision: row.sdRevision,
                observerRevoked: row.sdObserverRevoked,
                tutorDerived: row.sdTutorDerived,
              }
            : null,
        tutor:
          row.tutorJoinId !== null && row.tutorStatus !== null
            ? {
                id: row.tutorJoinId,
                username: row.tutorUsername,
                status: row.tutorStatus,
              }
            : null,
      };
    }
    return db.user.findUnique({
      where: { id: userId },
      select: REQUEST_USER_SELECT,
    });
  },
);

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
