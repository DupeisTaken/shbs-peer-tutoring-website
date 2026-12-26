import { createHash } from "node:crypto";

/**
 * Tiny in-memory sliding-window rate limiter with isolated namespaces and per-entry expiry.
 *
 * Suited to the single-VPS / single-container deployment (no external store needed). It is
 * per-process: counts reset on restart and aren't shared across replicas — fine here, but swap
 * for a Redis-backed limiter if the app is ever scaled horizontally. Node runtime only.
 *
 * Namespaces isolate authenticated account-security buckets (`password-confirmation:*`,
 * `account-emails:*`, `email-change:*`, etc.) from unauthenticated traffic so public endpoint
 * floods cannot starve signed-in users. Each entry tracks its own `expiresAt` so expired keys
 * are swept eagerly when approaching capacity rather than causing a 1-hour global lockout.
 *
 * Memory hardening for 2 GiB hosts:
 * - Keys > 96 chars are folded to a detached 48-char prefix + 24-char SHA-256 digest so
 *   attacker-controlled long keys cannot bloat Map strings or pin V8 SlicedString parents.
 * - Single-hit entries store `firstHit` directly with `hits: null` (zero Array allocation
 *   for rotating-identity floods).
 * - Multi-hit entries advance a `head` cursor in-place instead of allocating `.filter()` arrays.
 * - `soonestExpiresAt` is cached per namespace so capacity-full rejection stays O(1).
 */

interface Entry {
  /** Timestamp (ms) of the sole active hit when `hits` is null. */
  firstHit: number;
  /** Lazily allocated when a key records >= 2 hits in its active window. */
  hits: number[] | null;
  /** Oldest active index inside `hits` (avoids per-call array reallocation). */
  head: number;
  /** Timestamp (ms) when the newest recorded hit ages out of its window. */
  expiresAt: number;
}

export type RateLimitNamespace =
  | "authenticated"
  | "signin-account"
  | "signin-identifier"
  | "signin-network"
  | "auth-boundary"
  | "invitation-auth"
  | "recovery"
  | "registration"
  | "public-endpoints"
  | "session-calendar"
  | "live-poll"
  | "i18n"
  | "default";

export type RateLimitTestSelector = RateLimitNamespace | "signin";

const SIGNIN_NAMESPACES: readonly RateLimitNamespace[] = [
  "signin-account",
  "signin-identifier",
  "signin-network",
];

interface NamespaceBucket {
  entries: Map<string, Entry>;
  lastSweep: number;
  soonestExpiresAt: number;
}

export const RATE_LIMIT_MAX_KEY_LENGTH = 96;
const KEY_PREFIX_LENGTH = 48;
const COMPACT_HEAD_MIN = 16;

function normalizeKey(key: string): string {
  if (key.length <= RATE_LIMIT_MAX_KEY_LENGTH) return key;
  // Detach prefix bytes via Buffer round-trip so V8 does not keep a SlicedString
  // pointing at the caller's multi-kilobyte attacker-supplied string.
  const prefix = Buffer.from(key.slice(0, KEY_PREFIX_LENGTH), "utf8").toString(
    "utf8",
  );
  const digest = createHash("sha256").update(key).digest("hex").slice(0, 24);
  return `${prefix}:#${digest}`;
}

const globalForRateLimit = globalThis as unknown as {
  rateLimitNamespaces?: Map<RateLimitNamespace, NamespaceBucket>;
  rateLimitStore?: {
    clear(): void;
    delete(key: string): boolean;
    get(key: string): Entry | undefined;
    has(key: string): boolean;
  };
};
const namespaces = (globalForRateLimit.rateLimitNamespaces ??= new Map<
  RateLimitNamespace,
  NamespaceBucket
>());
// Keep a compatibility view for integration suites that reset `globalThis.rateLimitStore`.
globalForRateLimit.rateLimitStore ??= {
  clear() {
    namespaces.clear();
  },
  delete(key: string) {
    const normalized = normalizeKey(key);
    let deleted = false;
    for (const bucket of namespaces.values()) {
      if (bucket.entries.delete(normalized)) {
        deleted = true;
        bucket.soonestExpiresAt = 0;
      }
    }
    return deleted;
  },
  get(key: string) {
    const normalized = normalizeKey(key);
    for (const bucket of namespaces.values()) {
      const entry = bucket.entries.get(normalized);
      if (entry) return entry;
    }
    return undefined;
  },
  has(key: string) {
    const normalized = normalizeKey(key);
    for (const bucket of namespaces.values()) {
      if (bucket.entries.has(normalized)) return true;
    }
    return false;
  },
};

const SWEEP_INTERVAL_MS = 60_000;
const MAX_ENTRIES_PER_NAMESPACE = 10_000;
/**
 * Bounded LRU cap for `signin-identifier` (`signin:id:*`). Each normalized key is
 * <= 96 chars (~200 bytes including Map/Entry overhead), capping the namespace under
 * an explicit ~2 MiB aggregate memory budget while evicting least-recently-used entries
 * so random-identifier floods cannot deny sign-in to real accounts.
 */
export const SIGNIN_IDENTIFIER_MAX_ENTRIES = 10_000;
const EAGER_SWEEP_THRESHOLD = 8_000;

const AUTHENTICATED_PREFIXES = [
  "password-confirmation:",
  "account-emails:",
  "email-change:",
  "onboarding:",
  "dm:",
  "combine:",
  "history-link:",
  "tutor-history-link:",
  "home-images:user:",
  "departure:",
  "survey:actions:",
  "session-notice-retry:",
  "trpc-auth:",
];
const SIGNIN_ACCOUNT_PREFIXES = [
  "signin:user:",
  "signin-2fa:user:",
  "signin-2fa-resend:user:",
];
const SIGNIN_IDENTIFIER_PREFIXES = ["signin:id:"];
const SIGNIN_NETWORK_PREFIXES = [
  "signin:ip:",
  "signin:lookup:",
  "signin-2fa:ip:",
  "signin-2fa-resend:ip:",
  "signin:",
  "signin-2fa:",
  "signin-2fa-resend:",
];
// Isolate `/api/auth/[...nextauth]` HTTP boundary buckets from invitation actions so
// unauthenticated invitation traffic can never exhaust `/api/auth/*` slots.
const AUTH_BOUNDARY_PREFIXES = ["auth-route:"];
const INVITATION_AUTH_PREFIXES = ["signin-invitation:", "register-action:"];
const RECOVERY_PREFIXES = ["pwreset:"];
const REGISTRATION_PREFIXES = ["reg:", "survey:", "captcha-reject:"];
const PUBLIC_ENDPOINT_PREFIXES = [
  "public-qr:",
  "signin-qr:",
  "help-pdf:",
  "help-images:",
  "images:",
  "home-images:ip:",
  "unsubscribe:",
  "request-appeal:",
  "school-hours-recipient:",
  "trpc-unauth:",
  "internal-ops:",
];
const SESSION_CALENDAR_PREFIXES = ["session-calendar:"];
const LIVE_POLL_PREFIXES = ["live-poll:"];
const I18N_PREFIXES = ["i18n-bundle:", "locale-action:"];

export function resolveRateLimitNamespace(key: string): RateLimitNamespace {
  if (AUTHENTICATED_PREFIXES.some((p) => key.startsWith(p))) {
    return "authenticated";
  }
  if (SIGNIN_ACCOUNT_PREFIXES.some((p) => key.startsWith(p))) {
    return "signin-account";
  }
  if (SIGNIN_IDENTIFIER_PREFIXES.some((p) => key.startsWith(p))) {
    return "signin-identifier";
  }
  if (SIGNIN_NETWORK_PREFIXES.some((p) => key.startsWith(p))) {
    return "signin-network";
  }
  if (AUTH_BOUNDARY_PREFIXES.some((p) => key.startsWith(p))) {
    return "auth-boundary";
  }
  if (INVITATION_AUTH_PREFIXES.some((p) => key.startsWith(p))) {
    return "invitation-auth";
  }
  if (RECOVERY_PREFIXES.some((p) => key.startsWith(p))) return "recovery";
  if (REGISTRATION_PREFIXES.some((p) => key.startsWith(p))) {
    return "registration";
  }
  if (SESSION_CALENDAR_PREFIXES.some((p) => key.startsWith(p))) {
    return "session-calendar";
  }
  if (LIVE_POLL_PREFIXES.some((p) => key.startsWith(p))) {
    return "live-poll";
  }
  if (I18N_PREFIXES.some((p) => key.startsWith(p))) {
    return "i18n";
  }
  if (PUBLIC_ENDPOINT_PREFIXES.some((p) => key.startsWith(p))) {
    return "public-endpoints";
  }
  return "default";
}

function getBucket(namespace: RateLimitNamespace): NamespaceBucket {
  let bucket = namespaces.get(namespace);
  if (!bucket) {
    bucket = {
      entries: new Map<string, Entry>(),
      lastSweep: 0,
      soonestExpiresAt: Number.POSITIVE_INFINITY,
    };
    namespaces.set(namespace, bucket);
  }
  return bucket;
}

function sweepExpired(bucket: NamespaceBucket, now: number): void {
  bucket.lastSweep = now;
  let soonest = Number.POSITIVE_INFINITY;
  for (const [key, entry] of bucket.entries) {
    if (
      entry.expiresAt <= now ||
      (entry.hits !== null && entry.head >= entry.hits.length)
    ) {
      bucket.entries.delete(key);
    } else if (entry.expiresAt < soonest) {
      soonest = entry.expiresAt;
    }
  }
  bucket.soonestExpiresAt = soonest;
}

function maybeSweep(bucket: NamespaceBucket, now: number, force = false): void {
  // `soonestExpiresAt` is a strict lower bound across live entries; when it is still
  // in the future, zero entries can be expired, avoiding O(N) scans under floods.
  if (bucket.soonestExpiresAt > now) return;
  if (!force && now - bucket.lastSweep < SWEEP_INTERVAL_MS) return;
  sweepExpired(bucket, now);
}

function advanceEntryHead(entry: Entry, windowStart: number): number {
  const hits = entry.hits;
  if (hits === null) {
    return entry.firstHit > windowStart ? 1 : 0;
  }
  let head = entry.head;
  const len = hits.length;
  while (head < len && hits[head]! <= windowStart) {
    head++;
  }
  entry.head = head;
  const activeCount = len - head;
  if (activeCount === 0) {
    entry.hits = null;
    entry.head = 0;
    return 0;
  }
  if (activeCount === 1) {
    entry.firstHit = hits[head]!;
    entry.hits = null;
    entry.head = 0;
    return 1;
  }
  if (head >= COMPACT_HEAD_MIN && head * 2 >= len) {
    hits.copyWithin(0, head);
    hits.length = activeCount;
    entry.head = 0;
  }
  return activeCount;
}

function oldestActiveHit(entry: Entry): number {
  return entry.hits === null ? entry.firstHit : entry.hits[entry.head]!;
}

function newestActiveHit(entry: Entry, fallback: number): number {
  if (entry.hits === null) return entry.firstHit;
  return entry.hits[entry.hits.length - 1] ?? fallback;
}

export interface RateLimitOptions {
  /** Max allowed hits within the window. */
  max: number;
  /** Window length in milliseconds. */
  windowMs: number;
  /** Optional explicit namespace override; defaults to automatic prefix partitioning. */
  namespace?: RateLimitNamespace;
}

export interface RateLimitResult {
  /** True if this hit is within the limit (and has been counted). */
  ok: boolean;
  /** Hits remaining in the current window after this call. */
  remaining: number;
  /** When blocked, ms until the oldest hit ages out and a retry could succeed. */
  retryAfterMs: number;
}

/**
 * Record a hit for `key` and report whether it's within `max` per `windowMs`. A blocked hit is
 * NOT counted, so a caller hammering the endpoint can't push its own retry window forward.
 */
export function rateLimit(key: string, opts: RateLimitOptions): RateLimitResult {
  const now = Date.now();
  const namespace = opts.namespace ?? resolveRateLimitNamespace(key);
  const storeKey = normalizeKey(key);
  const bucket = getBucket(namespace);
  const existing = bucket.entries.get(storeKey);
  const isNewKey = existing === undefined;

  const maxEntries =
    namespace === "signin-identifier"
      ? SIGNIN_IDENTIFIER_MAX_ENTRIES
      : MAX_ENTRIES_PER_NAMESPACE;

  // Sweep periodically, and sweep eagerly when approaching or at capacity so expired
  // entries never lock out new identities.
  maybeSweep(
    bucket,
    now,
    isNewKey && bucket.entries.size >= Math.min(EAGER_SWEEP_THRESHOLD, maxEntries),
  );

  // `signin-identifier` uses bounded LRU/oldest-entry eviction so attacker-controlled
  // random identifier floods cannot lock out legitimate accounts; all other namespaces
  // (including fail-closed `signin-account` for real DB user IDs) never evict live entries.
  if (isNewKey && bucket.entries.size >= maxEntries) {
    let soonest = bucket.soonestExpiresAt;
    if (soonest <= now) {
      sweepExpired(bucket, now);
      soonest = bucket.soonestExpiresAt;
    }
    if (bucket.entries.size >= maxEntries) {
      if (namespace === "signin-identifier") {
        const oldestKey = bucket.entries.keys().next().value;
        if (oldestKey !== undefined) {
          bucket.entries.delete(oldestKey);
        }
      } else {
        const target = Number.isFinite(soonest)
          ? soonest
          : now + SWEEP_INTERVAL_MS;
        const retryAfterMs = Math.max(
          1_000,
          Math.min(target - now, SWEEP_INTERVAL_MS),
        );
        return { ok: false, remaining: 0, retryAfterMs };
      }
    }
  }

  const windowStart = now - opts.windowMs;
  const entry = isNewKey ? undefined : bucket.entries.get(storeKey);

  if (!entry) {
    if (opts.max <= 0) {
      return { ok: false, remaining: 0, retryAfterMs: opts.windowMs };
    }
    const expiresAt = now + opts.windowMs;
    bucket.entries.set(storeKey, {
      firstHit: now,
      hits: null,
      head: 0,
      expiresAt,
    });
    if (expiresAt < bucket.soonestExpiresAt) {
      bucket.soonestExpiresAt = expiresAt;
    }
    return { ok: true, remaining: opts.max - 1, retryAfterMs: 0 };
  }

  // Refresh LRU recency on active `signin-identifier` keys so hot accounts are retained
  // ahead of one-shot rotating probe identifiers.
  if (namespace === "signin-identifier") {
    bucket.entries.delete(storeKey);
    bucket.entries.set(storeKey, entry);
  }

  const activeCount = advanceEntryHead(entry, windowStart);
  if (activeCount >= opts.max) {
    const oldest = activeCount > 0 ? oldestActiveHit(entry) : now;
    const newest = activeCount > 0 ? newestActiveHit(entry, now) : now;
    entry.expiresAt = newest + opts.windowMs;
    if (entry.expiresAt < bucket.soonestExpiresAt) {
      bucket.soonestExpiresAt = entry.expiresAt;
    }
    const retryAfterMs = Math.max(0, oldest + opts.windowMs - now);
    return { ok: false, remaining: 0, retryAfterMs };
  }

  if (activeCount === 0) {
    entry.firstHit = now;
    entry.hits = null;
    entry.head = 0;
  } else if (entry.hits === null) {
    entry.hits = [entry.firstHit, now];
    entry.head = 0;
  } else {
    entry.hits.push(now);
  }
  const newCount = activeCount + 1;
  entry.expiresAt = now + opts.windowMs;
  if (entry.expiresAt < bucket.soonestExpiresAt) {
    bucket.soonestExpiresAt = entry.expiresAt;
  }
  return { ok: true, remaining: opts.max - newCount, retryAfterMs: 0 };
}

/**
 * Check whether an existing key is currently rate-limited without recording a hit or
 * allocating a new entry. Returns `ok: true` for absent or non-exhausted keys.
 */
export function peekRateLimit(
  key: string,
  opts: RateLimitOptions,
): RateLimitResult {
  const now = Date.now();
  const namespace = opts.namespace ?? resolveRateLimitNamespace(key);
  const bucket = namespaces.get(namespace);
  const entry = bucket?.entries.get(normalizeKey(key));
  if (!entry) {
    return { ok: true, remaining: opts.max, retryAfterMs: 0 };
  }
  const windowStart = now - opts.windowMs;
  const activeCount = advanceEntryHead(entry, windowStart);
  if (activeCount >= opts.max) {
    const oldest = activeCount > 0 ? oldestActiveHit(entry) : now;
    const retryAfterMs = Math.max(0, oldest + opts.windowMs - now);
    return { ok: false, remaining: 0, retryAfterMs };
  }
  return { ok: true, remaining: opts.max - activeCount, retryAfterMs: 0 };
}

/** Remove a single key from its namespace (e.g., rolling back a clamped cooldown on send failure). */
export function clearRateLimitKey(
  key: string,
  namespace?: RateLimitNamespace,
): void {
  const ns = namespace ?? resolveRateLimitNamespace(key);
  const bucket = namespaces.get(ns);
  if (!bucket) return;
  if (bucket.entries.delete(normalizeKey(key))) {
    bucket.soonestExpiresAt = 0;
  }
}

/** Clear all rate-limit buckets (for isolated unit tests). */
export function resetRateLimitsForTest(namespace?: RateLimitTestSelector): void {
  if (namespace === "signin") {
    for (const ns of SIGNIN_NAMESPACES) namespaces.delete(ns);
    return;
  }
  if (namespace) {
    namespaces.delete(namespace);
    return;
  }
  namespaces.clear();
}

/** Return the active entry count in a rate-limit namespace (for isolated unit tests). */
export function rateLimitEntryCountForTest(
  namespace: RateLimitTestSelector,
): number {
  if (namespace === "signin") {
    return SIGNIN_NAMESPACES.reduce(
      (sum, ns) => sum + (namespaces.get(ns)?.entries.size ?? 0),
      0,
    );
  }
  return namespaces.get(namespace)?.entries.size ?? 0;
}
