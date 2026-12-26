import type { HelpScreenshot } from "./screenshots";
import { getStepCallouts } from "./screenshots";
import { getDisplayCallouts } from "./screenshot-copy";
import type { HelpBounds, HelpCallout, HelpLocale, HelpStep } from "./types";
import {
  containsTarget,
  distanceToRect,
  measurePillMetrics,
  overlapArea,
  segmentCrossesRect,
} from "./annotation-geometry";

export const annotationColors = {
  ink: "#0f172a",
  accent: "#4f46e5",
  outline: "#4f46e5",
  tint: "rgba(79, 70, 229, 0.07)",
  text: "#ffffff",
  backing: "#ffffff",
  frame: "#cbd5e1",
} as const;

export type AnnotationLayout = {
  number: number;
  text: string;
  lines: string[];
  target: HelpBounds;
  label: HelpBounds;
  /** Narrow source frames keep controls visible; their full labels stay in the legend. */
  showLabel: boolean;
  fontSize: number;
  lineHeight: number;
  padding: number;
  badgeSize: number;
  targetBadge: { x: number; y: number; radius: number };
  leader?: { from: { x: number; y: number }; to: { x: number; y: number } };
};

function validBounds(bounds: HelpBounds) {
  return (
    [bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite) &&
    bounds.x >= 0 &&
    bounds.y >= 0 &&
    bounds.width > 0 &&
    bounds.height > 0 &&
    bounds.x + bounds.width <= 1.000001 &&
    bounds.y + bounds.height <= 1.000001
  );
}

export function validateHelpCallouts(callouts: HelpCallout[]) {
  if (callouts.length > 12)
    throw new Error("A screenshot supports at most twelve reviewed callouts");
  for (const callout of callouts) {
    if (
      !validBounds(callout.bounds) ||
      Object.values(callout.boundsByLocale ?? {}).some(
        (bounds) => !bounds || !validBounds(bounds),
      )
    )
      throw new Error("Screenshot callout bounds must fit the full image");
    if (
      !["en", "zh"].every((locale) =>
        callout.label[locale as HelpLocale]?.trim(),
      )
    )
      throw new Error("Screenshot callouts require English and Chinese labels");
    if (
      callout.labelPosition &&
      (![callout.labelPosition.x, callout.labelPosition.y].every(
        Number.isFinite,
      ) ||
        callout.labelPosition.x < 0 ||
        callout.labelPosition.y < 0 ||
        callout.labelPosition.x > 1 ||
        callout.labelPosition.y > 1)
    )
      throw new Error("Screenshot label positions must fit the full image");
    if (
      callout.badgePosition !== undefined &&
      (!callout.badgePosition ||
        ![callout.badgePosition.x, callout.badgePosition.y].every(
          Number.isFinite,
        ) ||
        callout.badgePosition.x < 0 ||
        callout.badgePosition.y < 0 ||
        callout.badgePosition.x > 1 ||
        callout.badgePosition.y > 1)
    )
      throw new Error("Screenshot badge positions must fit the full image");
  }
}

type Badge = AnnotationLayout["targetBadge"];
const badgeClearance = 2;

/** A broad highlighted section must not disqualify every badge for a control
 * inside it. Sibling controls remain obstacles, including later callouts. */
function controlObstacles(target: HelpBounds, targets: HelpBounds[]) {
  return targets.filter((other) => !containsTarget(other, target));
}

function safeBadge(
  badge: Badge,
  target: HelpBounds,
  obstacles: HelpBounds[],
  occupied: Badge[],
  width: number,
  height: number,
) {
  return (
    badge.x - badge.radius >= badgeClearance &&
    badge.y - badge.radius >= badgeClearance &&
    badge.x + badge.radius <= width - badgeClearance &&
    badge.y + badge.radius <= height - badgeClearance &&
    distanceToRect(badge, target) <= badge.radius * 3 + 8 + 1e-6 &&
    obstacles.every(
      (other) =>
        distanceToRect(badge, other) >= badge.radius + badgeClearance - 1e-6,
    ) &&
    occupied.every(
      (other) =>
        Math.hypot(badge.x - other.x, badge.y - other.y) >=
        badge.radius + other.radius + badgeClearance - 1e-6,
    )
  );
}

function automaticBadge(
  target: HelpBounds,
  label: HelpBounds,
  radius: number,
  showLabel: boolean,
  obstacles: HelpBounds[],
  occupied: Badge[],
  width: number,
  height: number,
) {
  const clampX = (value: number) =>
    Math.max(
      radius + badgeClearance,
      Math.min(value, width - radius - badgeClearance),
    );
  const clampY = (value: number) =>
    Math.max(
      radius + badgeClearance,
      Math.min(value, height - radius - badgeClearance),
    );
  const preferRight = showLabel
    ? label.x + label.width / 2 >= target.x + target.width / 2
    : width - target.x - target.width > target.x;
  const preferBottom = showLabel
    ? label.y + label.height / 2 >= target.y + target.height / 2
    : height - target.y - target.height > target.y;
  const candidates: Badge[] = [];
  // Try the familiar side placement first, then vertical and corner positions.
  // Further rings stay near the same target and resolve tightly packed controls
  // without silently covering a neighbor or stealing a reviewed badge position.
  for (const gap of [6, radius + 8, radius * 2 + 8]) {
    const left = target.x - radius - gap,
      right = target.x + target.width + radius + gap;
    const top = target.y - radius - gap,
      bottom = target.y + target.height + radius + gap;
    for (const x of preferRight ? [right, left] : [left, right])
      candidates.push({ x, y: clampY(target.y + target.height / 2), radius });
    for (const y of preferBottom ? [bottom, top] : [top, bottom]) {
      for (const x of [
        target.x + target.width / 2,
        ...(preferRight
          ? [target.x + target.width - radius, target.x + radius]
          : [target.x + radius, target.x + target.width - radius]),
        ...(preferRight ? [right, left] : [left, right]),
      ])
        candidates.push({ x: clampX(x), y, radius });
    }
  }
  // The target number must remain separate from the pill's own number/text.
  const badgeObstacles = showLabel ? [...obstacles, label] : obstacles;
  const result = candidates.find((badge) =>
    safeBadge(badge, target, badgeObstacles, occupied, width, height),
  );
  if (!result)
    throw new Error(
      "Screenshot badge has no safe space near its target; review the targets or use a clearer frame",
    );
  return result;
}

/** One pixel layout drives HTML/SVG, PDF vectors and derived PNGs. Only the
 * reviewed target comes from data; fitting a label never invents a UI location. */
export function layoutHelpCallouts(
  step: HelpStep,
  screenshot: HelpScreenshot,
  locale: HelpLocale,
  inlineLabels = true,
): AnnotationLayout[] {
  const reviewedCallouts = getStepCallouts(step, screenshot);
  validateHelpCallouts(reviewedCallouts);
  if (
    reviewedCallouts.length &&
    screenshot.crop &&
    screenshot.captureMode !== "cropped"
  )
    throw new Error(
      "Screenshot callouts require the full viewport rather than a presentation crop",
    );
  const { width, height } = screenshot.viewport;
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  )
    throw new Error("Screenshot dimensions are required for annotations");
  const fontSize = Math.max(16, Math.min(26, width / 60));
  const padding = fontSize * 0.45;
  const badgeSize = fontSize * 1.35;
  const lineHeight = fontSize * 1.3;
  const margin = Math.min(8, width * 0.02, height * 0.02);
  const showLabel = inlineLabels && width >= 600;
  const callouts = getDisplayCallouts(step, screenshot, locale);
  const radius = badgeSize * 0.42;
  // Suppressed callouts still describe real controls to route drawn markers around.
  const targets = reviewedCallouts.map((callout) => {
    const bounds =
      callout.boundsByLocale?.[screenshot.locale] ?? callout.bounds;
    return {
      x: bounds.x * width,
      y: bounds.y * height,
      width: bounds.width * width,
      height: bounds.height * height,
    };
  });
  const reviewed = reviewedCallouts.map((callout) =>
    callout.badgePosition
      ? {
          x: callout.badgePosition.x * width,
          y: callout.badgePosition.y * height,
          radius,
        }
      : undefined,
  );
  const reviewedBadges = reviewed.filter(
    (badge): badge is Badge => badge !== undefined,
  );
  reviewed.forEach((badge, index) => {
    if (
      badge &&
      !safeBadge(
        badge,
        targets[index]!,
        controlObstacles(targets[index]!, targets),
        reviewedBadges.filter((other) => other !== badge),
        width,
        height,
      )
    )
      throw new Error(
        "Reviewed screenshot badge position must be near its target, clear of controls and inside the full image",
      );
  });
  const activeTargets = callouts.map((callout) =>
    reviewedCallouts.indexOf(callout),
  );
  const occupied = activeTargets.flatMap((index) => reviewed[index] ?? []);
  const placedLabels: HelpBounds[] = [];
  const rectsOverlap = (a: HelpBounds, b: HelpBounds, gap = 4) =>
    a.x < b.x + b.width + gap &&
    a.x + a.width + gap > b.x &&
    a.y < b.y + b.height + gap &&
    a.y + a.height + gap > b.y;
  return callouts.map((callout, marker) => {
    const index = activeTargets[marker]!;
    const target = targets[index]!;
    const text = callout.label[locale].trim();
    const { lines, labelWidth, labelHeight } = measurePillMetrics(
      text,
      width,
      height,
    );
    if (showLabel && labelHeight > height - margin * 2)
      throw new Error("Screenshot label is too long for the full image");
    const clampLabel = (lx: number, ly: number): HelpBounds => ({
      x: Math.max(margin, Math.min(lx, width - labelWidth - margin)),
      y: Math.max(margin, Math.min(ly, height - labelHeight - margin)),
      width: labelWidth,
      height: labelHeight,
    });
    const proposedX = callout.labelPosition
      ? callout.labelPosition.x * width
      : target.x;
    const above =
      callout.placement !== "below" && target.y >= labelHeight + margin * 2;
    const proposedY = callout.labelPosition
      ? callout.labelPosition.y * height
      : above
        ? target.y - labelHeight - margin
        : target.y + target.height + margin;
    let label = clampLabel(proposedX, proposedY);
    if (showLabel && !callout.labelPosition) {
      const labelObstacles = [
        ...placedLabels,
        ...targets.filter(
          (other) => other === target || !containsTarget(other, target),
        ),
      ];
      const collides = (cand: HelpBounds) =>
        labelObstacles.some((obs) => rectsOverlap(cand, obs, 4));
      if (collides(label)) {
        const rightAlignedX = target.x + target.width - labelWidth;
        const aboveY = target.y - labelHeight - margin;
        const belowY = target.y + target.height + margin;
        const rightSideX = target.x + target.width + margin + radius * 2 + 8;
        const leftSideX = target.x - labelWidth - margin - radius * 2 - 8;
        const midY = target.y + (target.height - labelHeight) / 2;
        const candidates: HelpBounds[] = [
          clampLabel(target.x, aboveY),
          clampLabel(target.x, belowY),
          clampLabel(rightAlignedX, aboveY),
          clampLabel(rightAlignedX, belowY),
          clampLabel(rightSideX, midY),
          clampLabel(leftSideX, midY),
          clampLabel(width - labelWidth - margin, aboveY),
          clampLabel(width - labelWidth - margin, belowY),
          clampLabel(width - labelWidth - margin, belowY + labelHeight + margin),
          clampLabel(margin, aboveY),
          clampLabel(margin, belowY),
          clampLabel(margin, belowY + labelHeight + margin),
          clampLabel(width - labelWidth - margin, margin),
          clampLabel(width - labelWidth - margin, height - labelHeight - margin),
          clampLabel(margin, height - labelHeight - margin),
        ];
        const clean = candidates.find((cand) => !collides(cand));
        if (clean) {
          label = clean;
        } else {
          // Minimize total overlap area across placed labels (heavy weight) and targets.
          let best = label;
          let bestScore = Number.POSITIVE_INFINITY;
          for (const cand of [label, ...candidates]) {
            const score =
              placedLabels.reduce((s, o) => s + overlapArea(cand, o) * 10, 0) +
              targets
                .filter(
                  (other) => other === target || !containsTarget(other, target),
                )
                .reduce((s, o) => s + overlapArea(cand, o), 0);
            if (score < bestScore) {
              bestScore = score;
              best = cand;
            }
          }
          label = best;
        }
      }
    }
    if (showLabel) placedLabels.push(label);
    if (
      showLabel &&
      reviewed[index] &&
      distanceToRect(reviewed[index], label) < radius + badgeClearance
    )
      throw new Error(
        "Reviewed screenshot badge position must stay clear of its annotation label",
      );
    const obstacles = controlObstacles(target, targets);
    const targetBadge =
      reviewed[index] ??
      automaticBadge(
        target,
        label,
        radius,
        showLabel,
        obstacles,
        occupied,
        width,
        height,
      );
    if (!reviewed[index]) occupied.push(targetBadge);
    const from = {
      x: Math.max(label.x, Math.min(targetBadge.x, label.x + label.width)),
      y: Math.max(label.y, Math.min(targetBadge.y, label.y + label.height)),
    };
    // Clip a connector against the control rectangle. At frame edges the only
    // available badge side may face away from the label; omit that connector rather
    // than draw across the real control's text. Matching numbers still identify it.
    const leader =
      showLabel &&
      Math.hypot(from.x - targetBadge.x, from.y - targetBadge.y) > radius + 4 &&
      !obstacles.some((other) =>
        segmentCrossesRect(from, targetBadge, {
          x: other.x - 3,
          y: other.y - 3,
          width: other.width + 6,
          height: other.height + 6,
        }),
      )
        ? { from, to: { x: targetBadge.x, y: targetBadge.y } }
        : undefined;
    return {
      number: marker + 1,
      text,
      lines,
      target,
      fontSize,
      lineHeight,
      padding,
      badgeSize,
      label,
      showLabel,
      targetBadge,
      leader,
    };
  });
}
