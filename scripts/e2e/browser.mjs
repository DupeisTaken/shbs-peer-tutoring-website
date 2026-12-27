import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";

const ISOLATED_PW_DIR = path.resolve(".validation/e2e/playwright");
const SOURCE_PW_DIR = path.resolve(".github/help-playwright");
const ISOLATED_AXE_DIR = path.resolve(".validation/e2e/axe");
const SOURCE_AXE_DIR = path.resolve("scripts/e2e/axe");
const ARTIFACTS_DIR = path.resolve(".validation/e2e/artifacts");

/**
 * Canonical RFC 2606 HTTPS origin passed as `AUTH_URL` to the owned loopback
 * production `next start` server so `src/app/api/trpc/[trpc]/route.ts` and
 * `emailOrigin()` remain strictly fail-closed in production without weakening
 * any Origin check.
 */
export const E2E_CANONICAL_AUTH_URL = "https://e2e.shbs-tutoring.invalid";

/**
 * Lightweight loopback reverse proxy (mirroring production Caddy TLS termination)
 * placed between Playwright (`baseUrl`) and the owned production `next start`
 * server (`targetUrl`, configured with `AUTH_URL = E2E_CANONICAL_AUTH_URL`):
 * - Rewrites same-origin loopback `Origin` headers on `POST /api/trpc/*` to
 *   `AUTH_URL` (leaving missing/foreign origins untouched so CSRF checks fail closed).
 * - Rewrites `Location` and `x-action-redirect` response headers from `AUTH_URL`
 *   back to the loopback proxy origin so middleware and Server Action redirects
 *   stay on loopback without weakening any production security check.
 * - Streams SSE (`/api/schedule-events`) without buffering and destroys upstream
 *   sockets cleanly on client disconnect or `close()`.
 */
export async function startLoopbackAuthProxy({
  targetUrl,
  authUrl = E2E_CANONICAL_AUTH_URL,
}) {
  const target = new URL(targetUrl);
  const authOrigin = new URL(authUrl).origin;
  const encodedAuthOrigin = encodeURIComponent(authOrigin);
  const sockets = new Set();
  let proxyOrigin = "";
  let encodedProxyOrigin = "";

  const rewriteRedirectHeader = (value) => {
    if (typeof value !== "string") return value;
    let next = value;
    if (next.startsWith(authOrigin)) {
      next = `${proxyOrigin}${next.slice(authOrigin.length)}`;
    }
    if (next.includes(encodedAuthOrigin)) {
      next = next.split(encodedAuthOrigin).join(encodedProxyOrigin);
    }
    return next;
  };

  const server = http.createServer((req, res) => {
    const reqUrl = req.url ?? "/";
    const headers = { ...req.headers };
    if (
      req.method?.toUpperCase() === "POST" &&
      (reqUrl.startsWith("/api/trpc/") || reqUrl.startsWith("/api/auth/")) &&
      headers.origin === proxyOrigin
    ) {
      headers.origin = authOrigin;
    }

    const upstreamReq = http.request(
      {
        hostname: target.hostname,
        port: Number(target.port),
        method: req.method,
        path: reqUrl,
        headers,
      },
      (upstreamRes) => {
        const outHeaders = { ...upstreamRes.headers };
        if (typeof outHeaders.location === "string") {
          outHeaders.location = rewriteRedirectHeader(outHeaders.location);
        }
        if (typeof outHeaders["x-action-redirect"] === "string") {
          outHeaders["x-action-redirect"] = rewriteRedirectHeader(
            outHeaders["x-action-redirect"],
          );
        }
        res.writeHead(upstreamRes.statusCode ?? 502, outHeaders);
        res.flushHeaders();
        upstreamRes.pipe(res);
      },
    );

    upstreamReq.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "text/plain" });
      }
      res.end("Bad Gateway");
    });

    res.on("close", () => {
      if (!res.writableEnded) {
        upstreamReq.destroy();
      }
    });

    req.pipe(upstreamReq);
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind loopback E2E auth proxy.");
  }
  proxyOrigin = `http://127.0.0.1:${addr.port}`;
  encodedProxyOrigin = encodeURIComponent(proxyOrigin);

  return {
    baseUrl: proxyOrigin,
    async close() {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

let cachedAxeSource = null;

function installIsolatedPackageDir(sourceDir, targetDir, entryPkgName) {
  const pkgJsonPath = path.join(targetDir, "package.json");
  const targetLockPath = path.join(targetDir, "package-lock.json");
  const sourceLockPath = path.join(sourceDir, "package-lock.json");
  const entryDir = path.join(targetDir, "node_modules", entryPkgName);

  const lockMatches =
    fs.existsSync(targetLockPath) &&
    fs.readFileSync(targetLockPath, "utf8") ===
      fs.readFileSync(sourceLockPath, "utf8");

  if (!fs.existsSync(entryDir) || !lockMatches) {
    fs.mkdirSync(targetDir, { recursive: true });
    fs.copyFileSync(path.join(sourceDir, "package.json"), pkgJsonPath);
    fs.copyFileSync(sourceLockPath, targetLockPath);
    const realTargetDir = fs.realpathSync(targetDir);
    const isWin = process.platform === "win32";
    const bin = isWin ? "cmd.exe" : "npm";
    const args = isWin
      ? [
          "/d",
          "/s",
          "/c",
          "npm",
          "ci",
          "--ignore-scripts",
          "--prefer-offline",
          "--no-audit",
          "--no-fund",
        ]
      : [
          "ci",
          "--ignore-scripts",
          "--prefer-offline",
          "--no-audit",
          "--no-fund",
        ];
    execFileSync(bin, args, { stdio: "inherit", cwd: realTargetDir });
  }
  return pkgJsonPath;
}

/**
 * Load `playwright` strictly from the isolated `.validation/e2e/playwright`
 * prefix (cloned from `.github/help-playwright/`), without adding Playwright
 * to root `package.json`. Fails loudly if Chromium is missing.
 */
export function loadIsolatedPlaywright() {
  const pkgJsonPath = installIsolatedPackageDir(
    SOURCE_PW_DIR,
    ISOLATED_PW_DIR,
    "playwright",
  );
  const req = createRequire(pkgJsonPath);
  const playwright = req("playwright");
  const executablePath = playwright.chromium.executablePath();
  if (!executablePath || !fs.existsSync(executablePath)) {
    throw new Error(
      `Playwright Chromium binary not found at "${executablePath}". Install it via: npx --prefix .validation/e2e/playwright playwright install chromium`,
    );
  }
  return playwright;
}

/**
 * Load `axe-core` browser bundle strictly from the isolated `.validation/e2e/axe`
 * prefix (cloned from `scripts/e2e/axe/`), keeping root `package.json` clean.
 */
export function loadIsolatedAxeSource() {
  if (cachedAxeSource !== null) return cachedAxeSource;
  const pkgJsonPath = installIsolatedPackageDir(
    SOURCE_AXE_DIR,
    ISOLATED_AXE_DIR,
    "axe-core",
  );
  const req = createRequire(pkgJsonPath);
  const axeScriptPath = req.resolve("axe-core/axe.min.js");
  cachedAxeSource = fs.readFileSync(axeScriptPath, "utf8");
  return cachedAxeSource;
}

/**
 * Determine whether a console error message matches an explicitly allowed
 * expected rejection (e.g. Coordinator `ApprovalQueued` PRECONDITION_FAILED
 * for one specific tRPC operation). Never blanket-ignores 4xx/5xx errors.
 */
export function isAllowedExpectedConsoleError(text, allowedMatchers) {
  for (const matcher of allowedMatchers) {
    if (typeof matcher === "function" && matcher(text)) return true;
    if (matcher instanceof RegExp && matcher.test(text)) return true;
    if (typeof matcher === "string" && text.includes(matcher)) return true;
  }
  return false;
}

/**
 * Attach pageerror & console.error monitors before first navigation on a page.
 * Call `allowExpectedConsoleError(matcher)` narrowly around an operation whose
 * expected response triggers a logged tRPC PRECONDITION_FAILED, then verify
 * `assertClean()` at scenario end.
 */
export function attachPageMonitors(page) {
  const pageErrors = [];
  const consoleErrors = [];
  const allowedEntries = [];

  page.on("pageerror", (error) => {
    pageErrors.push(error?.message ? String(error.message) : String(error));
  });
  page.on("console", (msg) => {
    if (msg.type() !== "error") return;
    const text = msg.text();
    for (let i = 0; i < allowedEntries.length; i += 1) {
      const entry = allowedEntries[i];
      if (isAllowedExpectedConsoleError(text, [entry.matcher])) {
        entry.matches += 1;
        if (
          entry.maxMatches !== undefined &&
          entry.matches >= entry.maxMatches
        ) {
          allowedEntries.splice(i, 1);
        }
        return;
      }
    }
    consoleErrors.push(text);
  });

  return {
    pageErrors,
    consoleErrors,
    allowExpectedConsoleError(matcher, { maxMatches } = {}) {
      const entry = { matcher, maxMatches, matches: 0 };
      allowedEntries.push(entry);
      return () => {
        const idx = allowedEntries.indexOf(entry);
        if (idx >= 0) allowedEntries.splice(idx, 1);
        return entry.matches;
      };
    },
    assertClean(label) {
      assert.deepEqual(
        pageErrors,
        [],
        `[${label}] Unexpected uncaught pageerror(s): ${pageErrors.join(" | ")}`,
      );
      assert.deepEqual(
        consoleErrors,
        [],
        `[${label}] Unexpected console.error(s): ${consoleErrors.join(" | ")}`,
      );
    },
  };
}

/** Authenticate an isolated context via CSRF + credentials callback and assert session. */
export async function signInViaCredentialsApi(page, baseUrl, account) {
  await page.goto(`${baseUrl}/signin`, { waitUntil: "domcontentloaded" });
  const outcome = await page.evaluate(
    async ({ identifier, password }) => {
      const csrfRes = await fetch("/api/auth/csrf");
      if (!csrfRes.ok) {
        return { ok: false, reason: `CSRF HTTP ${csrfRes.status}` };
      }
      const { csrfToken } = await csrfRes.json();
      if (!csrfToken) return { ok: false, reason: "Missing csrfToken" };
      const body = new URLSearchParams({
        identifier,
        password,
        csrfToken,
        callbackUrl: `${window.location.origin}/`,
      });
      const loginRes = await fetch("/api/auth/callback/credentials", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "X-Auth-Return-Redirect": "1",
        },
        redirect: "manual",
        body: body.toString(),
      });
      const sessionRes = await fetch("/api/auth/session");
      const session = sessionRes.ok ? await sessionRes.json() : null;
      if (!session?.user) {
        return {
          ok: false,
          reason: `Credentials login established no session (HTTP ${loginRes.status})`,
        };
      }
      return { ok: true, user: session.user };
    },
    { identifier: account.identifier, password: account.password },
  );
  assert.equal(
    outcome.ok,
    true,
    `Failed to authenticate ${account.identifier}: ${outcome.reason ?? "unknown"}`,
  );
  return outcome.user;
}

/** Set NEXT_LOCALE and THEME cookies cleanly for a browser context. */
export async function setLocaleAndThemeCookies(
  context,
  baseUrl,
  { locale, theme } = {},
) {
  const domain = new URL(baseUrl).hostname;
  const cookies = [];
  if (locale) {
    cookies.push({ name: "NEXT_LOCALE", value: locale, domain, path: "/" });
  }
  if (theme) {
    cookies.push({ name: "THEME", value: theme, domain, path: "/" });
  }
  if (cookies.length > 0) {
    await context.addCookies(cookies);
  }
}

export const WCAG_22_AA_TAGS = Object.freeze([
  "wcag2a",
  "wcag2aa",
  "wcag21a",
  "wcag21aa",
  "wcag22aa",
]);

/**
 * Inject `axe-core` (when not already present on the current document) and run
 * a WCAG 2.2 AA accessibility sweep. Returns full results and throws on any
 * violation whose impact is in `blockingImpacts` (default: critical, serious).
 */
export async function assertWcag22AaClean(
  page,
  label,
  {
    axeSource = loadIsolatedAxeSource(),
    tags = WCAG_22_AA_TAGS,
    exclude = [],
    blockingImpacts = ["critical", "serious"],
  } = {},
) {
  const hasAxe = await page.evaluate(() => Boolean(window.axe?.run));
  if (!hasAxe) {
    await page.addScriptTag({ content: axeSource });
  }
  const results = await page.evaluate(
    async ({ runTags, excludeSelectors }) => {
      const context =
        excludeSelectors.length > 0
          ? { exclude: excludeSelectors.map((sel) => [sel]) }
          : document;
      const report = await window.axe.run(context, {
        runOnly: { type: "tag", values: runTags },
      });
      return {
        violations: report.violations.map((v) => ({
          id: v.id,
          impact: v.impact ?? "unknown",
          help: v.help,
          nodes: v.nodes.slice(0, 5).map((n) => ({
            target: n.target,
            failureSummary: n.failureSummary,
          })),
        })),
        passesCount: report.passes.length,
        incompleteCount: report.incomplete.length,
      };
    },
    { runTags: [...tags], excludeSelectors: [...exclude] },
  );

  const blocking = results.violations.filter((v) =>
    blockingImpacts.includes(v.impact),
  );
  if (blocking.length > 0) {
    const formatted = blocking
      .map(
        (v) =>
          `${v.id} (${v.impact}): ${v.help} -> ${v.nodes
            .map(
              (n) =>
                `${n.target.join(" ")}${n.failureSummary ? ` [${n.failureSummary.replace(/\s+/g, " ").trim()}]` : ""}`,
            )
            .join("; ")}`,
      )
      .join("\n  - ");
    assert.fail(
      `[${label}] WCAG 2.2 AA axe-core found ${blocking.length} blocking violation(s):\n  - ${formatted}`,
    );
  }
  return results;
}

/** Assert zero document-level horizontal overflow at the current viewport. */
export async function assertNoHorizontalOverflow(page, label) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  assert.ok(
    metrics.scrollWidth <= metrics.clientWidth + 1,
    `[${label}] Horizontal overflow detected: scrollWidth=${metrics.scrollWidth} > clientWidth=${metrics.clientWidth}`,
  );
}

/** Capture sanitized failure screenshot + URL/text diagnostics under `.validation/e2e/artifacts/`. */
export async function captureFailureArtifacts(pages, scenarioName) {
  const safeName = scenarioName.replace(/[^a-z0-9-_]+/gi, "-").toLowerCase();
  const dir = path.join(ARTIFACTS_DIR, `${safeName}-${Date.now()}`);
  await fsp.mkdir(dir, { recursive: true });
  for (let i = 0; i < pages.length; i++) {
    const page = pages[i];
    if (!page || page.isClosed()) continue;
    try {
      await page.screenshot({
        path: path.join(dir, `page-${i + 1}.png`),
        fullPage: true,
      });
      const info = {
        url: page.url(),
        title: await page.title().catch(() => ""),
      };
      await fsp.writeFile(
        path.join(dir, `page-${i + 1}.json`),
        JSON.stringify(info, null, 2),
      );
    } catch {
      // Best-effort diagnostics during failure teardown.
    }
  }
  return dir;
}
