import { randomBytes } from "node:crypto";

/** Internal request header carrying the per-request CSP nonce from proxy.ts to Server Components. */
export const CSP_NONCE_HEADER = "x-nonce";

/** Hardened Permissions-Policy restricting unused powerful browser capabilities at the boundary. */
export const PERMISSIONS_POLICY =
  "camera=(), microphone=(), geolocation=(), payment=(), usb=(), browsing-topics=()";

/** Static boundary security headers applied in defense-in-depth at both Caddy and Next.js proxy. */
export const BOUNDARY_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": PERMISSIONS_POLICY,
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "X-Permitted-Cross-Domain-Policies": "none",
  "Origin-Agent-Cluster": "?1",
};

/** Fallback enforced CSP for non-document/API responses without their own stricter CSP. */
export const API_ENFORCED_CSP = "default-src 'none'; frame-ancestors 'none'";

/**
 * Non-script CSP resource directives shared by per-request HTML responses (`buildEnforcedCsp`)
 * and Caddy's static fallback (`STATIC_FALLBACK_ENFORCED_CSP`).
 *
 * `'strict-dynamic'` only propagates `script-src`; Aliyun CAPTCHA 2.0 Web/H5 V2 also loads
 * stylesheets/icons (`https://*.alicdn.com`), puzzle/slider images (`https://*.alicdn.com`,
 * `https://*.aliyuncs.com`), XHR/fetch validation calls (`https://*.aliyuncs.com`,
 * `https://*.alicdn.com`), and optional challenge frames (`https://*.aliyuncs.com`,
 * `https://*.alicdn.com`). Keep these aligned with `Caddyfile` and `Caddyfile.bluegreen`.
 */
export const SHARED_ENFORCED_CSP_NON_SCRIPT_DIRECTIVES: readonly string[] = [
  "default-src 'self'",
  "style-src 'self' 'unsafe-inline' https://*.alicdn.com",
  "img-src 'self' data: blob: https://*.alicdn.com https://*.aliyuncs.com",
  "font-src 'self' data: https://*.alicdn.com",
  "connect-src 'self' https://*.aliyuncs.com https://*.alicdn.com",
  "frame-src 'self' https://*.aliyuncs.com https://*.alicdn.com",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
];

/** Static enforced CSP fallback (used by Caddy for static assets, 308 redirects, 404s, and upstream errors). */
export const STATIC_FALLBACK_ENFORCED_CSP = [
  SHARED_ENFORCED_CSP_NON_SCRIPT_DIRECTIVES[0],
  "script-src 'self' https://o.alicdn.com",
  ...SHARED_ENFORCED_CSP_NON_SCRIPT_DIRECTIVES.slice(1),
  "upgrade-insecure-requests",
].join("; ");

/**
 * Generate a 128-bit cryptographically random per-request CSP nonce (base64).
 * Never reuse across requests or derive from predictable values.
 */
export function generateCspNonce(): string {
  return randomBytes(16).toString("base64");
}

export interface BuildEnforcedCspOptions {
  nonce: string;
  isDev?: boolean;
  upgradeInsecureRequests?: boolean;
}

/**
 * Build the strict enforced per-request Content-Security-Policy for HTML documents.
 *
 * - Scripts use `'nonce-<random>' 'strict-dynamic'` (zero `'unsafe-inline'`, zero `'unsafe-eval'`
 *   in production), allowing Next.js framework/page scripts and trusted dynamic loaders
 *   (i18n bundle fallback and optional Aliyun CAPTCHA SDK) while blocking injected inline or
 *   third-party scripts.
 * - `'self' https://o.alicdn.com` remain as CSP Level 2 fallbacks (ignored by CSP3 browsers
 *   when `'strict-dynamic'` is present).
 * - Non-script directives explicitly permit Aliyun CAPTCHA 2.0 resource origins (`*.alicdn.com`,
 *   `*.aliyuncs.com`) because `'strict-dynamic'` applies only to `script-src`.
 * - `'unsafe-eval'` is added strictly when `isDev` is true for React dev stack reconstruction.
 * - `upgrade-insecure-requests` is enabled on HTTPS requests so plain HTTP localhost dev works.
 */
export function buildEnforcedCsp({
  nonce,
  isDev = false,
  upgradeInsecureRequests = false,
}: BuildEnforcedCspOptions): string {
  const scriptSrc = [
    "'self'",
    `'nonce-${nonce}'`,
    "'strict-dynamic'",
    "https://o.alicdn.com",
    ...(isDev ? ["'unsafe-eval'"] : []),
  ].join(" ");

  const directives = [
    SHARED_ENFORCED_CSP_NON_SCRIPT_DIRECTIVES[0],
    `script-src ${scriptSrc}`,
    ...SHARED_ENFORCED_CSP_NON_SCRIPT_DIRECTIVES.slice(1),
    ...(upgradeInsecureRequests ? ["upgrade-insecure-requests"] : []),
  ];
  return directives.join("; ");
}

/** Detect whether the incoming request arrived over HTTPS (directly or behind a TLS reverse proxy). */
export function isHttpsRequest(request: {
  nextUrl: { protocol: string };
  headers: Headers;
}): boolean {
  if (request.nextUrl.protocol === "https:") return true;
  const forwardedProto = request.headers
    .get("x-forwarded-proto")
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();
  return forwardedProto === "https";
}

/**
 * Apply hardened boundary headers to a response without weakening any stricter header
 * already set by a specific route handler (e.g. `no-referrer` or sandbox CSP).
 */
export function applyBoundarySecurityHeaders(
  response: Response,
  options?: {
    csp?: string;
    skipReferrerPolicy?: boolean;
  },
): void {
  for (const [name, value] of Object.entries(BOUNDARY_SECURITY_HEADERS)) {
    if (options?.skipReferrerPolicy && name === "Referrer-Policy") continue;
    if (!response.headers.has(name)) {
      response.headers.set(name, value);
    }
  }
  if (options?.csp && !response.headers.has("Content-Security-Policy")) {
    response.headers.set("Content-Security-Policy", options.csp);
  }
}

/**
 * Forward server-generated request header overrides (`x-nonce`, `content-security-policy`)
 * on a Next.js middleware pass-through response (`x-middleware-next: 1`) so Next.js 16
 * automatically attaches the per-request nonce to framework/page scripts and Server Components
 * can read `headers().get("x-nonce")`. Any client-supplied `x-nonce` is always overwritten.
 */
export function attachProxyRequestHeaderOverrides(
  response: Response,
  originalRequestHeaders: Headers,
  overrides: Record<string, string>,
): void {
  if (response.headers.get("x-middleware-next") !== "1") return;
  const normalizedOverrides = new Map<string, string>();
  for (const [key, value] of Object.entries(overrides)) {
    normalizedOverrides.set(key.toLowerCase(), value);
  }

  const existingOverrideList = response.headers.get(
    "x-middleware-override-headers",
  );
  if (existingOverrideList) {
    const keys = existingOverrideList
      .split(",")
      .map((k) => k.trim().toLowerCase())
      .filter(Boolean);
    const keySet = new Set(keys);
    for (const [key, value] of normalizedOverrides) {
      response.headers.set(`x-middleware-request-${key}`, value);
      if (!keySet.has(key)) {
        keys.push(key);
        keySet.add(key);
      }
    }
    response.headers.set("x-middleware-override-headers", keys.join(","));
    return;
  }

  const merged = new Headers(originalRequestHeaders);
  for (const [key, value] of normalizedOverrides) {
    merged.set(key, value);
  }
  const keys: string[] = [];
  for (const [key, value] of merged) {
    response.headers.set(`x-middleware-request-${key}`, value);
    keys.push(key);
  }
  response.headers.set("x-middleware-override-headers", keys.join(","));
}
