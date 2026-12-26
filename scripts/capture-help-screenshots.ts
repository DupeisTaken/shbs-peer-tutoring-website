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
import { directionsSha256 } from "./help-capture-validation";
import type { HelpCaptureDynamicTokens } from "./help-capture-fixtures";
import {
  DEMO_ACCOUNTS,
  STEP_CAPTURE_OVERRIDES,
  accountForAudience,
  type CaptureCalloutSpec,
  type DemoAccountKey,
  type PreCaptureStep,
} from "./help-capture-recipes";
import {
  boxIntersectsFrame,
  boxVisibleFraction,
  canLayoutCalloutsForDimensions,
  computeViewportClip,
  normalizeCalloutBounds,
  projectedEncodedDimensions,
  type BoundingBox,
} from "./help-capture/geometry";
import {
  ensureProfileComplete,
  installLoopbackTrpcOriginRoute,
  loadPlaywright,
  measureFrameCallouts,
  resolveFocusedClip,
  resolveLoopbackTrpcOriginOverride,
  runPreCaptureSteps,
  signIn,
  solveFrameCalloutPlacements,
} from "./help-capture/browser";

export {
  DEMO_ACCOUNTS,
  accountForAudience,
  boxIntersectsFrame,
  boxVisibleFraction,
  canLayoutCalloutsForDimensions,
  computeViewportClip,
  ensureProfileComplete,
  installLoopbackTrpcOriginRoute,
  measureFrameCallouts,
  normalizeCalloutBounds,
  projectedEncodedDimensions,
  resolveLoopbackTrpcOriginOverride,
  type BoundingBox,
  type DemoAccountKey,
};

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
        accountKey === "guest" ? "PUBLIC" : DEMO_ACCOUNTS[accountKey].role;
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
        readySelector: stepOverride?.readySelector ?? anchorSelector ?? "main",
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

function currentRevision() {
  try {
    return execSync("git rev-parse HEAD", { encoding: "utf8" }).trim();
  } catch {
    return "0".repeat(40);
  }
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
  const playwright = await loadPlaywright();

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

            let clip: BoundingBox | undefined =
              cropMode === "focused"
                ? await resolveFocusedClip(page, {
                    cropSelector: recipe.cropSelector,
                    callouts: recipe.callouts,
                    viewport,
                    cropPaddingPx: budget.cropPaddingPx,
                  })
                : undefined;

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
            const matchedConfigured = (list: typeof measuredCallouts): number =>
              list.filter((c) =>
                (recipe.callouts ?? []).some(
                  (spec) =>
                    spec.label.en === c.label.en &&
                    spec.label.zh === c.label.zh,
                ),
              ).length;

            if (
              clip &&
              expectedCount > 0 &&
              matchedConfigured(measuredCallouts) === 0
            ) {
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

            if (
              expectedCount > 0 &&
              matchedConfigured(measuredCallouts) < expectedCount
            ) {
              const matched = matchedConfigured(measuredCallouts);
              const missingDetails: string[] = [];
              for (const spec of recipe.callouts ?? []) {
                const found = measuredCallouts.some(
                  (c) =>
                    c.label.en === spec.label.en &&
                    c.label.zh === spec.label.zh,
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
            measuredCallouts = await solveFrameCalloutPlacements(page, step, {
              id: recipe.id,
              route: recipe.route,
              locale,
              role: recipe.role,
              viewport,
              clip,
              encodedWidth,
              encodedHeight,
              callouts: measuredCallouts,
            });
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
