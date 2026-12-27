import { isLivePrismaClient } from "~/server/db-scope";
import { inTransaction, type DomainDb } from "~/server/transactions";
import { TRPCError } from "@trpc/server";
import { isSessionAbsoluteExpired, type Role } from "./config";
import { hashPasswordAsync } from "./password";
import { newPasswordLengthError } from "../../lib/password-contract";

export type ScheduleEventsAccessStatus = "ok" | "unauthorized" | "forbidden";

export interface ScheduleEventsAccessAccount {
  sessionVersion: number;
  historyAccessRevision: number;
  mergedIntoId: string | null;
  recoveryVoidedAt: Date | null;
  suspendedAt: Date | null;
  mustChangePassword: boolean;
  emailVerifiedAt: Date | null;
  role: string;
  tutorId?: string | null;
  tutorAccessRevoked?: boolean;
  tutor?: { status: string } | null;
  tuteeMember?: boolean;
  schoolDeparture?: { reason: string | null } | null;
}

export interface ScheduleEventsSessionResult {
  status: ScheduleEventsAccessStatus;
  isStaff: boolean;
}

export type SessionCurrentCheckResult =
  | { current: true }
  | { current: false; reason: "stale_version" | "invalid" };

const STAFF_ROLES = new Set(["HEAD", "ADMIN", "COORDINATOR"]);

export interface ScheduleEventsAccessToken {
  sub?: string;
  sessionVersion?: unknown;
  historyAccessRevision?: unknown;
  authTime?: unknown;
}

/**
 * Pure live-account eligibility check for `/api/schedule-events`, matching the
 * account-alive (`401`) and account-verified/active (`403`) gates enforced by
 * `protectedProcedure` and `readSchedulePollFingerprint`.
 *
 * Kept separate from `isSessionCurrent` because `src/proxy.ts` intentionally lets
 * suspended, unverified, `mustChangePassword`, `VIEWER`, and departed accounts stay
 * signed in so they can reach appeal, verification, password-change, and home flows.
 */
export function evaluateScheduleEventsAccess(
  user: ScheduleEventsAccessAccount | null,
  token: ScheduleEventsAccessToken,
  options?: {
    requireSessionVersion?: boolean;
    requireAuthTime?: boolean;
    now?: number;
  },
): ScheduleEventsAccessStatus {
  const requireSessionVersion = options?.requireSessionVersion ?? true;
  if (!token.sub) return "unauthorized";
  if (requireSessionVersion) {
    if (!Number.isSafeInteger(token.sessionVersion)) return "unauthorized";
  } else if (
    token.sessionVersion !== undefined &&
    !Number.isSafeInteger(token.sessionVersion)
  ) {
    return "unauthorized";
  }
  const expectedHistoryRevision =
    token.historyAccessRevision === undefined ? 0 : token.historyAccessRevision;
  if (
    !Number.isSafeInteger(expectedHistoryRevision) ||
    (expectedHistoryRevision as number) < 0
  ) {
    return "unauthorized";
  }
  if (!user || user.mergedIntoId || user.recoveryVoidedAt) {
    return "unauthorized";
  }
  if (
    token.sessionVersion !== undefined &&
    user.sessionVersion !== token.sessionVersion
  ) {
    return "unauthorized";
  }
  if (user.historyAccessRevision !== expectedHistoryRevision) {
    return "unauthorized";
  }
  if (
    (options?.requireAuthTime || token.authTime !== undefined) &&
    isSessionAbsoluteExpired(token.authTime, user.role as Role, options?.now)
  ) {
    return "unauthorized";
  }
  if (
    user.suspendedAt !== null ||
    user.mustChangePassword === true ||
    user.emailVerifiedAt === null ||
    user.role === "VIEWER" ||
    Boolean(user.schoolDeparture?.reason)
  ) {
    return "forbidden";
  }
  const hasEntitlementFields =
    user.tutorId !== undefined ||
    user.tutorAccessRevoked !== undefined ||
    user.tutor !== undefined ||
    user.tuteeMember !== undefined;
  if (hasEntitlementFields) {
    const isStaff = STAFF_ROLES.has(user.role);
    const hasActiveTutor =
      Boolean(user.tutorId) &&
      user.tutorAccessRevoked !== true &&
      (user.tutor === undefined || user.tutor?.status === "ACTIVE");
    const hasTutee = user.tuteeMember === true;
    if (!isStaff && !hasActiveTutor && !hasTutee) {
      return "forbidden";
    }
  }
  return "ok";
}

type ScheduleEventsUserSqlRow = {
  id: string;
  sessionVersion: number;
  historyAccessRevision: number;
  mergedIntoId: string | null;
  recoveryVoidedAt: Date | null;
  suspendedAt: Date | null;
  mustChangePassword: boolean;
  emailVerifiedAt: Date | null;
  role: string;
  tutorId: string | null;
  tutorAccessRevoked: boolean;
  tutorStatus: string | null;
  tuteeMember: boolean;
  departureUserId: string | null;
  departureReason: string | null;
};

function mapScheduleEventsAccount(
  row: ScheduleEventsUserSqlRow,
): ScheduleEventsAccessAccount {
  return {
    sessionVersion: row.sessionVersion,
    historyAccessRevision: row.historyAccessRevision,
    mergedIntoId: row.mergedIntoId,
    recoveryVoidedAt: row.recoveryVoidedAt,
    suspendedAt: row.suspendedAt,
    mustChangePassword: row.mustChangePassword,
    emailVerifiedAt: row.emailVerifiedAt,
    role: row.role,
    tutorId: row.tutorId,
    tutorAccessRevoked: row.tutorAccessRevoked,
    tutor: row.tutorStatus !== null ? { status: row.tutorStatus } : null,
    tuteeMember: row.tuteeMember,
    schoolDeparture:
      row.departureUserId !== null ? { reason: row.departureReason } : null,
  };
}

/** Pure session status + staff entitlement evaluation for `/api/schedule-events`. */
export function evaluateScheduleEventsSession(
  user: ScheduleEventsAccessAccount | null,
  token: ScheduleEventsAccessToken,
  options?: {
    requireSessionVersion?: boolean;
    requireAuthTime?: boolean;
    now?: number;
  },
): ScheduleEventsSessionResult {
  const status = evaluateScheduleEventsAccess(user, token, options);
  return {
    status,
    isStaff: status === "ok" && Boolean(user && STAFF_ROLES.has(user.role)),
  };
}

/** Never cache this check; SSE connect and periodic revalidation read live DB state. */
export async function resolveScheduleEventsSession(
  db: Pick<DomainDb, "user"> & Partial<Pick<DomainDb, "$queryRaw">>,
  token: ScheduleEventsAccessToken,
  options?: {
    requireSessionVersion?: boolean;
    requireAuthTime?: boolean;
    now?: number;
  },
): Promise<ScheduleEventsSessionResult> {
  const requireSessionVersion = options?.requireSessionVersion ?? true;
  if (!token.sub) return { status: "unauthorized", isStaff: false };
  if (requireSessionVersion && !Number.isSafeInteger(token.sessionVersion)) {
    return { status: "unauthorized", isStaff: false };
  }
  if (
    !requireSessionVersion &&
    token.sessionVersion !== undefined &&
    !Number.isSafeInteger(token.sessionVersion)
  ) {
    return { status: "unauthorized", isStaff: false };
  }
  const expectedHistoryRevision =
    token.historyAccessRevision === undefined ? 0 : token.historyAccessRevision;
  if (
    !Number.isSafeInteger(expectedHistoryRevision) ||
    (expectedHistoryRevision as number) < 0
  ) {
    return { status: "unauthorized", isStaff: false };
  }
  let user: ScheduleEventsAccessAccount | null;
  if (isLivePrismaClient(db) && typeof db.$queryRaw === "function") {
    const rows = await db.$queryRaw<ScheduleEventsUserSqlRow[]>`
      SELECT
        u.id,
        u."sessionVersion",
        u."historyAccessRevision",
        u."mergedIntoId",
        u."recoveryVoidedAt",
        u."suspendedAt",
        u."mustChangePassword",
        u."emailVerifiedAt",
        u.role,
        u."tutorId",
        u."tutorAccessRevoked",
        t.status AS "tutorStatus",
        u."tuteeMember",
        sd."userId" AS "departureUserId",
        sd.reason AS "departureReason"
      FROM "User" u
      LEFT JOIN "Tutor" t ON t.id = u."tutorId"
      LEFT JOIN "SchoolDeparture" sd ON sd."userId" = u.id
      WHERE u.id = ${token.sub}
      LIMIT 1
    `;
    user = rows[0] ? mapScheduleEventsAccount(rows[0]) : null;
  } else {
    user = await db.user.findUnique({
      where: { id: token.sub },
      select: {
        sessionVersion: true,
        historyAccessRevision: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
        suspendedAt: true,
        mustChangePassword: true,
        emailVerifiedAt: true,
        role: true,
        tutorId: true,
        tutorAccessRevoked: true,
        tutor: { select: { status: true } },
        tuteeMember: true,
        schoolDeparture: { select: { reason: true } },
      },
    });
  }
  return evaluateScheduleEventsSession(user, token, options);
}

/**
 * Batch-load live `ScheduleEventsAccessAccount` snapshots for multiple user IDs
 * in a single `LEFT JOIN` query (with Prisma `findMany` fallback when `$queryRaw`
 * is absent). Never cache; used by SSE hub's periodic safety auth recheck.
 */
export async function resolveScheduleEventsSessionsBatch(
  db: Pick<DomainDb, "user"> & Partial<Pick<DomainDb, "$queryRaw">>,
  userIds: readonly string[],
): Promise<Map<string, ScheduleEventsAccessAccount>> {
  const uniqueIds = [...new Set(userIds.filter(Boolean))];
  const result = new Map<string, ScheduleEventsAccessAccount>();
  if (uniqueIds.length === 0) return result;
  if (isLivePrismaClient(db) && typeof db.$queryRaw === "function") {
    const rows = await db.$queryRaw<ScheduleEventsUserSqlRow[]>`
      SELECT
        u.id,
        u."sessionVersion",
        u."historyAccessRevision",
        u."mergedIntoId",
        u."recoveryVoidedAt",
        u."suspendedAt",
        u."mustChangePassword",
        u."emailVerifiedAt",
        u.role,
        u."tutorId",
        u."tutorAccessRevoked",
        t.status AS "tutorStatus",
        u."tuteeMember",
        sd."userId" AS "departureUserId",
        sd.reason AS "departureReason"
      FROM "User" u
      LEFT JOIN "Tutor" t ON t.id = u."tutorId"
      LEFT JOIN "SchoolDeparture" sd ON sd."userId" = u.id
      WHERE u.id = ANY(${uniqueIds}::text[])
    `;
    for (const row of rows) {
      result.set(row.id, mapScheduleEventsAccount(row));
    }
    return result;
  }
  const users = await db.user.findMany({
    where: { id: { in: uniqueIds } },
    select: {
      id: true,
      sessionVersion: true,
      historyAccessRevision: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
      suspendedAt: true,
      mustChangePassword: true,
      emailVerifiedAt: true,
      role: true,
      tutorId: true,
      tutorAccessRevoked: true,
      tutor: { select: { status: true } },
      tuteeMember: true,
      schoolDeparture: { select: { reason: true } },
    },
  });
  for (const user of users) {
    result.set(user.id, user);
  }
  return result;
}

/** Never cache this check; SSE connect and periodic revalidation read live DB state. */
export async function checkScheduleEventsSession(
  db: Pick<DomainDb, "user"> & Partial<Pick<DomainDb, "$queryRaw">>,
  token: ScheduleEventsAccessToken,
  options?: {
    requireSessionVersion?: boolean;
    requireAuthTime?: boolean;
    now?: number;
  },
): Promise<ScheduleEventsAccessStatus> {
  const result = await resolveScheduleEventsSession(db, token, options);
  return result.status;
}

/** Distinguish confirmed older `sessionVersion` generations from other invalid/missing states
 * so `session-recovery.ts` may negatively cache strictly monotonic stale versions only. */
export async function checkSessionCurrent(
  db: Pick<DomainDb, "user">,
  token: { sub?: string; sessionVersion?: unknown; authTime?: unknown },
  options?: { requireAuthTime?: boolean; now?: number },
): Promise<SessionCurrentCheckResult> {
  if (!token.sub || !Number.isSafeInteger(token.sessionVersion)) {
    return { current: false, reason: "invalid" };
  }
  const tokenVersion = token.sessionVersion as number;
  const user = await db.user.findUnique({
    where: { id: token.sub },
    select: {
      sessionVersion: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
      role: true,
    },
  });
  if (!user || user.mergedIntoId || user.recoveryVoidedAt) {
    return { current: false, reason: "invalid" };
  }
  if (user.sessionVersion > tokenVersion) {
    return { current: false, reason: "stale_version" };
  }
  if (user.sessionVersion !== tokenVersion) {
    return { current: false, reason: "invalid" };
  }
  if (
    (options?.requireAuthTime || token.authTime !== undefined) &&
    isSessionAbsoluteExpired(token.authTime, user.role, options?.now)
  ) {
    return { current: false, reason: "invalid" };
  }
  return { current: true };
}

/** Both Auth.js and the HTTP cookie-cleanup boundary use the same fail-closed comparison.
 * A missing version is a pre-migration session, not generation zero. Never cache this check. */
export async function isSessionCurrent(
  db: Pick<DomainDb, "user">,
  token: { sub?: string; sessionVersion?: unknown; authTime?: unknown },
  options?: { requireAuthTime?: boolean; now?: number },
): Promise<boolean> {
  return (await checkSessionCurrent(db, token, options)).current;
}

/** A verified current password authorizes exactly one password update. The conditional write
 * prevents a request paused after verification from overwriting a later reset/change. The DB
 * trigger advances sessionVersion in the same write, including for other password writers.
 * Any unconsumed LOGIN_2FA / PASSWORD_CHANGE codes for this user are invalidated atomically
 * in the same transaction while leaving prior step-up proof consumption committed. */
export async function changeVerifiedPassword(
  db: Pick<DomainDb, "user"> & Partial<Pick<DomainDb, "emailVerificationCode">>,
  userId: string,
  verifiedHash: string,
  newPassword: string,
) {
  const passwordError = newPasswordLengthError(newPassword);
  if (passwordError)
    throw new TRPCError({ code: "BAD_REQUEST", message: passwordError });
  const nextPasswordHash = await hashPasswordAsync(newPassword);
  await inTransaction(db as DomainDb, async (tx) => {
    const changed = await tx.user.updateMany({
      where: {
        id: userId,
        passwordHash: verifiedHash,
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
      },
      data: {
        passwordHash: nextPasswordHash,
        mustChangePassword: false,
      },
    });
    if (changed.count !== 1)
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "Your credentials changed. Sign in again before changing your password.",
      });
    const codes = (
      tx as Partial<Pick<DomainDb, "emailVerificationCode">>
    ).emailVerificationCode;
    if (codes) {
      await codes.updateMany({
        where: {
          userId,
          purpose: { in: ["LOGIN_2FA", "PASSWORD_CHANGE"] },
          consumedAt: null,
        },
        data: { consumedAt: new Date() },
      });
    }
  });
}
