import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HelpAudience } from "~/lib/help/types";
import type * as PdfModule from "~/server/help/pdf";
import { resetRateLimitsForTest } from "~/server/rate-limit";
import { GET } from "./route";

const mock = vi.hoisted(() => ({
  auth: vi.fn(),
  access: vi.fn(),
  render: vi.fn(),
  timeZone: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("~/server/auth", () => ({ auth: mock.auth }));
vi.mock("~/server/db", () => ({ db: {} }));
vi.mock("~/server/program/time-zone-reader", () => ({
  getProgramTimeZone: mock.timeZone,
}));
vi.mock("~/server/help/access", () => ({ getHelpAccess: mock.access }));
vi.mock("~/server/help/pdf", async (importOriginal) => {
  const actual = await importOriginal<typeof PdfModule>();
  return {
    ...actual,
    renderHelpPdfToStream: mock.render,
  };
});
vi.mock("~/lib/help/catalogue", () => ({
  helpAudiences: [
    "public",
    "account",
    "student",
    "tutor",
    "crew",
    "observer",
    "staff",
    "admin",
    "head",
    "translator",
  ],
}));
vi.mock("~/server/help/assets", () => ({
  helpPrivateHeaders: {
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    Vary: "Cookie",
  },
}));

const request = (audience: string, query = "", headers?: HeadersInit) =>
  GET(
    new Request(
      `https://school.example/api/help/pdf/${encodeURIComponent(audience)}${query}`,
      headers ? { headers } : undefined,
    ),
    { params: Promise.resolve({ audience }) },
  );
const pdfBytes = Buffer.from("%PDF-1.7\nsynthetic test payload\n%%EOF\n");
function pdfStreamResult(bytes: Buffer = pdfBytes): PdfModule.RenderedHelpPdfStream {
  return {
    stream: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        );
        controller.close();
      },
    }),
    byteLength: bytes.byteLength,
  };
}
function expectPrivate(response: Response) {
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  expect(response.headers.get("Vary")).toBe("Cookie");
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
}

beforeEach(() => {
  vi.clearAllMocks();
  resetRateLimitsForTest("public-endpoints");
  resetRateLimitsForTest("authenticated");
  mock.auth.mockResolvedValue({ user: { id: "staff-user-1" } });
  mock.timeZone.mockResolvedValue("Asia/Shanghai");
  mock.access.mockResolvedValue({
    audiences: [
      "public",
      "account",
      "student",
      "observer",
      "staff",
      "translator",
    ] as HelpAudience[],
    downloadableAudiences: [
      "public",
      "account",
      "student",
      "tutor",
      "crew",
      "observer",
      "staff",
      "translator",
    ] as HelpAudience[],
    canDownload: true,
    authenticated: true,
  });
  mock.render.mockImplementation(async () => pdfStreamResult());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  resetRateLimitsForTest("public-endpoints");
  resetRateLimitsForTest("authenticated");
});

it("lets visitors download the public handbook with a download timestamp and rejects private editions", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-24T04:55:00Z")); // 2026-11-24 12:55 UTC+8
  mock.auth.mockResolvedValue(null);
  mock.access.mockResolvedValue({
    audiences: ["public"],
    downloadableAudiences: ["public"],
    canDownload: false,
    authenticated: false,
  });
  const allowed = await request("public", "?locale=en");
  expect(allowed.status).toBe(200);
  expectPrivate(allowed);
  expect(allowed.headers.get("Content-Disposition")).toBe(
    'attachment; filename="shbs-help-public-en-2026-11-24-1255.pdf"',
  );
  expect(mock.render).toHaveBeenCalledWith(
    "public",
    "en",
    new Date("2026-11-24T04:55:00Z"),
    "Asia/Shanghai",
  );
  mock.render.mockClear();
  for (const forbidden of ["account", "student", "tutor", "staff", "admin", "head"]) {
    const response = await request(forbidden);
    expect(response.status).toBe(403);
    expectPrivate(response);
    expect(response.headers.get("Content-Disposition")).toBeNull();
  }
  expect(mock.render).not.toHaveBeenCalled();
});

it("lets participants download only their authorized editions", async () => {
  mock.access.mockResolvedValue({
    audiences: ["public", "account", "student"],
    downloadableAudiences: ["public", "account", "student"],
    canDownload: false,
    authenticated: true,
  });
  expect((await request("student", "?locale=zh")).status).toBe(200);
  expect(mock.render).toHaveBeenCalledWith(
    "student",
    "zh",
    expect.any(Date),
    "Asia/Shanghai",
  );
  mock.render.mockClear();
  expect((await request("tutor")).status).toBe(403);
  expect((await request("staff")).status).toBe(403);
  expect(mock.render).not.toHaveBeenCalled();
});

it.each(["tutor", "crew", "student", "public"])(
  "allows staff to download the %s training edition with a download timestamp",
  async (audience) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-24T01:05:00Z")); // 2026-11-24 09:05 UTC+8
    const response = await request(audience, "?locale=zh");
    expect(response.status).toBe(200);
    expectPrivate(response);
    expect(response.headers.get("Content-Type")).toBe("application/pdf");
    expect(response.headers.get("Content-Length")).toBe(
      String(pdfBytes.byteLength),
    );
    expect(response.headers.get("Content-Disposition")).toBe(
      `attachment; filename="shbs-help-${audience}-zh-2026-11-24-0905.pdf"`,
    );
    expect(Buffer.from(await response.arrayBuffer())).toEqual(pdfBytes);
    expect(mock.render).toHaveBeenCalledWith(
      audience,
      "zh",
      new Date("2026-11-24T01:05:00Z"),
      "Asia/Shanghai",
    );
  },
);

it("does not expose Admin or Head edition bytes to a Coordinator", async () => {
  for (const audience of ["admin", "head"]) {
    const response = await request(audience);
    expect(response.status).toBe(403);
    expectPrivate(response);
  }
  expect(mock.render).not.toHaveBeenCalled();
});

it("allows the Admin edition while keeping Head-only content out of Admin requests", async () => {
  mock.access.mockResolvedValue({
    audiences: ["public", "account", "staff", "admin"],
    downloadableAudiences: [
      "public",
      "account",
      "student",
      "tutor",
      "crew",
      "observer",
      "staff",
      "admin",
      "translator",
    ],
    canDownload: true,
    authenticated: true,
  });
  expect((await request("admin")).status).toBe(200);
  expect(mock.render).toHaveBeenCalledWith(
    "admin",
    "en",
    expect.any(Date),
    "Asia/Shanghai",
  );
  mock.render.mockClear();
  expect((await request("head")).status).toBe(403);
  expect(mock.render).not.toHaveBeenCalled();
});

it("allows the Head edition only after current Head access is established", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-24T06:30:00Z")); // 14:30 UTC+8
  mock.access.mockResolvedValue({
    audiences: ["public", "account", "staff", "admin", "head"],
    downloadableAudiences: [
      "public",
      "account",
      "student",
      "tutor",
      "crew",
      "observer",
      "staff",
      "admin",
      "head",
      "translator",
    ],
    canDownload: true,
    authenticated: true,
  });
  const response = await request("head");
  expect(response.status).toBe(200);
  expect(mock.render).toHaveBeenCalledWith(
    "head",
    "en",
    new Date("2026-11-24T06:30:00Z"),
    "Asia/Shanghai",
  );
  expect(response.headers.get("Content-Disposition")).toBe(
    'attachment; filename="shbs-help-head-en-2026-11-24-1430.pdf"',
  );
});

it.each(["unknown", "../head", "HEAD", 'head";filename=private'])(
  "rejects an arbitrary audience %s before renderer or filename construction",
  async (audience) => {
    const response = await request(audience);
    expect(response.status).toBe(400);
    expectPrivate(response);
    expect(mock.render).not.toHaveBeenCalled();
    expect(response.headers.get("Content-Disposition")).toBeNull();
  },
);

it.each(["fr", "EN", "", "../../en"])(
  "rejects unsupported PDF locale %s",
  async (locale) => {
    const response = await request(
      "public",
      `?locale=${encodeURIComponent(locale)}`,
    );
    expect(response.status).toBe(400);
    expectPrivate(response);
    expect(mock.render).not.toHaveBeenCalled();
  },
);

it("returns localized private actionable 503 guidance referencing Help Center without leaking renderer paths", async () => {
  mock.render.mockRejectedValueOnce(
    new Error("ENOENT /private-server/fonts/internal-font.otf"),
  );
  const enResponse = await request("public", "?locale=en");
  expect(enResponse.status).toBe(503);
  expectPrivate(enResponse);
  expect(enResponse.headers.get("Content-Disposition")).toBeNull();
  const enMessage = await enResponse.text();
  expect(enMessage).toContain("Help Center");
  expect(enMessage).not.toContain("PDF Handbooks");
  expect(enMessage).not.toContain("private-server");
  expect(enMessage).not.toContain("%PDF");

  mock.render.mockRejectedValueOnce(new Error("boom"));
  const zhResponse = await request("public", "?locale=zh");
  expect(zhResponse.status).toBe(503);
  const zhMessage = await zhResponse.text();
  expect(zhMessage).toContain("帮助中心");
});

it("fails closed with private 503 guidance when live authorization fails", async () => {
  mock.access.mockRejectedValueOnce(
    new Error("Database unavailable on private-server.internal"),
  );
  const response = await request("head");
  expect(response.status).toBe(503);
  expectPrivate(response);
  expect(await response.text()).not.toContain("private-server");
  expect(response.headers.get("Content-Disposition")).toBeNull();
  expect(mock.render).not.toHaveBeenCalled();
});

it("bounds concurrent PDF renders globally and per identity with retryable 503", async () => {
  const resolvers: (() => void)[] = [];
  mock.render.mockImplementation(
    () =>
      new Promise<PdfModule.RenderedHelpPdfStream>((resolve) => {
        resolvers.push(() => resolve(pdfStreamResult()));
      }),
  );
  mock.auth
    .mockResolvedValueOnce({ user: { id: "user-a" } })
    .mockResolvedValueOnce({ user: { id: "user-a" } })
    .mockResolvedValueOnce({ user: { id: "user-b" } })
    .mockResolvedValueOnce({ user: { id: "user-c" } })
    .mockResolvedValueOnce({ user: { id: "user-c" } });

  const pending: Promise<Response>[] = [];
  try {
    const first = request("public");
    pending.push(first);
    await vi.waitFor(() => expect(resolvers).toHaveLength(1));

    // Same user cannot hold a second concurrent render.
    const sameUser = await request("student");
    expect(sameUser.status).toBe(503);
    expectPrivate(sameUser);
    expect(sameUser.headers.get("Retry-After")).toBe("5");

    // Second distinct user fills the 2nd global slot.
    const second = request("student");
    pending.push(second);
    await vi.waitFor(() => expect(resolvers).toHaveLength(2));

    // Third distinct user is blocked by the global cap.
    const third = await request("tutor");
    expect(third.status).toBe(503);
    expectPrivate(third);
    expect(third.headers.get("Retry-After")).toBe("5");
    expect(mock.render).toHaveBeenCalledTimes(2);

    resolvers.splice(0).forEach((resolve) => resolve());
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    mock.render.mockImplementationOnce(async () => pdfStreamResult());
    expect((await request("tutor")).status).toBe(200);
  } finally {
    resolvers.splice(0).forEach((resolve) => resolve());
    await Promise.allSettled(pending);
  }
});

it("rate-limits authenticated handbook PDF downloads per user and formats program timezone", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-24T04:55:00Z")); // 2026-11-23 23:55 America/New_York
  mock.timeZone.mockResolvedValue("America/New_York");
  mock.auth.mockResolvedValue({ user: { id: "rate-limited-user" } });
  for (let i = 0; i < 10; i++) {
    const res = await request("student", "?locale=en");
    expect(res.status).toBe(200);
    if (i === 0) {
      expect(res.headers.get("Content-Disposition")).toBe(
        'attachment; filename="shbs-help-student-en-2026-11-23-2355.pdf"',
      );
      expect(mock.render).toHaveBeenCalledWith(
        "student",
        "en",
        new Date("2026-11-24T04:55:00Z"),
        "America/New_York",
      );
    }
  }
  const blocked = await request("student", "?locale=en");
  expect(blocked.status).toBe(429);
  expect(blocked.headers.get("Retry-After")).toBeTruthy();
});

it("rate-limits public handbook PDF downloads per trusted IP", async () => {
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  mock.auth.mockResolvedValue(null);
  try {
    const publicReq = () =>
      GET(
        new Request("https://school.example/api/help/pdf/public?locale=en", {
          headers: { "x-signup-client-ip": "192.0.2.77" },
        }),
        { params: Promise.resolve({ audience: "public" }) },
      );
    for (let i = 0; i < 30; i++) {
      expect((await publicReq()).status).toBe(200);
    }
    const blocked = await publicReq();
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("Retry-After")).toBeTruthy();
  } finally {
    vi.unstubAllEnvs();
  }
});

it("enforces pre-auth per-IP rate limit across private audiences before auth or access checks", async () => {
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  mock.auth.mockResolvedValue(null);
  mock.access.mockResolvedValue({
    audiences: ["public"],
    downloadableAudiences: ["public"],
    canDownload: false,
    authenticated: false,
  });
  try {
    const headers = { "x-signup-client-ip": "198.51.100.88" };
    for (let i = 0; i < 30; i++) {
      expect((await request("head", "?locale=en", headers)).status).toBe(403);
    }
    mock.auth.mockClear();
    mock.access.mockClear();
    mock.render.mockClear();

    const blocked = await request("head", "?locale=en", headers);
    expect(blocked.status).toBe(429);
    expectPrivate(blocked);
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThanOrEqual(
      1,
    );
    expect(mock.auth).not.toHaveBeenCalled();
    expect(mock.access).not.toHaveBeenCalled();
    expect(mock.render).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});

it("enforces global cap on unauthenticated public PDF renders while keeping authenticated renders available", async () => {
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  mock.auth.mockResolvedValue(null);
  mock.access.mockResolvedValue({
    audiences: ["public"],
    downloadableAudiences: ["public"],
    canDownload: false,
    authenticated: false,
  });
  try {
    for (let i = 0; i < 60; i++) {
      const ip = `192.0.2.${(i % 20) + 1}`;
      expect(
        (await request("public", "?locale=en", { "x-signup-client-ip": ip }))
          .status,
      ).toBe(200);
    }
    mock.render.mockClear();
    const blocked = await request("public", "?locale=en", {
      "x-signup-client-ip": "203.0.113.55",
    });
    expect(blocked.status).toBe(429);
    expectPrivate(blocked);
    expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThanOrEqual(
      1,
    );
    expect(mock.render).not.toHaveBeenCalled();

    // Authenticated staff can still render even when unauthenticated public global quota is exhausted.
    mock.auth.mockResolvedValue({ user: { id: "staff-after-public-cap" } });
    mock.access.mockResolvedValue({
      audiences: ["public", "staff"],
      downloadableAudiences: ["public", "staff"],
      canDownload: true,
      authenticated: true,
    });
    const authed = await request("staff", "?locale=en", {
      "x-signup-client-ip": "203.0.113.56",
    });
    expect(authed.status).toBe(200);
    expect(mock.render).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("reserves one concurrency slot for authenticated renders and releases the public slot in finally", async () => {
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  const resolvers: Array<() => void> = [];
  const rejecters: Array<(err: Error) => void> = [];
  mock.render.mockImplementation(
    () =>
      new Promise<PdfModule.RenderedHelpPdfStream>((resolve, reject) => {
        resolvers.push(() => resolve(pdfStreamResult()));
        rejecters.push(reject);
      }),
  );
  mock.auth
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ user: { id: "reserved-staff" } })
    .mockResolvedValueOnce(null);
  const pending: Promise<Response>[] = [];
  try {
    const publicOne = request("public", "?locale=en", {
      "x-signup-client-ip": "198.51.100.1",
    });
    pending.push(publicOne);
    await vi.waitFor(() => expect(resolvers).toHaveLength(1));

    // A second unauthenticated visitor from a different IP cannot consume the reserved slot.
    const publicTwo = await request("public", "?locale=en", {
      "x-signup-client-ip": "198.51.100.2",
    });
    expect(publicTwo.status).toBe(503);
    expectPrivate(publicTwo);
    expect(publicTwo.headers.get("Retry-After")).toBe("5");

    // An authenticated render still acquires the reserved second concurrency slot.
    const authed = request("staff", "?locale=en", {
      "x-signup-client-ip": "198.51.100.3",
    });
    pending.push(authed);
    await vi.waitFor(() => expect(resolvers).toHaveLength(2));

    // Even if the public render fails, finally releases the public slot.
    rejecters[0]?.(new Error("renderer failed"));
    resolvers[1]?.();
    expect((await publicOne).status).toBe(503);
    expect((await authed).status).toBe(200);

    mock.render.mockImplementationOnce(async () => pdfStreamResult());
    const publicRetry = await request("public", "?locale=en", {
      "x-signup-client-ip": "198.51.100.2",
    });
    expect(publicRetry.status).toBe(200);
  } finally {
    resolvers.forEach((resolve) => resolve());
    await Promise.allSettled(pending);
    vi.unstubAllEnvs();
  }
});

it("returns 403 for staff requesting the crew handbook when CREW is disabled", async () => {
  mock.access.mockResolvedValue({
    audiences: ["public", "account", "student", "observer", "staff"],
    downloadableAudiences: [
      "public",
      "account",
      "student",
      "tutor",
      "observer",
      "staff",
      "translator",
    ],
    canDownload: true,
    authenticated: true,
  });
  const response = await request("crew", "?locale=en");
  expect(response.status).toBe(403);
  expectPrivate(response);
  expect(mock.render).not.toHaveBeenCalled();
});

it("routes downgraded sessions to the public global PDF rate-limit bucket instead of per-user authenticated quota", async () => {
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  try {
    // Exhaust the 60-request global public cap using a downgraded session cookie
    // (e.g. suspended, unverified, mustChangePassword, merged, voided, or stale revision).
    mock.auth.mockResolvedValue({ user: { id: "downgraded-user-1" } });
    mock.access.mockResolvedValue({
      audiences: ["public", "account"],
      downloadableAudiences: ["public", "account"],
      canDownload: false,
      authenticated: false,
    });
    for (let i = 0; i < 60; i++) {
      const ip = `192.0.2.${(i % 20) + 1}`;
      const res = await request("public", "?locale=en", {
        "x-signup-client-ip": ip,
      });
      expect(res.status).toBe(200);
    }

    // Even a different downgraded user ID from a fresh IP is blocked by PUBLIC_PDF_MAX_GLOBAL.
    mock.render.mockClear();
    mock.auth.mockResolvedValue({ user: { id: "downgraded-user-2" } });
    mock.access.mockResolvedValue({
      audiences: ["public"],
      downloadableAudiences: ["public"],
      canDownload: false,
      authenticated: false,
    });
    const blocked = await request("public", "?locale=en", {
      "x-signup-client-ip": "203.0.113.71",
    });
    expect(blocked.status).toBe(429);
    expectPrivate(blocked);
    expect(mock.render).not.toHaveBeenCalled();

    // A verified live non-suspended account remains isolated in its per-user bucket.
    mock.auth.mockResolvedValue({ user: { id: "verified-staff-1" } });
    mock.access.mockResolvedValue({
      audiences: ["public", "account", "staff"],
      downloadableAudiences: ["public", "account", "staff"],
      canDownload: true,
      authenticated: true,
    });
    const verified = await request("staff", "?locale=en", {
      "x-signup-client-ip": "203.0.113.72",
    });
    expect(verified.status).toBe(200);
    expect(mock.render).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("bounds downgraded sessions to the single public PDF concurrency slot and preserves the reserved authenticated slot", async () => {
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  const resolvers: Array<() => void> = [];
  mock.render.mockImplementation(
    () =>
      new Promise<PdfModule.RenderedHelpPdfStream>((resolve) => {
        resolvers.push(() => resolve(pdfStreamResult()));
      }),
  );
  const pending: Promise<Response>[] = [];
  try {
    // A downgraded session with a session.user.id occupies the public concurrency slot.
    mock.auth.mockResolvedValueOnce({ user: { id: "suspended-user-1" } });
    mock.access.mockResolvedValueOnce({
      audiences: ["public", "account"],
      downloadableAudiences: ["public", "account"],
      canDownload: false,
      authenticated: false,
    });
    const downgradedOne = request("account", "?locale=en", {
      "x-signup-client-ip": "198.51.100.11",
    });
    pending.push(downgradedOne);
    await vi.waitFor(() => expect(resolvers).toHaveLength(1));

    // A second downgraded session (e.g. unverified/mustChangePassword) cannot take the reserved slot.
    mock.auth.mockResolvedValueOnce({ user: { id: "unverified-user-2" } });
    mock.access.mockResolvedValueOnce({
      audiences: ["public"],
      downloadableAudiences: ["public"],
      canDownload: false,
      authenticated: false,
    });
    const downgradedTwo = await request("public", "?locale=en", {
      "x-signup-client-ip": "198.51.100.12",
    });
    expect(downgradedTwo.status).toBe(503);
    expectPrivate(downgradedTwo);
    expect(downgradedTwo.headers.get("Retry-After")).toBe("5");

    // A verified live non-suspended account still acquires the reserved 2nd slot.
    mock.auth.mockResolvedValueOnce({ user: { id: "verified-staff-2" } });
    mock.access.mockResolvedValueOnce({
      audiences: ["public", "account", "staff"],
      downloadableAudiences: ["public", "account", "staff"],
      canDownload: true,
      authenticated: true,
    });
    const verified = request("staff", "?locale=en", {
      "x-signup-client-ip": "198.51.100.13",
    });
    pending.push(verified);
    await vi.waitFor(() => expect(resolvers).toHaveLength(2));

    resolvers.splice(0).forEach((resolve) => resolve());
    expect((await downgradedOne).status).toBe(200);
    expect((await verified).status).toBe(200);
  } finally {
    resolvers.splice(0).forEach((resolve) => resolve());
    await Promise.allSettled(pending);
    vi.unstubAllEnvs();
  }
});

it.each(["en", "zh"] as const)(
  "lets visitors download the public account-setup guide (%s) with private headers and timestamped filename",
  async (locale) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-24T04:55:00Z")); // 2026-11-24 12:55 UTC+8
    mock.auth.mockResolvedValue(null);
    mock.access.mockResolvedValue({
      audiences: ["public"],
      downloadableAudiences: ["public"],
      canDownload: false,
      authenticated: false,
    });
    const response = await request("account-setup", `?locale=${locale}`);
    expect(response.status).toBe(200);
    expectPrivate(response);
    expect(response.headers.get("Content-Type")).toBe("application/pdf");
    expect(response.headers.get("Content-Length")).toBe(
      String(pdfBytes.byteLength),
    );
    expect(response.headers.get("Content-Disposition")).toBe(
      `attachment; filename="shbs-help-account-setup-${locale}-2026-11-24-1255.pdf"`,
    );
    expect(mock.render).toHaveBeenCalledWith(
      "account-setup",
      locale,
      new Date("2026-11-24T04:55:00Z"),
      "Asia/Shanghai",
    );
  },
);

it("lets signed-in accounts download account-setup and rejects unsupported locales", async () => {
  mock.auth.mockResolvedValue({ user: { id: "tutee-user-1" } });
  mock.access.mockResolvedValue({
    audiences: ["public", "account", "student"],
    downloadableAudiences: ["public", "account", "student"],
    canDownload: false,
    authenticated: true,
  });
  const response = await request("account-setup", "?locale=en");
  expect(response.status).toBe(200);
  expectPrivate(response);
  expect(mock.render).toHaveBeenCalledWith(
    "account-setup",
    "en",
    expect.any(Date),
    "Asia/Shanghai",
  );
  const badLocale = await request("account-setup", "?locale=fr");
  expect(badLocale.status).toBe(400);
});
