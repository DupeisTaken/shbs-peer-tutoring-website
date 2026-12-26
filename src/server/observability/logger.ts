/**
 * Zero-dependency structured single-line NDJSON server logger.
 *
 * Strictly DB-only / runtime-neutral: MUST NOT import `~/env`, `~/server/db`,
 * or `~/server/transactions` because it is transitively imported by `notify-bus.ts`
 * and DB-only operator CLIs (`scripts/recovery.ts`).
 */

export type LogLevel = "info" | "warn" | "error";

export type LogMetaValue = string | number | boolean | null | undefined;
export type LogMeta = Record<string, LogMetaValue>;

const RESERVED_KEYS = new Set(["ts", "level", "component", "event"]);
const MAX_STRING_META_LENGTH = 512;
const SENSITIVE_META_KEY_RE =
  /secret|token|password|passwd|cookie|authorization|credential|apikey|key/i;
const POSTGRES_CREDENTIAL_RE = /postgres(?:ql)?:\/\/[^@\s]+@/gi;
const BEARER_TOKEN_RE = /Bearer\s+\S+/gi;
const REDACTED_VALUE = "[REDACTED]";

function scrubLogString(value: string): string {
  const scrubbed = value
    .replace(POSTGRES_CREDENTIAL_RE, "postgresql://[REDACTED]@")
    .replace(BEARER_TOKEN_RE, "Bearer [REDACTED]");
  return scrubbed.length > MAX_STRING_META_LENGTH
    ? scrubbed.slice(0, MAX_STRING_META_LENGTH)
    : scrubbed;
}

/**
 * Extract safe, non-PII diagnostic metadata from an unknown error.
 * Matches `safeErrorMeta` in `src/server/transactions.ts`: allowlists only error
 * class names and transport/SQL error codes — never raw error messages, stack
 * traces, SQL parameters, email addresses, tokens, or credentials.
 */
export function extractSafeErrorMeta(
  error: unknown,
): Record<string, string | number> {
  if (!error || typeof error !== "object") return { type: typeof error };
  const record = error as Record<string, unknown>;
  const meta: Record<string, string | number> = {};
  if (typeof record.name === "string" && record.name.length <= 64) {
    meta.name = record.name;
  }
  for (const key of ["code", "errno", "syscall", "command"] as const) {
    const value = record[key];
    if (typeof value === "string" && value.length <= 64) meta[key] = value;
    else if (typeof value === "number" && Number.isFinite(value))
      meta[key] = value;
  }
  for (const key of ["responseCode", "statusCode"] as const) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) meta[key] = value;
  }
  const cause = record.cause;
  if (cause && typeof cause === "object" && "code" in cause) {
    const causeCode = (cause as Record<string, unknown>).code;
    if (typeof causeCode === "string" && causeCode.length <= 64) {
      meta.causeCode = causeCode;
    }
  }
  return Object.keys(meta).length ? meta : { name: "UnknownError" };
}

export function formatStructuredLog(
  level: LogLevel,
  component: string,
  event: string,
  meta?: LogMeta,
): string {
  const entry: Record<string, string | number | boolean | null> = {
    ts: new Date().toISOString(),
    level,
    component,
    event,
  };
  if (meta) {
    for (const [key, value] of Object.entries(meta)) {
      if (value === undefined || RESERVED_KEYS.has(key)) continue;
      if (SENSITIVE_META_KEY_RE.test(key)) {
        entry[key] = REDACTED_VALUE;
        continue;
      }
      if (typeof value === "string") {
        entry[key] = scrubLogString(value);
      } else if (typeof value === "number") {
        if (Number.isFinite(value)) entry[key] = value;
      } else if (typeof value === "boolean" || value === null) {
        entry[key] = value;
      }
    }
  }
  return JSON.stringify(entry);
}

export function logInfo(
  component: string,
  event: string,
  meta?: LogMeta,
): void {
  console.info(formatStructuredLog("info", component, event, meta));
}

export function logWarn(
  component: string,
  event: string,
  meta?: LogMeta,
): void {
  console.warn(formatStructuredLog("warn", component, event, meta));
}

export function logError(
  component: string,
  event: string,
  meta?: LogMeta,
): void {
  console.error(formatStructuredLog("error", component, event, meta));
}
