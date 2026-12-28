import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import {
  parse,
  type AnyNode,
  type Declaration,
  type Document,
  type Rule,
} from "postcss";
import { getCachedTailwindCompiler } from "~/test/tailwind-compiler";
import { describe, expect, it } from "vitest";
import { THEMES, type Theme } from "~/lib/theme";

const require = createRequire(import.meta.url);

const globalsCss = readFileSync(
  path.join(process.cwd(), "src/styles/globals.css"),
  "utf8",
);
const tailwindThemeCss = readFileSync(
  path.join(process.cwd(), "node_modules/tailwindcss/theme.css"),
  "utf8",
);

const SHADES = [
  "50",
  "100",
  "200",
  "300",
  "400",
  "500",
  "600",
  "700",
  "800",
  "900",
  "950",
] as const;

function parseCssVars(block: string): Map<string, string> {
  const vars = new Map<string, string>();
  for (const match of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    vars.set(match[1]!, match[2]!.trim());
  }
  return vars;
}

function extractBlock(css: string, headerPattern: RegExp): string {
  const match = headerPattern.exec(css);
  if (!match) {
    throw new Error(`Missing CSS block matching ${headerPattern}`);
  }
  let depth = 0;
  let start = -1;
  for (let i = match.index + match[0].length - 1; i < css.length; i++) {
    const ch = css[i];
    if (ch === "{") {
      if (depth === 0) start = i + 1;
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0 && start !== -1) {
        return css.slice(start, i);
      }
    }
  }
  throw new Error(`Unclosed CSS block matching ${headerPattern}`);
}

function oklchToRelativeLuminance(value: string): number {
  const match = /^oklch\(\s*([\d.]+)%\s+([\d.]+)\s+([\d.]+)\s*\)$/.exec(
    value.trim(),
  );
  if (!match) {
    throw new Error(`Unsupported color format: ${value}`);
  }
  const L = Number(match[1]) / 100;
  const C = Number(match[2]);
  const H = (Number(match[3]) * Math.PI) / 180;
  const a = C * Math.cos(H);
  const b = C * Math.sin(H);

  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;

  const l = l_ ** 3;
  const m = m_ ** 3;
  const s = s_ ** 3;

  const r = Math.min(
    1,
    Math.max(0, 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
  );
  const g = Math.min(
    1,
    Math.max(0, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
  );
  const bLin = Math.min(
    1,
    Math.max(0, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  );

  return 0.2126 * r + 0.7152 * g + 0.0722 * bLin;
}

function hexToRelativeLuminance(value: string): number {
  const match = /^#([0-9a-f]{6})$/i.exec(value.trim());
  if (!match) {
    throw new Error(`Unsupported hex color format: ${value}`);
  }
  const hex = match[1]!;
  const channel = (offset: number) => {
    const srgb = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4);
}

function colorToRelativeLuminance(value: string): number {
  return value.trim().startsWith("#")
    ? hexToRelativeLuminance(value)
    : oklchToRelativeLuminance(value);
}

function contrastRatio(lum1: number, lum2: number): number {
  const lighter = Math.max(lum1, lum2);
  const darker = Math.min(lum1, lum2);
  return (lighter + 0.05) / (darker + 0.05);
}

function resolveVar(
  name: string,
  scopes: readonly Map<string, string>[],
  seen = new Set<string>(),
): string {
  if (seen.has(name)) throw new Error(`Cyclic CSS variable reference: ${name}`);
  seen.add(name);
  for (const scope of scopes) {
    const raw = scope.get(name);
    if (raw !== undefined) {
      const ref = /^var\(\s*(--[a-z0-9-]+)\s*\)$/i.exec(raw);
      return ref ? resolveVar(ref[1]!, scopes, seen) : raw;
    }
  }
  throw new Error(`Unresolved CSS variable: ${name}`);
}

const tailwindVars = parseCssVars(tailwindThemeCss);

function themeVarsFor(theme: Theme): Map<string, string> {
  const pattern =
    theme === "indigo"
      ? /:root,\s*\[data-theme="indigo"\]\s*\{/
      : new RegExp(`\\[data-theme="${theme}"\\]\\s*\\{`);
  return parseCssVars(extractBlock(globalsCss, pattern));
}

describe("globals.css theme tokens, WCAG contrast, and forced-colors contracts", () => {
  it("declares --color-accent-* and --color-brand inside @theme inline for nested [data-theme] scopes", () => {
    const themeBlock = extractBlock(globalsCss, /@theme\s*\{/);
    const inlineBlock = extractBlock(globalsCss, /@theme\s+inline\s*\{/);
    const themeVars = parseCssVars(themeBlock);
    const inlineVars = parseCssVars(inlineBlock);

    for (const shade of SHADES) {
      expect(themeVars.has(`--color-accent-${shade}`)).toBe(false);
      expect(inlineVars.get(`--color-accent-${shade}`)).toBe(
        `var(--accent-${shade})`,
      );
    }
    expect(themeVars.has("--color-brand")).toBe(false);
    expect(inlineVars.get("--color-brand")).toBe("var(--accent-600)");
    expect(themeVars.has("--color-focus-ring")).toBe(false);
    expect(inlineVars.get("--color-focus-ring")).toBe(
      "var(--action-background)",
    );
  });

  it("explicitly defines complete accent and action tokens on every [data-theme] palette", () => {
    for (const theme of THEMES) {
      const vars = themeVarsFor(theme);
      expect(vars.has("--action-background")).toBe(true);
      expect(vars.has("--action-hover")).toBe(true);
      for (const shade of SHADES) {
        expect(vars.get(`--accent-${shade}`)).toBe(
          `var(--color-${theme}-${shade})`,
        );
      }
    }
  });

  it("uses var(--color-red-700) instead of hardcoded #b91c1c for invalid code fields", () => {
    const invalidBlock = extractBlock(
      globalsCss,
      /\.code-native\[aria-invalid="true"\]\s*\{/,
    );
    expect(invalidBlock).toContain("var(--color-red-700)");
    expect(invalidBlock).not.toContain("#b91c1c");
  });

  it.each(THEMES)(
    "maintains >= 4.5:1 WCAG AA contrast across action, link, and active surfaces for theme %s",
    (theme) => {
      const scopes = [themeVarsFor(theme), tailwindVars];
      const white = 1;
      const slate50 = oklchToRelativeLuminance(
        resolveVar("--color-slate-50", scopes),
      );
      const accent50 = oklchToRelativeLuminance(
        resolveVar("--accent-50", scopes),
      );
      const actionBg = oklchToRelativeLuminance(
        resolveVar("--action-background", scopes),
      );
      const actionHover = oklchToRelativeLuminance(
        resolveVar("--action-hover", scopes),
      );
      const accent700 = oklchToRelativeLuminance(
        resolveVar("--accent-700", scopes),
      );
      const accent800 = oklchToRelativeLuminance(
        resolveVar("--accent-800", scopes),
      );

      // White text on primary button resting, hover, and active backgrounds
      expect(contrastRatio(white, actionBg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(white, actionHover)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(white, accent800)).toBeGreaterThanOrEqual(4.5);

      // Inline .link text on white cards and slate-50 canvas
      expect(contrastRatio(accent700, white)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(accent700, slate50)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(accent800, white)).toBeGreaterThanOrEqual(4.5);

      // Active choice controls, tabs, and nav links on accent-50 tinted surfaces
      expect(contrastRatio(accent800, accent50)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(accent700, accent50)).toBeGreaterThanOrEqual(4.5);

      // Focus ring (--color-focus-ring) stays >= 4.5:1 on white and >= 3.0:1 on slate-50 / accent-50
      const inlineVars = parseCssVars(
        extractBlock(globalsCss, /@theme\s+inline\s*\{/),
      );
      const focusRingLum = colorToRelativeLuminance(
        resolveVar("--color-focus-ring", [inlineVars, ...scopes]),
      );
      expect(contrastRatio(focusRingLum, white)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(focusRingLum, slate50)).toBeGreaterThanOrEqual(3.0);

      // Pressed .choice-control border stays >= 3.0:1 against white and accent-50
      const pressedChoiceBlock = extractBlock(
        globalsCss,
        /\.choice-control\[aria-pressed="true"\]\s*\{/,
      );
      const pressedBorderToken = /\bborder-([a-z0-9-]+)\b/.exec(
        pressedChoiceBlock,
      )?.[1];
      expect(pressedBorderToken).toBeDefined();
      const pressedBorderLum = colorToRelativeLuminance(
        resolveVar(`--color-${pressedBorderToken!}`, [inlineVars, ...scopes]),
      );
      expect(contrastRatio(pressedBorderLum, white)).toBeGreaterThanOrEqual(3.0);
      expect(contrastRatio(pressedBorderLum, accent50)).toBeGreaterThanOrEqual(
        3.0,
      );
    },
  );

  it("harmonizes editable control borders with buttons and choice controls, darkens on hover, preserves 16px mobile inputs, and keeps purpose code borders hue-matched", () => {
    const scopes = [tailwindVars];

    const editableBlock = extractBlock(
      globalsCss,
      /\.input,\s*\.select,\s*\.textarea\s*\{/,
    );
    const secondaryBtnBlock = extractBlock(globalsCss, /\.btn-secondary\s*\{/);
    const choiceBlock = extractBlock(globalsCss, /\.choice-control\s*\{/);

    const restBorderToken = /\bborder-([a-z]+-\d+)\b/.exec(editableBlock)?.[1];
    const secondaryBorderToken = /\bborder-([a-z]+-\d+)\b/.exec(
      secondaryBtnBlock,
    )?.[1];
    const choiceBorderToken = /\bborder-([a-z]+-\d+)\b/.exec(choiceBlock)?.[1];
    expect(restBorderToken).toBe("slate-300");
    expect(secondaryBorderToken).toBe(restBorderToken);
    expect(choiceBorderToken).toBe(restBorderToken);

    const restBorderLum = oklchToRelativeLuminance(
      resolveVar(`--color-${restBorderToken!}`, scopes),
    );
    // Mobile <lg editable controls use 16px (text-base) to prevent iOS focus-zoom.
    expect(editableBlock).toMatch(/\btext-base\b/);
    expect(editableBlock).toMatch(/\blg:text-sm\b/);
    expect(editableBlock).toMatch(/\brounded-lg\b/);
    expect(editableBlock).toMatch(/\bshadow-xs\b/);

    const choiceHoverBlock = extractBlock(
      globalsCss,
      /\.choice-control:not\(\[aria-pressed="true"\]\)\s*\{/,
    );
    expect(choiceHoverBlock).toMatch(/\benabled:hover:border-slate-400\/80\b/);

    const readOnlyRestBlock = extractBlock(
      globalsCss,
      /\.input:read-only:not\(:disabled\):not\(:focus\):not\(\[aria-invalid="true"\]\),\s*\.textarea:read-only:not\(:disabled\):not\(:focus\):not\(\[aria-invalid="true"\]\)\s*\{/,
    );
    expect(readOnlyRestBlock).toMatch(/\bborder-slate-200\b/);
    expect(readOnlyRestBlock).toMatch(/\bshadow-none\b/);

    const focusBlock = extractBlock(
      globalsCss,
      /\.input:focus,\s*\.select:focus,\s*\.textarea:focus\s*\{/,
    );
    expect(focusBlock).toContain("var(--color-focus-ring)");
    expect(focusBlock).toContain("box-shadow");

    const inputHoverBlock = extractBlock(
      globalsCss,
      /\.input:not\(:read-only\):not\(:focus\):not\(\[aria-invalid="true"\]\),\s*\.textarea:not\(:read-only\):not\(:focus\):not\(\[aria-invalid="true"\]\)\s*\{/,
    );
    const inputHoverToken = /\benabled:hover:border-([a-z]+-\d+)\b/.exec(
      inputHoverBlock,
    )?.[1];
    expect(inputHoverToken).toBeDefined();

    const selectHoverBlock = extractBlock(
      globalsCss,
      /\.select:not\(\[multiple\]\):not\(\[size\]\):not\(:focus\):not\(\[aria-invalid="true"\]\),\s*\.select\[size="1"\]:not\(:focus\):not\(\[aria-invalid="true"\]\)\s*\{/,
    );
    const hoverBorderToken = /\benabled:hover:border-([a-z]+-\d+)\b/.exec(
      selectHoverBlock,
    )?.[1];
    expect(hoverBorderToken).toBe(inputHoverToken);
    const hoverBorderLum = oklchToRelativeLuminance(
      resolveVar(`--color-${hoverBorderToken!}`, scopes),
    );
    // Hover must darken relative to resting border (lower luminance on light canvas).
    expect(hoverBorderLum).toBeLessThan(restBorderLum);

    const codeBorders = new Set<string>();
    for (const purpose of ["invitation", "email"] as const) {
      const purposeVars = parseCssVars(
        extractBlock(
          globalsCss,
          new RegExp(`\\[data-code-purpose="${purpose}"\\]\\s*\\{`),
        ),
      );
      const borderColor = resolveVar("--code-border", [purposeVars, ...scopes]);
      codeBorders.add(borderColor);
      const borderLum = colorToRelativeLuminance(borderColor);
      const bgLum = colorToRelativeLuminance(
        resolveVar("--code-background", [purposeVars, ...scopes]),
      );
      // Hue-matched code borders visibly frame their tinted surface without heavy dark cages.
      expect(borderLum).toBeLessThan(bgLum);
      expect(contrastRatio(borderLum, bgLum)).toBeGreaterThanOrEqual(1.4);
    }
    expect(codeBorders.size).toBe(2);
  });

  it("maintains >= 4.5:1 WCAG AA contrast for semantic badges, .muted text, and table headers against white, slate-50, and slate-100", () => {
    const scopes = [tailwindVars];
    const white = 1;
    const slate50 = oklchToRelativeLuminance(
      resolveVar("--color-slate-50", scopes),
    );
    const slate100 = oklchToRelativeLuminance(
      resolveVar("--color-slate-100", scopes),
    );

    const resolveTokenLum = (token: string) =>
      oklchToRelativeLuminance(resolveVar(`--color-${token}`, scopes));

    for (const badgeClass of [
      "badge-green",
      "badge-amber",
      "badge-slate",
      "badge-red",
    ] as const) {
      const block = extractBlock(
        globalsCss,
        new RegExp(`\\.${badgeClass}\\s*\\{`),
      );
      const bgToken = /\bbg-([a-z]+-\d+)\b/.exec(block)?.[1];
      const textToken = /\btext-([a-z]+-\d+)\b/.exec(block)?.[1];
      expect(bgToken).toBeDefined();
      expect(textToken).toBeDefined();
      expect(
        contrastRatio(resolveTokenLum(textToken!), resolveTokenLum(bgToken!)),
      ).toBeGreaterThanOrEqual(4.5);
    }

    const mutedBlock = extractBlock(globalsCss, /\.muted\s*\{/);
    const mutedToken = /\btext-([a-z]+-\d+)\b/.exec(mutedBlock)?.[1];
    expect(mutedToken).toBeDefined();
    const mutedLum = resolveTokenLum(mutedToken!);
    expect(contrastRatio(mutedLum, white)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(mutedLum, slate50)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(mutedLum, slate100)).toBeGreaterThanOrEqual(4.5);

    const tableHeadBlock = extractBlock(
      globalsCss,
      /\.data-table\s+thead\s+th\s*\{/,
    );
    const tableHeadToken = /\btext-([a-z]+-\d+)\b/.exec(tableHeadBlock)?.[1];
    expect(tableHeadToken).toBeDefined();
    const tableHeadLum = resolveTokenLum(tableHeadToken!);
    expect(contrastRatio(tableHeadLum, white)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(tableHeadLum, slate50)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(tableHeadLum, slate100)).toBeGreaterThanOrEqual(4.5);
  });

  it("preserves WHCM forced-colors styling and system focus outlines on controls, tabs, and active nav", () => {
    const forcedColorBlocks: string[] = [];
    const header = /@media\s*\(forced-colors:\s*active\)\s*\{/g;
    for (const match of globalsCss.matchAll(header)) {
      forcedColorBlocks.push(
        extractBlock(globalsCss.slice(match.index), /@media\s*\(forced-colors:\s*active\)\s*\{/),
      );
    }
    const combined = forcedColorBlocks.join("\n");

    // Primary buttons retain a visible system border in forced-colors mode
    expect(combined).toMatch(
      /\.btn-primary\s*\{[^}]*border-color:\s*ButtonBorder;/s,
    );

    // @utility badge preserves a visible CanvasText pill boundary in forced-colors mode
    const badgeUtilityBlock = extractBlock(globalsCss, /@utility\s+badge\s*\{/);
    expect(badgeUtilityBlock).toMatch(/\bborder\b/);
    expect(badgeUtilityBlock).toMatch(/\bborder-transparent\b/);
    expect(badgeUtilityBlock).toMatch(
      /@media\s*\(forced-colors:\s*active\)\s*\{[^}]*border-color:\s*CanvasText;/s,
    );

    // Native single-select and compact select restore OS dropdown chevron
    expect(combined).toMatch(
      /\.select:not\(\[multiple\]\):not\(\[size\]\),\s*\.select\[size="1"\]\s*\{[^}]*appearance:\s*auto;[^}]*background-image:\s*none;[^}]*padding-inline-end:/s,
    );
    expect(combined).toMatch(
      /\.select\.control-compact:not\(\[multiple\]\):not\(\[size\]\),\s*\.select\.control-compact\[size="1"\]\s*\{[^}]*padding-inline-end:/s,
    );

    // Pressed choice controls and active nav keep Highlight/HighlightText without disabling forced-color-adjust
    expect(combined).toMatch(
      /\.choice-control\[aria-pressed="true"\]\s*\{[^}]*background-color:\s*Highlight;[^}]*border-color:\s*Highlight;[^}]*color:\s*HighlightText;/s,
    );
    expect(combined).toMatch(
      /\.choice-control\[aria-pressed="true"\]:focus-visible\s*\{[^}]*outline:\s*2px solid CanvasText;/s,
    );
    expect(combined).toMatch(
      /\.nav-link-active,\s*\.nav-link-active:hover\s*\{[^}]*background-color:\s*Highlight;[^}]*color:\s*HighlightText;/s,
    );
    expect(combined).toMatch(
      /\.nav-link-active:focus-visible\s*\{[^}]*outline:\s*2px solid CanvasText;/s,
    );
    expect(combined).not.toContain("forced-color-adjust: none");

    // Section tabs hide inactive bottom border with Canvas and highlight active tab
    expect(combined).toMatch(
      /\.section-tab\s*\{[^}]*border-bottom-color:\s*Canvas;/s,
    );
    expect(combined).toMatch(
      /\.section-tab\[aria-selected="true"\],\s*\.section-tab\[aria-current="page"\]\s*\{[^}]*border-bottom-color:\s*Highlight;[^}]*color:\s*Highlight;/s,
    );
    expect(combined).toMatch(
      /\.section-tab:focus-visible\s*\{[^}]*outline:\s*2px solid CanvasText;/s,
    );

    // Sticky summary table actions replace box-shadow divider with a logical system border in forced-colors
    expect(combined).toMatch(
      /\.summary-table\s+\.table-actions,\s*\.summary-table\s+\.table-actions-heading\s*\{[^}]*border-inline-start:\s*1px solid CanvasText;/s,
    );
  });

  it("compiles .nav-link-active:hover under forced-colors after standard hover rules with matching specificity", async () => {
    const stylesheet = parse(globalsCss);
    const fragments: string[] = [];
    stylesheet.walkAtRules("theme", (rule) => {
      fragments.push(rule.toString());
    });
    stylesheet.walkAtRules("layer", (layer) => {
      if (layer.params !== "components") return;
      layer.each((node) => {
        const text = node.toString();
        if (text.includes(".nav-link-active")) {
          fragments.push(text);
        }
      });
    });
    const theme = readFileSync(
      require.resolve("tailwindcss/theme.css"),
      "utf8",
    );
    const compiler = await getCachedTailwindCompiler(`${theme}\n${fragments.join("\n")}`);
    const compiled = parse(compiler.build([]));

    const mediaFor = (decl: Declaration): string[] => {
      const conditions: string[] = [];
      for (
        let parent: AnyNode | undefined = decl.parent;
        parent;
        parent = parent.parent
      ) {
        if (parent.type === "atrule" && parent.name === "media") {
          conditions.push(parent.params);
        }
      }
      return conditions;
    };

    const resolvedSelectors = (rule: Rule): string[] => {
      const chain: string[] = [rule.selector];
      for (
        let parent: Rule["parent"] | Document = rule.parent;
        parent;
        parent = parent.parent
      ) {
        if (parent.type === "rule") {
          chain.unshift(parent.selector);
        }
      }
      return chain.reduce<string[]>((acc, next) => {
        const parts = next.split(",").map((s) => s.trim());
        if (!acc.length) return parts;
        return acc.flatMap((outer) =>
          parts.map((inner) =>
            inner.includes("&") ? inner.replaceAll("&", outer) : `${outer} ${inner}`,
          ),
        );
      }, []);
    };

    const hoverRules: {
      index: number;
      selectors: string[];
      forcedColors: boolean;
      props: Map<string, string>;
    }[] = [];
    let order = 0;
    compiled.walkRules((rule) => {
      order += 1;
      const selectors = resolvedSelectors(rule);
      if (!selectors.includes(".nav-link-active:hover")) return;
      const decls: Declaration[] = [];
      rule.walkDecls((decl) => {
        decls.push(decl);
      });
      const forcedColors = decls.some((decl) =>
        mediaFor(decl).includes("(forced-colors: active)"),
      );
      hoverRules.push({
        index: order,
        selectors,
        forcedColors,
        props: new Map(decls.map((decl) => [decl.prop, decl.value])),
      });
    });

    const standardHover = hoverRules.filter((rule) => !rule.forcedColors);
    const forcedHover = hoverRules.find(
      (rule) =>
        rule.forcedColors &&
        rule.props.get("background-color") === "Highlight" &&
        rule.props.get("color") === "HighlightText",
    );

    expect(standardHover.length).toBeGreaterThan(0);
    expect(forcedHover).toBeDefined();
    for (const rule of standardHover) {
      expect(forcedHover!.index).toBeGreaterThan(rule.index);
    }
  });

  it("compiles .btn-primary under forced-colors with a non-transparent ButtonBorder after standard border rules", async () => {
    const stylesheet = parse(globalsCss);
    const fragments: string[] = [];
    stylesheet.walkAtRules("theme", (rule) => {
      fragments.push(rule.toString());
    });
    stylesheet.walkAtRules("utility", (rule) => {
      if (rule.params === "btn") {
        fragments.push(rule.toString());
      }
    });
    stylesheet.walkAtRules("layer", (layer) => {
      if (layer.params !== "components") return;
      layer.each((node) => {
        const text = node.toString();
        if (text.includes(".btn-primary")) {
          fragments.push(text);
        }
      });
    });
    const theme = readFileSync(
      require.resolve("tailwindcss/theme.css"),
      "utf8",
    );
    const compiler = await getCachedTailwindCompiler(`${theme}\n${fragments.join("\n")}`);
    const compiled = parse(compiler.build([]));

    const mediaFor = (decl: Declaration): string[] => {
      const conditions: string[] = [];
      for (
        let parent: AnyNode | undefined = decl.parent;
        parent;
        parent = parent.parent
      ) {
        if (parent.type === "atrule" && parent.name === "media") {
          conditions.push(parent.params);
        }
      }
      return conditions;
    };

    const borderDecls: {
      index: number;
      forcedColors: boolean;
      value: string;
    }[] = [];
    let order = 0;
    compiled.walkRules((rule) => {
      const selectors = rule.selector.split(",").map((s) => s.trim());
      if (!selectors.includes(".btn-primary")) return;
      rule.walkDecls("border-color", (decl) => {
        order += 1;
        borderDecls.push({
          index: order,
          forcedColors: mediaFor(decl).includes("(forced-colors: active)"),
          value: decl.value.trim(),
        });
      });
    });

    const standardBorders = borderDecls.filter((d) => !d.forcedColors);
    const forcedBorder = borderDecls.find(
      (d) => d.forcedColors && d.value === "ButtonBorder",
    );

    expect(standardBorders.length).toBeGreaterThan(0);
    expect(forcedBorder).toBeDefined();
    expect(forcedBorder!.value).not.toBe("transparent");
    for (const decl of standardBorders) {
      expect(forcedBorder!.index).toBeGreaterThan(decl.index);
    }
  });

  it("compiles @utility badge and .badge-* pills with a 1px transparent standard border and CanvasText forced-colors boundary", async () => {
    const stylesheet = parse(globalsCss);
    const fragments: string[] = [];
    stylesheet.walkAtRules("theme", (rule) => {
      fragments.push(rule.toString());
    });
    stylesheet.walkAtRules("utility", (rule) => {
      if (rule.params === "badge") {
        fragments.push(rule.toString());
      }
    });
    stylesheet.walkAtRules("layer", (layer) => {
      if (layer.params !== "components") return;
      layer.each((node) => {
        const text = node.toString();
        if (/\.badge-(?:green|amber|slate|red)\b/.test(text)) {
          fragments.push(text);
        }
      });
    });
    const theme = readFileSync(
      require.resolve("tailwindcss/theme.css"),
      "utf8",
    );
    const utilities = readFileSync(
      require.resolve("tailwindcss/utilities.css"),
      "utf8",
    );
    const compiler = await getCachedTailwindCompiler(
      `${theme}\n${utilities}\n${fragments.join("\n")}`,
    );
    const compiled = parse(compiler.build(["badge"]));

    const mediaFor = (decl: Declaration): string[] => {
      const conditions: string[] = [];
      for (
        let parent: AnyNode | undefined = decl.parent;
        parent;
        parent = parent.parent
      ) {
        if (parent.type === "atrule" && parent.name === "media") {
          conditions.push(parent.params);
        }
      }
      return conditions;
    };

    for (const selector of [
      ".badge",
      ".badge-green",
      ".badge-amber",
      ".badge-slate",
      ".badge-red",
    ] as const) {
      let hasBorderWidth = false;
      const borderColorDecls: {
        index: number;
        forcedColors: boolean;
        value: string;
      }[] = [];
      let order = 0;

      compiled.walkRules((rule) => {
        const selectors = rule.selector.split(",").map((s) => s.trim());
        if (!selectors.includes(selector)) return;
        rule.walkDecls((decl) => {
          const isForced = mediaFor(decl).includes("(forced-colors: active)");
          if (
            decl.prop === "border-width" &&
            !isForced &&
            decl.value.trim() === "1px"
          ) {
            hasBorderWidth = true;
          }
          if (decl.prop === "border-color") {
            order += 1;
            borderColorDecls.push({
              index: order,
              forcedColors: isForced,
              value: decl.value.trim(),
            });
          }
        });
      });

      const standardBorder = borderColorDecls.find(
        (d) => !d.forcedColors && d.value === "transparent",
      );
      const forcedBorder = borderColorDecls.find(
        (d) => d.forcedColors && d.value === "CanvasText",
      );

      expect(hasBorderWidth, `${selector} should declare 1px border-width`).toBe(
        true,
      );
      expect(
        standardBorder,
        `${selector} should keep a transparent standard border`,
      ).toBeDefined();
      expect(
        forcedBorder,
        `${selector} should declare a CanvasText forced-colors border`,
      ).toBeDefined();
      expect(forcedBorder!.index).toBeGreaterThan(standardBorder!.index);
    }
  });

  it("compiles .summary-table-scroll with an inset focus ring and negative forced-colors outline offset", async () => {
    const stylesheet = parse(globalsCss);
    const fragments: string[] = [];
    stylesheet.walkAtRules("theme", (rule) => {
      fragments.push(rule.toString());
    });
    stylesheet.walkAtRules("layer", (layer) => {
      if (layer.params !== "components") return;
      layer.each((node) => {
        const text = node.toString();
        if (text.includes(".summary-table-scroll")) {
          fragments.push(text);
        }
      });
    });
    const theme = readFileSync(
      require.resolve("tailwindcss/theme.css"),
      "utf8",
    );
    const compiler = await getCachedTailwindCompiler(`${theme}\n${fragments.join("\n")}`);
    const compiled = parse(compiler.build([]));

    const mediaFor = (decl: Declaration): string[] => {
      const conditions: string[] = [];
      for (
        let parent: AnyNode | undefined = decl.parent;
        parent;
        parent = parent.parent
      ) {
        if (parent.type === "atrule" && parent.name === "media") {
          conditions.push(parent.params);
        }
      }
      return conditions;
    };

    const resolvedSelectors = (rule: Rule): string[] => {
      const chain: string[] = [rule.selector];
      for (
        let parent: Rule["parent"] | Document = rule.parent;
        parent;
        parent = parent.parent
      ) {
        if (parent.type === "rule") {
          chain.unshift(parent.selector);
        }
      }
      return chain.reduce<string[]>((acc, next) => {
        const parts = next.split(",").map((s) => s.trim());
        if (!acc.length) return parts;
        return acc.flatMap((outer) =>
          parts.map((inner) =>
            inner.includes("&")
              ? inner.replaceAll("&", outer)
              : `${outer} ${inner}`,
          ),
        );
      }, []);
    };

    let hasInsetRing = false;
    let hasForcedNegativeOutlineOffset = false;

    compiled.walkRules((rule) => {
      const selectors = resolvedSelectors(rule);
      if (!selectors.includes(".summary-table-scroll:focus-visible")) return;
      rule.walkDecls((decl) => {
        if (
          decl.prop === "--tw-ring-inset" &&
          decl.value.trim() === "inset"
        ) {
          hasInsetRing = true;
        }
        if (
          decl.prop === "outline-offset" &&
          mediaFor(decl).includes("(forced-colors: active)") &&
          /^(?:-2px|calc\(2px \* -1\))$/.test(decl.value.trim())
        ) {
          hasForcedNegativeOutlineOffset = true;
        }
      });
    });

    expect(hasInsetRing).toBe(true);
    expect(hasForcedNegativeOutlineOffset).toBe(true);
  });

  it("compiles [aria-invalid='true'] red border and focus ring rules for .input, .select, and .textarea without .select hover specificity regression", async () => {
    const stylesheet = parse(globalsCss);
    const fragments: string[] = [];
    stylesheet.walkAtRules("theme", (rule) => {
      fragments.push(rule.toString());
    });
    stylesheet.walkAtRules("layer", (layer) => {
      if (layer.params !== "components") return;
      layer.each((node) => {
        const text = node.toString();
        if (
          text.includes('aria-invalid="true"') ||
          text.includes(".select")
        ) {
          fragments.push(text);
        }
      });
    });
    const theme = readFileSync(
      require.resolve("tailwindcss/theme.css"),
      "utf8",
    );
    const compiler = await getCachedTailwindCompiler(`${theme}\n${fragments.join("\n")}`);
    const compiled = parse(compiler.build([]));

    const resolvedSelectors = (rule: Rule): string[] => {
      const chain: string[] = [rule.selector];
      for (
        let parent: Rule["parent"] | Document = rule.parent;
        parent;
        parent = parent.parent
      ) {
        if (parent.type === "rule") {
          chain.unshift(parent.selector);
        }
      }
      return chain.reduce<string[]>((acc, next) => {
        const parts = next.split(",").map((s) => s.trim());
        if (!acc.length) return parts;
        return acc.flatMap((outer) =>
          parts.map((inner) =>
            inner.includes("&")
              ? inner.replaceAll("&", outer)
              : `${outer} ${inner}`,
          ),
        );
      }, []);
    };

    const mediaFor = (decl: Declaration): string[] => {
      const conditions: string[] = [];
      for (
        let parent: AnyNode | undefined = decl.parent;
        parent;
        parent = parent.parent
      ) {
        if (parent.type === "atrule" && parent.name === "media") {
          conditions.push(parent.params);
        }
      }
      return conditions;
    };

    const owningRuleFor = (decl: Declaration): Rule | null => {
      for (
        let parent: AnyNode | undefined = decl.parent;
        parent;
        parent = parent.parent
      ) {
        if (parent.type === "rule") return parent;
      }
      return null;
    };

    const propsBySelector = new Map<string, Map<string, string>>();
    const borderColorDecls: {
      selector: string;
      value: string;
      order: number;
    }[] = [];
    let declOrder = 0;

    compiled.walkDecls((child) => {
      const rule = owningRuleFor(child);
      if (!rule) return;
      const medias = mediaFor(child);
      if (medias.some((m) => m.includes("forced-colors"))) return;
      const selectors = resolvedSelectors(rule);
      for (const selector of selectors) {
        let props = propsBySelector.get(selector);
        if (!props) {
          props = new Map<string, string>();
          propsBySelector.set(selector, props);
        }
        props.set(child.prop, child.value.trim());
        if (
          child.prop === "border-color" &&
          medias.every((m) => m.includes("hover"))
        ) {
          borderColorDecls.push({
            selector,
            value: child.value.trim(),
            order: declOrder++,
          });
        }
      }
    });

    const normalizeWs = (value: string | undefined) =>
      value
        ?.replace(/\s+/g, " ")
        .replace(/\(\s+/g, "(")
        .replace(/\s+\)/g, ")")
        .trim();
    const expectedInvalidBorder =
      "color-mix(in srgb, var(--color-red-600) 78%, var(--color-slate-300))";
    for (const control of [".input", ".select", ".textarea"] as const) {
      const baseProps = propsBySelector.get(`${control}[aria-invalid="true"]`);
      const focusProps = propsBySelector.get(
        `${control}[aria-invalid="true"]:focus`,
      );
      expect(normalizeWs(baseProps?.get("border-color"))).toBe(
        expectedInvalidBorder,
      );
      // Do not overwrite disabled/read-only slate-50 surface or shadow-none on invalid controls.
      expect(baseProps?.get("background-color")).toBeUndefined();
      expect(baseProps?.get("box-shadow")).toBeUndefined();
      expect(focusProps?.get("border-color")).toBe("var(--color-red-600)");
      expect(focusProps?.get("box-shadow")).toContain("var(--color-red-600)");
    }

    // Evaluate CSS cascade (specificity + source order) on an enabled hovered
    // single-value `.select` so neutral hover rules cannot beat invalid red borders.
    const selectorSpecificity = (selector: string): number => {
      // Count class, attribute, and pseudo-class tokens including `:not(...)` arguments
      // (all selectors under test have 0 IDs and 0 type selectors).
      let b = 0;
      const strippedNot = selector.replace(/:not\(([^)]+)\)/g, (_m, inner: string) => {
        b += selectorSpecificity(inner);
        return "";
      });
      b += (strippedNot.match(/\.[a-zA-Z0-9_-]+/g) ?? []).length;
      b += (strippedNot.match(/\[[^\]]+\]/g) ?? []).length;
      b += (strippedNot.match(/:[a-zA-Z-]+(?:\([^)]*\))?/g) ?? []).length;
      return b;
    };

    const matchesHoveredEnabledSelect = (
      selector: string,
      state: { invalid: boolean; sizeOne: boolean },
    ): boolean => {
      const compact = selector.replace(/\s+/g, "");
      if (!compact.startsWith(".select")) return false;
      if (
        compact.includes(".control-compact") ||
        compact.includes(":disabled") ||
        (compact.includes(":focus") && !compact.includes(":not(:focus)")) ||
        compact.includes(":dir(") ||
        compact.includes(".public-form")
      ) {
        return false;
      }
      if (compact.includes('[aria-invalid="true"]')) {
        const negated = compact.includes(':not([aria-invalid="true"])');
        if (negated && state.invalid) return false;
        if (!negated && !state.invalid) return false;
      }
      if (compact.includes('[size="1"]')) {
        if (!state.sizeOne) return false;
      }
      if (compact.includes(":not([size])")) {
        if (state.sizeOne) return false;
      }
      return true;
    };

    const winningBorderColor = (state: {
      invalid: boolean;
      sizeOne: boolean;
    }): string | undefined => {
      const matched = borderColorDecls
        .filter((d) => matchesHoveredEnabledSelect(d.selector, state))
        .map((d) => ({ ...d, spec: selectorSpecificity(d.selector) }))
        .sort((a, b) => a.spec - b.spec || a.order - b.order);
      return matched.at(-1)?.value;
    };

    // Invalid enabled single-value selects stay red on hover (both bare and size="1").
    expect(
      normalizeWs(winningBorderColor({ invalid: true, sizeOne: false })),
    ).toBe(expectedInvalidBorder);
    expect(
      normalizeWs(winningBorderColor({ invalid: true, sizeOne: true })),
    ).toBe(expectedInvalidBorder);
    // Valid enabled single-value selects darken to slate-400 on hover (relative to slate-300 at rest).
    expect(winningBorderColor({ invalid: false, sizeOne: false })).toBe(
      "var(--color-slate-400)",
    );
    expect(winningBorderColor({ invalid: false, sizeOne: true })).toBe(
      "var(--color-slate-400)",
    );
  });

  it("compiles @media (prefers-reduced-motion: reduce) rules disabling animations, transitions, and smooth scrolling", async () => {
    const stylesheet = parse(globalsCss);
    const fragments: string[] = [];
    stylesheet.walkAtRules("media", (rule) => {
      if (rule.params.includes("prefers-reduced-motion")) {
        fragments.push(rule.toString());
      }
    });
    expect(fragments.length).toBeGreaterThan(0);

    const theme = readFileSync(
      require.resolve("tailwindcss/theme.css"),
      "utf8",
    );
    const compiler = await getCachedTailwindCompiler(`${theme}\n${fragments.join("\n")}`);
    const compiled = parse(compiler.build([]));

    const mediaFor = (decl: Declaration): string[] => {
      const conditions: string[] = [];
      for (
        let parent: AnyNode | undefined = decl.parent;
        parent;
        parent = parent.parent
      ) {
        if (parent.type === "atrule" && parent.name === "media") {
          conditions.push(parent.params);
        }
      }
      return conditions;
    };

    const matchedDecls = new Map<string, { value: string; important: boolean }>();
    let matchedSelectors: string[] = [];
    compiled.walkRules((rule) => {
      const selectors = rule.selector.split(",").map((s) => s.trim());
      if (!selectors.includes("*")) return;
      rule.walkDecls((decl) => {
        if (mediaFor(decl).includes("(prefers-reduced-motion: reduce)")) {
          matchedSelectors = selectors;
          matchedDecls.set(decl.prop, {
            value: decl.value.trim(),
            important: decl.important,
          });
        }
      });
    });

    expect(matchedSelectors).toEqual(
      expect.arrayContaining(["*", "*::before", "*::after"]),
    );
    expect(matchedDecls.get("animation-duration")).toEqual({
      value: "0.01ms",
      important: true,
    });
    expect(matchedDecls.get("animation-iteration-count")).toEqual({
      value: "1",
      important: true,
    });
    expect(matchedDecls.get("transition-duration")).toEqual({
      value: "0.01ms",
      important: true,
    });
    expect(matchedDecls.get("scroll-behavior")).toEqual({
      value: "auto",
      important: true,
    });
  });

  it("compiles .section-tab.control-compact with flush start alignment and zero horizontal padding", async () => {
    const stylesheet = parse(globalsCss);
    const fragments: string[] = [];
    stylesheet.walkAtRules("theme", (rule) => {
      fragments.push(rule.toString());
    });
    stylesheet.walkAtRules("layer", (layer) => {
      if (layer.params !== "components") return;
      layer.each((node) => {
        const text = node.toString();
        if (text.includes(".control-compact") || text.includes(".section-tab")) {
          fragments.push(text);
        }
      });
    });

    const theme = readFileSync(
      require.resolve("tailwindcss/theme.css"),
      "utf8",
    );
    const compiler = await getCachedTailwindCompiler(`${theme}\n${fragments.join("\n")}`);
    const compiled = parse(compiler.build([]));

    const mediaFor = (decl: Declaration): string[] => {
      const conditions: string[] = [];
      for (
        let parent: AnyNode | undefined = decl.parent;
        parent;
        parent = parent.parent
      ) {
        if (parent.type === "atrule" && parent.name === "media") {
          conditions.push(parent.params);
        }
      }
      return conditions;
    };

    const baseTabProps = new Map<string, string>();
    const desktopTabProps = new Map<string, string>();
    let compactOrder = -1;
    let tabCompactOrder = -1;
    let order = 0;

    compiled.walkRules((rule) => {
      const selector = rule.selector.trim();
      if (selector === ".control-compact") compactOrder = order++;
      if (selector === ".section-tab.control-compact") {
        tabCompactOrder = order++;
        rule.walkDecls((decl) => {
          const medias = mediaFor(decl);
          if (medias.length === 0) {
            baseTabProps.set(decl.prop, decl.value.trim());
          } else if (medias.some((m) => m.includes("64rem"))) {
            desktopTabProps.set(decl.prop, decl.value.trim());
          }
        });
      }
    });

    expect(compactOrder).toBeGreaterThanOrEqual(0);
    expect(tabCompactOrder).toBeGreaterThan(compactOrder);
    expect(baseTabProps.get("display")).toBe("inline-flex");
    expect(baseTabProps.get("align-items")).toBe("flex-end");
    expect(baseTabProps.get("justify-content")).toBe("flex-start");
    expect(baseTabProps.get("text-align")).toBe("start");
    expect(baseTabProps.get("padding-inline")).toMatch(/^(0(px)?|calc\(var\(--spacing\)\s*\*\s*0\))$/);
    expect(baseTabProps.get("padding-bottom")).toBeDefined();
    expect(desktopTabProps.get("min-width")).toMatch(/^(0(px)?|calc\(var\(--spacing\)\s*\*\s*0\))$/);
    expect(desktopTabProps.get("padding-bottom")).toBeDefined();
  });

  it("compiles html and @utility scrollbar-hidden with webkit fallback and forced-colors restoration after none", async () => {
    expect(globalsCss).not.toMatch(/scrollbar-gutter\s*:/);

    const stylesheet = parse(globalsCss);
    const fragments: string[] = [];
    stylesheet.walkAtRules("layer", (layer) => {
      if (layer.params !== "base") return;
      layer.each((node) => {
        const text = node.toString();
        if (text.includes("scrollbar-width") || text.includes("-webkit-scrollbar")) {
          fragments.push(text);
        }
      });
    });
    stylesheet.walkAtRules("utility", (rule) => {
      if (rule.params === "scrollbar-hidden") {
        fragments.push(rule.toString());
      }
    });

    const theme = readFileSync(
      require.resolve("tailwindcss/theme.css"),
      "utf8",
    );
    const utilities = readFileSync(
      require.resolve("tailwindcss/utilities.css"),
      "utf8",
    );
    const compiler = await getCachedTailwindCompiler(
      `${theme}\n${utilities}\n${fragments.join("\n")}`,
    );
    const compiled = parse(compiler.build(["scrollbar-hidden"]));

    const atRulesFor = (decl: Declaration): Array<{ name: string; params: string }> => {
      const result: Array<{ name: string; params: string }> = [];
      for (
        let parent: AnyNode | undefined = decl.parent;
        parent;
        parent = parent.parent
      ) {
        if (parent.type === "atrule") {
          result.push({ name: parent.name, params: parent.params });
        }
      }
      return result;
    };

    const resolvedSelectors = (rule: Rule): string[] => {
      const chain: string[] = [rule.selector];
      for (
        let parent: Rule["parent"] | Document = rule.parent;
        parent;
        parent = parent.parent
      ) {
        if (parent.type === "rule") {
          chain.unshift(parent.selector);
        }
      }
      return chain.reduce<string[]>((acc, next) => {
        const parts = next.split(",").map((s) => s.trim());
        if (!acc.length) return parts;
        return acc.flatMap((outer) =>
          parts.map((inner) =>
            inner.includes("&")
              ? inner.replaceAll("&", outer)
              : `${outer} ${inner}`,
          ),
        );
      }, []);
    };

    for (const targetSelector of ["html", ".scrollbar-hidden"] as const) {
      let noneOrder = -1;
      let forcedAutoOrder = -1;
      let hasMsNone = false;
      let hasWebkitFallback = false;
      let order = 0;

      compiled.walkRules((rule) => {
        const selectors = resolvedSelectors(rule);
        const matchesMain = selectors.includes(targetSelector);
        const matchesWebkit = selectors.includes(
          `${targetSelector}::-webkit-scrollbar`,
        );
        if (!matchesMain && !matchesWebkit) return;

        rule.walkDecls((decl) => {
          order += 1;
          const atRules = atRulesFor(decl);
          const isForced = atRules.some(
            (r) => r.name === "media" && r.params === "(forced-colors: active)",
          );
          const isSupportsFallback = atRules.some(
            (r) =>
              r.name === "supports" &&
              r.params.replace(/\s+/g, " ").includes("not (scrollbar-width: none)"),
          );
          if (matchesMain && decl.prop === "scrollbar-width") {
            if (!isForced && decl.value.trim() === "none") noneOrder = order;
            if (isForced && decl.value.trim() === "auto") forcedAutoOrder = order;
          }
          if (
            matchesMain &&
            !isForced &&
            decl.prop === "-ms-overflow-style" &&
            decl.value.trim() === "none"
          ) {
            hasMsNone = true;
          }
          if (
            matchesWebkit &&
            isSupportsFallback &&
            decl.prop === "display" &&
            decl.value.trim() === "none"
          ) {
            hasWebkitFallback = true;
          }
        });
      });

      expect(noneOrder, `${targetSelector} should hide scrollbar-width`).toBeGreaterThan(0);
      expect(hasMsNone, `${targetSelector} should set -ms-overflow-style: none`).toBe(true);
      expect(
        hasWebkitFallback,
        `${targetSelector} should hide ::-webkit-scrollbar under @supports not`,
      ).toBe(true);
      expect(
        forcedAutoOrder,
        `${targetSelector} should restore scrollbar-width: auto in forced-colors after none`,
      ).toBeGreaterThan(noneOrder);
    }
  });
});
