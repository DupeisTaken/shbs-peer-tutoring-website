/**
 * Code-driven Help screenshot baker & PDF handbook renderer.
 *
 * Designed to run inside `.github/workflows/help-assets.yml` (or locally via
 * `npm run help:capture`) against a production `next start` build + seeded
 * Postgres 16 demo database so:
 * - Git stays 100% free of binary JPEG/WebP blobs
 * - Screenshots have zero Next.js DevTools overlays, zero scrollbars, and zero stray focus outlines
 * - Focused element/card cropping (`--crop-mode=focused`) is strictly clamped to the
 *   browser viewport so callout coordinates match the encoded bitmap 1:1 with zero displacement
 * - Every step uses explicit, locale-independent recipes & callouts (EN and ZH)
 * - Blob size is controllable via `HELP_IMAGE_MAX_KB`, `HELP_IMAGE_QUALITY`,
 *   `HELP_IMAGE_MIN_QUALITY`, `HELP_IMAGE_MAX_WIDTH`, and `HELP_IMAGE_CROP_PADDING_PX`
 */
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync, execSync } from "node:child_process";
import { createRequire } from "node:module";
import { helpArticles } from "../src/lib/help/catalogue";
import { validatePublishedCaptureRoute } from "../src/lib/help/capture-route";
import type { HelpLocale } from "../src/lib/help/types";
import {
  encodeWithinBudget,
  resolveHelpImageBudget,
} from "../src/lib/help/image-budget";
import { layoutHelpCallouts } from "../src/app/help/screenshot-annotations";
import { directionsSha256 } from "./help-capture-validation";
import {
  solveCalloutPlacements,
  snapClipToCleanBoundaries,
  type DomObstacle,
  type PlacedCallout,
  type Rect,
} from "./help-capture-layout";
import type { HelpCaptureDynamicTokens } from "./help-capture-fixtures";
import {
  DEMO_ACCOUNTS,
  STEP_CAPTURE_OVERRIDES,
  accountForAudience,
  type CaptureCalloutSpec,
  type DemoAccountKey,
  type PreCaptureStep,
} from "./help-capture-recipes";

export { DEMO_ACCOUNTS, accountForAudience, type DemoAccountKey };

export type CaptureRecipe = {
  id: string;
  guideSlug: string;
  stepIndex: number;
  route: string;
  role: string;
  accountKey: DemoAccountKey;
  viewport?: { width: number; height: number };
  /** CSS selector to cleanly crop around the active card/dialog, or `null` for full viewport. */
  cropSelector?: string | null;
  /** Wait for this selector before capturing. */
  readySelector?: string;
  /** Read-only UI preparation steps (tab switches, disclosures, dialogs, scroll) before capture. */
  preCapture?: PreCaptureStep[];
  /** Explicit callout selectors measured via getBoundingClientRect() / boundingBox(). */
  callouts?: CaptureCalloutSpec[];
};

function anchorSelectorForRoute(route: string): string | undefined {
  const hashIndex = route.indexOf("#");
  if (hashIndex < 0) return undefined;
  const fragment = route.slice(hashIndex + 1);
  return /^[a-z0-9-]+$/i.test(fragment) ? `#${fragment}` : undefined;
}

/** Derive a deterministic capture plan with unique canonical step IDs across
 * every guide step that declares a screenshot. */
export function buildCaptureRecipes(limit?: number): CaptureRecipe[] {
  const recipes: CaptureRecipe[] = [];
  for (const article of helpArticles) {
    const defaultAccount = accountForAudience(article.audience);
    for (let stepIndex = 0; stepIndex < article.steps.length; stepIndex++) {
      const step = article.steps[stepIndex];
      if (!step?.screenshot) continue;
      const id = `${article.slug}-step-${stepIndex + 1}`;
      const stepOverride = STEP_CAPTURE_OVERRIDES[id];
      const route = validatePublishedCaptureRoute(
        stepOverride?.route ?? article.route,
      );
      const accountKey = stepOverride?.accountKey ?? defaultAccount.accountKey;
      const role =
        accountKey === "guest"
          ? "PUBLIC"
          : DEMO_ACCOUNTS[accountKey].role;
      const anchorSelector = anchorSelectorForRoute(route);
      const cropSelector =
        stepOverride && "cropSelector" in stepOverride
          ? stepOverride.cropSelector
          : (anchorSelector ?? "main");
      recipes.push({
        id,
        guideSlug: article.slug,
        stepIndex,
        route,
        role,
        accountKey,
        cropSelector,
        readySelector:
          stepOverride?.readySelector ?? anchorSelector ?? "main",
        preCapture: stepOverride?.preCapture,
        callouts: stepOverride?.callouts,
      });
      if (limit && recipes.length >= limit) return recipes;
    }
  }
  return recipes;
}

type SharpFactory = (input: Uint8Array) => {
  resize: (opts: {
    width: number;
    withoutEnlargement: boolean;
  }) => ReturnType<SharpFactory>;
  jpeg: (opts: { quality: number; mozjpeg: boolean }) => {
    toBuffer: () => Promise<Buffer>;
  };
  metadata: () => Promise<{ width?: number; height?: number }>;
};

type BoundingBox = {
  x: number;
  y: number;
  width: number;
  height: number;
};

type PlaywrightLocator = {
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

type PlaywrightPage = {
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

type PlaywrightRouteRequest = {
  method: () => string;
  url: () => string;
  headers: () => Record<string, string>;
  allHeaders?: () => Promise<Record<string, string>>;
};

type PlaywrightRoute = {
  request: () => PlaywrightRouteRequest;
  continue: (overrides?: { headers?: Record<string, string> }) => Promise<void>;
  fetch: (overrides?: { headers?: Record<string, string> }) => Promise<unknown>;
  fulfill: (options: { response: unknown }) => Promise<void>;
};

type PlaywrightContext = {
  addCookies: (cookies: Array<Record<string, unknown>>) => Promise<void>;
  addInitScript: (script: string) => Promise<void>;
  route?: (
    url: string,
    handler: (route: PlaywrightRoute) => Promise<void> | void,
  ) => Promise<void>;
  newPage: () => Promise<PlaywrightPage>;
  close: () => Promise<void>;
};

type PlaywrightModule = {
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
  await context.route("**/api/trpc/**", async (route) => {
    const req = route.request();
    const reqUrl = req.url();
    if (
      req.method().toUpperCase() === "POST" &&
      reqUrl.startsWith(`${baseOrigin}/api/trpc/`)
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
  });
  return true;
}

function currentRevision() {
  try {
    return execSync("git rev-parse HEAD", { encoding: "utf8" }).trim();
  } catch {
    return "0".repeat(40);
  }
}

async function signIn(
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

export function boxIntersectsFrame(
  box: BoundingBox,
  frameOriginX: number,
  frameOriginY: number,
  frameWidth: number,
  frameHeight: number,
): boolean {
  if (
    ![
      box.x,
      box.y,
      box.width,
      box.height,
      frameOriginX,
      frameOriginY,
      frameWidth,
      frameHeight,
    ].every(Number.isFinite) ||
    box.width <= 0 ||
    box.height <= 0 ||
    frameWidth <= 0 ||
    frameHeight <= 0
  ) {
    return false;
  }
  return (
    box.x + box.width > frameOriginX &&
    box.x < frameOriginX + frameWidth &&
    box.y + box.height > frameOriginY &&
    box.y < frameOriginY + frameHeight
  );
}

export function boxVisibleFraction(
  box: BoundingBox,
  frame: BoundingBox,
): number {
  if (!boxIntersectsFrame(box, frame.x, frame.y, frame.width, frame.height)) {
    return 0;
  }
  const left = Math.max(box.x, frame.x);
  const top = Math.max(box.y, frame.y);
  const right = Math.min(box.x + box.width, frame.x + frame.width);
  const bottom = Math.min(box.y + box.height, frame.y + frame.height);
  const area = Math.max(0, right - left) * Math.max(0, bottom - top);
  return area / (box.width * box.height);
}

/**
 * Compute a strictly viewport-clamped crop rectangle around `box` (plus any
 * visible callout boxes) so `page.screenshot({ clip })` NEVER silently truncates
 * the bitmap below `clip.height` and callout coordinates match the bitmap 1:1.
 */
export function computeViewportClip(
  box: BoundingBox,
  viewport: { width: number; height: number },
  pad: number,
  options?: {
    minWidth?: number;
    minHeight?: number;
    extraBoxes?: BoundingBox[];
  },
): BoundingBox | undefined {
  const minW = Math.min(viewport.width, options?.minWidth ?? 640);
  const minH = Math.min(viewport.height, options?.minHeight ?? 300);

  // Clamp the primary box itself to the visible viewport before expanding.
  const clampToViewport = (b: BoundingBox): BoundingBox | null => {
    const left = Math.max(0, b.x);
    const top = Math.max(0, b.y);
    const right = Math.min(viewport.width, b.x + b.width);
    const bottom = Math.min(viewport.height, b.y + b.height);
    if (right - left < 20 || bottom - top < 20) return null;
    return { x: left, y: top, width: right - left, height: bottom - top };
  };

  let union = clampToViewport(box);
  if (!union) return undefined;

  for (const extra of options?.extraBoxes ?? []) {
    const clamped = clampToViewport(extra);
    if (!clamped) continue;
    const left = Math.min(union.x, clamped.x);
    const top = Math.min(union.y, clamped.y);
    const right = Math.max(union.x + union.width, clamped.x + clamped.width);
    const bottom = Math.max(union.y + union.height, clamped.y + clamped.height);
    union = { x: left, y: top, width: right - left, height: bottom - top };
  }

  let targetW = Math.min(
    viewport.width,
    Math.max(minW, Math.ceil(union.width + pad * 2)),
  );
  let targetH = Math.min(
    viewport.height,
    Math.max(minH, Math.ceil(union.height + pad * 2)),
  );

  // Center horizontal expansion around the union when minWidth widens a narrow card.
  const centerX = union.x + union.width / 2;
  const centerY = union.y + union.height / 2;
  const desiredX =
    union.width + pad * 2 < targetW
      ? Math.floor(centerX - targetW / 2)
      : Math.floor(union.x - pad);
  const desiredY =
    union.height + pad * 2 < targetH
      ? Math.floor(centerY - targetH / 2)
      : Math.floor(union.y - pad);

  const x = Math.max(0, Math.min(viewport.width - targetW, desiredX));
  const y = Math.max(0, Math.min(viewport.height - targetH, desiredY));
  targetW = Math.min(viewport.width - x, targetW);
  targetH = Math.min(viewport.height - y, targetH);

  if (targetW < 360 || targetH < 240) return undefined;
  return { x, y, width: targetW, height: targetH };
}

export function projectedEncodedDimensions(
  width: number,
  height: number,
  maxWidth: number,
): { width: number; height: number } {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return { width, height };
  }
  if (!Number.isFinite(maxWidth) || maxWidth <= 0 || width <= maxWidth) {
    return { width: Math.round(width), height: Math.round(height) };
  }
  const scale = maxWidth / width;
  return {
    width: Math.round(maxWidth),
    height: Math.max(1, Math.round(height * scale)),
  };
}

export function normalizeCalloutBounds(
  box: BoundingBox,
  frameOriginX: number,
  frameOriginY: number,
  frameWidth: number,
  frameHeight: number,
) {
  const left = Math.max(0, Math.min(0.98, (box.x - frameOriginX) / frameWidth));
  const top = Math.max(0, Math.min(0.98, (box.y - frameOriginY) / frameHeight));
  const right = Math.max(
    left + 0.01,
    Math.min(1, (box.x + box.width - frameOriginX) / frameWidth),
  );
  const bottom = Math.max(
    top + 0.01,
    Math.min(1, (box.y + box.height - frameOriginY) / frameHeight),
  );
  return {
    x: Number(left.toFixed(5)),
    y: Number(top.toFixed(5)),
    width: Number((right - left).toFixed(5)),
    height: Number((bottom - top).toFixed(5)),
  };
}

async function measureLocatorBox(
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
            if (lr.width >= 20 && lr.width <= 460 && lr.height >= 14 && lr.height <= 96) {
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
        while (parent && parent !== document.body && parent !== document.documentElement) {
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

async function collectViewportGeometry(page: PlaywrightPage): Promise<{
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
        if (r.top <= 4 && r.bottom > 20 && r.bottom < 140 && r.width > vw * 0.5) {
          stickyHeaderBottom = Math.max(stickyHeaderBottom, r.bottom);
        }
      }
    }

    const textRects: Array<{ x: number; y: number; width: number; height: number }> = [];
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
          const rect = { x: r.left, y: r.top, width: r.width, height: r.height };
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
  recipe: Pick<CaptureRecipe, "callouts">,
  _stepTitle: { en: string; zh: string },
  frame: BoundingBox,
): Promise<PlacedCallout[]> {
  if (!recipe.callouts?.length) {
    return [];
  }
  const result: PlacedCallout[] = [];
  for (const calloutDef of recipe.callouts) {
    const box = await measureLocatorBox(page.locator(calloutDef.selector).first());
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

export function canLayoutCalloutsForDimensions(
  step: (typeof helpArticles)[number]["steps"][number],
  params: {
    id: string;
    route: string;
    locale: HelpLocale;
    role: string;
    width: number;
    height: number;
    clip?: BoundingBox;
    callouts: PlacedCallout[];
  },
): boolean {
  const probe = {
    id: params.id,
    file: `${params.id}.${params.locale}.jpg`,
    route: params.route,
    locale: params.locale,
    capturedAt: new Date().toISOString(),
    viewport: { width: params.width, height: params.height },
    captureMode: params.clip ? ("cropped" as const) : ("viewport" as const),
    ...(params.clip ? { crop: params.clip } : {}),
    role: params.role,
    sha256: "0".repeat(64),
    callouts: params.callouts,
  };
  try {
    layoutHelpCallouts(step, probe, "en");
    layoutHelpCallouts(step, probe, "zh");
    return true;
  } catch {
    return false;
  }
}

/** Execute read-only UI preparation actions (tab clicks, disclosures, read-only dialogs, scrolls). */
async function runPreCaptureSteps(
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
        if (loc.evaluate) {
          await loc.evaluate((el, block: "start" | "center" | "end") => {
            el.scrollIntoView({ behavior: "instant", block });
            const dialog = el.closest("dialog[open]");
            if (dialog) {
              if (block === "end") {
                dialog.scrollTop = dialog.scrollHeight;
                return;
              }
              const sticky = dialog.querySelector(".sticky");
              const stickyBottom = sticky
                ? sticky.getBoundingClientRect().bottom
                : dialog.getBoundingClientRect().top;
              const rect = el.getBoundingClientRect();
              if (block === "start" && rect.top < stickyBottom + 12) {
                dialog.scrollTop -= stickyBottom + 16 - rect.top;
              }
              return;
            }
            // Clear any fixed/sticky top header on either scrollable main or window.
            if (block === "start") {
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
          }, action.block ?? "start");
        } else if (loc.scrollIntoViewIfNeeded) {
          await loc.scrollIntoViewIfNeeded({ timeout: 3_000 });
        }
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
      await choices
        .nth(choiceCount >= 3 ? 2 : 0)
        .click({ timeout: 2_000 });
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

async function run() {
  const args = process.argv.slice(2);
  const arg = (prefix: string, fallback: string) =>
    args.find((a) => a.startsWith(prefix))?.slice(prefix.length) ?? fallback;

  const baseUrl = arg(
    "--base-url=",
    process.env.HELP_CAPTURE_BASE_URL ?? "http://127.0.0.1:3027",
  );
  const writeManifest = args.includes("--write-manifest");
  const allowPartial = args.includes("--allow-partial");
  const strictCallouts = args.includes("--strict-callouts");
  const onlyRaw = arg("--only=", "");
  const onlyIds = onlyRaw
    ? new Set(
        onlyRaw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      )
    : undefined;
  const outDir = path.resolve(
    arg(
      "--out=",
      writeManifest ? "docs/guides/help" : ".validation/ci-help-captures",
    ),
  );
  const imagesDir = writeManifest
    ? path.join(outDir, "assets")
    : path.join(outDir, "images");
  const locales = arg("--locales=", "en,zh")
    .split(",")
    .map((s) => s.trim())
    .filter((s): s is HelpLocale => s === "en" || s === "zh");
  const cropMode = arg("--crop-mode=", "focused");
  const limitRaw = arg("--limit=", "");
  const limit = limitRaw ? Number(limitRaw) : undefined;
  const renderPdfs = args.includes("--render-pdfs");
  const pdfOutDir = path.resolve(
    arg("--pdf-out=", ".validation/ci-help-captures/pdfs"),
  );
  const budget = resolveHelpImageBudget();
  const revision = currentRevision();

  await fs.mkdir(imagesDir, { recursive: true });

  const require = createRequire(import.meta.url);
  const nextRequire = createRequire(require.resolve("next/package.json"));
  const sharp = nextRequire("sharp") as SharpFactory;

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

  let recipes = buildCaptureRecipes(
    limit && Number.isSafeInteger(limit) && limit > 0 ? limit : undefined,
  );
  if (onlyIds) {
    recipes = recipes.filter((r) => onlyIds.has(r.id));
  }
  const byAccount = new Map<DemoAccountKey, CaptureRecipe[]>();
  for (const recipe of recipes) {
    const bucket = byAccount.get(recipe.accountKey) ?? [];
    bucket.push(recipe);
    byAccount.set(recipe.accountKey, bucket);
  }

  const { prepareHelpCaptureFixtures } = await import(
    "./help-capture-fixtures"
  );
  const dynamicTokens: HelpCaptureDynamicTokens =
    await prepareHelpCaptureFixtures().catch((err) => {
      console.warn(
        `[help-capture-fixtures] skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
      return {};
    });

  const browser = await playwright.chromium.launch({ headless: true });
  const screenshots: Array<Record<string, unknown>> = [];
  const failures: string[] = [];
  const missedCallouts: string[] = [];
  let totalBytes = 0;

  try {
    const urlObj = new URL(baseUrl);
    for (const locale of locales) {
      for (const [accountKey, group] of byAccount) {
        const viewport = { width: 1280, height: 800 };
        const context = await browser.newContext({
          viewport,
          deviceScaleFactor: 1,
          reducedMotion: "reduce",
        });
        await context.addInitScript(
          // Disable persistent SSE streams (/api/schedule-events) and browser scroll
          // restoration during static capture so every step starts cleanly from y=0.
          "Object.defineProperty(window, 'EventSource', { value: undefined, configurable: true }); try { history.scrollRestoration = 'manual'; } catch {}",
        );
        await context.addCookies([
          {
            name: "NEXT_LOCALE",
            value: locale,
            domain: urlObj.hostname,
            path: "/",
          },
        ]);
        await installLoopbackTrpcOriginRoute(context, baseUrl);
        const page = await context.newPage();
        if (accountKey !== "guest") {
          await signIn(page, baseUrl, DEMO_ACCOUNTS[accountKey]);
          await ensureProfileComplete(page, baseUrl, accountKey);
        }

        console.log(
          `Capturing ${group.length} ${locale} frames for ${accountKey}...`,
        );
        for (const recipe of group) {
          const article = helpArticles.find((a) => a.slug === recipe.guideSlug);
          const step = article?.steps[recipe.stepIndex];
          if (!article || !step) continue;

          try {
            // Clear any step-to-step sessionStorage filter/tab state while on origin,
            // then reset to about:blank so same-pathname hash jumps reload cleanly
            // with zero leftover modals or scroll offsets.
            await page
              .evaluate(() => {
                try {
                  window.sessionStorage.clear();
                } catch {
                  // Ignore opaque-origin pages such as about:blank.
                }
              })
              .catch(() => undefined);
            await page.goto("about:blank", { waitUntil: "commit" });
            let navigationUrl = `${baseUrl}${recipe.route}`;
            if (
              recipe.id === "use-school-report-link-step-1" &&
              dynamicTokens.schoolReportToken
            ) {
              navigationUrl = `${baseUrl}/reports/service-hours/${dynamicTokens.schoolReportToken}?lang=${locale}`;
            } else if (
              recipe.id === "appeal-signup-from-email-step-1" &&
              dynamicTokens.requestAppealToken
            ) {
              navigationUrl = `${baseUrl}/request-appeal?token=${encodeURIComponent(dynamicTokens.requestAppealToken)}`;
            }
            await page.goto(navigationUrl, {
              waitUntil: "load",
              timeout: 20_000,
            });
            await page
              .waitForLoadState("networkidle", { timeout: 4_000 })
              .catch(() => undefined);
            // Keep frames free of OS scrollbar chrome and stray fragment focus outlines.
            await page.addStyleTag({
              content:
                "html,body{scrollbar-width:none!important}::-webkit-scrollbar{display:none!important}*:focus,dialog:focus,section:focus,main:focus{outline:none!important}",
            });
            if (recipe.readySelector) {
              await page
                .waitForSelector(recipe.readySelector, { timeout: 6_000 })
                .catch(() => undefined);
            }
            // Ensure deterministic top scroll before preCapture runs (unless URL has a fragment).
            if (!recipe.route.includes("#")) {
              await page
                .evaluate(() => {
                  window.scrollTo(0, 0);
                  const adminMain = document.querySelector("main#admin-content");
                  if (adminMain) adminMain.scrollTop = 0;
                })
                .catch(() => undefined);
            }

            await runPreCaptureSteps(page, recipe.preCapture, recipe.id);

            // Blur active focus and wait two animation frames for layout settling.
            await page.evaluate(
              () =>
                new Promise<void>((resolve) => {
                  if (document.activeElement instanceof HTMLElement) {
                    document.activeElement.blur();
                  }
                  requestAnimationFrame(() =>
                    requestAnimationFrame(() => resolve()),
                  );
                }),
            );

            let clip: BoundingBox | undefined;
            if (cropMode === "focused" && recipe.cropSelector !== null) {
              const candidates = [
                ...(recipe.cropSelector ? [recipe.cropSelector] : []),
                "main",
              ];
              for (const selector of candidates) {
                const loc = page.locator(selector).first();
                let box = await loc
                  .boundingBox({ timeout: 500 })
                  .catch(() => null);
                // If target crop element is scrolled out of view, scroll it into view
                // (except dialogs which are top-layer centered) and re-measure.
                if (
                  box &&
                  selector !== "main" &&
                  !selector.includes("dialog[open]") &&
                  (box.y < 0 || box.y + Math.min(box.height, 400) > viewport.height)
                ) {
                  if (loc.evaluate) {
                    await loc
                      .evaluate((el) => {
                        el.scrollIntoView({
                          behavior: "instant",
                          block: "start",
                        });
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
                      })
                      .catch(() => undefined);
                    await page.evaluate(
                      () =>
                        new Promise<void>((resolve) =>
                          requestAnimationFrame(() =>
                            requestAnimationFrame(() => resolve()),
                          ),
                        ),
                    );
                    box = await loc
                      .boundingBox({ timeout: 500 })
                      .catch(() => null);
                  }
                }
                if (box && box.width >= 40 && box.height >= 40) {
                  // Collect visible callout boxes so the crop cleanly encloses them.
                  const visibleCalloutBoxes: BoundingBox[] = [];
                  for (const c of recipe.callouts ?? []) {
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
                        width: viewport.width,
                        height: viewport.height,
                      }) >= 0.4
                    ) {
                      visibleCalloutBoxes.push(cb);
                    }
                  }
                  const computed = computeViewportClip(
                    box,
                    viewport,
                    budget.cropPaddingPx,
                    { extraBoxes: visibleCalloutBoxes },
                  );
                  if (computed) {
                    const geom = await collectViewportGeometry(page);
                    clip = snapClipToCleanBoundaries(
                      computed,
                      viewport,
                      geom.stickyHeaderBottom,
                      geom.textRects,
                      visibleCalloutBoxes.length > 0
                        ? visibleCalloutBoxes
                        : [box],
                    );
                    break;
                  }
                }
              }
            }

            const captureAndEncode = async (
              activeClip: BoundingBox | undefined,
            ) => {
              const frameWidth = activeClip?.width ?? viewport.width;
              const frameHeight = activeClip?.height ?? viewport.height;
              const rawPng = await page.screenshot({
                type: "png",
                ...(activeClip ? { clip: activeClip } : { fullPage: false }),
              });
              const { bytes, quality } = await encodeWithinBudget(
                (q) =>
                  sharp(rawPng)
                    .resize({ width: budget.maxWidth, withoutEnlargement: true })
                    .jpeg({ quality: q, mozjpeg: true })
                    .toBuffer(),
                budget,
              );
              const meta = await sharp(bytes).metadata();
              return {
                bytes,
                quality,
                encodedWidth: meta.width ?? frameWidth,
                encodedHeight: meta.height ?? frameHeight,
              };
            };

            let measuredCallouts = await measureFrameCallouts(
              page,
              recipe,
              step.title,
              {
                x: clip?.x ?? 0,
                y: clip?.y ?? 0,
                width: clip?.width ?? viewport.width,
                height: clip?.height ?? viewport.height,
              },
            );
            // If a cropped frame missed configured callouts that DO exist in the full
            // viewport, widen to full viewport so configured callouts are not lost.
            const expectedCount = recipe.callouts?.length ?? 0;
            const matchedConfigured = (
              list: typeof measuredCallouts,
            ): number =>
              list.filter((c) =>
                (recipe.callouts ?? []).some(
                  (spec) =>
                    spec.label.en === c.label.en &&
                    spec.label.zh === c.label.zh,
                ),
              ).length;

            if (clip && expectedCount > 0 && matchedConfigured(measuredCallouts) === 0) {
              const fullCallouts = await measureFrameCallouts(
                page,
                recipe,
                step.title,
                {
                  x: 0,
                  y: 0,
                  width: viewport.width,
                  height: viewport.height,
                },
              );
              if (matchedConfigured(fullCallouts) > 0) {
                clip = undefined;
                measuredCallouts = fullCallouts;
              }
            }

            if (clip) {
              const projected = projectedEncodedDimensions(
                clip.width,
                clip.height,
                budget.maxWidth,
              );
              if (
                !canLayoutCalloutsForDimensions(step, {
                  id: recipe.id,
                  route: recipe.route,
                  locale,
                  role: recipe.role,
                  width: projected.width,
                  height: projected.height,
                  clip,
                  callouts: measuredCallouts,
                })
              ) {
                clip = undefined;
                measuredCallouts = await measureFrameCallouts(
                  page,
                  recipe,
                  step.title,
                  {
                    x: 0,
                    y: 0,
                    width: viewport.width,
                    height: viewport.height,
                  },
                );
              }
            }

            let encoded = await captureAndEncode(clip);
            if (
              clip &&
              !canLayoutCalloutsForDimensions(step, {
                id: recipe.id,
                route: recipe.route,
                locale,
                role: recipe.role,
                width: encoded.encodedWidth,
                height: encoded.encodedHeight,
                clip,
                callouts: measuredCallouts,
              })
            ) {
              clip = undefined;
              measuredCallouts = await measureFrameCallouts(
                page,
                recipe,
                step.title,
                {
                  x: 0,
                  y: 0,
                  width: viewport.width,
                  height: viewport.height,
                },
              );
              encoded = await captureAndEncode(undefined);
            }

            if (expectedCount > 0 && matchedConfigured(measuredCallouts) < expectedCount) {
              const matched = matchedConfigured(measuredCallouts);
              const missingDetails: string[] = [];
              for (const spec of recipe.callouts ?? []) {
                const found = measuredCallouts.some(
                  (c) => c.label.en === spec.label.en && c.label.zh === spec.label.zh,
                );
                if (!found) {
                  const box = await page
                    .locator(spec.selector)
                    .first()
                    .boundingBox({ timeout: 200 })
                    .catch(() => null);
                  missingDetails.push(
                    `[${spec.selector} -> ${box ? `${Math.round(box.x)},${Math.round(box.y)} ${Math.round(box.width)}x${Math.round(box.height)}` : "null"}]`,
                  );
                }
              }
              const msg = `${recipe.id} (${locale}, ${recipe.route}): matched ${matched}/${expectedCount} clip=${clip ? `${clip.x},${clip.y} ${clip.width}x${clip.height}` : "full"} missing=${missingDetails.join(" ")}`;
              missedCallouts.push(msg);
              console.warn(`MISS_CALLOUT ${msg}`);
            }

            const { bytes, quality, encodedWidth, encodedHeight } = encoded;

            // Solve DOM-aware non-overlapping labelPosition & badgePosition in final encoded pixels.
            if (measuredCallouts.length > 0) {
              const finalFrame: BoundingBox = clip ?? {
                x: 0,
                y: 0,
                width: viewport.width,
                height: viewport.height,
              };
              const scaleX = encodedWidth / finalFrame.width;
              const scaleY = encodedHeight / finalFrame.height;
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
                  Math.min(
                    finalFrame.y + finalFrame.height,
                    obs.y + obs.height,
                  ) - finalFrame.y;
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
                callouts: measuredCallouts,
                locale,
                frameWidth: encodedWidth,
                frameHeight: encodedHeight,
                obstacles: frameObstacles,
                stickyHeaderHeightPx: stickyInFramePx,
              });

              const validatePlaced = (cand: PlacedCallout[]) =>
                canLayoutCalloutsForDimensions(step, {
                  id: recipe.id,
                  route: recipe.route,
                  locale,
                  role: recipe.role,
                  width: encodedWidth,
                  height: encodedHeight,
                  clip,
                  callouts: cand,
                });

              if (validatePlaced(solved)) {
                measuredCallouts = solved;
              } else {
                const labelsOnly = solved.map(({ badgePosition: _b, ...rest }) => rest);
                if (validatePlaced(labelsOnly)) {
                  measuredCallouts = labelsOnly;
                }
              }
            }
            if (clip) {
              const expectedDims = projectedEncodedDimensions(
                clip.width,
                clip.height,
                budget.maxWidth,
              );
              if (
                Math.abs(encodedWidth - expectedDims.width) > 2 ||
                Math.abs(encodedHeight - expectedDims.height) > 2
              ) {
                throw new Error(
                  `Crop/bitmap mismatch: clip ${clip.width}x${clip.height} -> encoded ${encodedWidth}x${encodedHeight}`,
                );
              }
            }

            const filename = `${recipe.id}.${locale}.jpg`;
            await fs.writeFile(path.join(imagesDir, filename), bytes);
            totalBytes += bytes.length;
            const capturedAt = new Date().toISOString();

            screenshots.push({
              id: recipe.id,
              file: filename,
              route: recipe.route,
              locale,
              capturedAt,
              viewport: {
                width: encodedWidth,
                height: encodedHeight,
              },
              browserViewport: viewport,
              captureMode: clip ? "cropped" : "viewport",
              ...(clip ? { crop: clip } : {}),
              role: recipe.role,
              sha256: createHash("sha256").update(bytes).digest("hex"),
              sourceRevision: revision,
              sourceLabel: `CI-baked production build (${revision.slice(0, 8)}, q=${quality})`,
              state: {
                en: step.title.en,
                zh: step.title.zh,
              },
              stepBinding: {
                guide: article.slug,
                step: recipe.stepIndex + 1,
                title: step.title,
                directionsSha256: directionsSha256(step.body),
              },
              callouts: measuredCallouts,
              review: {
                acceptedAt: capturedAt,
                method:
                  "Baked deterministically by Playwright Chromium against production next start + seeded demo DB",
              },
            });
          } catch (error) {
            let message =
              error instanceof Error ? error.message : String(error);
            for (const secret of [
              dynamicTokens.schoolReportToken,
              dynamicTokens.requestAppealToken,
            ]) {
              if (secret) {
                message = message
                  .replaceAll(secret, "[redacted-token]")
                  .replaceAll(encodeURIComponent(secret), "[redacted-token]");
              }
            }
            const detail = `${recipe.id} (${locale}, ${recipe.route}): ${message}`;
            failures.push(detail);
            console.warn(`Failed ${detail}`);
          }
        }
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }

  if (missedCallouts.length > 0) {
    console.warn(
      `\nCallout selector diagnostics (${missedCallouts.length} partial/missed):\n${missedCallouts.join("\n")}`,
    );
    if (strictCallouts) {
      throw new Error(
        `Strict callouts check failed (${missedCallouts.length} frames had missing callouts)`,
      );
    }
  }

  if (screenshots.length === 0 || (failures.length > 0 && !allowPartial)) {
    throw new Error(
      `Help screenshot capture failed (${failures.length} failures, ${screenshots.length} captured):\n${failures.slice(0, 20).join("\n")}`,
    );
  }

  const manifest = {
    info: {
      sourceRevision: revision,
      releaseRef: `Baked automatically in GitHub Actions from production build ${revision.slice(0, 8)} using synthetic demo data.`,
      capturedAt: new Date().toISOString(),
      assetOrigin: "ci-baked" as const,
    },
    screenshots,
  };

  const manifestFile = writeManifest
    ? path.join(outDir, "captures.json")
    : path.join(outDir, "capture-manifest.json");
  await fs.writeFile(
    manifestFile,
    JSON.stringify(manifest, null, 2) + "\n",
    "utf8",
  );
  console.log(
    `Baked ${screenshots.length} screenshots (${(totalBytes / (1024 * 1024)).toFixed(2)} MB total, budget max ${Math.round(budget.maxFileBytes / 1000)} KB/image) -> ${manifestFile}`,
  );

  if (renderPdfs) {
    // Run PDF rendering in a fresh Node process so it loads the freshly written
    // `docs/guides/help/captures.json` rather than this process's cached static import.
    const tsxCli = require.resolve("tsx/cli");
    execFileSync(
      process.execPath,
      [
        tsxCli,
        "--conditions=react-server",
        path.resolve(import.meta.dirname, "render-help-pdfs.ts"),
        `--locales=${locales.join(",")}`,
        `--pdf-out=${pdfOutDir}`,
      ],
      { stdio: "inherit" },
    );
  }
}

if (process.argv[1]?.endsWith("capture-help-screenshots.ts")) {
  void run();
}
