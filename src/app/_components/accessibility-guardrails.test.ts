import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(
  fileURLToPath(new URL("../../..", import.meta.url)),
);
const APP_ROOT = path.join(REPO_ROOT, "src", "app");

const INTERACTIVE_NATIVE = new Set<string>([
  "button",
  "a",
  "input",
  "select",
  "textarea",
  "summary",
]);
const INTERACTIVE_CUSTOM = new Set<string>([
  "Link",
  "Button",
  "TableAction",
  "BackButton",
  "ActionButton",
]);
const LABELLED_CONTROLS = new Set<string>([
  "button",
  "a",
  "Button",
  "Link",
  "TableAction",
]);
const NON_INTERACTIVE_HTML = new Set<string>([
  "div",
  "span",
  "p",
  "li",
  "tr",
  "td",
  "th",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "section",
  "article",
  "table",
]);
const PURE_SYMBOLS_RE =
  /^[\s×✕✖✗✘+−–—\-↑↓←→↔↕?⋮⋯…•·|/\\<>«»‹›()[\]{}.,:;!#*_=~^°"'`✓✔★☆▾▴▸◂▼▲▶◀]+$/u;

type AuditReport = {
  nestedInteractive: string[];
  iconOnlyUnlabelled: string[];
  duplicateIds: string[];
  ariaHiddenFocusable: string[];
  unhiddenSvgInControl: string[];
  emptyAriaLabel: string[];
  contradictoryLive: string[];
  clickableNonInteractive: string[];
  imgIframeMissingAltTitle: string[];
  blockInButton: string[];
  blankTargetMissingNoopener: string[];
  buttonOnClickMissingType: string[];
};

function createEmptyReport(): AuditReport {
  return {
    nestedInteractive: [],
    iconOnlyUnlabelled: [],
    duplicateIds: [],
    ariaHiddenFocusable: [],
    unhiddenSvgInControl: [],
    emptyAriaLabel: [],
    contradictoryLive: [],
    clickableNonInteractive: [],
    imgIframeMissingAltTitle: [],
    blockInButton: [],
    blankTargetMissingNoopener: [],
    buttonOnClickMissingType: [],
  };
}

function walkAppTsxFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkAppTsxFiles(full, out);
    } else if (
      entry.name.endsWith(".tsx") &&
      !/\.(test|spec)\.tsx$/.test(entry.name)
    ) {
      out.push(full);
    }
  }
  return out;
}

type WalkContext = {
  interactiveAncestor: string | null;
  inAriaHidden: boolean;
  inNativeButton: boolean;
};

const ROOT_CTX: WalkContext = {
  interactiveAncestor: null,
  inAriaHidden: false,
  inNativeButton: false,
};

function auditTsxSource(
  relPath: string,
  sourceText: string,
  report: AuditReport,
): void {
  const sf = ts.createSourceFile(
    relPath,
    sourceText,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TSX,
  );

  const lineOf = (node: ts.Node): number =>
    sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

  const getAttr = (
    attrs: ts.JsxAttributes,
    name: string,
  ): ts.JsxAttribute | undefined =>
    attrs.properties.find(
      (prop): prop is ts.JsxAttribute =>
        ts.isJsxAttribute(prop) && prop.name.getText(sf) === name,
    );

  const hasSpread = (attrs: ts.JsxAttributes): boolean =>
    attrs.properties.some((prop) => ts.isJsxSpreadAttribute(prop));

  const staticString = (attr: ts.JsxAttribute | undefined): string | null => {
    if (!attr?.initializer) return null;
    if (ts.isStringLiteral(attr.initializer)) return attr.initializer.text;
    if (
      ts.isJsxExpression(attr.initializer) &&
      attr.initializer.expression &&
      (ts.isStringLiteral(attr.initializer.expression) ||
        ts.isNoSubstitutionTemplateLiteral(attr.initializer.expression))
    ) {
      return attr.initializer.expression.text;
    }
    return null;
  };

  const isAriaHiddenTrue = (attrs: ts.JsxAttributes): boolean => {
    const attr = getAttr(attrs, "aria-hidden");
    if (!attr) return false;
    if (!attr.initializer) return true;
    if (ts.isStringLiteral(attr.initializer)) {
      return attr.initializer.text === "true";
    }
    if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
      const expr = attr.initializer.expression;
      if (expr.kind === ts.SyntaxKind.TrueKeyword) return true;
      if (ts.isStringLiteral(expr) && expr.text === "true") return true;
    }
    return false;
  };

  const isNegativeTabIndex = (attrs: ts.JsxAttributes): boolean => {
    const attr = getAttr(attrs, "tabIndex");
    if (!attr?.initializer) return false;
    if (ts.isStringLiteral(attr.initializer)) {
      return Number(attr.initializer.text) < 0;
    }
    if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
      const text = attr.initializer.expression.getText(sf).trim();
      return /^-\d+$/.test(text);
    }
    return false;
  };

  const isInteractive = (tag: string, attrs: ts.JsxAttributes): boolean => {
    if (INTERACTIVE_CUSTOM.has(tag)) return true;
    if (!INTERACTIVE_NATIVE.has(tag)) return false;
    if (tag === "input" && staticString(getAttr(attrs, "type")) === "hidden") {
      return false;
    }
    return true;
  };

  const svgHasAccessibleName = (
    node: ts.JsxElement | ts.JsxSelfClosingElement,
  ): boolean => {
    const attrs = ts.isJsxElement(node)
      ? node.openingElement.attributes
      : node.attributes;
    if (
      hasSpread(attrs) ||
      getAttr(attrs, "aria-label") ||
      getAttr(attrs, "aria-labelledby") ||
      getAttr(attrs, "role")
    ) {
      return true;
    }
    if (ts.isJsxElement(node)) {
      for (const child of node.children) {
        if (
          ts.isJsxElement(child) &&
          child.openingElement.tagName.getText(sf) === "title"
        ) {
          return true;
        }
      }
    }
    return false;
  };

  const hasAccessibleTextChild = (
    children: ts.NodeArray<ts.JsxChild>,
  ): boolean => {
    for (const child of children) {
      if (ts.isJsxText(child)) {
        const trimmed = child.text.trim();
        if (trimmed && !PURE_SYMBOLS_RE.test(trimmed)) return true;
      } else if (ts.isJsxExpression(child)) {
        if (!child.expression) continue;
        const expr = child.expression;
        if (
          ts.isStringLiteral(expr) ||
          ts.isNoSubstitutionTemplateLiteral(expr)
        ) {
          const trimmed = expr.text.trim();
          if (trimmed && !PURE_SYMBOLS_RE.test(trimmed)) return true;
        } else if (
          ts.isJsxElement(expr) ||
          ts.isJsxSelfClosingElement(expr) ||
          ts.isJsxFragment(expr)
        ) {
          if (nodeHasAccessibleName(expr)) return true;
        } else {
          // Dynamic expressions (e.g. {t("save")}, {label}, ternary) supply visible copy.
          return true;
        }
      } else if (
        ts.isJsxElement(child) ||
        ts.isJsxSelfClosingElement(child) ||
        ts.isJsxFragment(child)
      ) {
        if (nodeHasAccessibleName(child)) return true;
      }
    }
    return false;
  };

  const nodeHasAccessibleName = (
    node: ts.JsxElement | ts.JsxSelfClosingElement | ts.JsxFragment,
  ): boolean => {
    if (ts.isJsxFragment(node)) return hasAccessibleTextChild(node.children);
    const isElem = ts.isJsxElement(node);
    const tag = isElem
      ? node.openingElement.tagName.getText(sf)
      : node.tagName.getText(sf);
    const attrs = isElem ? node.openingElement.attributes : node.attributes;
    if (isAriaHiddenTrue(attrs)) return false;
    if (tag === "svg") return svgHasAccessibleName(node);
    if (tag === "img" || tag === "Image") {
      const altAttr = getAttr(attrs, "alt");
      if (!altAttr) return hasSpread(attrs);
      const val = staticString(altAttr);
      return val === null ? true : val.trim().length > 0;
    }
    if (tag.endsWith("Icon") && !isElem) {
      return Boolean(
        getAttr(attrs, "aria-label") ??
          getAttr(attrs, "aria-labelledby") ??
          getAttr(attrs, "title"),
      );
    }
    if (
      getAttr(attrs, "aria-label") ||
      getAttr(attrs, "aria-labelledby") ||
      getAttr(attrs, "title")
    ) {
      return true;
    }
    if (isElem) return hasAccessibleTextChild(node.children);
    if (/^[A-Z]/.test(tag)) return true;
    return false;
  };

  // Branch-aware simultaneous static `id` analyzer:
  // Siblings in JSX elements/fragments/arrays must have disjoint static IDs,
  // while mutually exclusive branches (`? :`, `||`, `??`, separate returns) do not collide.
  const collectSimultaneousIds = (node: ts.Node): Map<string, number> => {
    if (ts.isJsxElement(node)) {
      const myIds = new Map<string, number>();
      const idStr = staticString(getAttr(node.openingElement.attributes, "id"));
      if (idStr) myIds.set(idStr, lineOf(node));
      for (const child of node.children) {
        for (const [id, ln] of collectSimultaneousIds(child)) {
          const prevLine = myIds.get(id);
          if (prevLine !== undefined) {
            report.duplicateIds.push(
              `${relPath}:${prevLine} & :${ln} duplicate static id="${id}"`,
            );
          } else {
            myIds.set(id, ln);
          }
        }
      }
      return myIds;
    }
    if (ts.isJsxSelfClosingElement(node)) {
      const myIds = new Map<string, number>();
      const idStr = staticString(getAttr(node.attributes, "id"));
      if (idStr) myIds.set(idStr, lineOf(node));
      return myIds;
    }
    if (ts.isJsxFragment(node)) {
      const myIds = new Map<string, number>();
      for (const child of node.children) {
        for (const [id, ln] of collectSimultaneousIds(child)) {
          const prevLine = myIds.get(id);
          if (prevLine !== undefined) {
            report.duplicateIds.push(
              `${relPath}:${prevLine} & :${ln} duplicate static id="${id}"`,
            );
          } else {
            myIds.set(id, ln);
          }
        }
      }
      return myIds;
    }
    if (ts.isJsxExpression(node)) {
      return node.expression
        ? collectSimultaneousIds(node.expression)
        : new Map<string, number>();
    }
    if (ts.isParenthesizedExpression(node)) {
      return collectSimultaneousIds(node.expression);
    }
    if (ts.isConditionalExpression(node)) {
      const merged = new Map(collectSimultaneousIds(node.whenTrue));
      for (const [id, ln] of collectSimultaneousIds(node.whenFalse)) {
        if (!merged.has(id)) merged.set(id, ln);
      }
      return merged;
    }
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if (
        op === ts.SyntaxKind.BarBarToken ||
        op === ts.SyntaxKind.QuestionQuestionToken
      ) {
        const merged = new Map(collectSimultaneousIds(node.left));
        for (const [id, ln] of collectSimultaneousIds(node.right)) {
          if (!merged.has(id)) merged.set(id, ln);
        }
        return merged;
      }
      if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
        return collectSimultaneousIds(node.right);
      }
    }
    if (ts.isArrayLiteralExpression(node)) {
      const myIds = new Map<string, number>();
      for (const elem of node.elements) {
        for (const [id, ln] of collectSimultaneousIds(elem)) {
          const prevLine = myIds.get(id);
          if (prevLine !== undefined) {
            report.duplicateIds.push(
              `${relPath}:${prevLine} & :${ln} duplicate static id="${id}"`,
            );
          } else {
            myIds.set(id, ln);
          }
        }
      }
      return myIds;
    }
    return new Map();
  };

  const visit = (node: ts.Node, ctx: WalkContext): void => {
    if (ts.isReturnStatement(node) && node.expression) {
      collectSimultaneousIds(node.expression);
    } else if (ts.isArrowFunction(node) && !ts.isBlock(node.body)) {
      collectSimultaneousIds(node.body);
    }

    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const isElem = ts.isJsxElement(node);
      const tag = isElem
        ? node.openingElement.tagName.getText(sf)
        : node.tagName.getText(sf);
      const attrs = isElem ? node.openingElement.attributes : node.attributes;

      const interactive = isInteractive(tag, attrs);
      const ariaHidden = isAriaHiddenTrue(attrs);
      const spread = hasSpread(attrs);

      // 1. No nested interactive elements
      if (interactive && ctx.interactiveAncestor) {
        report.nestedInteractive.push(
          `${relPath}:${lineOf(node)} <${tag}> nested inside <${ctx.interactiveAncestor}>`,
        );
      }

      // 2. No icon-only or symbol-only interactive controls without accessible name
      if (LABELLED_CONTROLS.has(tag) && !spread) {
        const hasAttrName = Boolean(
          getAttr(attrs, "aria-label") ??
            getAttr(attrs, "aria-labelledby") ??
            getAttr(attrs, "title"),
        );
        if (!hasAttrName && (!isElem || !hasAccessibleTextChild(node.children))) {
          report.iconOnlyUnlabelled.push(
            `${relPath}:${lineOf(node)} <${tag}> lacks an accessible name`,
          );
        }
      }

      // 4. No aria-hidden="true" on focusable interactive elements
      if (
        INTERACTIVE_NATIVE.has(tag) &&
        !(tag === "input" && staticString(getAttr(attrs, "type")) === "hidden")
      ) {
        if (
          ariaHidden &&
          !isNegativeTabIndex(attrs) &&
          !getAttr(attrs, "disabled")
        ) {
          report.ariaHiddenFocusable.push(
            `${relPath}:${lineOf(node)} focusable <${tag}> has aria-hidden="true"`,
          );
        }
      }

      // 5. No unhidden decorative <svg> inside interactive controls
      if (
        tag === "svg" &&
        ctx.interactiveAncestor &&
        !ctx.inAriaHidden &&
        !ariaHidden &&
        !svgHasAccessibleName(node)
      ) {
        report.unhiddenSvgInControl.push(
          `${relPath}:${lineOf(node)} decorative <svg> inside <${ctx.interactiveAncestor}> missing aria-hidden="true"`,
        );
      }

      // 6. No empty or whitespace-only aria-label
      const ariaLabelAttr = getAttr(attrs, "aria-label");
      if (ariaLabelAttr) {
        const ariaLabelVal = staticString(ariaLabelAttr);
        if (ariaLabelVal !== null && ariaLabelVal.trim().length === 0) {
          report.emptyAriaLabel.push(
            `${relPath}:${lineOf(node)} <${tag}> has empty aria-label`,
          );
        }
      }

      // 7. No contradictory role + aria-live combinations
      const roleVal = staticString(getAttr(attrs, "role"));
      const liveVal = staticString(getAttr(attrs, "aria-live"));
      if (
        (roleVal === "alert" && liveVal === "polite") ||
        (roleVal === "status" && liveVal === "assertive")
      ) {
        report.contradictoryLive.push(
          `${relPath}:${lineOf(node)} <${tag}> has contradictory role="${roleVal}" + aria-live="${liveVal}"`,
        );
      }

      // 8. No clickable non-interactive HTML elements without keyboard handler
      if (
        NON_INTERACTIVE_HTML.has(tag) &&
        getAttr(attrs, "onClick") &&
        !spread
      ) {
        const hasKeyboard = Boolean(
          getAttr(attrs, "onKeyDown") ??
            getAttr(attrs, "onKeyUp") ??
            getAttr(attrs, "onKeyPress"),
        );
        const isPresentational =
          roleVal === "presentation" || roleVal === "none";
        if (!hasKeyboard && !isPresentational) {
          report.clickableNonInteractive.push(
            `${relPath}:${lineOf(node)} clickable <${tag}> missing keyboard handler`,
          );
        }
      }

      // 9. No <img> missing alt; no <iframe> missing title/aria-label
      if (tag === "img" && !spread && !getAttr(attrs, "alt")) {
        report.imgIframeMissingAltTitle.push(
          `${relPath}:${lineOf(node)} <img> missing alt attribute`,
        );
      }
      if (
        tag === "iframe" &&
        !spread &&
        !getAttr(attrs, "title") &&
        !getAttr(attrs, "aria-label") &&
        !getAttr(attrs, "aria-labelledby")
      ) {
        report.imgIframeMissingAltTitle.push(
          `${relPath}:${lineOf(node)} <iframe> missing title or aria-label`,
        );
      }

      // 10. No <p> or <div> block flow elements nested inside native <button>
      if (ctx.inNativeButton && (tag === "p" || tag === "div")) {
        report.blockInButton.push(
          `${relPath}:${lineOf(node)} <${tag}> nested inside <button>`,
        );
      }

      // 11. No target="_blank" link missing noopener in rel
      if (
        (tag === "a" || tag === "Link") &&
        staticString(getAttr(attrs, "target")) === "_blank" &&
        !spread
      ) {
        const relAttr = getAttr(attrs, "rel");
        if (!relAttr) {
          report.blankTargetMissingNoopener.push(
            `${relPath}:${lineOf(node)} <${tag} target="_blank"> missing rel="noopener noreferrer"`,
          );
        } else {
          const relVal = staticString(relAttr);
          if (relVal !== null && !/\bnoopener\b/i.test(relVal)) {
            report.blankTargetMissingNoopener.push(
              `${relPath}:${lineOf(node)} <${tag} target="_blank" rel="${relVal}"> missing noopener`,
            );
          }
        }
      }

      // 12. No non-submit <button onClick={...}> missing explicit type
      if (
        tag === "button" &&
        !spread &&
        getAttr(attrs, "onClick") &&
        !getAttr(attrs, "type")
      ) {
        report.buttonOnClickMissingType.push(
          `${relPath}:${lineOf(node)} <button onClick={...}> missing explicit type attribute`,
        );
      }

      // Attribute expressions do not inherit JSX child ancestry.
      for (const prop of attrs.properties) {
        visit(prop, ROOT_CTX);
      }
      if (isElem) {
        const nextCtx: WalkContext = {
          interactiveAncestor: interactive ? tag : ctx.interactiveAncestor,
          inAriaHidden: ctx.inAriaHidden || ariaHidden,
          inNativeButton: tag === "button" ? true : ctx.inNativeButton,
        };
        for (const child of node.children) {
          visit(child, nextCtx);
        }
      }
      return;
    }

    ts.forEachChild(node, (child) => visit(child, ctx));
  };

  visit(sf, ROOT_CTX);
}

const APP_TSX_FILES = walkAppTsxFiles(APP_ROOT);
const APP_REPORT = createEmptyReport();
for (const absPath of APP_TSX_FILES) {
  const relPath = path.relative(REPO_ROOT, absPath).replaceAll("\\", "/");
  auditTsxSource(relPath, readFileSync(absPath, "utf8"), APP_REPORT);
}

describe("static JSX accessibility guardrails across src/app", () => {
  it("scans all production TSX modules under src/app", () => {
    expect(APP_TSX_FILES.length).toBeGreaterThan(200);
  });

  it("verifies every guardrail rule catches its targeted anti-pattern on synthetic TSX", () => {
    const sample = `
      export function Broken({ open }: { open: boolean }) {
        return (
          <section>
            <button type="button"><a href="/x">Nested</a></button>
            <button type="button">×</button>
            <div><span id="dup">A</span><span id="dup">B</span></div>
            <div>{open ? <span id="ok">A</span> : <span id="ok">B</span>}</div>
            <button type="button" aria-hidden="true">Hidden focusable</button>
            <button type="button" aria-label="Edit"><svg><path d="M0 0" /></svg></button>
            <button type="button" aria-label="   ">Blank label</button>
            <div role="alert" aria-live="polite">Conflict</div>
            <div onClick={() => undefined}>Clickable div</div>
            <img src="/a.png" />
            <iframe src="/embed" />
            <button type="button"><p>Block in button</p></button>
            <a href="https://example.com" target="_blank" rel="noreferrer">External</a>
            <button onClick={() => undefined}>Implicit submit</button>
          </section>
        );
      }
    `;
    const report = createEmptyReport();
    auditTsxSource("synthetic.tsx", sample, report);

    expect(report.nestedInteractive).toHaveLength(1);
    expect(report.iconOnlyUnlabelled).toHaveLength(1);
    expect(report.duplicateIds).toHaveLength(1);
    expect(report.ariaHiddenFocusable).toHaveLength(1);
    expect(report.unhiddenSvgInControl).toHaveLength(1);
    expect(report.emptyAriaLabel).toHaveLength(1);
    expect(report.contradictoryLive).toHaveLength(1);
    expect(report.clickableNonInteractive).toHaveLength(1);
    expect(report.imgIframeMissingAltTitle).toHaveLength(2);
    expect(report.blockInButton).toHaveLength(1);
    expect(report.blankTargetMissingNoopener).toHaveLength(1);
    expect(report.buttonOnClickMissingType).toHaveLength(1);
  });

  it("1. forbids nested interactive elements", () => {
    expect(APP_REPORT.nestedInteractive).toEqual([]);
  });

  it("2. forbids icon-only or symbol-only buttons and links without an accessible name", () => {
    expect(APP_REPORT.iconOnlyUnlabelled).toEqual([]);
  });

  it("3. forbids simultaneous duplicate static id attributes in the same render tree", () => {
    expect(APP_REPORT.duplicateIds).toEqual([]);
  });

  it("4. forbids aria-hidden='true' on focusable interactive elements", () => {
    expect(APP_REPORT.ariaHiddenFocusable).toEqual([]);
  });

  it("5. forbids unhidden decorative <svg> elements inside interactive controls", () => {
    expect(APP_REPORT.unhiddenSvgInControl).toEqual([]);
  });

  it("6. forbids empty or whitespace-only aria-label attributes", () => {
    expect(APP_REPORT.emptyAriaLabel).toEqual([]);
  });

  it("7. forbids contradictory role and aria-live combinations", () => {
    expect(APP_REPORT.contradictoryLive).toEqual([]);
  });

  it("8. forbids clickable non-interactive HTML elements without keyboard handlers", () => {
    expect(APP_REPORT.clickableNonInteractive).toEqual([]);
  });

  it("9. forbids <img> missing alt and <iframe> missing title or aria-label", () => {
    expect(APP_REPORT.imgIframeMissingAltTitle).toEqual([]);
  });

  it("10. forbids <p> or <div> block flow elements nested inside <button>", () => {
    expect(APP_REPORT.blockInButton).toEqual([]);
  });

  it("11. forbids target='_blank' links missing noopener in rel", () => {
    expect(APP_REPORT.blankTargetMissingNoopener).toEqual([]);
  });

  it("12. forbids <button onClick={...}> missing explicit type attribute", () => {
    expect(APP_REPORT.buttonOnClickMissingType).toEqual([]);
  });
});
