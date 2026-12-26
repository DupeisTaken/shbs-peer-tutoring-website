import type { RequestUserRow } from "~/server/auth/request-user";
import type { db } from "~/server/db";
import { databaseScope } from "~/server/db-scope";
import { accountPolicyIds } from "~/server/policy-acceptance";

export const REQUEST_ACCOUNT_CACHE = Symbol("trpcRequestAccountCache");

export const PROTECTED_ACCOUNT_SELECT = {
  role: true,
  mergedIntoId: true,
  recoveryVoidedAt: true,
  emailVerifiedAt: true,
  mustChangePassword: true,
  sessionVersion: true,
  historyAccessRevision: true,
  tutorId: true,
  tutorAccessRevoked: true,
  schoolDeparture: true,
  canTranslate: true,
  crewStatus: true,
  tuteeMember: true,
  studentId: true,
  suspendedAt: true,
  name: true,
  username: true,
} as const;

function fetchProtectedAccount(client: typeof db, userId: string) {
  return client.user.findUnique({
    where: { id: userId },
    select: PROTECTED_ACCOUNT_SELECT,
  });
}

export type ProtectedAccountRow = Awaited<
  ReturnType<typeof fetchProtectedAccount>
>;

export type RequestAccountCache = {
  db: typeof db;
  accounts: Map<string, Promise<ProtectedAccountRow>>;
  tutors: Map<string, Promise<{ status: string } | null>>;
  tuteePolicy: Map<string, Promise<boolean>>;
};

export function createRequestAccountCache(
  client: typeof db,
): RequestAccountCache {
  return {
    db: client,
    accounts: new Map(),
    tutors: new Map(),
    tuteePolicy: new Map(),
  };
}

/** Attach an enumerable symbol cache to a tRPC request context so `{ ...ctx }`
 * spreads preserve batch deduplication across sibling queries in the same request.
 * Optionally pre-seeds strictly from the server-verified `REQUEST_USER_SELECT` row
 * captured during this request's `auth()` check (never from cookies/client headers). */
export function attachRequestAccountCache<T extends object>(
  context: T,
  client: typeof db,
  verifiedUser?: RequestUserRow,
): T {
  const cache = createRequestAccountCache(client);
  if (verifiedUser && !databaseScope.getStore()) {
    cache.accounts.set(verifiedUser.id, Promise.resolve(verifiedUser));
    if (verifiedUser.tutor) {
      cache.tutors.set(
        verifiedUser.tutor.id,
        Promise.resolve({ status: verifiedUser.tutor.status }),
      );
    }
  }
  Object.defineProperty(context, REQUEST_ACCOUNT_CACHE, {
    value: cache,
    enumerable: true,
  });
  return context;
}

function getRequestAccountCache(ctx: object): RequestAccountCache | undefined {
  return (ctx as { [REQUEST_ACCOUNT_CACHE]?: RequestAccountCache })[
    REQUEST_ACCOUNT_CACHE
  ];
}

export function clearRequestAccountCache(ctx: object): void {
  const cache = getRequestAccountCache(ctx);
  if (!cache) return;
  cache.accounts.clear();
  cache.tutors.clear();
  cache.tuteePolicy.clear();
}

export function readProtectedAccount(
  ctx: { db: typeof db },
  type: "query" | "mutation" | "subscription",
  userId: string,
): Promise<ProtectedAccountRow> {
  const cache = getRequestAccountCache(ctx);
  if (type === "mutation") {
    clearRequestAccountCache(ctx);
  }
  if (type !== "query" || databaseScope.getStore() || cache?.db !== ctx.db) {
    return fetchProtectedAccount(ctx.db, userId);
  }
  const existing = cache.accounts.get(userId);
  if (existing) return existing;
  const pending = fetchProtectedAccount(ctx.db, userId).catch((error) => {
    cache.accounts.delete(userId);
    throw error;
  });
  cache.accounts.set(userId, pending);
  return pending;
}

async function fetchDualRoleTuteePolicyAccepted(
  client: typeof db,
  userId: string,
): Promise<boolean> {
  const policyIds = await accountPolicyIds(client, userId);
  if (policyIds.length === 0) return false;
  return Boolean(
    await client.policyAcceptance.findFirst({
      where: { userId: { in: policyIds }, slug: "tutee-policy" },
      select: { id: true },
    }),
  );
}

export function readDualRoleTuteePolicyAccepted(
  ctx: { db: typeof db },
  type: "query" | "mutation" | "subscription",
  userId: string,
): Promise<boolean> {
  const cache = getRequestAccountCache(ctx);
  if (type !== "query" || databaseScope.getStore() || cache?.db !== ctx.db) {
    return fetchDualRoleTuteePolicyAccepted(ctx.db, userId);
  }
  const existing = cache.tuteePolicy.get(userId);
  if (existing) return existing;
  const pending = fetchDualRoleTuteePolicyAccepted(ctx.db, userId).catch(
    (error) => {
      cache.tuteePolicy.delete(userId);
      throw error;
    },
  );
  cache.tuteePolicy.set(userId, pending);
  return pending;
}

export function readActiveTutorStatus(
  ctx: { db: typeof db },
  type: "query" | "mutation" | "subscription",
  tutorId: string,
): Promise<{ status: string } | null> {
  const cache = getRequestAccountCache(ctx);
  if (type !== "query" || databaseScope.getStore() || cache?.db !== ctx.db) {
    return ctx.db.tutor.findUnique({
      where: { id: tutorId },
      select: { status: true },
    });
  }
  const existing = cache.tutors.get(tutorId);
  if (existing) return existing;
  const pending = ctx.db.tutor
    .findUnique({
      where: { id: tutorId },
      select: { status: true },
    })
    .catch((error) => {
      cache.tutors.delete(tutorId);
      throw error;
    });
  cache.tutors.set(tutorId, pending);
  return pending;
}
