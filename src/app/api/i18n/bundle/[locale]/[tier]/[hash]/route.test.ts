import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  compiledClientI18nCacheSizeForTest,
  getCompiledClientI18nBundle,
  resetCompiledClientI18nCacheForTest,
} from "~/server/i18n/client-bundle";
import { resetRateLimitsForTest } from "~/server/rate-limit";
import { GET } from "./route";

describe("GET /api/i18n/bundle/[locale]/[tier]/[hash]", () => {
  beforeEach(() => {
    resetRateLimitsForTest();
    resetCompiledClientI18nCacheForTest();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetRateLimitsForTest();
  });
  it("serves immutable content-hashed JS for matching hashes and no-store fallback on rolling-deploy mismatch", async () => {
    const compiled = await getCompiledClientI18nBundle("en", "signed-in");
    expect(compiled.hash).toMatch(/^[a-f0-9]{16}$/);

    const ok = await GET(
      new Request(`http://localhost${compiled.scriptUrl}`),
      {
        params: Promise.resolve({
          locale: "en",
          tier: "signed-in",
          hash: `${compiled.hash}.js`,
        }),
      },
    );
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe(
      "application/javascript; charset=utf-8",
    );
    expect(ok.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
    const body = await ok.text();
    expect(body).toContain(JSON.stringify(compiled.bundleId));
    expect(body).not.toContain("</script");

    // Rolling deploy hash mismatch -> serves valid JS keyed to requested bundleId with no-store.
    const oldHash = "0000000000000000";
    const fallback = await GET(
      new Request(`http://localhost/api/i18n/bundle/en/signed-in/${oldHash}.js`),
      {
        params: Promise.resolve({
          locale: "en",
          tier: "signed-in",
          hash: `${oldHash}.js`,
        }),
      },
    );
    expect(fallback.status).toBe(200);
    expect(fallback.headers.get("cache-control")).toBe("no-store");
    expect(await fallback.text()).toContain(
      JSON.stringify(`en.signed-in.${oldHash}`),
    );
  });

  it("rejects invalid tier, locale, or hash with 404", async () => {
    for (const params of [
      { locale: "en", tier: "bogus", hash: "0000000000000000.js" },
      { locale: "x", tier: "signed-in", hash: "0000000000000000.js" },
      { locale: "../etc", tier: "signed-in", hash: "0000000000000000.js" },
      { locale: "en", tier: "public", hash: "not-hex.js" },
      { locale: "en", tier: "public", hash: "0000.js" },
    ]) {
      const bad = await GET(
        new Request(
          `http://localhost/api/i18n/bundle/${encodeURIComponent(params.locale)}/${params.tier}/${params.hash}`,
        ),
        { params: Promise.resolve(params) },
      );
      expect(bad.status, JSON.stringify(params)).toBe(404);
      expect(bad.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("serves immutable public-tier and private admin-tier bundles with nosniff header", async () => {
    const pub = await getCompiledClientI18nBundle("zh", "public");
    const pubRes = await GET(
      new Request(`http://localhost${pub.scriptUrl}`),
      {
        params: Promise.resolve({
          locale: "zh",
          tier: "public",
          hash: `${pub.hash}.js`,
        }),
      },
    );
    expect(pubRes.status).toBe(200);
    expect(pubRes.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(pubRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await pubRes.text()).toContain(JSON.stringify(pub.bundleId));

    const admin = await getCompiledClientI18nBundle("en", "admin");
    const adminRes = await GET(
      new Request(`http://localhost${admin.scriptUrl}`),
      {
        params: Promise.resolve({
          locale: "en",
          tier: "admin",
          hash: `${admin.hash}.js`,
        }),
      },
    );
    expect(adminRes.status).toBe(200);
    expect(adminRes.headers.get("cache-control")).toBe(
      "private, max-age=31536000, immutable",
    );
    expect(adminRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(adminRes.headers.get("cross-origin-resource-policy")).toBe(
      "same-origin",
    );

    const accountReview = await getCompiledClientI18nBundle(
      "zh",
      "account-review",
    );
    const reviewRes = await GET(
      new Request(`http://localhost${accountReview.scriptUrl}`),
      {
        params: Promise.resolve({
          locale: "zh",
          tier: "account-review",
          hash: `${accountReview.hash}.js`,
        }),
      },
    );
    expect(reviewRes.status).toBe(200);
    expect(reviewRes.headers.get("cache-control")).toBe(
      "private, max-age=31536000, immutable",
    );
    expect(reviewRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(reviewRes.headers.get("cross-origin-resource-policy")).toBe(
      "same-origin",
    );
    const reviewBody = await reviewRes.text();
    expect(reviewBody).toContain(JSON.stringify(accountReview.bundleId));
    expect(reviewBody).not.toContain("__SHBS_ACCOUNT_ERRORS__");

    const oldReviewHash = "1111111111111111";
    const reviewFallback = await GET(
      new Request(
        `http://localhost/api/i18n/bundle/zh/account-review/${oldReviewHash}.js`,
      ),
      {
        params: Promise.resolve({
          locale: "zh",
          tier: "account-review",
          hash: `${oldReviewHash}.js`,
        }),
      },
    );
    expect(reviewFallback.status).toBe(200);
    expect(reviewFallback.headers.get("cache-control")).toBe("no-store");
    expect(await reviewFallback.text()).toContain(
      JSON.stringify(`zh.account-review.${oldReviewHash}`),
    );
  });

  it("rejects unknown locale slugs with 404 without growing the in-memory bundle cache", async () => {
    vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
    const sizeBefore = compiledClientI18nCacheSizeForTest();
    for (let i = 0; i < 40; i++) {
      const slug = `evil_${i}`;
      const res = await GET(
        new Request(
          `http://localhost/api/i18n/bundle/${slug}/admin/0000000000000000.js`,
          { headers: { "x-signup-client-ip": "192.0.2.95" } },
        ),
        {
          params: Promise.resolve({
            locale: slug,
            tier: "admin",
            hash: "0000000000000000.js",
          }),
        },
      );
      expect(res.status).toBe(404);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    expect(compiledClientI18nCacheSizeForTest()).toBe(sizeBefore);
  });

  it("rate-limits hash-miss fallback amplification and per-IP bundle floods with 429 while preserving school-NAT headroom", async () => {
    vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
    for (let i = 0; i < 200; i++) {
      const res = await GET(
        new Request(
          "http://localhost/api/i18n/bundle/en/public/0000000000000000.js",
          { headers: { "x-signup-client-ip": "192.0.2.96" } },
        ),
        {
          params: Promise.resolve({
            locale: "en",
            tier: "public",
            hash: "0000000000000000.js",
          }),
        },
      );
      expect(res.status).toBe(200);
    }
    const missBlocked = await GET(
      new Request(
        "http://localhost/api/i18n/bundle/en/public/0000000000000000.js",
        { headers: { "x-signup-client-ip": "192.0.2.96" } },
      ),
      {
        params: Promise.resolve({
          locale: "en",
          tier: "public",
          hash: "0000000000000000.js",
        }),
      },
    );
    expect(missBlocked.status).toBe(429);
    expect(missBlocked.headers.get("retry-after")).toBeTruthy();

    // Valid exact-hash requests still have their own per-IP cap (600/min).
    const compiled = await getCompiledClientI18nBundle("en", "public");
    for (let i = 0; i < 600; i++) {
      const res = await GET(
        new Request(`http://localhost${compiled.scriptUrl}`, {
          headers: { "x-signup-client-ip": "192.0.2.97" },
        }),
        {
          params: Promise.resolve({
            locale: "en",
            tier: "public",
            hash: `${compiled.hash}.js`,
          }),
        },
      );
      expect(res.status).toBe(200);
    }
    const ipBlocked = await GET(
      new Request(`http://localhost${compiled.scriptUrl}`, {
        headers: { "x-signup-client-ip": "192.0.2.97" },
      }),
      {
        params: Promise.resolve({
          locale: "en",
          tier: "public",
          hash: `${compiled.hash}.js`,
        }),
      },
    );
    expect(ipBlocked.status).toBe(429);
  });
});
