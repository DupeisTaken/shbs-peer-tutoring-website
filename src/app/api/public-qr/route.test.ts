import { afterEach, beforeEach, expect, it, vi } from "vitest";
import jsQR, { type QRCode } from "jsqr";
import { PNG } from "pngjs";
import { compositePng } from "~/test/composite-png";
import * as publicQrRenderer from "~/server/public-qr/render";
import { resetPublicQrCacheForTest } from "~/server/public-qr/cache";
import { resetRateLimitsForTest } from "~/server/rate-limit";
import { GET } from "./route";

const origin = "https://tutoring.example.edu";
const localFetch = globalThis.fetch;
const fetchUrl = (input: RequestInfo | URL) =>
  input instanceof Request
    ? input.url
    : input instanceof URL
      ? input.href
      : input;
const targets = [
  ["tutor", "/tutor"],
  ["tutee", "/tutee"],
  ["crew", "/crew"],
  ["site", "/"],
] as const;

beforeEach(() => {
  resetRateLimitsForTest("public-endpoints");
  resetPublicQrCacheForTest();
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("AUTH_URL", origin);
  // next/og initializes its bundled WASM via a data URI. Permit those local
  // bytes, but fail any network request for fallback glyphs or remote assets.
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (fetchUrl(input).startsWith("data:")) return localFetch(input, init);
      throw new Error("Unexpected network access while rendering a public QR");
    }),
  );
});

afterEach(() => {
  const fetch = globalThis.fetch;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetRateLimitsForTest("public-endpoints");
  resetPublicQrCacheForTest();
  for (const [input] of vi.mocked(fetch).mock.calls)
    expect(fetchUrl(input).startsWith("data:")).toBe(true);
});

function request(query: string, headers?: HeadersInit) {
  return new Request(`https://internal:3000/api/public-qr?${query}`, {
    headers,
  });
}

async function readPng(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get("Content-Type")).toBe("image/png");
  expect(response.headers.get("Cache-Control")).toBe(
    "public, max-age=3600, stale-while-revalidate=86400",
  );
  expect(response.headers.get("ETag")).toMatch(/^"qr-[a-f0-9]{16}"$/);
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  return PNG.sync.read(Buffer.from(await response.arrayBuffer()));
}

function decode(png: Pick<PNG, "data" | "width" | "height">) {
  const surface = compositePng(png);
  return jsQR(new Uint8ClampedArray(surface.data), png.width, png.height);
}

/** Average each 2x2 pixel area: verify the final image after a real reduction,
 * rather than decoding qrcode's pre-composition source or a separate SVG. */
function halfSize(png: Pick<PNG, "data" | "width" | "height">) {
  const reduced = new PNG({
    width: Math.floor(png.width / 2),
    height: Math.floor(png.height / 2),
  });
  for (let y = 0; y < reduced.height; y++) {
    for (let x = 0; x < reduced.width; x++) {
      for (let channel = 0; channel < 4; channel++) {
        let sum = 0;
        for (let dy = 0; dy < 2; dy++) {
          for (let dx = 0; dx < 2; dx++) {
            sum +=
              png.data[((y * 2 + dy) * png.width + x * 2 + dx) * 4 + channel]!;
          }
        }
        reduced.data[(y * reduced.width + x) * 4 + channel] = Math.round(
          sum / 4,
        );
      }
    }
  }
  return reduced;
}

function verifyQuietZoneAndSingleCode(png: PNG, decoded: QRCode) {
  const corners = [
    decoded.location.topLeftCorner,
    decoded.location.topRightCorner,
    decoded.location.bottomLeftCorner,
    decoded.location.bottomRightCorner,
  ];
  const left = Math.round(Math.min(...corners.map(({ x }) => x)));
  const right = Math.round(Math.max(...corners.map(({ x }) => x)));
  const top = Math.round(Math.min(...corners.map(({ y }) => y)));
  const bottom = Math.round(Math.max(...corners.map(({ y }) => y)));
  const moduleCount = decoded.version * 4 + 17;
  const scale = (right - left) / moduleCount;
  expect(scale).toBeGreaterThanOrEqual(4);
  expect(Number.isInteger(scale)).toBe(true);
  const quietZone = scale * 4;
  expect(left - quietZone).toBeGreaterThanOrEqual(0);
  expect(top - quietZone).toBeGreaterThanOrEqual(0);
  expect(right + quietZone).toBeLessThanOrEqual(png.width);
  expect(bottom + quietZone).toBeLessThanOrEqual(png.height);
  const remainder = Buffer.from(png.data);
  let quietPixelsTransparent = true;
  let transparentPixels = 0;
  let onlyBlackInk = true;
  let labelPixelCount = 0;
  for (let y = 0; y < png.height; y++) {
    for (let x = 0; x < png.width; x++) {
      const offset = (y * png.width + x) * 4;
      const insideCode = x >= left && x < right && y >= top && y < bottom;
      const insideQuietZone =
        x >= left - quietZone &&
        x < right + quietZone &&
        y >= top - quietZone &&
        y < bottom + quietZone;
      const alpha = png.data[offset + 3]!;
      if (alpha === 0) transparentPixels++;
      else
        onlyBlackInk &&=
          png.data[offset] === 0 &&
          png.data[offset + 1] === 0 &&
          png.data[offset + 2] === 0;
      if (insideQuietZone && !insideCode)
        quietPixelsTransparent &&= alpha === 0;
      if (insideCode) remainder.fill(0, offset, offset + 4);
      else if (png.data[offset]! < 128 && png.data[offset + 3] === 255)
        labelPixelCount++;
    }
  }
  expect(
    quietPixelsTransparent,
    "all four module quiet-zone bands stay clear",
  ).toBe(true);
  expect(onlyBlackInk, "no white plate remains under the QR or text").toBe(
    true,
  );
  expect(transparentPixels).toBeGreaterThan((png.width * png.height) / 2);
  expect(png.data[3], "outer canvas is transparent").toBe(0);
  expect(
    labelPixelCount,
    "the exported raster includes visible labels",
  ).toBeGreaterThan(100);
  // jsQR can report an empty version-1 candidate from text alone. There must be
  // no second payload; the real code's complete URL is asserted independently.
  expect(decode({ ...png, data: remainder })?.data ?? "").toBe("");
}

it.each(
  targets.flatMap(([destination, path]) =>
    ["en", "zh"].map((locale) => ({ destination, path, locale })),
  ),
)(
  "exports one transparent labeled $locale $destination PNG that scans on light surfaces at half size",
  async ({ destination, path, locale }) => {
    const response = await GET(
      request(`destination=${destination}&locale=${locale}&download=1`, {
        host: "spoofed.example",
        forwarded: "host=spoofed.example;proto=http",
        "x-forwarded-host": "spoofed.example",
        "x-forwarded-proto": "http",
        origin: "https://browser.example",
        cookie: "private-session=never-export",
        authorization: "Bearer never-export",
      }),
    );
    expect(response.headers.get("Content-Disposition")).toBe(
      `attachment; filename="shbs-${destination}-qr-${locale}.png"`,
    );
    const png = await readPng(response);
    const decoded = decode(png);
    expect(decoded?.data).toBe(`${origin}${path}`);
    verifyQuietZoneAndSingleCode(png, decoded!);
    // Verify the actual composed export on common poster surfaces, at both
    // sizes. Raw transparency and black-ink invariants are verified above for
    // every target; run the full multi-surface matrix on `tutor` (EN & ZH) and
    // verify half-size reduction on every remaining target.
    const backgrounds =
      destination === "tutor"
        ? ([
            [255, 255, 255],
            [247, 240, 224],
            [226, 239, 249],
          ] as const)
        : ([[255, 255, 255]] as const);
    for (const background of backgrounds) {
      const surface = compositePng(png, background);
      expect(decode(surface)?.data).toBe(`${origin}${path}`);
      expect(decode(halfSize(surface))?.data).toBe(`${origin}${path}`);
    }
  },
  20_000,
);

it("defaults to an English inline image and downloads the identical final raster", async () => {
  const inline = await GET(request("destination=tutee"));
  const download = await GET(request("destination=tutee&locale=en&download=1"));
  expect(inline.headers.get("Content-Disposition")).toBe(
    'inline; filename="shbs-tutee-qr-en.png"',
  );
  expect(Buffer.from(await inline.arrayBuffer())).toEqual(
    Buffer.from(await download.arrayBuffer()),
  );
});

it("regenerates against the current configured origin without carrying request parameters", async () => {
  const first = await readPng(await GET(request("destination=site")));
  expect(decode(first)?.data).toBe(`${origin}/`);
  vi.stubEnv("AUTH_URL", "https://new-school.example.edu///");
  const second = await readPng(await GET(request("destination=site")));
  expect(decode(second)?.data).toBe("https://new-school.example.edu/");
});

it.each(["en", "zh"])(
  "retains a long valid host in the final %s PNG and its half-size copy",
  async (locale) => {
    const hostname = [
      "m".repeat(63),
      "w".repeat(63),
      "m".repeat(63),
      "w".repeat(57),
      "edu",
    ].join(".");
    expect(hostname.length).toBe(253);
    vi.stubEnv("AUTH_URL", `https://${hostname}`);
    const png = await readPng(
      await GET(request(`destination=tutor&locale=${locale}`)),
    );
    const decoded = decode(png);
    expect(decoded?.data).toBe(`https://${hostname}/tutor`);
    verifyQuietZoneAndSingleCode(png, decoded!);
    expect(decode(halfSize(png))?.data).toBe(`https://${hostname}/tutor`);
  },
  20_000,
);

it.each([
  "",
  "destination=",
  "destination=admin",
  "destination=__proto__",
  "destination=constructor",
  "destination=/tutor",
  "destination=https%3A%2F%2Fevil.example",
  "destination=tutor&destination=crew",
  "destination=tutor&destination=tutor",
  "destination=tutor&locale=",
  "destination=tutor&locale=es",
  "destination=tutor&locale=ZH",
  "destination=tutor&locale=en&locale=zh",
  "destination=tutor&download=",
  "destination=tutor&download=0",
  "destination=tutor&download=1&download=1",
  "destination=tutor&url=https%3A%2F%2Fevil.example",
  "destination=tutor&path=/admin",
  "destination=tutor&filename=private.png",
  "destination=tutor&token=private-token",
  "destination=tutor&code=private-invitation",
])(
  "rejects invalid, duplicate or unrecognized export parameters: %s",
  async (query) => {
    const response = await GET(request(query));
    expect(response.status).toBe(400);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Content-Disposition")).toBeNull();
    expect(await response.json()).toEqual({
      error: "Choose a valid public QR destination and image language.",
    });
  },
);

it.each([
  undefined,
  "",
  "not-a-url",
  "http://school.example.edu",
  "https://localhost",
  "https://LOCALHOST.",
  "https://school.localhost",
  "https://school.localhost.",
  "https://127.0.0.1",
  "https://127.0.0.1.",
  "https://127.234.5.6",
  "https://127.1",
  "https://0.0.0.0",
  "https://[::]",
  "https://[0:0:0:0:0:0:0:0]",
  "https://[::1]",
  "https://[0:0:0:0:0:0:0:1]",
  "https://[::ffff:127.0.0.1]",
  "https://[::ffff:127.234.5.6]",
  "https://[0:0:0:0:0:ffff:7f00:1]",
  "https://[::ffff:0.0.0.0]",
  "https://private-user:private-secret@internal.example.edu",
  "https://school.example.edu/private-path",
  "https://school.example.edu?secret=private-query",
  "https://school.example.edu#private-fragment",
  "javascript:alert(1)",
])(
  "fails closed with an actionable generic production configuration error: %s",
  async (configured) => {
    vi.stubEnv("AUTH_URL", configured);
    const response = await GET(request("destination=tutor"));
    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Content-Disposition")).toBeNull();
    expect(await response.json()).toEqual({
      error:
        "QR export is unavailable. Ask the operator to configure AUTH_URL as the public HTTPS site origin.",
    });
  },
);

it("returns a generic failure before sending PNG headers when composition fails", async () => {
  vi.spyOn(publicQrRenderer, "renderPublicQrPng").mockRejectedValueOnce(
    new Error("Internal asset path or private deployment details"),
  );
  const response = await GET(request("destination=site&download=1"));
  expect(response.status).toBe(503);
  expect(response.headers.get("Content-Type")).toContain("application/json");
  expect(response.headers.get("Content-Disposition")).toBeNull();
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(await response.json()).toEqual({
    error: "QR export is unavailable. Try again or contact the operator.",
  });
});

it("rate-limits repeated public QR requests per trusted IP", async () => {
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  vi.spyOn(publicQrRenderer, "renderPublicQrPng").mockResolvedValue(
    Buffer.from([0x89, 0x50, 0x4e, 0x47]),
  );
  const req = () =>
    request("destination=site", { "x-signup-client-ip": "192.0.2.55" });
  for (let i = 0; i < 120; i++) {
    expect((await GET(req())).status).toBe(200);
  }
  const blocked = await GET(req());
  expect(blocked.status).toBe(429);
  expect(blocked.headers.get("Retry-After")).toBeTruthy();
});

it("enforces a global rate limit across distinct IPs without letting invalid params drain it", async () => {
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  vi.spyOn(publicQrRenderer, "renderPublicQrPng").mockResolvedValue(
    Buffer.from([0x89, 0x50, 0x4e, 0x47]),
  );
  // Invalid query parameters must not burn the global bucket.
  for (let i = 0; i < 320; i++) {
    const res = await GET(
      request("destination=invalid", {
        "x-signup-client-ip": `192.0.2.${(i % 200) + 1}`,
      }),
    );
    expect(res.status).toBe(400);
  }
  for (let i = 0; i < 300; i++) {
    const res = await GET(
      request("destination=site", {
        "x-signup-client-ip": `198.51.100.${(i % 200) + 1}`,
      }),
    );
    expect(res.status).toBe(200);
  }
  const blocked = await GET(
    request("destination=site", { "x-signup-client-ip": "203.0.113.250" }),
  );
  expect(blocked.status).toBe(429);
  expect(blocked.headers.get("Cache-Control")).toBe("no-store");
  expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
});

it("coalesces identical concurrent renders via singleflight, bounds distinct concurrent renders, and always releases slots in finally", async () => {
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  const resolvers: Array<() => void> = [];
  const rejectors: Array<(err: Error) => void> = [];
  const renderSpy = vi
    .spyOn(publicQrRenderer, "renderPublicQrPng")
    .mockImplementation(
      () =>
        new Promise<Buffer>((resolve, reject) => {
          resolvers.push(() => resolve(Buffer.from([0x89, 0x50, 0x4e, 0x47])));
          rejectors.push(reject);
        }),
    );

  // 3 concurrent requests for the SAME uncached key coalesce into 1 render call.
  const coalesced = [1, 2, 3].map((n) =>
    GET(
      request("destination=crew&locale=en", {
        "x-signup-client-ip": `198.51.100.${n}`,
      }),
    ),
  );
  expect(renderSpy).toHaveBeenCalledTimes(1);
  resolvers[0]!();
  const coalescedRes = await Promise.all(coalesced);
  expect(coalescedRes.map((r) => r.status)).toEqual([200, 200, 200]);

  // Start 4 distinct uncached renders to saturate MAX_CONCURRENT_PUBLIC_QR_RENDERS.
  const distinctQueries = [
    "destination=site&locale=en",
    "destination=site&locale=zh",
    "destination=tutor&locale=en",
    "destination=tutor&locale=zh",
  ];
  const inflight = distinctQueries.map((query, idx) =>
    GET(request(query, { "x-signup-client-ip": `198.51.100.${10 + idx}` })),
  );
  let afterPromise: Promise<Response> | undefined;
  try {
    expect(renderSpy).toHaveBeenCalledTimes(5);
    // 5th distinct uncached request is rejected with 503 + Retry-After before entering the renderer.
    const busy = await GET(
      request("destination=tutee&locale=en", {
        "x-signup-client-ip": "198.51.100.20",
      }),
    );
    expect(busy.status).toBe(503);
    expect(busy.headers.get("Retry-After")).toBe("5");
    expect(busy.headers.get("Cache-Control")).toBe("no-store");

    // Resolve 3 and reject 1 to confirm slots and singleflight entries clear on both success and failure.
    resolvers[1]!();
    resolvers[2]!();
    resolvers[3]!();
    rejectors[4]!(new Error("boom"));
    const results = await Promise.all(inflight);
    expect(results.slice(0, 3).map((r) => r.status)).toEqual([200, 200, 200]);
    expect(results[3]?.status).toBe(503);

    // Retrying the failed key renders fresh and succeeds.
    afterPromise = GET(
      request("destination=tutor&locale=zh", {
        "x-signup-client-ip": "198.51.100.21",
      }),
    );
    resolvers[5]!();
    expect((await afterPromise).status).toBe(200);

    const cachedRes = await GET(
      request("destination=site&locale=en", {
        "x-signup-client-ip": "198.51.100.22",
      }),
    );
    expect(cachedRes.status).toBe(200);
    const etag = cachedRes.headers.get("ETag")!;
    const notModified = await GET(
      request("destination=site&locale=en", {
        "x-signup-client-ip": "198.51.100.23",
        "if-none-match": etag,
      }),
    );
    expect(notModified.status).toBe(304);
    expect((await notModified.arrayBuffer()).byteLength).toBe(0);
    expect(resolvers).toHaveLength(6);
  } finally {
    resolvers.forEach((resolve) => resolve());
    await Promise.allSettled([
      ...coalesced,
      ...inflight,
      ...(afterPromise ? [afterPromise] : []),
    ]);
  }
});
