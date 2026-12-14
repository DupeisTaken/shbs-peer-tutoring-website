/**
 * DOM-aware crop boundary snapping and callout label/badge whitespace placement
 * for deterministic Help Center screenshot captures.
 *
 * All geometry functions here are pure and unit-testable; Playwright runs a
 * small DOM extractor to feed visible text/control rectangles into these helpers.
 */
import type { HelpBounds, HelpLocale, HelpPoint } from "../src/lib/help/types";

function rectVisibleFraction(box: Rect, frame: Rect): number {
  if (box.width <= 0 || box.height <= 0 || frame.width <= 0 || frame.height <= 0) {
    return 0;
  }
  const ox = Math.max(
    0,
    Math.min(box.x + box.width, frame.x + frame.width) - Math.max(box.x, frame.x),
  );
  const oy = Math.max(
    0,
    Math.min(box.y + box.height, frame.y + frame.height) - Math.max(box.y, frame.y),
  );
  return (ox * oy) / (box.width * box.height);
}

export type Rect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type DomObstacle = Rect & {
  kind: "text" | "control";
};

export type CalloutPlacementInput = {
  bounds: HelpBounds;
  label: { en: string; zh: string };
  placement?: "above" | "below";
};

export type PlacedCallout = CalloutPlacementInput & {
  labelPosition?: HelpPoint;
  badgePosition?: HelpPoint;
};

const characterWidth = (character: string, size: number) =>
  size *
  (character.codePointAt(0)! > 0x24f
    ? 1
    : /[MWmw@]/.test(character)
      ? 1
      : 0.65);

function wrapLabel(value: string, maximumWidth: number, fontSize: number) {
  const lines: string[] = [];
  let line = "";
  let width = 0;
  for (const token of value.trim().replace(/\s+/gu, " ").split(/(\s+)/u)) {
    const tokenWidth = [...token].reduce(
      (sum, character) => sum + characterWidth(character, fontSize),
      0,
    );
    if (
      line &&
      tokenWidth <= maximumWidth &&
      width + tokenWidth > maximumWidth
    ) {
      lines.push(line.trim());
      line = "";
      width = 0;
    }
    for (const character of token) {
      if (!line && character === " ") continue;
      const next = characterWidth(character, fontSize);
      if (line && width + next > maximumWidth) {
        lines.push(line.trim());
        line = "";
        width = 0;
      }
      line += character;
      width += next;
    }
  }
  if (line.trim()) lines.push(line.trim());
  return lines;
}

export function measurePillMetrics(
  text: string,
  frameWidth: number,
  frameHeight: number,
) {
  const fontSize = Math.max(16, Math.min(26, frameWidth / 60));
  const padding = fontSize * 0.45;
  const badgeSize = fontSize * 1.35;
  const lineHeight = fontSize * 1.3;
  const margin = Math.min(8, frameWidth * 0.02, frameHeight * 0.02);
  const radius = badgeSize * 0.42;
  const maxLabelWidth = Math.min(
    frameWidth - margin * 2,
    Math.max(200, frameWidth * 0.48),
  );
  const textWidth = Math.max(
    fontSize,
    maxLabelWidth - padding * 3 - badgeSize,
  );
  const lines = wrapLabel(text, textWidth, fontSize);
  const labelWidth = Math.min(
    maxLabelWidth,
    Math.max(
      ...lines.map((line) =>
        [...line].reduce(
          (sum, character) => sum + characterWidth(character, fontSize),
          0,
        ),
      ),
    ) +
      padding * 3 +
      badgeSize,
  );
  const labelHeight =
    Math.max(badgeSize, lineHeight * lines.length) + padding * 2;
  return {
    fontSize,
    padding,
    badgeSize,
    lineHeight,
    margin,
    radius,
    labelWidth,
    labelHeight,
  };
}

function overlapArea(a: Rect, b: Rect, pad = 0): number {
  const ox = Math.max(
    0,
    Math.min(a.x + a.width + pad, b.x + b.width) - Math.max(a.x - pad, b.x),
  );
  const oy = Math.max(
    0,
    Math.min(a.y + a.height + pad, b.y + b.height) - Math.max(a.y - pad, b.y),
  );
  return ox * oy;
}

function containsRect(outer: Rect, inner: Rect, tol = 2): boolean {
  return (
    outer.x <= inner.x + tol &&
    outer.y <= inner.y + tol &&
    outer.x + outer.width >= inner.x + inner.width - tol &&
    outer.y + outer.height >= inner.y + inner.height - tol
  );
}

function containsTarget(region: Rect, target: Rect) {
  return (
    region.x <= target.x + 1e-6 &&
    region.y <= target.y + 1e-6 &&
    region.x + region.width >= target.x + target.width - 1e-6 &&
    region.y + region.height >= target.y + target.height - 1e-6 &&
    region.width * region.height > target.width * target.height + 1e-6
  );
}

function distanceToRect(point: { x: number; y: number }, rect: Rect): number {
  return Math.hypot(
    Math.max(rect.x - point.x, 0, point.x - rect.x - rect.width),
    Math.max(rect.y - point.y, 0, point.y - rect.y - rect.height),
  );
}

function segmentCrossesRect(
  from: { x: number; y: number },
  to: { x: number; y: number },
  rect: Rect,
): boolean {
  let enter = 0;
  let leave = 1;
  for (const [origin, delta, minimum, maximum] of [
    [from.x, to.x - from.x, rect.x, rect.x + rect.width],
    [from.y, to.y - from.y, rect.y, rect.y + rect.height],
  ] as const) {
    if (Math.abs(delta) < 1e-9) {
      if (origin < minimum || origin > maximum) return false;
      continue;
    }
    const first = (minimum - origin) / delta;
    const last = (maximum - origin) / delta;
    enter = Math.max(enter, Math.min(first, last));
    leave = Math.min(leave, Math.max(first, last));
    if (enter > leave) return false;
  }
  return true;
}

/**
 * Snap a viewport-clamped crop rectangle so its top/bottom edges never slice
 * through a sticky navbar or horizontally bisect text lines/headings.
 */
export function snapClipToCleanBoundaries(
  clip: Rect,
  viewport: { width: number; height: number },
  stickyHeaderBottom: number,
  textRects: Rect[],
  protectedBoxes: Rect[],
): Rect {
  let top = clip.y;
  let bottom = clip.y + clip.height;
  const left = clip.x;
  const right = clip.x + clip.width;

  const protectedTop =
    protectedBoxes.length > 0
      ? Math.min(...protectedBoxes.map((b) => b.y))
      : top;
  const protectedBottom =
    protectedBoxes.length > 0
      ? Math.max(...protectedBoxes.map((b) => b.y + b.height))
      : bottom;

  // 1. Never bisect a sticky top header: either include it completely (top = 0)
  //    or start cleanly below it (top = stickyHeaderBottom + 6).
  if (stickyHeaderBottom > 12 && top > 0 && top < stickyHeaderBottom + 2) {
    if (protectedTop < stickyHeaderBottom + 10) {
      top = 0;
    } else {
      const belowHeader = Math.ceil(stickyHeaderBottom + 6);
      if (bottom - belowHeader >= 240 && belowHeader <= protectedTop - 6) {
        top = belowHeader;
      } else {
        top = 0;
      }
    }
  }

  const relevantTexts = textRects.filter(
    (r) =>
      r.width >= 8 &&
      r.height >= 8 &&
      r.height <= 90 &&
      r.x + r.width > left + 4 &&
      r.x < right - 4,
  );

  // 2. Avoid slicing text lines along the top edge (at most 2 passes).
  const minTop = top >= stickyHeaderBottom && stickyHeaderBottom > 12
    ? Math.ceil(stickyHeaderBottom + 4)
    : 0;
  for (let pass = 0; pass < 2; pass++) {
    const slicedTop = relevantTexts.filter(
      (r) => r.y < top + 2 && r.y + r.height > top + 2,
    );
    if (slicedTop.length === 0) break;
    const minTextY = Math.min(...slicedTop.map((r) => r.y));
    const maxTextBottom = Math.max(...slicedTop.map((r) => r.y + r.height));
    const expandUp = Math.floor(minTextY - 8);
    const trimDown = Math.ceil(maxTextBottom + 6);
    if (expandUp >= minTop && top - expandUp <= 44) {
      top = expandUp;
    } else if (
      trimDown <= protectedTop - 6 &&
      trimDown - top <= 32 &&
      bottom - trimDown >= 240
    ) {
      top = trimDown;
    } else {
      break;
    }
  }

  // 3. Avoid slicing text lines along the bottom edge (at most 2 passes).
  for (let pass = 0; pass < 2; pass++) {
    const slicedBottom = relevantTexts.filter(
      (r) => r.y < bottom - 2 && r.y + r.height > bottom - 2,
    );
    if (slicedBottom.length === 0) break;
    const minTextY = Math.min(...slicedBottom.map((r) => r.y));
    const maxTextBottom = Math.max(...slicedBottom.map((r) => r.y + r.height));
    const expandDown = Math.ceil(maxTextBottom + 10);
    const trimUp = Math.floor(minTextY - 6);
    if (expandDown <= viewport.height && expandDown - bottom <= 44) {
      bottom = expandDown;
    } else if (
      trimUp >= protectedBottom + 6 &&
      bottom - trimUp <= 32 &&
      trimUp - top >= 240
    ) {
      bottom = trimUp;
    } else {
      break;
    }
  }

  // Final clamp strictly inside viewport.
  top = Math.max(0, Math.min(viewport.height - 240, Math.floor(top)));
  bottom = Math.max(top + 240, Math.min(viewport.height, Math.ceil(bottom)));
  return {
    x: left,
    y: top,
    width: clip.width,
    height: bottom - top,
  };
}

/**
 * Given measured normalized callouts and real DOM obstacles in encoded-frame
 * pixel coordinates, compute optimal `labelPosition` and `badgePosition` for
 * every callout so pills and numbered badges stay clear of headings, labels,
 * helper text, and neighboring buttons.
 */
export function solveCalloutPlacements(params: {
  callouts: CalloutPlacementInput[];
  locale: HelpLocale;
  frameWidth: number;
  frameHeight: number;
  obstacles: DomObstacle[];
  stickyHeaderHeightPx?: number;
}): PlacedCallout[] {
  const { callouts, locale, frameWidth, frameHeight, obstacles } = params;
  const stickyH = params.stickyHeaderHeightPx ?? 0;

  // Narrow screenshots hide inline pills (`width < 600` in layoutHelpCallouts).
  const inlineLabels = frameWidth >= 600;
  const badgeClearance = 2.5; // Extra 0.5px safety margin over layoutHelpCallouts' 2px check.

  const targets: Rect[] = callouts.map((c) => ({
    x: c.bounds.x * frameWidth,
    y: c.bounds.y * frameHeight,
    width: c.bounds.width * frameWidth,
    height: c.bounds.height * frameHeight,
  }));

  const placedLabelRects: Rect[] = [];
  const placedBadges: Array<{ x: number; y: number; radius: number }> = [];
  const results: PlacedCallout[] = [];

  // Use the wider/taller pill envelope across EN+ZH so a badge chosen for this
  // capture never violates `distanceToTarget(badge, label) >= radius + 2` if
  // viewed under the alternate locale.
  const envelopeFor = (label: { en: string; zh: string }) => {
    const primary = measurePillMetrics(label[locale], frameWidth, frameHeight);
    const otherLocale: HelpLocale = locale === "en" ? "zh" : "en";
    const secondary = measurePillMetrics(
      label[otherLocale],
      frameWidth,
      frameHeight,
    );
    return {
      primary,
      envWidth: Math.max(primary.labelWidth, secondary.labelWidth),
      envHeight: Math.max(primary.labelHeight, secondary.labelHeight),
    };
  };

  for (let i = 0; i < callouts.length; i++) {
    const callout = callouts[i]!;
    const target = targets[i]!;
    const { primary, envWidth, envHeight } = envelopeFor(callout.label);
    const { margin, radius } = primary;
    const labelW = primary.labelWidth;
    const labelH = primary.labelHeight;

    const controlObs = targets.filter((other) => !containsTarget(other, target));
    const nonSelfDomObstacles = obstacles.filter(
      (obs) => !containsRect(target, obs, 3) && rectVisibleFraction(obs, target) < 0.65,
    );

    let chosenLabelRect: Rect | undefined;
    let chosenLabelEnvRect: Rect | undefined;
    let chosenLabelPosition: HelpPoint | undefined;

    if (inlineLabels && envHeight <= frameHeight - margin * 2) {
      const clampX = (x: number) =>
        Math.max(margin, Math.min(x, frameWidth - envWidth - margin));
      const clampY = (y: number) =>
        Math.max(margin, Math.min(y, frameHeight - envHeight - margin));

      const rawCandidates: Array<{ x: number; y: number }> = [];
      const addCand = (x: number, y: number) => {
        rawCandidates.push({ x: clampX(x), y: clampY(y) });
      };

      const badgeGap = radius * 2 + 12;
      const rightX = target.x + target.width + badgeGap;
      const leftX = target.x - envWidth - badgeGap;
      const aboveY = target.y - envHeight - margin - 4;
      const belowY = target.y + target.height + margin + 4;
      const midY = target.y + (target.height - envHeight) / 2;
      const rightAlignedX = target.x + target.width - envWidth;
      const centerX = target.x + (target.width - envWidth) / 2;

      // 1. Direct neighbors around the target (right, left, above, below).
      for (const dx of [0, 18, 44, 84, 140]) {
        addCand(rightX + dx, midY);
        addCand(rightX + dx, target.y);
        addCand(rightX + dx, target.y + target.height - envHeight);
        addCand(leftX - dx, midY);
        addCand(leftX - dx, target.y);
        addCand(leftX - dx, target.y + target.height - envHeight);
      }

      for (const dy of [0, 14, 30, 52]) {
        // Above & below at key horizontal anchors.
        for (const cx of [
          rightAlignedX,
          target.x,
          centerX,
          target.x + target.width + 12,
          target.x - envWidth - 12,
          frameWidth - envWidth - margin,
          margin,
        ]) {
          addCand(cx, aboveY - dy);
          addCand(cx, belowY + dy);
        }
      }

      // 2. Outer left & right margins and horizontal whitespace scan near target Y.
      const xSteps = 9;
      for (let sx = 0; sx <= xSteps; sx++) {
        const gx =
          margin + ((frameWidth - envWidth - margin * 2) * sx) / xSteps;
        addCand(gx, aboveY);
        addCand(gx, belowY);
        addCand(gx, midY);
        addCand(gx, target.y - envHeight - 24);
        addCand(gx, target.y + target.height + 24);
      }
      for (const dy of [-120, -80, -40, 0, 40, 80, 120]) {
        addCand(margin, midY + dy);
        addCand(frameWidth - envWidth - margin, midY + dy);
      }

      // Deduplicate on a 4px grid.
      const seen = new Set<string>();
      const candidates: Rect[] = [];
      for (const c of rawCandidates) {
        const key = `${Math.round(c.x / 4)},${Math.round(c.y / 4)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        candidates.push({ x: c.x, y: c.y, width: labelW, height: labelH });
      }

      const targetCenter = {
        x: target.x + target.width / 2,
        y: target.y + target.height / 2,
      };

      let bestCand = candidates[0]!;
      let bestScore = Number.POSITIVE_INFINITY;

      for (const cand of candidates) {
        const envRect: Rect = {
          x: cand.x,
          y: cand.y,
          width: envWidth,
          height: envHeight,
        };
        const domTextOverlap = obstacles.reduce(
          (sum, obs) =>
            sum +
            overlapArea(envRect, obs, 3) * (obs.kind === "text" ? 1.4 : 1.0),
          0,
        );
        const tgtOverlap = targets.reduce(
          (sum, other) =>
            other === target || !containsTarget(other, target)
              ? sum + overlapArea(envRect, other, 6)
              : sum,
          0,
        );
        const lblOverlap = placedLabelRects.reduce(
          (sum, prev) => sum + overlapArea(envRect, prev, 8),
          0,
        );
        const badgeOverlap = placedBadges.reduce((sum, b) => {
          const bRect: Rect = {
            x: b.x - b.radius - 4,
            y: b.y - b.radius - 4,
            width: (b.radius + 4) * 2,
            height: (b.radius + 4) * 2,
          };
          return sum + overlapArea(envRect, bRect, 2);
        }, 0);

        const candCenter = {
          x: cand.x + cand.width / 2,
          y: cand.y + cand.height / 2,
        };
        const distToTarget = distanceToRect(candCenter, target);
        const longDistPenalty =
          distToTarget > 220 ? (distToTarget - 220) * 6 : 0;
        const veryLongPenalty =
          distToTarget > 380 ? (distToTarget - 380) * 25 : 0;

        // Avoid sitting inside the sticky navbar unless the target itself is inside it.
        const stickyPenalty =
          stickyH > 12 && target.y >= stickyH && cand.y < stickyH + 2
            ? (stickyH + 2 - cand.y) * 180
            : 0;

        // Slight bias for placement right next to target (horizontal or clean vertical).
        const axisPenalty =
          Math.abs(candCenter.x - targetCenter.x) > 120 &&
          Math.abs(candCenter.y - targetCenter.y) > 90
            ? 80
            : 0;

        const score =
          lblOverlap * 2000 +
          tgtOverlap * 1200 +
          badgeOverlap * 1500 +
          (domTextOverlap > 0 ? 2500 + domTextOverlap * 150 : 0) +
          stickyPenalty +
          distToTarget * 0.65 +
          longDistPenalty +
          veryLongPenalty +
          axisPenalty;

        if (score < bestScore) {
          bestScore = score;
          bestCand = cand;
        }
      }

      chosenLabelRect = bestCand;
      chosenLabelEnvRect = {
        x: bestCand.x,
        y: bestCand.y,
        width: envWidth,
        height: envHeight,
      };
      chosenLabelPosition = {
        x: Number((bestCand.x / frameWidth).toFixed(5)),
        y: Number((bestCand.y / frameHeight).toFixed(5)),
      };
      placedLabelRects.push(chosenLabelEnvRect);
    }

    // Step B: Pick a safe badge position that stays clear of neighboring DOM text/buttons
    // and ALL placed callout pills (not only this callout's own pill).
    const badgeObstacles = [...controlObs, ...placedLabelRects];

    const isSafeBadge = (b: { x: number; y: number; radius: number }) =>
      b.x - b.radius >= badgeClearance &&
      b.y - b.radius >= badgeClearance &&
      b.x + b.radius <= frameWidth - badgeClearance &&
      b.y + b.radius <= frameHeight - badgeClearance &&
      distanceToRect(b, target) <= b.radius * 3 + 7.5 &&
      badgeObstacles.every(
        (other) => distanceToRect(b, other) >= b.radius + badgeClearance,
      ) &&
      placedBadges.every(
        (other) =>
          Math.hypot(b.x - other.x, b.y - other.y) >=
          b.radius + other.radius + badgeClearance,
      );

    const clampBX = (v: number) =>
      Math.max(
        radius + badgeClearance,
        Math.min(v, frameWidth - radius - badgeClearance),
      );
    const clampBY = (v: number) =>
      Math.max(
        radius + badgeClearance,
        Math.min(v, frameHeight - radius - badgeClearance),
      );

    const badgeCandidates: Array<{ x: number; y: number; radius: number }> = [];
    for (const gap of [6, 11, radius + 8]) {
      const left = target.x - radius - gap;
      const right = target.x + target.width + radius + gap;
      const top = target.y - radius - gap;
      const bottom = target.y + target.height + radius + gap;
      const midY = clampBY(target.y + target.height / 2);
      const midX = clampBX(target.x + target.width / 2);
      const nearLeftX = clampBX(target.x + radius);
      const nearRightX = clampBX(target.x + target.width - radius);
      const nearTopY = clampBY(target.y + radius);
      const nearBottomY = clampBY(target.y + target.height - radius);

      for (const pt of [
        { x: left, y: midY },
        { x: right, y: midY },
        { x: left, y: nearTopY },
        { x: right, y: nearTopY },
        { x: left, y: nearBottomY },
        { x: right, y: nearBottomY },
        { x: midX, y: top },
        { x: midX, y: bottom },
        { x: nearLeftX, y: top },
        { x: nearRightX, y: top },
        { x: nearLeftX, y: bottom },
        { x: nearRightX, y: bottom },
        { x: clampBX(left), y: top },
        { x: clampBX(right), y: top },
        { x: clampBX(left), y: bottom },
        { x: clampBX(right), y: bottom },
      ]) {
        const cand = { x: pt.x, y: pt.y, radius };
        if (isSafeBadge(cand)) badgeCandidates.push(cand);
      }
    }

    let chosenBadge: { x: number; y: number; radius: number } | undefined;
    if (badgeCandidates.length > 0) {
      let bestBadge = badgeCandidates[0]!;
      let bestBadgeScore = Number.POSITIVE_INFINITY;
      for (const b of badgeCandidates) {
        const bRect: Rect = {
          x: b.x - b.radius,
          y: b.y - b.radius,
          width: b.radius * 2,
          height: b.radius * 2,
        };
        const domOverlap = nonSelfDomObstacles.reduce(
          (sum, obs) =>
            sum +
            overlapArea(bRect, obs, 2) * (obs.kind === "text" ? 1.5 : 1.0),
          0,
        );
        const distToTarget = distanceToRect(b, target);
        let leaderPenalty = 0;
        if (chosenLabelRect) {
          const from = {
            x: Math.max(
              chosenLabelRect.x,
              Math.min(b.x, chosenLabelRect.x + chosenLabelRect.width),
            ),
            y: Math.max(
              chosenLabelRect.y,
              Math.min(b.y, chosenLabelRect.y + chosenLabelRect.height),
            ),
          };
          const leaderDist = Math.hypot(from.x - b.x, from.y - b.y);
          const crosses = segmentCrossesRect(from, b, {
            x: target.x + 2,
            y: target.y + 2,
            width: Math.max(1, target.width - 4),
            height: Math.max(1, target.height - 4),
          });
          const leaderDomCrossings = nonSelfDomObstacles.reduce(
            (count, obs) =>
              count + (segmentCrossesRect(from, b, obs) ? 1 : 0),
            0,
          );
          leaderPenalty =
            leaderDist * 0.25 +
            (crosses ? 500 : 0) +
            leaderDomCrossings * 35;
        }
        const score = domOverlap * 240 + distToTarget * 2.5 + leaderPenalty;
        if (score < bestBadgeScore) {
          bestBadgeScore = score;
          bestBadge = b;
        }
      }
      chosenBadge = bestBadge;
      placedBadges.push(bestBadge);
    }

    results.push({
      ...callout,
      ...(chosenLabelPosition ? { labelPosition: chosenLabelPosition } : {}),
      ...(chosenBadge
        ? {
            badgePosition: {
              x: Number((chosenBadge.x / frameWidth).toFixed(5)),
              y: Number((chosenBadge.y / frameHeight).toFixed(5)),
            },
          }
        : {}),
    });
  }

  return results;
}
