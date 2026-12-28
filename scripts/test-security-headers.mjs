import assert from "node:assert/strict";
import test from "node:test";
import {
  assertPublicSecurityHeaders,
  routes,
} from "./security-headers-probe.mjs";

// Opt-in public response probe: never starts a server or submits a form. Run only
// against the scheduled isolated proxy or an approved deployed URL, without cookies.
const baseUrl = process.env.TEST_BASE_URL;
assert.ok(baseUrl, "Set TEST_BASE_URL to the HTTPS proxy URL explicitly");
const base = new URL(baseUrl);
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

for (const route of routes) {
  test(`public security headers: ${route}`, async () => {
    // Manual redirects also check the policy on auth redirects, without leaking
    // credentials or silently following an unexpected external Location.
    const response = await fetch(new URL(route, base), {
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    try {
      assertPublicSecurityHeaders(route, response, base);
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
  assert.equal(
    nonces.size,
    2,
    "Consecutive requests must not reuse a CSP nonce",
  );
});
