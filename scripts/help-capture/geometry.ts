import type { helpArticles } from "../../src/lib/help/catalogue";
import { layoutHelpCallouts } from "../../src/lib/help/screenshot-annotations";
import type { HelpLocale } from "../../src/lib/help/types";
import type { PlacedCallout } from "../help-capture-layout";

export type BoundingBox = {
  x: number;
  y: number;
  width: number;
  height: number;
};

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
