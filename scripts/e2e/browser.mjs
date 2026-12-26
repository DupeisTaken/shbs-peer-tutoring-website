import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";

const ISOLATED_PW_DIR = path.resolve(".validation/e2e/playwright");
const SOURCE_PW_DIR = path.resolve(".github/help-playwright");
const ARTIFACTS_DIR = path.resolve(".validation/e2e/artifacts");

/**
 * Load `playwright` strictly from the isolated `.validation/e2e/playwright`
 * prefix (cloned from `.github/help-playwright/`), without adding Playwright
 * to root `package.json`. Fails loudly if Chromium is missing.
 */
export function loadIsolatedPlaywright() {
  const pkgJsonPath = path.join(ISOLATED_PW_DIR, "package.json");
  const pwEntryDir = path.join(ISOLATED_PW_DIR, "node_modules", "playwright");

  if (!fs.existsSync(pwEntryDir)) {
    fs.mkdirSync(ISOLATED_PW_DIR, { recursive: true });
    fs.copyFileSync(
      path.join(SOURCE_PW_DIR, "package.json"),
      pkgJsonPath,
    );
    fs.copyFileSync(
      path.join(SOURCE_PW_DIR, "package-lock.json"),
      path.join(ISOLATED_PW_DIR, "package-lock.json"),
    );
    const isWin = process.platform === "win32";
    const bin = isWin ? "cmd.exe" : "npm";
    const args = isWin
      ? [
          "/d",
          "/s",
          "/c",
          "npm",
          "--prefix",
          ISOLATED_PW_DIR,
          "ci",
          "--ignore-scripts",
          "--prefer-offline",
          "--no-audit",
          "--no-fund",
        ]
      : [
          "--prefix",
          ISOLATED_PW_DIR,
          "ci",
          "--ignore-scripts",
          "--prefer-offline",
          "--no-audit",
          "--no-fund",
        ];
    execFileSync(bin, args, { stdio: "inherit" });
  }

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
        if (entry.maxMatches !== undefined && entry.matches >= entry.maxMatches) {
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
