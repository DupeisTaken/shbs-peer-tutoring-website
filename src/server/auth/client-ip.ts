import { isIP } from "node:net";

/**
 * Canonicalize an IPv4 or IPv6 address into a stable rate-limit bucket key.
 * IPv6 addresses are grouped into `/64` prefixes to bound rotating privacy addresses,
 * IPv4-mapped IPv6 addresses share the bucket with their IPv4 form, and zone IDs or
 * malformed values fail closed to `"unknown"`.
 */
export function canonicalizeClientIp(raw: string | null | undefined): string {
  const value = (raw ?? "").trim();
  if (isIP(value) === 4) return value;
  if (isIP(value) === 6) {
    // Zone identifiers belong to local interfaces, not forwarded public client addresses.
    // Node accepts them as IPv6, but URL parsing does not; group them with invalid headers.
    if (value.includes("%")) return "unknown";
    const canonical = new URL(`http://[${value}]/`).hostname.slice(1, -1);
    const [left = "", right = ""] = canonical.split("::");
    const head = left ? left.split(":") : [];
    const tail = right ? right.split(":") : [];
    const expanded = canonical.includes("::")
      ? [
          ...head,
          ...Array<string>(8 - head.length - tail.length).fill("0"),
          ...tail,
        ]
      : head;
    // IPv4-mapped addresses share the same bucket as their ordinary IPv4 form.
    if (
      expanded.slice(0, 5).every((part) => Number.parseInt(part, 16) === 0) &&
      expanded[5] === "ffff"
    ) {
      const bytes = expanded.slice(6).flatMap((part) => {
        const parsed = Number.parseInt(part, 16);
        return [parsed >> 8, parsed & 255];
      });
      return bytes.join(".");
    }
    return `${expanded
      .slice(0, 4)
      .map((part) => Number.parseInt(part, 16).toString(16))
      .join(":")}::/64`;
  }
  return "unknown";
}

/**
 * Resolve the client IP exclusively from the header Caddy overwrites (`X-Signup-Client-IP`)
 * when the private proxy boundary is explicitly enabled (`SIGNUP_TRUST_PROXY === "true"`).
 * Client-spoofable `X-Forwarded-For` and `X-Real-IP` headers are never trusted directly.
 */
export function trustedClientIp(headers: Headers | undefined): string {
  if (process.env.SIGNUP_TRUST_PROXY !== "true") return "unknown";
  const address = headers?.get("x-signup-client-ip");
  if (!address || address.includes(",")) return "unknown";
  return canonicalizeClientIp(address);
}
