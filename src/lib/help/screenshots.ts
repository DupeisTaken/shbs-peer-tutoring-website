import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { HelpCallout, HelpLocale, HelpStep, HelpText } from "./types";
import { validatePublishedCaptureRoute } from "./capture-route";

export type HelpScreenshot = {
  id: string;
  file: string;
  route: string;
  locale: HelpLocale;
  capturedAt: string;
  viewport: { width: number; height: number };
  /** Full-page frames extend past the viewport; cropped frames focus on a reviewed UI region. */
  captureMode?: "viewport" | "full-page" | "cropped";
  /** Actual CSS browser viewport, including any native scrollbar excluded by a provider's bitmap. */
  browserViewport?: { width: number; height: number };
  crop?: { x: number; y: number; width: number; height: number };
  original?: { sha256: string; width: number; height: number };
  caption?: HelpText;
  role: string;
  sha256: string;
  /** A mixed capture set retains each image's exact baseline and attestation. */
  sourceRevision?: string;
  sourceLabel?: string;
  state?: HelpText;
  stepBinding?: {
    guide: string;
    step: number;
    title: HelpText;
    directionsSha256: string;
  };
  /** Reviewed targets on the untouched full image; annotations are derived overlays. */
  callouts?: HelpCallout[];
};

export type HelpCaptureInfo = {
  sourceRevision: string;
  releaseRef: string;
  capturedAt: string;
  assetOrigin?: "ci-baked" | "committed";
};

type ValidatedHelpCaptures = {
  info: HelpCaptureInfo;
  screenshots: HelpScreenshot[];
};

type HelpCapturesGlobalState = typeof globalThis & {
  shbsValidatedHelpCaptures?: ValidatedHelpCaptures;
};

/** Validate at the shared read boundary so a mistyped caption cannot reach the
 * website or fail much later while exporting a different language edition. */
export function validateScreenshotState(capture: {
  id: string;
  locale: string;
  state?: unknown;
}) {
  if (capture.state === undefined) return; // Historical overview captions are optional.
  const state = capture.state;
  if (
    !state ||
    typeof state !== "object" ||
    !("en" in state) ||
    typeof state.en !== "string" ||
    !state.en.trim() ||
    !("zh" in state) ||
    typeof state.zh !== "string" ||
    !state.zh.trim()
  )
    throw new Error(
      `Screenshot state requires English and Chinese: ${capture.id}:${capture.locale}`,
    );
}

function resolveCapturesPath(): string {
  const cwdCandidate = path.join(
    process.cwd(),
    "docs/guides/help/captures.json",
  );
  if (existsSync(cwdCandidate)) return cwdCandidate;
  return path.resolve(
    import.meta.dirname,
    "../../../docs/guides/help/captures.json",
  );
}

/**
 * Load and validate `docs/guides/help/captures.json` synchronously once per Node process
 * into a `globalThis`-shared cache instead of bundling a static JSON import into every
 * compiled server chunk. Authoring flags must never bypass URL privacy validation.
 */
function loadValidatedHelpCaptures(): ValidatedHelpCaptures {
  const g = globalThis as HelpCapturesGlobalState;
  if (g.shbsValidatedHelpCaptures) return g.shbsValidatedHelpCaptures;

  const raw = readFileSync(resolveCapturesPath(), "utf8");
  const parsed = JSON.parse(raw) as {
    info: HelpCaptureInfo;
    screenshots: HelpScreenshot[];
  };
  const screenshots = parsed.screenshots.map((capture) => {
    validatePublishedCaptureRoute(capture.route);
    validateScreenshotState(capture);
    return capture;
  });
  const validated: ValidatedHelpCaptures = {
    info: parsed.info,
    screenshots,
  };
  g.shbsValidatedHelpCaptures = validated;
  return validated;
}

const validatedCaptures = loadValidatedHelpCaptures();

export const helpCaptureInfo: HelpCaptureInfo = validatedCaptures.info;

// Validate before any caller serializes the complete metadata array (including
// offline training reports). Authoring flags must never bypass URL privacy.
export const helpScreenshots: HelpScreenshot[] = validatedCaptures.screenshots;

export function getHelpScreenshot(id: string, locale = "en") {
  return (
    helpScreenshots.find((item) => item.id === id && item.locale === locale) ??
    helpScreenshots.find((item) => item.id === id && item.locale === "en")
  );
}

export function getStepCallouts(step: HelpStep, screenshot: HelpScreenshot) {
  return step.callouts ?? screenshot.callouts ?? [];
}

export function getStepCaptureViews(step: HelpStep) {
  return [step.screenshot, ...(step.supplementaryScreenshots ?? [])].flatMap(
    (id, index) => (id ? [{ id, view: index + 1 }] : []),
  );
}

/** A primary-frame override must never move a supplemental frame's targets. */
export function stepForCaptureView(step: HelpStep, view: number): HelpStep {
  return view === 1 ? step : { ...step, callouts: undefined };
}

export function getLocalizedReleaseRef(locale: HelpLocale = "en") {
  if (locale === "zh") {
    if (
      helpCaptureInfo.assetOrigin === "ci-baked" &&
      helpScreenshots.length === 0
    ) {
      return `截图由 GitHub Actions 在生产构建和合成演示数据上自动生成并打包（基线 ${helpCaptureInfo.sourceRevision.slice(0, 8)}）。`;
    }
    return `最新截图基于基线 ${helpCaptureInfo.sourceRevision.slice(0, 8)}（${helpCaptureInfo.capturedAt.slice(0, 10)}）与合成演示数据自动生成。`;
  }
  return helpCaptureInfo.releaseRef;
}

export function getScreenshotSource(
  screenshot: HelpScreenshot,
  locale: HelpLocale = "en",
) {
  const revision = screenshot.sourceRevision ?? helpCaptureInfo.sourceRevision;
  if (locale === "zh") {
    const rawLabel = screenshot.sourceLabel ?? helpCaptureInfo.releaseRef;
    const isProductionBuild =
      /\bproduction\b|\bci-baked\b/i.test(rawLabel) ||
      (!screenshot.sourceLabel && helpCaptureInfo.assetOrigin === "ci-baked");
    return {
      revision,
      label: isProductionBuild
        ? `基于生产构建 ${revision.slice(0, 8)} 的合成演示截图`
        : `基于开发版本 ${revision.slice(0, 8)} 的合成演示截图`,
    };
  }
  return {
    revision,
    label: screenshot.sourceLabel ?? helpCaptureInfo.releaseRef,
  };
}
