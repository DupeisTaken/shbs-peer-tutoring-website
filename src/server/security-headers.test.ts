import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { NextResponse } from "next/server";
import {
  API_ENFORCED_CSP,
  BOUNDARY_SECURITY_HEADERS,
  CSP_NONCE_HEADER,
  STATIC_FALLBACK_ENFORCED_CSP,
  applyBoundarySecurityHeaders,
  attachProxyRequestHeaderOverrides,
  buildEnforcedCsp,
  generateCspNonce,
  isHttpsRequest,
} from "./security-headers";

describe("security-headers", () => {
  it("generates unique 128-bit base64 CSP nonces", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 64; i++) {
      const nonce = generateCspNonce();
      expect(nonce).toMatch(/^[A-Za-z0-9+/=]{24}$/);
      seen.add(nonce);
    }
    expect(seen.size).toBe(64);
  });

  it("builds strict production CSP without unsafe-inline or unsafe-eval in script-src", () => {
    const nonce = generateCspNonce();
    const prodHttps = buildEnforcedCsp({
      nonce,
      isDev: false,
      upgradeInsecureRequests: true,
    });
    const directives = prodHttps.split("; ").map((d) => d.trim());
    expect(directives).toContain("default-src 'self'");
    expect(directives).toContain(
      `script-src 'self' 'nonce-${nonce}' 'strict-dynamic' https://o.alicdn.com`,
    );
    expect(directives).toContain("object-src 'none'");
    expect(directives).toContain("base-uri 'self'");
    expect(directives).toContain("form-action 'self'");
    expect(directives).toContain("frame-ancestors 'none'");
    expect(directives).toContain("upgrade-insecure-requests");

    const scriptDirective = directives.find((d) => d.startsWith("script-src "));
    expect(scriptDirective).not.toContain("'unsafe-inline'");
    expect(scriptDirective).not.toContain("'unsafe-eval'");

    const devHttp = buildEnforcedCsp({
      nonce,
      isDev: true,
      upgradeInsecureRequests: false,
    });
    expect(devHttp).toContain("'unsafe-eval'");
    expect(devHttp).not.toContain("upgrade-insecure-requests");
  });

  it("applies boundary headers without weakening stricter route-owned headers", () => {
    const res = new Response("ok", {
      headers: {
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      },
    });
    applyBoundarySecurityHeaders(res, { csp: API_ENFORCED_CSP });
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("content-security-policy")).toBe(
      "default-src 'none'; sandbox",
    );
    for (const [name, value] of Object.entries(BOUNDARY_SECURITY_HEADERS)) {
      if (name === "Referrer-Policy") continue;
      expect(res.headers.get(name)).toBe(value);
    }
  });

  it("forwards server-generated nonce overrides on NextResponse.next() and overwrites client-spoofed x-nonce", () => {
    const nextRes = NextResponse.next();
    const incoming = new Headers({
      cookie: "theme=dark",
      "x-nonce": "attacker-forged-nonce",
    });
    const nonce = generateCspNonce();
    const csp = buildEnforcedCsp({ nonce });
    attachProxyRequestHeaderOverrides(nextRes, incoming, {
      [CSP_NONCE_HEADER]: nonce,
      "content-security-policy": csp,
    });
    expect(nextRes.headers.get("x-middleware-request-x-nonce")).toBe(nonce);
    expect(
      nextRes.headers.get("x-middleware-request-content-security-policy"),
    ).toBe(csp);
    expect(nextRes.headers.get("x-middleware-request-cookie")).toBe(
      "theme=dark",
    );
    const overrideKeys = (
      nextRes.headers.get("x-middleware-override-headers") ?? ""
    ).split(",");
    expect(overrideKeys).toContain("x-nonce");
    expect(overrideKeys).toContain("content-security-policy");
    expect(overrideKeys).toContain("cookie");

    // Existing x-middleware-override-headers (e.g., stripped session cookies) are preserved.
    const existingOverrideRes = NextResponse.next({
      request: { headers: new Headers({ cookie: "theme=dark" }) },
    });
    attachProxyRequestHeaderOverrides(existingOverrideRes, incoming, {
      [CSP_NONCE_HEADER]: nonce,
      "content-security-policy": csp,
    });
    expect(existingOverrideRes.headers.get("x-middleware-request-cookie")).toBe(
      "theme=dark",
    );
    expect(
      existingOverrideRes.headers.get("x-middleware-request-x-nonce"),
    ).toBe(nonce);

    // Redirect responses must not gain x-middleware-override-headers.
    const redirectRes = NextResponse.redirect("https://school.example/signin");
    attachProxyRequestHeaderOverrides(redirectRes, incoming, {
      [CSP_NONCE_HEADER]: nonce,
    });
    expect(redirectRes.headers.get("x-middleware-override-headers")).toBeNull();
  });

  it("detects HTTPS from protocol or x-forwarded-proto", () => {
    expect(
      isHttpsRequest({
        nextUrl: { protocol: "https:" },
        headers: new Headers(),
      }),
    ).toBe(true);
    expect(
      isHttpsRequest({
        nextUrl: { protocol: "http:" },
        headers: new Headers({ "x-forwarded-proto": "https, http" }),
      }),
    ).toBe(true);
    expect(
      isHttpsRequest({
        nextUrl: { protocol: "http:" },
        headers: new Headers({ "x-forwarded-proto": "http" }),
      }),
    ).toBe(false);
  });

  it("keeps STATIC_FALLBACK_ENFORCED_CSP aligned with Caddyfile", () => {
    const caddy = readFileSync(path.resolve(process.cwd(), "Caddyfile"), "utf8");
    const match = /\?Content-Security-Policy "([^"]+)"/.exec(caddy);
    expect(match?.[1]).toBe(STATIC_FALLBACK_ENFORCED_CSP);
  });
});
