import assert from "node:assert/strict";
import test from "node:test";

// Opt-in public response probe: never starts a server or submits a form. Run only
// against the scheduled isolated proxy or an approved deployed URL, without cookies.
assert.ok(
  process.env.TEST_BASE_URL,
  "Set TEST_BASE_URL to the HTTPS proxy URL explicitly",
);
const base = new URL(process.env.TEST_BASE_URL);
assert.equal(
  base.protocol,
  "https:",
  "Use the TLS proxy with a trusted certificate",
);
assert.equal(base.username + base.password + base.search + base.hash, "");
assert.equal(
  base.pathname,
  "/",
  "Supply the origin, without an application path",
);

const EXPECTED_FALLBACK_ENFORCED_CSP_DIRECTIVES = [
  "default-src 'self'",
  "script-src 'self' https://o.alicdn.com",
  "style-src 'self' 'unsafe-inline' https://*.alicdn.com",
  "img-src 'self' data: blob: https://*.alicdn.com https://*.aliyuncs.com",
  "font-src 'self' data: https://*.alicdn.com",
  "connect-src 'self' https://*.aliyuncs.com https://*.alicdn.com",
  "frame-src 'self' https://*.aliyuncs.com https://*.alicdn.com",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "upgrade-insecure-requests",
];

const NONCE_SCRIPT_SRC_RE =
  /^script-src 'self' 'nonce-[A-Za-z0-9+/=]{24}' 'strict-dynamic' https:\/\/o\.alicdn\.com$/;

// Static public assets and `next.config.js` permanent redirects execute before
// `src/proxy.ts`, so they receive Caddy's static fallback CSP rather than a proxy nonce.
const NEXT_CONFIG_REDIRECT_ROUTES = new Map([
  ["/signup", "/tutee-signup"],
  ["/register", "/register-account"],
  ["/tutee", "/tutee-signup"],
  ["/tutor", "/tutor-signup"],
  ["/viewer", "/viewer-signup"],
  ["/crew", "/crew-signup"],
]);

const STATIC_FALLBACK_ROUTES = new Set([
  "/icon.png",
  ...NEXT_CONFIG_REDIRECT_ROUTES.keys(),
]);

const routes = [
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

for (const route of routes) {
  test(`public security headers: ${route}`, async () => {
    // Manual redirects also check the policy on auth redirects, without leaking
    // credentials or silently following an unexpected external Location.
    const response = await fetch(new URL(route, base), {
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    try {
      assert.ok(
        response.status >= 200 && response.status < 500,
        `Unexpected status ${response.status}`,
      );
      if (route !== "/__security_header_missing_page__")
        assert.notEqual(response.status, 404);
      const h = response.headers;
      assert.equal(h.get("strict-transport-security"), "max-age=31536000");
      assert.equal(h.get("x-content-type-options"), "nosniff");
      assert.equal(h.get("referrer-policy"), "strict-origin-when-cross-origin");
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
        const scriptDirective = directives.find((d) =>
          d.startsWith("script-src "),
        );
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
    } finally {
      // Header checks do not need to retain page bodies or participant data.
      await response.body?.cancel();
    }
  });
}

test("per-request CSP nonces are unique across consecutive document requests", async () => {
  const nonces = new Set();
  for (let i = 0; i < 2; i++) {
    const response = await fetch(new URL("/", base), {
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    try {
      const csp = response.headers.get("content-security-policy") ?? "";
      const match = /'nonce-([A-Za-z0-9+/=]{24})'/.exec(csp);
      assert.ok(match, "Document response must carry a per-request CSP nonce");
      nonces.add(match[1]);
    } finally {
      await response.body?.cancel();
    }
  }
  assert.equal(nonces.size, 2, "Consecutive requests must not reuse a CSP nonce");
});
