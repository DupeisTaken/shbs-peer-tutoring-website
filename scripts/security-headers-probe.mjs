import assert from "node:assert/strict";

export const EXPECTED_FALLBACK_ENFORCED_CSP_DIRECTIVES = [
  "default-src 'self'",
  "script-src 'self' https://o.alicdn.com",
  "style-src 'self' 'unsafe-inline' https://*.alicdn.com",
  "img-src 'self' data: blob: https://*.alicdn.com https://*.aliyuncs.com",
  "font-src 'self' data: https://*.alicdn.com",
  "connect-src 'self' https://*.aliyuncs.com https://*.alicdn.com",
  "frame-src 'self' https://*.aliyuncs.com https://*.alicdn.com",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "upgrade-insecure-requests",
];

export const NONCE_SCRIPT_SRC_RE =
  /^script-src 'self' 'nonce-[A-Za-z0-9+/=]{24}' 'strict-dynamic' https:\/\/o\.alicdn\.com$/;

export const DEFAULT_REFERRER_POLICY = "strict-origin-when-cross-origin";

// Static public assets and `next.config.js` permanent redirects execute before
// `src/proxy.ts`, so they receive Caddy's static fallback CSP and fallback
// Referrer-Policy rather than a proxy nonce or capability-page Referrer-Policy.
export const NEXT_CONFIG_REDIRECT_ROUTES = new Map([
  ["/signup", "/tutee-signup"],
  ["/register", "/register-account"],
  ["/tutee", "/tutee-signup"],
  ["/tutor", "/tutor-signup"],
  ["/viewer", "/viewer-signup"],
  ["/crew", "/crew-signup"],
]);

export const STATIC_FALLBACK_ROUTES = new Set([
  "/icon.png",
  ...NEXT_CONFIG_REDIRECT_ROUTES.keys(),
]);

// Canonical capability pages handled by `src/proxy.ts` intentionally enforce
// stricter `no-referrer` privacy so invitation/capability URLs do not leak.
export const ROUTE_REFERRER_POLICIES = new Map([
  ["/register-account", "no-referrer"],
  ["/tutee-signup/account", "no-referrer"],
]);

/**
 * Resolve the exact expected `Referrer-Policy` header value for a probed route.
 * @param {string} route
 * @returns {string}
 */
export function expectedReferrerPolicyForRoute(route) {
  return ROUTE_REFERRER_POLICIES.get(route) ?? DEFAULT_REFERRER_POLICY;
}

export const routes = [
  "/",
  "/signin",
  "/signup",
  "/register",
  "/register-account",
  "/tutee",
  "/tutee-signup",
  "/tutee-signup/account",
  "/tutor",
  "/viewer",
  "/viewer-signup",
  "/tutor-signup",
  "/crew-signup",
  "/crew",
  "/localization",
  "/admin",
  "/icon.png",
  "/__security_header_missing_page__",
];

/**
 * Validate public security headers and redirect invariants for one probed route.
 * @param {string} route
 * @param {Pick<Response, "status" | "headers">} response
 * @param {URL} base
 */
export function assertPublicSecurityHeaders(route, response, base) {
  assert.ok(
    response.status >= 200 && response.status < 500,
    `Unexpected status ${response.status}`,
  );
  if (route !== "/__security_header_missing_page__")
    assert.notEqual(response.status, 404);
  const h = response.headers;
  assert.equal(h.get("strict-transport-security"), "max-age=31536000");
  assert.equal(h.get("x-content-type-options"), "nosniff");
  assert.equal(h.get("referrer-policy"), expectedReferrerPolicyForRoute(route));
  assert.equal(h.get("x-frame-options"), "DENY");
  assert.equal(
    h.get("permissions-policy"),
    "camera=(), microphone=(), geolocation=(), payment=(), usb=(), browsing-topics=()",
  );
  assert.equal(h.get("cross-origin-opener-policy"), "same-origin");
  assert.equal(h.get("cross-origin-resource-policy"), "same-origin");
  assert.equal(h.get("x-permitted-cross-domain-policies"), "none");
  assert.equal(h.get("origin-agent-cluster"), "?1");
  assert.equal(h.get("content-security-policy-report-only"), null);

  const csp = h.get("content-security-policy");
  assert.ok(csp, "Enforced Content-Security-Policy header must be present");
  const directives = csp
    .split(";")
    .map((directive) => directive.trim())
    .filter(Boolean);
  if (STATIC_FALLBACK_ROUTES.has(route)) {
    assert.deepEqual(directives, EXPECTED_FALLBACK_ENFORCED_CSP_DIRECTIVES);
  } else {
    assert.equal(
      directives.length,
      EXPECTED_FALLBACK_ENFORCED_CSP_DIRECTIVES.length,
    );
    const scriptDirective = directives.find((d) => d.startsWith("script-src "));
    assert.ok(scriptDirective, "script-src directive must be present");
    assert.match(scriptDirective, NONCE_SCRIPT_SRC_RE);
    assert.doesNotMatch(scriptDirective, /'unsafe-inline'|'unsafe-eval'/);
    assert.deepEqual(
      directives.filter((d) => !d.startsWith("script-src ")),
      EXPECTED_FALLBACK_ENFORCED_CSP_DIRECTIVES.filter(
        (d) => !d.startsWith("script-src "),
      ),
    );
  }
  assert.equal(h.get("x-powered-by"), null);
  assert.equal(h.get("server"), null);
  const expectedRedirectTarget = NEXT_CONFIG_REDIRECT_ROUTES.get(route);
  if (expectedRedirectTarget) {
    assert.equal(
      response.status,
      308,
      `${route} must return Next.js 308 permanent redirect`,
    );
    const location = h.get("location");
    assert.ok(location, "Redirect must supply Location");
    const resolved = new URL(location, base);
    assert.equal(resolved.origin, base.origin);
    assert.equal(resolved.pathname, expectedRedirectTarget);
  } else if (response.status >= 300 && response.status < 400) {
    const location = h.get("location");
    assert.ok(location, "Redirect must supply Location");
    assert.equal(new URL(location, base).origin, base.origin);
  }
}
