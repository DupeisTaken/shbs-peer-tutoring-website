import type { NextAuthConfig } from "next-auth";

/**
 * Shared Auth.js session cookie syntax, chunking, and secret-rotation helpers.
 *
 * Used across `request-token.ts`, `session-recovery.ts`, and `signup-ingress.ts`
 * so every HTTP boundary enforces the exact same compact-JWE syntax, contiguous
 * chunk bounds (`<= 16` chunks, `<= 16 KiB`), cookie prefix priority
 * (`__Host-` > `__Secure-` > plain), and rotated `AUTH_SECRET` list.
 */

export const SESSION_COOKIE_PAIR_RE =
  /^((?:__Host-|__Secure-)?authjs\.session-token)(?:\.(0|[1-9]\d*))?$/;

/** Matches any session cookie (including malformed chunk suffixes) for cleanup. */
export const SESSION_COOKIE_CLEANUP_RE =
  /^(?:__Host-|__Secure-)?authjs\.session-token(?:\.\d+)?$/;

export const COMPACT_JWE_RE =
  /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

export const MAX_SESSION_COOKIE_CHUNKS = 16;
export const MAX_SESSION_COOKIE_VALUE_BYTES = 16_384;

export interface SessionCookieCandidate {
  cookieName: string;
  cookieHeader: string;
  rawNames: string[];
}

export function isSecureSessionCookieName(name: string): boolean {
  return name.startsWith("__Host-") || name.startsWith("__Secure-");
}

function cookiePriority(baseName: string): number {
  if (baseName.startsWith("__Host-")) return 0;
  if (baseName.startsWith("__Secure-")) return 1;
  return 2;
}

export function compareSessionCookieNames(a: string, b: string): number {
  return cookiePriority(a) - cookiePriority(b);
}

/**
 * Return configured Auth.js signing/encryption secrets in verification order:
 * `AUTH_SECRET`, sorted `AUTH_SECRET_<n>` rotation secrets, or `NEXTAUTH_SECRET`
 * fallback when neither is set.
 */
export function configuredAuthSecrets(
  explicit?: NextAuthConfig["secret"],
): string[] {
  if (typeof explicit === "string" && explicit.length > 0) {
    return [explicit];
  }
  if (Array.isArray(explicit)) {
    const valid = explicit.filter(
      (s): s is string => typeof s === "string" && s.length > 0,
    );
    if (valid.length > 0) return valid;
  }
  const secrets: string[] = [];
  if (process.env.AUTH_SECRET) secrets.push(process.env.AUTH_SECRET);
  const rotated = Object.keys(process.env)
    .map((key) => {
      const match = /^AUTH_SECRET_(\d+)$/.exec(key);
      return match ? { index: Number(match[1]), value: process.env[key] } : null;
    })
    .filter(
      (entry): entry is { index: number; value: string } =>
        entry !== null && Boolean(entry.value),
    )
    .sort((a, b) => a.index - b.index);
  for (const entry of rotated) secrets.push(entry.value);
  if (secrets.length === 0 && process.env.NEXTAUTH_SECRET) {
    secrets.push(process.env.NEXTAUTH_SECRET);
  }
  return secrets;
}

function decodeCookieValue(raw: string): string | null {
  const trimmed =
    raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')
      ? raw.slice(1, -1)
      : raw;
  if (!trimmed.includes("%")) return trimmed;
  try {
    return decodeURIComponent(trimmed);
  } catch {
    return null;
  }
}

/** Parse valid session cookie names (including chunked `.0`/`.1` parts) from a Cookie header. */
export function parseSessionCookieNames(cookieHeader: string | null): string[] {
  if (!cookieHeader?.includes("authjs.session-token")) return [];
  const names: string[] = [];
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (SESSION_COOKIE_PAIR_RE.test(name)) {
      names.push(name);
    }
  }
  return names;
}

/**
 * Synchronous fast-path extractor for Auth.js session cookies.
 * Returns null immediately when no syntactically valid compact JWE cookie
 * (single or contiguous `0..k-1` chunks, `<= 16` chunks, `<= 16 KiB` total)
 * is present, avoiding async crypto work on anonymous and dummy-cookie traffic.
 * Candidates are ordered `__Host-` > `__Secure-` > plain.
 */
export function extractSessionCookieCandidates(
  cookieHeader: string | null,
): SessionCookieCandidate[] | null {
  if (!cookieHeader?.includes("authjs.session-token")) {
    return null;
  }
  type Group = {
    single?: { rawName: string; raw: string; decoded: string };
    chunks: Map<number, { rawName: string; raw: string; decoded: string }>;
    oversized: boolean;
  };
  const groups = new Map<string, Group>();
  const seenNames = new Set<string>();

  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const rawName = part.slice(0, eq).trim();
    if (!rawName || seenNames.has(rawName)) continue;
    const match = SESSION_COOKIE_PAIR_RE.exec(rawName);
    if (!match) continue;
    seenNames.add(rawName);
    const baseName = match[1]!;
    const chunkIndexStr = match[2];
    const rawValue = part.slice(eq + 1).trim();
    const decoded = decodeCookieValue(rawValue);
    let group = groups.get(baseName);
    if (!group) {
      group = { chunks: new Map(), oversized: false };
      groups.set(baseName, group);
    }
    if (decoded === null || decoded.length > MAX_SESSION_COOKIE_VALUE_BYTES) {
      group.oversized = true;
      continue;
    }
    if (chunkIndexStr === undefined) {
      group.single = { rawName, raw: rawValue, decoded };
    } else {
      const idx = Number(chunkIndexStr);
      if (!Number.isSafeInteger(idx) || idx >= MAX_SESSION_COOKIE_CHUNKS) {
        group.oversized = true;
        continue;
      }
      group.chunks.set(idx, { rawName, raw: rawValue, decoded });
    }
  }

  const candidates: SessionCookieCandidate[] = [];
  for (const [cookieName, group] of groups) {
    if (group.oversized) continue;
    if (group.single && group.chunks.size === 0) {
      if (COMPACT_JWE_RE.test(group.single.decoded)) {
        candidates.push({
          cookieName,
          cookieHeader: `${cookieName}=${group.single.raw}`,
          rawNames: [group.single.rawName],
        });
      }
      continue;
    }
    if (group.chunks.size > 0 && !group.single) {
      let combined = "";
      const pairs: string[] = [];
      const rawNames: string[] = [];
      let contiguous = true;
      for (let i = 0; i < group.chunks.size; i++) {
        const chunk = group.chunks.get(i);
        if (!chunk) {
          contiguous = false;
          break;
        }
        combined += chunk.decoded;
        if (combined.length > MAX_SESSION_COOKIE_VALUE_BYTES) {
          contiguous = false;
          break;
        }
        pairs.push(`${chunk.rawName}=${chunk.raw}`);
        rawNames.push(chunk.rawName);
      }
      if (contiguous && COMPACT_JWE_RE.test(combined)) {
        candidates.push({
          cookieName,
          cookieHeader: pairs.join("; "),
          rawNames,
        });
      }
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => compareSessionCookieNames(a.cookieName, b.cookieName));
  return candidates;
}
