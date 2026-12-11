import { describe, expect, it } from "vitest";
import { getCompiledClientI18nBundle } from "~/server/i18n/client-bundle";
import { GET } from "./route";

describe("GET /api/i18n/bundle/[locale]/[tier]/[hash]", () => {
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
  });
});
