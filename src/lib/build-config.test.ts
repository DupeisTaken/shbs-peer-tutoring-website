import { afterEach, expect, it, vi } from "vitest";

vi.mock("../../src/env.js", () => ({}));
vi.mock("next-intl/plugin", () => ({
  default: () => (config: unknown) => config,
}));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

it("publishes short signup aliases with descriptive canonical destinations and legacy compatibility", async () => {
  const { default: config } = await import("../../next.config.js");
  expect(await config.redirects?.()).toEqual([
    { source: "/login", destination: "/signin", permanent: true },
    { source: "/register", destination: "/register-account", permanent: true },
    { source: "/tutee", destination: "/tutee-signup", permanent: true },
    { source: "/tutor", destination: "/tutor-signup", permanent: true },
    { source: "/viewer", destination: "/viewer-signup", permanent: true },
    { source: "/crew", destination: "/crew-signup", permanent: true },
    {
      source: "/tutee/account",
      destination: "/tutee-signup/account",
      permanent: true,
    },
    { source: "/signup", destination: "/tutee-signup", permanent: true },
    {
      source: "/signup/account",
      destination: "/tutee-signup/account",
      permanent: true,
    },
  ]);
});

it("omits framework identification even when the app is inspected directly", async () => {
  const { default: config } = await import("../../next.config.js");
  expect(config.poweredByHeader).toBe(false);
});

const SECURITY_EXPERIMENTAL_DEFAULTS = {
  proxyClientMaxBodySize: "32mb",
  serverActions: {
    bodySizeLimit: "64kb",
  },
};

it("retains normal compiler cache defaults without local overrides", async () => {
  vi.stubEnv("SHBS_BUILD_CPUS", "");
  vi.stubEnv("SHBS_DISABLE_BUILD_CACHE", "");
  const { default: config } = await import("../../next.config.js");
  expect(config.experimental).toEqual(SECURITY_EXPERIMENTAL_DEFAULTS);
});
it("allows bounded local builds to bypass stale cache without deleting it", async () => {
  vi.stubEnv("SHBS_BUILD_CPUS", "1");
  vi.stubEnv("SHBS_DISABLE_BUILD_CACHE", "1");
  const { default: config } = await import("../../next.config.js");
  expect(config.experimental).toEqual({
    ...SECURITY_EXPERIMENTAL_DEFAULTS,
    cpus: 1,
    turbopackFileSystemCacheForBuild: false,
  });
});

it.each([
  { raw: "2", expected: 2 },
  { raw: " 4 ", expected: 4 },
  { raw: "16", expected: 16 },
])("parses positive integer SHBS_BUILD_CPUS=$raw as cpus=$expected", async ({ raw, expected }) => {
  vi.stubEnv("SHBS_BUILD_CPUS", raw);
  vi.stubEnv("SHBS_DISABLE_BUILD_CACHE", "");
  const { default: config } = await import("../../next.config.js");
  expect(config.experimental).toEqual({
    ...SECURITY_EXPERIMENTAL_DEFAULTS,
    cpus: expected,
  });
});

it.each(["0", "-1", "1.5", "2abc", "NaN", "01", "Infinity"])(
  "ignores invalid SHBS_BUILD_CPUS value %s",
  async (raw) => {
    vi.stubEnv("SHBS_BUILD_CPUS", raw);
    vi.stubEnv("SHBS_DISABLE_BUILD_CACHE", "");
    const { default: config } = await import("../../next.config.js");
    expect(config.experimental).toEqual(SECURITY_EXPERIMENTAL_DEFAULTS);
  },
);

it("does not mark unhashed /fonts or /report-assets paths as immutable (#1215)", async () => {
  const { default: config } = await import("../../next.config.js");
  const headerRules = (await config.headers?.()) ?? [];
  for (const source of ["/fonts/:path*", "/report-assets/:path*"]) {
    const rule = headerRules.find((entry) => entry.source === source);
    expect(rule).toBeDefined();
    const cacheControl = rule?.headers.find(
      (header) => header.key === "Cache-Control",
    )?.value;
    expect(cacheControl).toBeTruthy();
    expect(cacheControl).not.toContain("immutable");
    expect(cacheControl).toContain("stale-while-revalidate");
  }
});

it("externalizes @prisma/client-runtime-utils so Next server chunks share one Sql/Error/NullTypes identity", async () => {
  const { default: config } = await import("../../next.config.js");
  expect(config.serverExternalPackages).toContain("pdfkit");
  expect(config.serverExternalPackages).toContain("@prisma/client-runtime-utils");
});

it("scopes Next type-checking to tsconfig.build.json and keeps ignoreBuildErrors strictly opt-in", async () => {
  for (const raw of ["", "0", "true"]) {
    vi.resetModules();
    vi.stubEnv("SHBS_SKIP_TYPECHECK", raw);
    const { default: defaultConfig } = await import("../../next.config.js");
    expect(defaultConfig.typescript).toEqual({
      tsconfigPath: "tsconfig.build.json",
    });
  }

  vi.resetModules();
  vi.stubEnv("SHBS_SKIP_TYPECHECK", "1");
  const { default: skippedConfig } = await import("../../next.config.js");
  expect(skippedConfig.typescript).toEqual({
    tsconfigPath: "tsconfig.build.json",
    ignoreBuildErrors: true,
  });
});

it("enables Turbopack lazy dynamic imports only in development unless opted out", async () => {
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("SHBS_BUILD_CPUS", "");
  vi.stubEnv("SHBS_DISABLE_BUILD_CACHE", "");
  vi.stubEnv("SHBS_DISABLE_DEV_LAZY_IMPORTS", "");
  const { default: devConfig } = await import("../../next.config.js");
  expect(devConfig.experimental).toEqual({
    ...SECURITY_EXPERIMENTAL_DEFAULTS,
    turbopackLazyDynamicImports: true,
    turbopackLazyDynamicImportsSSR: true,
  });

  vi.resetModules();
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("SHBS_DISABLE_DEV_LAZY_IMPORTS", "1");
  const { default: devOptOutConfig } = await import("../../next.config.js");
  expect(devOptOutConfig.experimental).toEqual(SECURITY_EXPERIMENTAL_DEFAULTS);

  vi.resetModules();
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("SHBS_DISABLE_DEV_LAZY_IMPORTS", "");
  const { default: prodConfig } = await import("../../next.config.js");
  expect(prodConfig.experimental).toEqual(SECURITY_EXPERIMENTAL_DEFAULTS);
});

it("warns in development without overriding when SHBS_WORKSPACE_ROOT is a filesystem root", async () => {
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    const fsRoot = process.platform === "win32" ? "E:\\" : "/";
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("SHBS_WORKSPACE_ROOT", fsRoot);
    const { default: config } = await import("../../next.config.js");
    expect(config.turbopack?.root).toBe(fsRoot);
    expect(config.outputFileTracingRoot).toBe(fsRoot);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0]?.[0])).toContain("filesystem root");
  } finally {
    warnSpy.mockRestore();
  }
});
