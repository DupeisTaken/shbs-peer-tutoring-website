import type { HelpBounds } from "./types";

export type Rect = HelpBounds;

export const characterWidth = (character: string, size: number) =>
  size *
  (character.codePointAt(0)! > 0x24f
    ? 1
    : /[MWmw@]/.test(character)
      ? 1
      : 0.65);

export function wrapLabel(
  value: string,
  maximumWidth: number,
  fontSize: number,
) {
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
      0,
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
    lines,
    labelWidth,
    labelHeight,
  };
}

export function overlapArea(a: Rect, b: Rect, pad = 0): number {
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

export function containsTarget(region: Rect, target: Rect) {
  return (
    region.x <= target.x + 1e-6 &&
    region.y <= target.y + 1e-6 &&
    region.x + region.width >= target.x + target.width - 1e-6 &&
    region.y + region.height >= target.y + target.height - 1e-6 &&
    region.width * region.height > target.width * target.height + 1e-6
  );
}

export function distanceToRect(
  point: { x: number; y: number },
  rect: Rect,
): number {
  return Math.hypot(
    Math.max(rect.x - point.x, 0, point.x - rect.x - rect.width),
    Math.max(rect.y - point.y, 0, point.y - rect.y - rect.height),
  );
}

export function segmentCrossesRect(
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
