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
 */

interface Entry {
  /** Hit timestamps (ms) within the active window, oldest first. */
  hits: number[];
  /** Timestamp (ms) when the newest recorded hit ages out of its window. */
  expiresAt: number;
}

export type RateLimitNamespace =
  | "authenticated"
  | "signin"
  | "auth-boundary"
  | "invitation-auth"
  | "recovery"
  | "registration"
  | "public-endpoints"
  | "session-calendar"
  | "live-poll"
  | "i18n"
  | "default";

interface NamespaceBucket {
  entries: Map<string, Entry>;
  lastSweep: number;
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
    let deleted = false;
    for (const bucket of namespaces.values()) {
      if (bucket.entries.delete(key)) deleted = true;
    }
    return deleted;
  },
  get(key: string) {
    for (const bucket of namespaces.values()) {
      const entry = bucket.entries.get(key);
      if (entry) return entry;
    }
    return undefined;
  },
  has(key: string) {
    for (const bucket of namespaces.values()) {
      if (bucket.entries.has(key)) return true;
    }
    return false;
  },
};

const SWEEP_INTERVAL_MS = 60_000;
const MAX_ENTRIES_PER_NAMESPACE = 10_000;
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
];
const SIGNIN_PREFIXES = ["signin:", "signin-2fa:", "signin-2fa-resend:"];
// Isolate `/api/auth/[...nextauth]` HTTP boundary buckets from invitation actions so
// unauthenticated invitation traffic can never exhaust `/api/auth/*` slots.
const AUTH_BOUNDARY_PREFIXES = ["auth-route:"];
const INVITATION_AUTH_PREFIXES = ["signin-invitation:", "register-action:"];
const RECOVERY_PREFIXES = ["pwreset:"];
const REGISTRATION_PREFIXES = ["reg:", "survey:"];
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
];
const SESSION_CALENDAR_PREFIXES = ["session-calendar:"];
const LIVE_POLL_PREFIXES = ["live-poll:"];
const I18N_PREFIXES = ["i18n-bundle:", "locale-action:"];

export function resolveRateLimitNamespace(key: string): RateLimitNamespace {
  if (AUTHENTICATED_PREFIXES.some((p) => key.startsWith(p))) {
    return "authenticated";
  }
  if (SIGNIN_PREFIXES.some((p) => key.startsWith(p))) return "signin";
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
    bucket = { entries: new Map<string, Entry>(), lastSweep: 0 };
    namespaces.set(namespace, bucket);
  }
  return bucket;
}

function sweepExpired(bucket: NamespaceBucket, now: number): void {
  bucket.lastSweep = now;
  for (const [key, entry] of bucket.entries) {
    if (entry.expiresAt <= now || entry.hits.length === 0) {
      bucket.entries.delete(key);
    }
  }
}

function maybeSweep(bucket: NamespaceBucket, now: number, force = false): void {
  if (!force && now - bucket.lastSweep < SWEEP_INTERVAL_MS) return;
  sweepExpired(bucket, now);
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
  const bucket = getBucket(namespace);
  const isNewKey = !bucket.entries.has(key);

  // Sweep periodically, and sweep eagerly when approaching or at capacity so expired
  // entries never lock out new identities.
  maybeSweep(
    bucket,
    now,
    isNewKey && bucket.entries.size >= EAGER_SWEEP_THRESHOLD,
  );

  // Never evict a live bucket to admit a rotating identity.
  if (isNewKey && bucket.entries.size >= MAX_ENTRIES_PER_NAMESPACE) {
    let soonest = now + SWEEP_INTERVAL_MS;
    for (const entry of bucket.entries.values()) {
      if (entry.expiresAt < soonest) soonest = entry.expiresAt;
    }
    const retryAfterMs = Math.max(
      1_000,
      Math.min(soonest - now, SWEEP_INTERVAL_MS),
    );
    return { ok: false, remaining: 0, retryAfterMs };
  }

  const windowStart = now - opts.windowMs;
  const entry = bucket.entries.get(key);
  const hits = (entry?.hits ?? []).filter((t) => t > windowStart);

  if (hits.length >= opts.max) {
    const newest = hits[hits.length - 1] ?? now;
    bucket.entries.set(key, { hits, expiresAt: newest + opts.windowMs });
    const retryAfterMs = Math.max(0, hits[0]! + opts.windowMs - now);
    return { ok: false, remaining: 0, retryAfterMs };
  }

  hits.push(now);
  bucket.entries.set(key, { hits, expiresAt: now + opts.windowMs });
  return { ok: true, remaining: opts.max - hits.length, retryAfterMs: 0 };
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
  const entry = bucket?.entries.get(key);
  if (!entry) {
    return { ok: true, remaining: opts.max, retryAfterMs: 0 };
  }
  const windowStart = now - opts.windowMs;
  const hits = entry.hits.filter((t) => t > windowStart);
  if (hits.length >= opts.max) {
    const retryAfterMs = Math.max(0, hits[0]! + opts.windowMs - now);
    return { ok: false, remaining: 0, retryAfterMs };
  }
  return { ok: true, remaining: opts.max - hits.length, retryAfterMs: 0 };
}

/** Clear all rate-limit buckets (for isolated unit tests). */
export function resetRateLimitsForTest(namespace?: RateLimitNamespace): void {
  if (namespace) {
    namespaces.delete(namespace);
    return;
  }
  namespaces.clear();
}

/** Return the active entry count in a rate-limit namespace (for isolated unit tests). */
export function rateLimitEntryCountForTest(
  namespace: RateLimitNamespace,
): number {
  return namespaces.get(namespace)?.entries.size ?? 0;
}
