/**
 * Run `build` or `dev` with `SKIP_ENV_VALIDATION` to skip env validation. This is especially useful
 * for Docker builds.
 */
import path from "node:path";
import createNextIntlPlugin from "next-intl/plugin";

if (!process.env.SKIP_ENV_VALIDATION) {
  await import("./src/env.js");
}

const withNextIntl = createNextIntlPlugin();
// Sibling worktrees may share a dependency junction. An explicit local root lets
// Turbopack resolve that junction without copying the full dependency tree.
const configuredWorkspaceRoot = process.env.SHBS_WORKSPACE_ROOT?.trim();
const workspaceRoot = configuredWorkspaceRoot || import.meta.dirname;

/**
 * Return true when `candidate` resolves to a filesystem root (e.g. `E:\`, `/`, or
 * a UNC share root `\\server\share\`), which causes Turbopack dev watchers and
 * filesystem caches to traverse unrelated sibling repositories.
 * @param {string} candidate
 * @returns {boolean}
 */
function isFilesystemRoot(candidate) {
  const resolved = path.resolve(candidate);
  return path.parse(resolved).root === resolved;
}

if (
  process.env.NODE_ENV === "development" &&
  configuredWorkspaceRoot &&
  isFilesystemRoot(configuredWorkspaceRoot)
) {
  console.warn(
    `[next.config.js] SHBS_WORKSPACE_ROOT="${configuredWorkspaceRoot}" points to a filesystem root. ` +
      "Turbopack watches everything under turbopack.root, which severely degrades dev caching and RAM. " +
      "Keep shared worktree node_modules inside a narrow common worktree parent directory instead.",
  );
}

/**
 * Parse an explicit positive integer worker cap (`>= 1`) from `SHBS_BUILD_CPUS`.
 * Blank, zero, negative, fractional, or non-integer values are ignored so defaults apply.
 * @param {string | undefined} raw
 * @returns {number | undefined}
 */
function parseBuildCpus(raw) {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined;
}
const buildCpus = parseBuildCpus(process.env.SHBS_BUILD_CPUS);

/** @type {import("next").NextConfig} */
const config = {
  // Caddy owns the public security policy; omit framework identification at source too.
  poweredByHeader: false,
  // Cap Next.js in-memory caches at 8 MiB (down from the 50 MiB default x 2 caches)
  // so small single-VPS / 2 GiB hosts keep predictable Node RSS headroom.
  cacheMaxMemorySize: 8 * 1024 * 1024,
  // Long-lived browser caching for static public/ assets (fonts, report assets, examples, icon)
  // so repeat visits transfer 0 bytes instead of revalidating with max-age=0.
  headers() {
    return [
      {
        source: "/report-assets/:path*",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=86400, stale-while-revalidate=604800",
          },
        ],
      },
      {
        source: "/fonts/:path*",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=86400, stale-while-revalidate=604800",
          },
        ],
      },
      {
        source: "/examples/:path*",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=86400, stale-while-revalidate=604800",
          },
        ],
      },
      {
        source: "/icon.png",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=86400, stale-while-revalidate=604800",
          },
        ],
      },
    ];
  },
  // Publish short links; the descriptive routes are the canonical destinations.
  // Next preserves invitation codes, mailbox tokens and other query parameters.
  redirects() {
    return [
      { source: "/login", destination: "/signin", permanent: true },
      {
        source: "/register",
        destination: "/register-account",
        permanent: true,
      },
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
    ];
  },
  // Self-contained server build for the Docker runtime image (.next/standalone).
  output: "standalone",
  // Pin the output file-tracing root to this project (good hygiene for standalone output and
  // to keep the tracer from wandering above the project directory).
  outputFileTracingRoot: workspaceRoot,
  // Externalize pdfkit (AFM font files on disk) and Prisma's runtime utils so
  // every Next.js server entry bundle (instrumentation, Route Handlers, RSC/SSR)
  // shares one canonical @prisma/client-runtime-utils instance via Node's module
  // cache. Without this, Turbopack inlines duplicate Sql/Error/NullTypes classes
  // into separate server chunks, breaking `instanceof Sql` (and error/null checks)
  // against the singleton PrismaClient cached on globalThis in production.
  serverExternalPackages: ["pdfkit", "@prisma/client-runtime-utils"],
  // QR text uses the website's Geist package plus its portable Chinese fallback.
  // Include both explicitly for standalone deployments as well as Docker.
  outputFileTracingIncludes: {
    "/*": ["./messages/*.json"],
    "/help": ["./docs/guides/help/captures.json"],
    "/help/**": ["./docs/guides/help/captures.json"],
    "/admin/help": ["./docs/guides/help/captures.json"],
    "/api/help/**": ["./docs/guides/help/captures.json"],
    "/api/help/images/*": ["./docs/guides/help/assets/*.jpg"],
    "/api/help/pdf/*": [
      "./docs/guides/help/assets/*.jpg",
      "./public/fonts/help/noto-sans-sc.otf",
      "./node_modules/geist/dist/fonts/geist-sans/Geist-Regular.ttf",
      "./node_modules/geist/dist/fonts/geist-sans/Geist-Medium.ttf",
      "./node_modules/geist/dist/fonts/geist-sans/Geist-SemiBold.ttf",
      "./node_modules/geist/dist/fonts/geist-sans/Geist-Bold.ttf",
      "./node_modules/geist/dist/fonts/geist-mono/GeistMono-Regular.ttf",
    ],
    "/api/public-qr": [
      "./node_modules/geist/dist/fonts/geist-sans/Geist-Regular.ttf",
      "./public/fonts/public-qr/shbs-public-qr.otf",
    ],
  },
  turbopack: { root: workspaceRoot },
  // Scope Next's embedded TypeScript pass to application sources (`tsconfig.build.json`)
  // instead of re-checking 1,000+ test files on every build. CI jobs that already ran
  // `npm run check` can opt into skipping duplicate typechecking via `SHBS_SKIP_TYPECHECK=1`.
  typescript: {
    tsconfigPath: "tsconfig.build.json",
    ...(process.env.SHBS_SKIP_TYPECHECK === "1"
      ? { ignoreBuildErrors: true }
      : {}),
  },
  // Local or CI validation can bound worker count with a positive integer SHBS_BUILD_CPUS.
  experimental: {
    serverActions: { bodySizeLimit: "64kb" },
    proxyClientMaxBodySize: "32mb",
    ...(buildCpus !== undefined ? { cpus: buildCpus } : {}),
    // Read-only cache bypass for a local compiler recovery; leaves existing cache files intact.
    ...(process.env.SHBS_DISABLE_BUILD_CACHE === "1"
      ? { turbopackFileSystemCacheForBuild: false }
      : {}),
    // Dev-only lazy dynamic-import compilation cuts cold route compiles ~2x without
    // changing test or production builds. Opt out via SHBS_DISABLE_DEV_LAZY_IMPORTS=1.
    ...(process.env.NODE_ENV === "development" &&
    process.env.SHBS_DISABLE_DEV_LAZY_IMPORTS !== "1"
      ? {
          turbopackLazyDynamicImports: true,
          turbopackLazyDynamicImportsSSR: true,
        }
      : {}),
  },
};

export default withNextIntl(config);
