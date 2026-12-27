import path from "node:path";
import { createRequire } from "node:module";
import type { helpArticles } from "../../src/lib/help/catalogue";
import type { HelpLocale } from "../../src/lib/help/types";
import {
  snapClipToCleanBoundaries,
  solveCalloutPlacements,
  type DomObstacle,
  type PlacedCallout,
  type Rect,
} from "../help-capture-layout";
import type { CaptureCalloutSpec, PreCaptureStep } from "./recipes/types";
import {
  boxIntersectsFrame,
  boxVisibleFraction,
  canLayoutCalloutsForDimensions,
  computeViewportClip,
  normalizeCalloutBounds,
  type BoundingBox,
} from "./geometry";

export type PlaywrightLocator = {
  count: () => Promise<number>;
  first: () => PlaywrightLocator;
  nth: (index: number) => PlaywrightLocator;
  locator: (sel: string) => PlaywrightLocator;
  boundingBox: (opts?: { timeout?: number }) => Promise<BoundingBox | null>;
  click: (opts?: { timeout?: number }) => Promise<void>;
  fill?: (value: string, opts?: { timeout?: number }) => Promise<void>;
  selectOption: (
    values: string | { index: number },
    opts?: { timeout?: number },
  ) => Promise<string[]>;
  inputValue: (opts?: { timeout?: number }) => Promise<string>;
  getAttribute?: (
    name: string,
    opts?: { timeout?: number },
  ) => Promise<string | null>;
  isEnabled?: (opts?: { timeout?: number }) => Promise<boolean>;
  scrollIntoViewIfNeeded?: (opts?: { timeout?: number }) => Promise<void>;
  evaluate?: <T, A = undefined>(
    fn: (el: Element, arg: A) => T,
    arg?: A,
  ) => Promise<T>;
};

export type PlaywrightPage = {
  goto: (url: string, opts?: Record<string, unknown>) => Promise<unknown>;
  addStyleTag: (opts: { content: string }) => Promise<unknown>;
  waitForLoadState: (
    state: string,
    opts?: Record<string, unknown>,
  ) => Promise<unknown>;
  waitForSelector: (
    sel: string,
    opts?: Record<string, unknown>,
  ) => Promise<unknown>;
  evaluate: <T, A = undefined>(fn: (arg: A) => T, arg?: A) => Promise<T>;
  locator: (sel: string) => PlaywrightLocator;
  screenshot: (opts: Record<string, unknown>) => Promise<Buffer>;
};

export type PlaywrightRouteRequest = {
  method: () => string;
  url: () => string;
  headers: () => Record<string, string>;
  allHeaders?: () => Promise<Record<string, string>>;
};

export type PlaywrightRoute = {
  request: () => PlaywrightRouteRequest;
  continue: (overrides?: { headers?: Record<string, string> }) => Promise<void>;
  fetch: (overrides?: { headers?: Record<string, string> }) => Promise<unknown>;
  fulfill: (options: { response: unknown }) => Promise<void>;
};

export type PlaywrightContext = {
  addCookies: (cookies: Array<Record<string, unknown>>) => Promise<void>;
  addInitScript: (script: string) => Promise<void>;
  route?: (
    url: string,
    handler: (route: PlaywrightRoute) => Promise<void> | void,
  ) => Promise<void>;
  newPage: () => Promise<PlaywrightPage>;
  close: () => Promise<void>;
};

export type PlaywrightModule = {
  chromium: {
    launch: (opts?: Record<string, unknown>) => Promise<{
      newContext: (opts?: Record<string, unknown>) => Promise<PlaywrightContext>;
      close: () => Promise<void>;
    }>;
  };
};

/**
 * Resolve the canonical `AUTH_URL` origin override for local loopback help-capture
 * runs against a production `next start` server (e.g., `http://127.0.0.1:3027` with
 * `AUTH_URL=https://demo.shbs-tutoring.example`). Keeps `src/app/api/trpc/[trpc]/route.ts`
 * strictly fail-closed in production without weakening its Origin check.
 */
export function resolveLoopbackTrpcOriginOverride(
  baseUrl: string,
  authUrl: string | undefined = process.env.AUTH_URL,
): string | null {
  if (!authUrl?.trim()) return null;
  try {
    const base = new URL(baseUrl);
    const auth = new URL(authUrl.trim());
    const isLoopback =
      base.hostname === "127.0.0.1" ||
      base.hostname === "localhost" ||
      base.hostname === "::1" ||
      base.hostname === "[::1]";
    if (!isLoopback) return null;
    if (auth.origin === base.origin) return null;
    if (auth.protocol !== "https:" && auth.protocol !== "http:") return null;
    return auth.origin;
  } catch {
    return null;
  }
}

/**
 * Intercept outgoing loopback `POST /api/trpc/*` requests in Playwright and execute
 * them via Playwright's Node-side `route.fetch()` with `Origin` rewritten to
 * `AUTH_URL`, then return the upstream result via `route.fulfill({ response })`.
 * Using `route.fetch()` bypasses Chromium's forbidden-header restriction on
 * `Origin` (which can drop or override `route.continue({ headers })`), keeping
 * production tRPC CSRF/Origin checks strictly enforced while preserving `Cookie`,
 * `Sec-Fetch-Site`, and `Content-Type`.
 */
export async function installLoopbackTrpcOriginRoute(
  context: Pick<PlaywrightContext, "route">,
  baseUrl: string,
  authUrl: string | undefined = process.env.AUTH_URL,
): Promise<boolean> {
  const overrideOrigin = resolveLoopbackTrpcOriginOverride(baseUrl, authUrl);
  if (!overrideOrigin || !context.route) return false;
  const baseOrigin = new URL(baseUrl).origin;
  const routeHandler = async (route: {
    request: () => {
      method: () => string;
      url: () => string;
      allHeaders?: () => Promise<Record<string, string>>;
      headers: () => Record<string, string>;
    };
    fetch: (options: { headers: Record<string, string> }) => Promise<unknown>;
    fulfill: (options: { response: unknown }) => Promise<void>;
    continue: () => Promise<void>;
  }) => {
    const req = route.request();
    const reqUrl = req.url();
    if (
      req.method().toUpperCase() === "POST" &&
      (reqUrl.startsWith(`${baseOrigin}/api/trpc/`) ||
        reqUrl.startsWith(`${baseOrigin}/api/auth/`))
    ) {
      const rawHeaders = req.allHeaders
        ? await req.allHeaders()
        : req.headers();
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(rawHeaders)) {
        if (key.startsWith(":") || key.toLowerCase() === "origin") continue;
        headers[key] = value;
      }
      headers.origin = overrideOrigin;
      const response = await route.fetch({ headers });
      await route.fulfill({ response });
      return;
    }
    await route.continue();
  };
  await context.route("**/api/trpc/**", routeHandler);
  await context.route("**/api/auth/**", routeHandler);
  return true;
}

/** Lazily load Playwright from local node_modules or an isolated NODE_PATH prefix. */
export async function loadPlaywright(): Promise<PlaywrightModule> {
  let playwright: PlaywrightModule | undefined;
  const playwrightPkg = "playwright";
  try {
    playwright = (await import(playwrightPkg)) as PlaywrightModule;
  } catch {
    for (const dir of (process.env.NODE_PATH ?? "")
      .split(path.delimiter)
      .filter(Boolean)) {
      try {
        const externalRequire = createRequire(
          path.join(path.resolve(dir), "_"),
        );
        playwright = externalRequire(playwrightPkg) as PlaywrightModule;
        break;
      } catch {
        // Continue checking remaining NODE_PATH entries.
      }
    }
  }
  if (!playwright) {
    throw new Error(
      "Playwright is required to capture screenshots. Run inside `.github/workflows/help-assets.yml` or install Playwright into an isolated prefix and pass `NODE_PATH=<prefix>/node_modules`.",
    );
  }
  return playwright;
}

export async function signIn(
  page: PlaywrightPage,
  baseUrl: string,
  account: { identifier: string; password: string },
) {
  await page.goto(`${baseUrl}/signin`, { waitUntil: "load" });
  const outcome = await page.evaluate(
    async ({ id, pw }: { id: string; pw: string }) => {
      const csrfRes = await fetch("/api/auth/csrf");
      if (!csrfRes.ok) {
        return {
          ok: false as const,
          reason: `CSRF endpoint failed with HTTP ${csrfRes.status} (ensure AUTH_TRUST_HOST=true for local next start)`,
        };
      }
      const { csrfToken } = (await csrfRes.json()) as {
        csrfToken?: string;
      };
      if (!csrfToken) {
        return {
          ok: false as const,
          reason: "Missing csrfToken from /api/auth/csrf",
        };
      }
      const body = new URLSearchParams({
        identifier: id,
        password: pw,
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
      const session = sessionRes.ok
        ? ((await sessionRes.json()) as { user?: { email?: string } } | null)
        : null;
      if (!session?.user) {
        return {
          ok: false as const,
          reason: `Credentials login did not establish a session (HTTP ${loginRes.status})`,
        };
      }
      return { ok: true as const };
    },
    { id: account.identifier, pw: account.password },
  );
  if (!outcome.ok) {
    throw new Error(
      `Failed to sign in demo account ${account.identifier}: ${outcome.reason}`,
    );
  }
}

/**
 * Scroll `loc` into view and clear any open dialog sticky bar or fixed/sticky top
 * header on either `main#admin-content` or `window`. The callback passed to
 * `loc.evaluate()` is intentionally 100% self-contained for Playwright serialization.
 */
export async function scrollElementClearingStickyHeader(
  loc: PlaywrightLocator,
  block: "start" | "center" | "end" = "start",
): Promise<void> {
  if (loc.evaluate) {
    await loc.evaluate((el, scrollBlock: "start" | "center" | "end") => {
      el.scrollIntoView({ behavior: "instant", block: scrollBlock });
      const dialog = el.closest("dialog[open]");
      if (dialog) {
        if (scrollBlock === "end") {
          dialog.scrollTop = dialog.scrollHeight;
          return;
        }
        const sticky = dialog.querySelector(".sticky");
        const stickyBottom = sticky
          ? sticky.getBoundingClientRect().bottom
          : dialog.getBoundingClientRect().top;
        const rect = el.getBoundingClientRect();
        if (scrollBlock === "start" && rect.top < stickyBottom + 12) {
          dialog.scrollTop -= stickyBottom + 16 - rect.top;
        }
        return;
      }
      // Clear any fixed/sticky top header on either scrollable main or window.
      if (scrollBlock === "start") {
        const rect = el.getBoundingClientRect();
        let headerBottom = 0;
        for (const h of document.querySelectorAll("header, nav")) {
          const s = window.getComputedStyle(h);
          if (s.position !== "sticky" && s.position !== "fixed") continue;
          const hr = h.getBoundingClientRect();
          if (hr.top <= 4 && hr.bottom > 20 && hr.bottom < 140) {
            headerBottom = Math.max(headerBottom, hr.bottom);
          }
        }
        if (headerBottom > 0 && rect.top < headerBottom + 12) {
          const scrollParent = el.closest("main#admin-content");
          if (
            scrollParent &&
            scrollParent.scrollHeight > scrollParent.clientHeight + 4
          ) {
            scrollParent.scrollTop -= headerBottom + 18 - rect.top;
          } else {
            window.scrollBy(0, -(headerBottom + 18 - rect.top));
          }
        }
      }
    }, block);
  } else if (loc.scrollIntoViewIfNeeded) {
    await loc.scrollIntoViewIfNeeded({ timeout: 3_000 });
  }
}

export async function measureLocatorBox(
  loc: PlaywrightLocator,
): Promise<BoundingBox | null> {
  if ((await loc.count().catch(() => 0)) === 0) {
    return null;
  }
  if (loc.evaluate) {
    try {
      const evaluated = await loc.evaluate((el) => {
        const style = window.getComputedStyle(el);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          Number(style.opacity) === 0
        ) {
          return null;
        }
        let target: Element = el;
        // Expand bare checkboxes/radios to their enclosing <label> so the highlight
        // wraps both control and label text instead of colliding with its first letter.
        if (
          el instanceof HTMLInputElement &&
          (el.type === "checkbox" || el.type === "radio")
        ) {
          const label = el.closest("label");
          if (label) {
            const lr = label.getBoundingClientRect();
            if (
              lr.width >= 20 &&
              lr.width <= 460 &&
              lr.height >= 14 &&
              lr.height <= 96
            ) {
              target = label;
            }
          }
        }
        const rect = target.getBoundingClientRect();
        if (rect.width < 2 || rect.height < 2) return null;

        let left = rect.left;
        let top = rect.top;
        let right = rect.right;
        let bottom = rect.bottom;

        // Clip to any enclosing open <dialog> or scrollable container so highlights
        // never spill outside a modal onto the dimmed backdrop.
        let parent: Element | null = target.parentElement;
        while (
          parent &&
          parent !== document.body &&
          parent !== document.documentElement
        ) {
          const ps = window.getComputedStyle(parent);
          const clipsY =
            ps.overflowY === "auto" ||
            ps.overflowY === "scroll" ||
            ps.overflowY === "hidden" ||
            ps.overflowY === "clip";
          const clipsX =
            ps.overflowX === "auto" ||
            ps.overflowX === "scroll" ||
            ps.overflowX === "hidden" ||
            ps.overflowX === "clip";
          if (clipsY || clipsX || parent.tagName === "DIALOG") {
            const pr = parent.getBoundingClientRect();
            if (pr.width > 0 && pr.height > 0) {
              if (clipsX || parent.tagName === "DIALOG") {
                left = Math.max(left, pr.left);
                right = Math.min(right, pr.right);
              }
              if (clipsY || parent.tagName === "DIALOG") {
                top = Math.max(top, pr.top);
                bottom = Math.min(bottom, pr.bottom);
              }
            }
          }
          parent = parent.parentElement;
        }
        if (right - left < 4 || bottom - top < 4) return null;
        return { x: left, y: top, width: right - left, height: bottom - top };
      });
      if (evaluated) return evaluated;
    } catch {
      // Fall through to boundingBox fallback.
    }
  }
  return loc.boundingBox({ timeout: 500 }).catch(() => null);
}

export async function collectViewportGeometry(page: PlaywrightPage): Promise<{
  stickyHeaderBottom: number;
  textRects: Rect[];
  obstacles: DomObstacle[];
}> {
  return page.evaluate(() => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let stickyHeaderBottom = 0;

    const openDialog =
      document.querySelector("dialog[open]") ??
      document.querySelector('[role="dialog"][aria-modal="true"]');
    const root: Node = openDialog ?? document.body;

    if (!openDialog) {
      for (const el of document.querySelectorAll(
        "header[data-sticky-header], header, nav",
      )) {
        const s = window.getComputedStyle(el);
        if (s.position !== "sticky" && s.position !== "fixed") continue;
        if (s.display === "none" || s.visibility === "hidden") continue;
        const r = el.getBoundingClientRect();
        if (
          r.top <= 4 &&
          r.bottom > 20 &&
          r.bottom < 140 &&
          r.width > vw * 0.5
        ) {
          stickyHeaderBottom = Math.max(stickyHeaderBottom, r.bottom);
        }
      }
    }

    const textRects: Array<{
      x: number;
      y: number;
      width: number;
      height: number;
    }> = [];
    const obstacles: Array<{
      x: number;
      y: number;
      width: number;
      height: number;
      kind: "text" | "control";
    }> = [];

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    let node: Node | null;
    while ((node = walker.nextNode())) {
      if (!node.nodeValue?.trim()) continue;
      const parent = node.parentElement;
      if (!parent) continue;
      const ps = window.getComputedStyle(parent);
      if (
        ps.display === "none" ||
        ps.visibility === "hidden" ||
        Number(ps.opacity) === 0
      ) {
        continue;
      }
      const pr = parent.getBoundingClientRect();
      if (pr.width <= 1 && pr.height <= 1 && ps.overflow === "hidden") {
        continue;
      }
      try {
        range.selectNodeContents(node);
        for (const r of range.getClientRects()) {
          if (r.width < 2 || r.height < 6 || r.height > 110) continue;
          if (r.right <= 0 || r.left >= vw || r.bottom <= 0 || r.top >= vh) {
            continue;
          }
          const rect = {
            x: r.left,
            y: r.top,
            width: r.width,
            height: r.height,
          };
          textRects.push(rect);
          obstacles.push({ ...rect, kind: "text" });
        }
      } catch {
        // Ignore detached or non-selectable text nodes.
      }
    }

    const scopeEl = openDialog ?? document;
    for (const el of scopeEl.querySelectorAll(
      'button, a, input, select, textarea, [role="tab"], [role="button"], [role="switch"], svg, img',
    )) {
      const es = window.getComputedStyle(el);
      if (
        es.display === "none" ||
        es.visibility === "hidden" ||
        Number(es.opacity) === 0
      ) {
        continue;
      }
      const r = el.getBoundingClientRect();
      if (r.width <= 1 && r.height <= 1 && es.overflow === "hidden") continue;
      if (r.width < 6 || r.height < 6) continue;
      if (r.width > vw * 0.72 && r.height > vh * 0.45) continue;
      if (r.right <= 0 || r.left >= vw || r.bottom <= 0 || r.top >= vh) {
        continue;
      }
      obstacles.push({
        x: r.left,
        y: r.top,
        width: r.width,
        height: r.height,
        kind: "control",
      });
    }

    return { stickyHeaderBottom, textRects, obstacles };
  });
}

export async function measureFrameCallouts(
  page: Pick<PlaywrightPage, "locator">,
  recipe: { callouts?: CaptureCalloutSpec[] },
  _stepTitle: { en: string; zh: string },
  frame: BoundingBox,
): Promise<PlacedCallout[]> {
  if (!recipe.callouts?.length) {
    return [];
  }
  const result: PlacedCallout[] = [];
  for (const calloutDef of recipe.callouts) {
    const box = await measureLocatorBox(
      page.locator(calloutDef.selector).first(),
    );
    if (box && boxVisibleFraction(box, frame) >= 0.35) {
      result.push({
        bounds: normalizeCalloutBounds(
          box,
          frame.x,
          frame.y,
          frame.width,
          frame.height,
        ),
        label: calloutDef.label,
      });
    }
  }
  return result;
}

/** Execute read-only UI preparation actions (tab clicks, disclosures, read-only dialogs, scrolls). */
export async function runPreCaptureSteps(
  page: PlaywrightPage,
  steps: PreCaptureStep[] | undefined,
  recipeId: string,
) {
  if (!steps?.length) return;
  for (const action of steps) {
    try {
      const loc = page.locator(action.selector).first();
      if (action.kind === "waitFor") {
        await page.waitForSelector(action.selector, { timeout: 5_000 });
        await page
          .waitForLoadState("networkidle", { timeout: 1_500 })
          .catch(() => undefined);
        continue;
      }
      if (action.kind === "scrollIntoView") {
        const count = await loc.count();
        if (count === 0) {
          if (!action.optional) {
            console.warn(
              `[preCapture:${recipeId}] scrollIntoView missing: ${action.selector}`,
            );
          }
          continue;
        }
        await scrollElementClearingStickyHeader(loc, action.block ?? "start");
        continue;
      }
      if (action.kind === "click") {
        const count = await loc.count();
        if (count === 0) {
          if (!action.optional) {
            console.warn(
              `[preCapture:${recipeId}] click target missing: ${action.selector}`,
            );
          }
          continue;
        }
        if (action.ifNotSelected && loc.getAttribute) {
          const selected = await loc
            .getAttribute("aria-selected", { timeout: 1_000 })
            .catch(() => null);
          if (selected === "true") {
            if (action.waitFor) {
              await page
                .waitForSelector(action.waitFor, { timeout: 4_000 })
                .catch(() => undefined);
            }
            continue;
          }
        }
        await loc.click({ timeout: 4_000 });
        if (action.waitFor) {
          await page.waitForSelector(action.waitFor, { timeout: 5_000 });
        }
        await page
          .waitForLoadState("networkidle", { timeout: 1_500 })
          .catch(() => undefined);
        continue;
      }
      if (action.kind === "fill") {
        const count = await loc.count();
        if (count > 0 && loc.fill) {
          await loc.fill(action.value, { timeout: 4_000 });
          await page
            .waitForLoadState("networkidle", { timeout: 1_500 })
            .catch(() => undefined);
        }
        continue;
      }
      if (action.kind === "select") {
        const count = await loc.count();
        if (count > 0) {
          await loc.selectOption(action.value, { timeout: 4_000 });
          await page
            .waitForLoadState("networkidle", { timeout: 2_000 })
            .catch(() => undefined);
        }
        continue;
      }
      if (action.kind === "selectFirstOption") {
        const count = await loc.count();
        if (count > 0) {
          const enabled =
            action.ifEnabled && loc.isEnabled
              ? await loc.isEnabled({ timeout: 1_000 }).catch(() => false)
              : true;
          if (enabled) {
            await loc.selectOption({ index: 1 }, { timeout: 3_000 });
          }
        }
      }
    } catch (error) {
      if (!action.optional) {
        console.warn(
          `[preCapture:${recipeId}] ${action.kind} (${action.selector}) failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
}

/** Complete the mandatory ProfileCompletionGate dialog once on the disposable
 * demo DB so signed-in demo accounts render clean workspaces without blocking modals. */
export async function ensureProfileComplete(
  page: PlaywrightPage,
  baseUrl: string,
  accountKey: string,
) {
  await page.goto(`${baseUrl}/my-account`, {
    waitUntil: "load",
    timeout: 20_000,
  });
  await page
    .waitForLoadState("networkidle", { timeout: 4_000 })
    .catch(() => undefined);

  await page
    .waitForSelector("dialog[open]", { timeout: 1_500 })
    .catch(() => undefined);
  const dialogCount = await page.locator("dialog[open]").count();
  if (dialogCount === 0) return;

  // Fill any required <select> that still has an empty placeholder selected (e.g., Reported Grade).
  const selects = page.locator("dialog[open] select");
  const selectCount = await selects.count();
  for (let i = 0; i < selectCount; i++) {
    const sel = selects.nth(i);
    const current = await sel.inputValue({ timeout: 1_000 }).catch(() => "ok");
    if (!current) {
      await sel.selectOption({ index: 1 }, { timeout: 2_000 });
    }
  }

  // In each choice group / section with ChoiceButtons (e.g., Preferred Sessions, Availability),
  // pick a non-zero option if nothing is pressed yet. Scope through sections.nth(i)
  // rather than per-parent CSS :nth-of-type() so nested wrapper elements still match.
  const sections = page.locator("dialog[open] section");
  const sectionCount = await sections.count();
  for (let i = 0; i < sectionCount; i++) {
    const section = sections.nth(i);
    const pressed = await section
      .locator('button[aria-pressed="true"]')
      .count();
    if (pressed > 0) continue;
    const choices = section.locator('button[aria-pressed="false"]');
    const choiceCount = await choices.count();
    if (choiceCount > 0) {
      // Prefer index 2 ("2" sessions) when available, otherwise the first option.
      await choices.nth(choiceCount >= 3 ? 2 : 0).click({ timeout: 2_000 });
    }
  }

  await page.locator("dialog[open] button.btn-primary").first().click({
    timeout: 2_000,
  });
  await page
    .waitForSelector("dialog[open]", { state: "detached", timeout: 15_000 })
    .catch(() => {
      throw new Error(
        `ProfileCompletionGate remained open for demo account '${accountKey}' after submitting required details`,
      );
    });
  await page
    .waitForLoadState("networkidle", { timeout: 3_000 })
    .catch(() => undefined);
}

/**
 * Resolve a clean, viewport-clamped focused crop box around `cropSelector`
 * (or fallback `main`), scrolling off-screen targets below sticky headers and
 * enclosing visible callouts before snapping to text/header boundaries.
 */
export async function resolveFocusedClip(
  page: PlaywrightPage,
  params: {
    cropSelector: string | null | undefined;
    callouts?: CaptureCalloutSpec[];
    viewport: { width: number; height: number };
    cropPaddingPx: number;
  },
): Promise<BoundingBox | undefined> {
  if (params.cropSelector === null) return undefined;
  const candidates = [
    ...(params.cropSelector ? [params.cropSelector] : []),
    "main",
  ];
  for (const selector of candidates) {
    const loc = page.locator(selector).first();
    let box = await loc.boundingBox({ timeout: 500 }).catch(() => null);
    // If target crop element is scrolled out of view, scroll it into view
    // (except dialogs which are top-layer centered) and re-measure.
    if (
      box &&
      selector !== "main" &&
      !selector.includes("dialog[open]") &&
      (box.y < 0 || box.y + Math.min(box.height, 400) > params.viewport.height)
    ) {
      await scrollElementClearingStickyHeader(loc, "start").catch(
        () => undefined,
      );
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() =>
              requestAnimationFrame(() => resolve()),
            ),
          ),
      );
      box = await loc.boundingBox({ timeout: 500 }).catch(() => null);
    }
    if (box && box.width >= 40 && box.height >= 40) {
      const visibleCalloutBoxes: BoundingBox[] = [];
      for (const c of params.callouts ?? []) {
        const cb = await page
          .locator(c.selector)
          .first()
          .boundingBox({ timeout: 250 })
          .catch(() => null);
        if (
          cb &&
          boxVisibleFraction(cb, {
            x: 0,
            y: 0,
            width: params.viewport.width,
            height: params.viewport.height,
          }) >= 0.4
        ) {
          visibleCalloutBoxes.push(cb);
        }
      }
      const computed = computeViewportClip(
        box,
        params.viewport,
        params.cropPaddingPx,
        { extraBoxes: visibleCalloutBoxes },
      );
      if (computed) {
        const geom = await collectViewportGeometry(page);
        return snapClipToCleanBoundaries(
          computed,
          params.viewport,
          geom.stickyHeaderBottom,
          geom.textRects,
          visibleCalloutBoxes.length > 0 ? visibleCalloutBoxes : [box],
        );
      }
    }
  }
  return undefined;
}

/**
 * Project DOM obstacles into final encoded frame pixels and solve non-overlapping
 * label/badge positions, falling back to label-only or measured callouts if needed.
 */
export async function solveFrameCalloutPlacements(
  page: PlaywrightPage,
  step: (typeof helpArticles)[number]["steps"][number],
  params: {
    id: string;
    route: string;
    locale: HelpLocale;
    role: string;
    viewport: { width: number; height: number };
    clip?: BoundingBox;
    encodedWidth: number;
    encodedHeight: number;
    callouts: PlacedCallout[];
  },
): Promise<PlacedCallout[]> {
  if (params.callouts.length === 0) return params.callouts;
  const finalFrame: BoundingBox = params.clip ?? {
    x: 0,
    y: 0,
    width: params.viewport.width,
    height: params.viewport.height,
  };
  const scaleX = params.encodedWidth / finalFrame.width;
  const scaleY = params.encodedHeight / finalFrame.height;
  const geom = await collectViewportGeometry(page);
  const frameObstacles: DomObstacle[] = [];
  for (const obs of geom.obstacles) {
    if (
      !boxIntersectsFrame(
        obs,
        finalFrame.x,
        finalFrame.y,
        finalFrame.width,
        finalFrame.height,
      )
    ) {
      continue;
    }
    const ox = Math.max(finalFrame.x, obs.x) - finalFrame.x;
    const oy = Math.max(finalFrame.y, obs.y) - finalFrame.y;
    const or =
      Math.min(finalFrame.x + finalFrame.width, obs.x + obs.width) -
      finalFrame.x;
    const ob =
      Math.min(finalFrame.y + finalFrame.height, obs.y + obs.height) -
      finalFrame.y;
    if (or - ox >= 2 && ob - oy >= 2) {
      frameObstacles.push({
        x: ox * scaleX,
        y: oy * scaleY,
        width: (or - ox) * scaleX,
        height: (ob - oy) * scaleY,
        kind: obs.kind,
      });
    }
  }
  const stickyInFramePx =
    geom.stickyHeaderBottom > finalFrame.y
      ? (geom.stickyHeaderBottom - finalFrame.y) * scaleY
      : 0;

  const solved = solveCalloutPlacements({
    callouts: params.callouts,
    locale: params.locale,
    frameWidth: params.encodedWidth,
    frameHeight: params.encodedHeight,
    obstacles: frameObstacles,
    stickyHeaderHeightPx: stickyInFramePx,
  });

  const validatePlaced = (cand: PlacedCallout[]) =>
    canLayoutCalloutsForDimensions(step, {
      id: params.id,
      route: params.route,
      locale: params.locale,
      role: params.role,
      width: params.encodedWidth,
      height: params.encodedHeight,
      clip: params.clip,
      callouts: cand,
    });

  if (validatePlaced(solved)) {
    return solved;
  }
  const labelsOnly = solved.map(({ badgePosition: _b, ...rest }) => rest);
  if (validatePlaced(labelsOnly)) {
    return labelsOnly;
  }
  return params.callouts;
}
