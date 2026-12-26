import "server-only";
import { createHmac, randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import type { AppPrismaClient } from "./db";
import { trustedClientIp } from "~/server/auth/client-ip";
import {
  afterCommitDatabase,
  auditCaptureScope,
  databaseScope,
} from "./db-scope";
import { lockEntity, type DomainDb } from "./transactions";

export type SignupLane = "mail" | "complete" | "read";
export class SignupRetry extends Error {
  constructor(public retryAfterSeconds: number) {
    super("SIGNUP_RETRY");
  }
}
export function signupRejected(seconds = 60): never {
  throw new TRPCError({
    code: "TOO_MANY_REQUESTS",
    message: "SIGNUP_RETRY",
    cause: new SignupRetry(seconds),
  });
}

// Fixed categories, no participant identifiers or proofs in operational telemetry.
const metrics = new Map<string, { count: number; loggedAt: number }>();
export function signupMetric(
  event:
    | "throttled"
    | "busy"
    | "delivery-failed"
    | "captcha-accepted"
    | "captcha-rejected"
    | "captcha-unavailable"
    | "captcha-budget",
) {
  const entry = metrics.get(event) ?? { count: 0, loggedAt: 0 };
  entry.count++;
  if (Date.now() - entry.loggedAt >= 60_000) {
    console.warn(
      JSON.stringify({ component: "signup", event, count: entry.count }),
    );
    entry.count = 0;
    entry.loggedAt = Date.now();
  }
  metrics.set(event, entry);
}

export function signupConfig(
  name: string,
  fallback: number,
  ceiling = 100_000,
): number {
  const value = process.env[name];
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > ceiling)
    throw new Error(`Invalid ${name}`);
  return parsed;
}

/** Trust exactly the header Caddy overwrites, only when the private proxy boundary is enabled.
 * X-Forwarded-For and X-Real-IP from the public client are never used by signup. */
export function signupNetwork(headers: Headers) {
  return trustedClientIp(headers);
}

/**
 * Provider-specific mailbox canonicalization strictly for rate-limit, cooldown,
 * and mail-identity lease keys. Strips local-part dots exclusively for
 * `gmail.com` / `googlemail.com` (and unifies `googlemail.com` -> `gmail.com`)
 * so Gmail dot-aliases share one rate-limit bucket while exact normalized
 * addresses are preserved everywhere else (storage, lookup, grants, delivery).
 */
export function canonicalRateLimitMailbox(email: string): string {
  const normalized = email.trim().toLowerCase();
  const at = normalized.lastIndexOf("@");
  if (at <= 0 || at === normalized.length - 1) return normalized;
  const local = normalized.slice(0, at);
  const domain = normalized.slice(at + 1);
  if (domain === "gmail.com" || domain === "googlemail.com") {
    const stripped = local.replace(/\./g, "");
    return stripped.length > 0 ? `${stripped}@gmail.com` : normalized;
  }
  return normalized;
}

export function signupKey(value: string) {
  const secret = process.env.AUTH_SECRET;
  if (!secret) throw new Error("AUTH_SECRET is required for signup accounting");
  return createHmac("sha256", secret).update(value).digest("hex");
}

const BURST_MAX_ENTRIES = 2048;
const BURST_EAGER_SWEEP_THRESHOLD = 1536;
const BURST_SWEEP_INTERVAL_MS = 10_000;

/** Separate tiny fixed-window stores: new submissions cannot evict confirmation capacity.
 * Refuse unknown keys at the cap, rather than evicting live counters during an attack. */
const bursts: Record<
  SignupLane,
  Map<string, { count: number; until: number }>
> = {
  mail: new Map(),
  complete: new Map(),
  read: new Map(),
};
const burstLastSweep: Record<SignupLane, number> = {
  mail: 0,
  complete: 0,
  read: 0,
};
const burstSoonestUntil: Record<SignupLane, number> = {
  mail: Number.POSITIVE_INFINITY,
  complete: Number.POSITIVE_INFINITY,
  read: Number.POSITIVE_INFINITY,
};
export function resetSignupBurstsForTest() {
  bursts.mail.clear();
  bursts.complete.clear();
  bursts.read.clear();
  burstLastSweep.mail = 0;
  burstLastSweep.complete = 0;
  burstLastSweep.read = 0;
  burstSoonestUntil.mail = Number.POSITIVE_INFINITY;
  burstSoonestUntil.complete = Number.POSITIVE_INFINITY;
  burstSoonestUntil.read = Number.POSITIVE_INFINITY;
}
function sweepBurstStore(lane: SignupLane, now: number) {
  const store = bursts[lane];
  burstLastSweep[lane] = now;
  let soonest = Number.POSITIVE_INFINITY;
  for (const [key, value] of store) {
    if (value.until <= now) {
      store.delete(key);
    } else if (value.until < soonest) {
      soonest = value.until;
    }
  }
  burstSoonestUntil[lane] = soonest;
}
export function signupBurst(
  lane: SignupLane,
  network: string,
  now = Date.now(),
) {
  const store = bursts[lane];
  if (
    burstSoonestUntil[lane] <= now &&
    (store.size >= BURST_EAGER_SWEEP_THRESHOLD ||
      now - burstLastSweep[lane] >= BURST_SWEEP_INTERVAL_MS)
  ) {
    sweepBurstStore(lane, now);
  }
  // Check per-network before global and pre-validate capacity/counts for all keys
  // before mutating either counter so a blocked IP never consumes global budget.
  const checks = [
    [signupKey(network), 240],
    ["global", 600],
  ] as const;
  const entries: Array<[string, { count: number; until: number }]> = [];
  let newKeys = 0;
  for (const [key, max] of checks) {
    const raw = store.get(key);
    const existing = raw && raw.until > now ? raw : undefined;
    if (raw && !existing) store.delete(key);
    const entry = existing ?? { count: 0, until: now + 60_000 };
    if (!existing) newKeys++;
    if (
      !existing &&
      store.size + newKeys > BURST_MAX_ENTRIES &&
      burstSoonestUntil[lane] <= now
    ) {
      sweepBurstStore(lane, now);
    }
    if ((!existing && store.size + newKeys > BURST_MAX_ENTRIES) || entry.count >= max) {
      signupMetric("throttled");
      signupRejected(Math.max(1, Math.ceil((entry.until - now) / 1000)));
    }
    entries.push([key, entry]);
  }
  for (const [key, entry] of entries) {
    entry.count++;
    store.set(key, entry);
    if (entry.until < burstSoonestUntil[lane]) {
      burstSoonestUntil[lane] = entry.until;
    }
  }
}

export type SignupQuota = { key: string; max: number; windowMs: number };
/** Independent committed accounting: later validation/transaction failures never refund attempts.
 * One short admission lock makes the multi-key allowance atomic across processes. Global quotas
 * are checked before inserting identities, bounding cardinality even with rotating addresses. */
export async function reserveSignupQuotas(
  db: AppPrismaClient,
  quotas: SignupQuota[],
) {
  const rejection = await db.$transaction(
    async (tx) => {
      await lockEntity(tx, "signup:admission");
      const now = new Date();
      await tx.$executeRaw`DELETE FROM "SignupQuota" WHERE "key" IN (
      SELECT "key" FROM "SignupQuota" WHERE "expiresAt" <= ${now} LIMIT 100 FOR UPDATE SKIP LOCKED
    )`;
      await tx.$executeRaw`DELETE FROM "SignupLease" WHERE "slot" IN (SELECT "slot" FROM "SignupLease" WHERE "expiresAt" <= NOW() LIMIT 100 FOR UPDATE SKIP LOCKED)`;
      const rows = await tx.$queryRaw<
        { key: string; count: number; expiresAt: Date }[]
      >`
      SELECT * FROM "SignupQuota" WHERE "key" = ANY(${quotas.map((q) => q.key)}::text[])`;
      for (const quota of quotas) {
        const row = rows.find((row) => row.key === quota.key);
        if (row && row.expiresAt > now && row.count >= quota.max)
          return Math.max(
            1,
            Math.ceil((row.expiresAt.getTime() - now.getTime()) / 1000),
          );
      }
      for (const quota of quotas) {
        const expires = new Date(now.getTime() + quota.windowMs);
        await tx.$executeRaw`INSERT INTO "SignupQuota" ("key", "count", "expiresAt") VALUES (${quota.key}, 1, ${expires})
        ON CONFLICT ("key") DO UPDATE SET
        "count" = CASE WHEN "SignupQuota"."expiresAt" <= ${now} THEN 1 ELSE "SignupQuota"."count" + 1 END,
        "expiresAt" = CASE WHEN "SignupQuota"."expiresAt" <= ${now} THEN ${expires} ELSE "SignupQuota"."expiresAt" END`;
      }
      return 0;
    },
    { maxWait: 1000, timeout: 3000 },
  );
  if (rejection) {
    signupMetric("throttled");
    signupRejected(rejection);
  }
}

type LeaseDb = Pick<AppPrismaClient, "$transaction" | "$executeRaw">;

async function acquireSignupLeaseSlot(
  db: LeaseDb,
  lane: string,
  owner: string,
  slots: number,
): Promise<string | null> {
  // Serialize only allocation, never the protected work. Without this lock, two
  // concurrent snapshots choose the same empty slot and reject despite spare capacity.
  const leases = await db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`signup-lease:${lane}`}, 0))`;
      return tx.$queryRaw<
        { slot: string }[]
      >`INSERT INTO "SignupLease" ("slot", "owner", "expiresAt")
    SELECT ${lane} || ':' || n::text, ${owner}, NOW() + INTERVAL '120 seconds'
    FROM generate_series(1, ${slots}) n
    WHERE NOT EXISTS (SELECT 1 FROM "SignupLease" l WHERE l."slot" = ${lane} || ':' || n::text AND l."expiresAt" > NOW())
    ORDER BY n LIMIT 1
    ON CONFLICT ("slot") DO UPDATE SET "owner" = EXCLUDED."owner", "expiresAt" = EXCLUDED."expiresAt"
      WHERE "SignupLease"."expiresAt" <= NOW()
    RETURNING "slot"`;
    },
    { maxWait: 1000, timeout: 3000 },
  );
  return leases[0]?.slot ?? null;
}

async function releaseSignupLeaseSlot(
  db: LeaseDb,
  slot: string,
  owner: string,
) {
  await db.$executeRaw`DELETE FROM "SignupLease" WHERE "slot" = ${slot} AND "owner" = ${owner}`;
}

/** Durable, fixed-slot leases have no unbounded queue. Separate lanes reserve completion work.
 * Crash recovery expires a lease after 120 seconds; SMTP has a much shorter transport timeout.
 * A random owner prevents a late finally from releasing a newer process's lease. */
export async function withSignupLease<T>(
  db: AppPrismaClient,
  lane: string,
  work: () => Promise<T>,
  slots = 8,
): Promise<T> {
  const owner = randomUUID();
  const slot = await acquireSignupLeaseSlot(db, lane, owner, slots);
  if (!slot) {
    signupMetric("busy");
    signupRejected(5);
  }
  try {
    return await work();
  } finally {
    await releaseSignupLeaseSlot(db, slot, owner);
  }
}

/**
 * Non-throwing durable single-flight lease for post-commit / SMTP-spanning operations
 * (e.g. verification link and code resends). Runs lease bookkeeping outside caller
 * transaction/audit scopes so it never holds a DB transaction across SMTP or
 * contaminates audit capture, and returns `{ acquired: false }` instead of throwing
 * when another resend for the same target is already in flight.
 */
export async function tryWithSignupLease<T>(
  db: DomainDb,
  lane: string,
  work: () => Promise<T>,
  slots = 1,
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  const rootDb = afterCommitDatabase(db);
  // Never check out a second pooled connection for lease bookkeeping while an
  // enclosing database transaction is already active, and gracefully fall back
  // for lightweight mocked DBs in pure unit tests.
  if (
    databaseScope.getStore() ||
    !("$transaction" in rootDb) ||
    typeof rootDb.$transaction !== "function" ||
    typeof rootDb.$executeRaw !== "function"
  ) {
    return { acquired: true, value: await work() };
  }
  const client: LeaseDb = rootDb;
  const owner = randomUUID();
  const slot = await auditCaptureScope.exit(() =>
    acquireSignupLeaseSlot(client, lane, owner, slots),
  );
  if (!slot) return { acquired: false };
  try {
    return { acquired: true, value: await work() };
  } finally {
    await auditCaptureScope.exit(() =>
      releaseSignupLeaseSlot(client, slot, owner),
    );
  }
}

export async function withSignupAdmission<T>(
  db: AppPrismaClient,
  headers: Headers,
  lane: SignupLane,
  identity: string | undefined,
  work: () => Promise<T>,
): Promise<T> {
  const network = signupNetwork(headers);
  signupBurst(lane, network);
  const windowMs = 15 * 60_000;
  const quotas: SignupQuota[] = [
    {
      key: `${lane}:global`,
      max: signupConfig(
        `SIGNUP_${lane.toUpperCase()}_GLOBAL`,
        lane === "mail" ? 400 : lane === "complete" ? 2000 : 6000,
      ),
      windowMs,
    },
    {
      key: `${lane}:network:${signupKey(network)}`,
      max: signupConfig(
        `SIGNUP_${lane.toUpperCase()}_NETWORK`,
        lane === "mail" ? 300 : lane === "complete" ? 1200 : 3000,
      ),
      windowMs,
    },
  ];
  if (lane === "mail") {
    quotas.push({
      key: "mail:global:day",
      max: signupConfig("SIGNUP_MAIL_DAY", 1000),
      windowMs: 24 * 60 * 60_000,
    });
  }
  const normalizedIdentity = identity
    ? lane === "mail"
      ? canonicalRateLimitMailbox(identity)
      : identity.trim().toLowerCase()
    : undefined;
  if (normalizedIdentity) {
    const key = signupKey(normalizedIdentity);
    quotas.push({
      key: `${lane}:identity:${key}`,
      max: lane === "mail" ? 6 : 20,
      windowMs,
    });
    if (lane === "mail")
      quotas.push({
        key: `mail:cooldown:${key}`,
        max: 1,
        windowMs: signupConfig("SIGNUP_RESEND_SECONDS", 60, 3600) * 1000,
      });
  }
  return withSignupLease(db, lane, async () => {
    await reserveSignupQuotas(db, quotas);
    return lane === "mail" && normalizedIdentity
      ? withSignupLease(
          db,
          `mail-identity:${signupKey(normalizedIdentity)}`,
          work,
          1,
        )
      : work();
  });
}
