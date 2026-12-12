// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { THEMES, type Theme } from "~/lib/theme";

vi.mock("~/server/db", () => ({ db: {} }));
vi.mock("next-intl/server", () => ({
  getLocale: vi.fn(async () => "en"),
  getTranslations: vi.fn(async () => (k: string) => k),
}));

import { PreviewRibbon } from "./landing-view";

afterEach(cleanup);

const require = createRequire(import.meta.url);
const globalsCss = readFileSync(
  resolve(process.cwd(), "src/styles/globals.css"),
  "utf8",
);
const tailwindThemeCss = readFileSync(
  require.resolve("tailwindcss/theme.css"),
  "utf8",
);

function parseCustomProps(block: string): Map<string, string> {
  const vars = new Map<string, string>();
  for (const match of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    vars.set(match[1]!, match[2]!.trim());
  }
  return vars;
}

function themeVarsFor(theme: Theme): Map<string, string> {
  const re = new RegExp(`\\[data-theme="${theme}"\\]\\s*\\{([^}]*)\\}`, "m");
  const match = re.exec(globalsCss);
  if (!match) throw new Error(`Missing [data-theme="${theme}"] block`);
  return parseCustomProps(match[1]!);
}

const tailwindVars = parseCustomProps(tailwindThemeCss);

function resolveVar(name: string, scopes: Map<string, string>[]): string {
  let current = name;
  for (let depth = 0; depth < 12; depth++) {
    let raw: string | undefined;
    for (const scope of scopes) {
      if (scope.has(current)) {
        raw = scope.get(current);
        break;
      }
    }
    if (!raw) throw new Error(`Unresolved CSS var ${current}`);
    const ref = /^var\((--[a-z0-9-]+)\)$/i.exec(raw);
    if (!ref) return raw;
    current = ref[1]!;
  }
  throw new Error(`Circular CSS var ${name}`);
}

function oklchToLinearRgb(value: string): [number, number, number] {
  const match =
    /^oklch\(\s*([\d.]+)%?\s+([\d.]+)\s+([\d.]+)(?:deg)?\s*\)$/i.exec(
      value.trim(),
    );
  if (!match) throw new Error(`Unsupported oklch(): ${value}`);
  const L = value.includes("%")
    ? parseFloat(match[1]!) / 100
    : parseFloat(match[1]!);
  const C = parseFloat(match[2]!);
  const h = (parseFloat(match[3]!) * Math.PI) / 180;
  const a = C * Math.cos(h);
  const b = C * Math.sin(h);
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  const clamp = (x: number) => Math.min(1, Math.max(0, x));
  return [
    clamp(+4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    clamp(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    clamp(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(lum1: number, lum2: number): number {
  const lighter = Math.max(lum1, lum2);
  const darker = Math.min(lum1, lum2);
  return (lighter + 0.05) / (darker + 0.05);
}

describe("PreviewRibbon (#1056)", () => {
  it("uses var(--action-background) with solid white text and darkened title pill", () => {
    const { container } = render(
      <PreviewRibbon
        title="Preview"
        note="Unsaved landing page preview."
        back="Back to editor"
      />,
    );
    const root = container.firstElementChild!;
    expect(root.className).toContain("bg-[color:var(--action-background)]");
    expect(root.className).toContain("text-white");
    expect(root.className).not.toContain("bg-accent-600");

    const titlePill = screen.getByText("Preview");
    expect(titlePill.className).toContain("bg-black/20");
    expect(titlePill.className).not.toContain("bg-white/20");

    const noteEl = screen.getByText("Unsaved landing page preview.");
    expect(noteEl.className).not.toContain("text-white/90");
    expect(screen.getByRole("link", { name: "Back to editor" })).toBeTruthy();
  });

  it.each(THEMES)(
    "maintains >= 4.5:1 contrast for white text on --action-background and bg-black/20 pill in %s theme",
    (theme) => {
      const scopes = [themeVarsFor(theme), tailwindVars];
      const bgLinear = oklchToLinearRgb(
        resolveVar("--action-background", scopes),
      );
      const baseLum = relativeLuminance(bgLinear);
      expect(contrastRatio(1, baseLum)).toBeGreaterThanOrEqual(4.5);

      // Composite black at 20% alpha over --action-background in sRGB
      const toSrgb = (c: number) =>
        c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
      const toLinear = (c: number) =>
        c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
      const pillLinear = bgLinear.map((c) => toLinear(toSrgb(c) * 0.8)) as [
        number,
        number,
        number,
      ];
      const pillLum = relativeLuminance(pillLinear);
      expect(contrastRatio(1, pillLum)).toBeGreaterThanOrEqual(4.5);
    },
  );
});
