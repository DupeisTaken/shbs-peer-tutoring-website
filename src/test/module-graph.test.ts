import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  extractRuntimeImportSpecifiers,
  getCachedModuleGraph,
  getModuleDirective,
  isTypeOnlyImportDeclaration,
  stripJsComments,
} from "./module-graph";

const REPO_ROOT = path.resolve(
  fileURLToPath(new URL("../..", import.meta.url)),
);
const SRC_ROOT = path.join(REPO_ROOT, "src");

function parseSource(source: string, fileName = "fixture.tsx"): ts.SourceFile {
  return ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, false);
}

function walkTestFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTestFiles(abs, out);
    } else if (/\.test\.tsx?$/.test(entry.name)) {
      out.push(abs);
    }
  }
  return out;
}

function readTimeoutFromOptionsObject(
  obj: ts.ObjectLiteralExpression,
): number | null {
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const propName = ts.isIdentifier(prop.name)
      ? prop.name.text
      : ts.isStringLiteral(prop.name)
        ? prop.name.text
        : null;
    if (propName === "timeout" && ts.isNumericLiteral(prop.initializer)) {
      return Number(prop.initializer.text);
    }
  }
  return null;
}

/**
 * Reads an explicit Vitest 4 timeout from a test or hook call expression:
 * - Tests: `it(name, fn, 15_000)` or `it(name, { timeout: 15_000 }, fn)`
 *   (also accepts quoted `{ "timeout": 15_000 }`; rejects the removed Vitest 3
 *   third-argument options object).
 * - Hooks: `beforeAll(fn, 15_000)` / `beforeEach(fn, 15_000)`.
 */
function readExplicitVitestTimeoutMs(
  call: ts.CallExpression,
  kind: "test" | "hook",
): number | null {
  if (kind === "hook") {
    const secondArg = call.arguments[1];
    return secondArg && ts.isNumericLiteral(secondArg)
      ? Number(secondArg.text)
      : null;
  }
  const thirdArg = call.arguments[2];
  if (thirdArg && ts.isNumericLiteral(thirdArg)) {
    return Number(thirdArg.text);
  }
  const secondArg = call.arguments[1];
  if (secondArg && ts.isObjectLiteralExpression(secondArg)) {
    return readTimeoutFromOptionsObject(secondArg);
  }
  return null;
}

/** Classify Vitest test (`it`, `test`, `it.concurrent`, `it.each(...)`, etc.) and lifecycle hooks. */
function classifyVitestRegistration(
  call: ts.CallExpression,
): "test" | "hook" | null {
  let expr: ts.Expression = call.expression;
  // Unwrap curried registrations such as `it.each(cases)(...)`, `it.skipIf(cond)(...)`.
  if (ts.isCallExpression(expr)) {
    expr = expr.expression;
  }
  while (ts.isPropertyAccessExpression(expr)) {
    expr = expr.expression;
  }
  if (!ts.isIdentifier(expr)) return null;
  if (expr.text === "it" || expr.text === "test") return "test";
  if (expr.text === "beforeAll" || expr.text === "beforeEach") return "hook";
  return null;
}

interface LocalFnProfile {
  doesAstParse: boolean;
  doesDirWalk: boolean;
  doesGraphLoop: boolean;
  callsTempDir: boolean;
  calls: Set<string>;
}

function inspectBodyProfile(root: ts.Node, sf: ts.SourceFile): LocalFnProfile {
  let doesAstParse = false;
  let doesDirWalk = false;
  let usesCachedGraph = false;
  let hasLoop = false;
  let callsTempDir = false;
  const calls = new Set<string>();

  const scan = (node: ts.Node) => {
    if (
      ts.isForStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node)
    ) {
      hasLoop = true;
    }
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      const calleeText = expr.getText(sf);
      if (ts.isIdentifier(expr)) {
        calls.add(expr.text);
      }
      if (
        calleeText === "ts.createSourceFile" ||
        calleeText === "createSourceFile"
      ) {
        doesAstParse = true;
      }
      if (
        calleeText === "getCachedModuleGraph" ||
        calleeText === "collectReachableClientModules" ||
        calleeText === "collectClientNamespaces"
      ) {
        usesCachedGraph = true;
      }
      if (
        calleeText === "readdirSync" ||
        calleeText === "fs.readdirSync" ||
        calleeText.endsWith(".readdirSync")
      ) {
        doesDirWalk = true;
      }
      if (
        calleeText === "mkdtempSync" ||
        calleeText === "fs.mkdtempSync" ||
        calleeText.endsWith(".mkdtempSync")
      ) {
        callsTempDir = true;
      }
    }
    ts.forEachChild(node, scan);
  };
  scan(root);

  return {
    doesAstParse: doesAstParse || usesCachedGraph,
    doesDirWalk,
    doesGraphLoop: usesCachedGraph && hasLoop,
    callsTempDir,
    calls,
  };
}

/**
 * Finds `it`/`test` (including modifiers like `it.concurrent` and `it.each(...)`)
 * and `beforeAll`/`beforeEach` hooks that transitively execute a repo-wide AST
 * or module-graph scan without declaring an explicit `>= 10_000ms` timeout.
 */
function findUnboundedRepoWideAstTests(
  relPath: string,
  source: string,
): string[] {
  const sf = ts.createSourceFile(
    relPath,
    source,
    ts.ScriptTarget.Latest,
    false,
    relPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

  // Collect local helper profiles so scans delegated to arbitrarily named helpers are tracked.
  const fnProfiles = new Map<string, LocalFnProfile>();
  const collectHelpers = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      fnProfiles.set(node.name.text, inspectBodyProfile(node.body, sf));
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) ||
        ts.isFunctionExpression(node.initializer))
    ) {
      fnProfiles.set(
        node.name.text,
        inspectBodyProfile(node.initializer.body, sf),
      );
    }
    ts.forEachChild(node, collectHelpers);
  };
  collectHelpers(sf);

  // Fixed-point propagation across local helper calls.
  let changed = true;
  while (changed) {
    changed = false;
    for (const profile of fnProfiles.values()) {
      for (const calleeName of profile.calls) {
        const target = fnProfiles.get(calleeName);
        if (!target) continue;
        if (target.doesAstParse && !profile.doesAstParse) {
          profile.doesAstParse = true;
          changed = true;
        }
        if (target.doesDirWalk && !profile.doesDirWalk) {
          profile.doesDirWalk = true;
          changed = true;
        }
        if (target.doesGraphLoop && !profile.doesGraphLoop) {
          profile.doesGraphLoop = true;
          changed = true;
        }
      }
    }
  }

  const profileRunsRepoWideAstScan = (profile: LocalFnProfile): boolean => {
    if (profile.callsTempDir && !profile.doesDirWalk) return false;
    return (
      profile.doesAstParse && (profile.doesDirWalk || profile.doesGraphLoop)
    );
  };

  const callbackRunsRepoWideAstScan = (callback: ts.Expression): boolean => {
    if (ts.isIdentifier(callback)) {
      const target = fnProfiles.get(callback.text);
      return target ? profileRunsRepoWideAstScan(target) : false;
    }
    if (!ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback)) {
      return false;
    }
    const direct = inspectBodyProfile(callback.body, sf);
    let doesAstParse = direct.doesAstParse;
    let doesDirWalk = direct.doesDirWalk;
    let doesGraphLoop = direct.doesGraphLoop;
    for (const calleeName of direct.calls) {
      const target = fnProfiles.get(calleeName);
      if (!target) continue;
      if (target.doesAstParse) doesAstParse = true;
      if (target.doesDirWalk) doesDirWalk = true;
      if (target.doesGraphLoop) doesGraphLoop = true;
    }
    // Synthetic isolated temp-dir fixtures run over a handful of files unless
    // they also walk the repo directly.
    if (direct.callsTempDir && !direct.doesDirWalk) return false;
    return doesAstParse && (doesDirWalk || doesGraphLoop);
  };

  const violations: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const kind = classifyVitestRegistration(node);
      if (kind !== null) {
        const callback =
          kind === "hook"
            ? node.arguments[0]
            : node.arguments[1] &&
                ts.isObjectLiteralExpression(node.arguments[1])
              ? node.arguments[2]
              : node.arguments[1];
        if (callback && callbackRunsRepoWideAstScan(callback)) {
          const timeoutMs = readExplicitVitestTimeoutMs(node, kind);
          if (timeoutMs === null || timeoutMs < 10_000) {
            const label =
              kind === "hook"
                ? node.expression.getText(sf)
                : node.arguments[0] && ts.isStringLiteral(node.arguments[0])
                  ? node.arguments[0].text
                  : "<dynamic>";
            const { line } = sf.getLineAndCharacterOfPosition(
              node.getStart(sf),
            );
            violations.push(
              `${relPath}:${line + 1} "${label}" (timeout=${timeoutMs ?? "default"}ms; expected >= 10_000ms)`,
            );
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

/**
 * AST-based detector for test files that hand-roll a TypeScript AST import-graph
 * walker instead of reusing `src/test/module-graph.ts`. Ignores comments and
 * single-file non-graph import inspections.
 */
function isDuplicateImportGraphWalker(
  relPath: string,
  source: string,
): boolean {
  const sf = ts.createSourceFile(
    relPath,
    source,
    ts.ScriptTarget.Latest,
    false,
    relPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

  let importsSharedModuleGraph = false;
  let callsCreateSourceFile = false;
  let checksImportDecl = false;
  let readsModuleSpecifier = false;
  let walksFilesystem = false;

  const visit = (node: ts.Node) => {
    if (
      ts.isImportDeclaration(node) &&
      !isTypeOnlyImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      /(?:^|\/)module-graph(?:\.ts)?$/.test(node.moduleSpecifier.text)
    ) {
      importsSharedModuleGraph = true;
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(sf);
      if (callee === "ts.createSourceFile" || callee === "createSourceFile") {
        callsCreateSourceFile = true;
      }
      if (
        callee === "ts.isImportDeclaration" ||
        callee === "isImportDeclaration"
      ) {
        checksImportDecl = true;
      }
      if (
        callee === "readdirSync" ||
        callee === "fs.readdirSync" ||
        callee === "statSync" ||
        callee === "fs.statSync"
      ) {
        walksFilesystem = true;
      }
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === "moduleSpecifier"
    ) {
      readsModuleSpecifier = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  return (
    !importsSharedModuleGraph &&
    callsCreateSourceFile &&
    checksImportDecl &&
    readsModuleSpecifier &&
    walksFilesystem
  );
}

describe("shared module-graph test fixture", () => {
  it("detects directives past long leading comments and ignores non-prologue literals", () => {
    const longComment = `/* ${"x".repeat(300)} */\n"use strict";\n"use client";\nexport const x = 1;\n`;
    expect(getModuleDirective(parseSource(longComment))).toBe("use client");

    expect(
      getModuleDirective(
        parseSource('"use server";\nexport async function a() {}'),
      ),
    ).toBe("use server");

    expect(
      getModuleDirective(parseSource('export const x = 1;\n"use client";\n')),
    ).toBeNull();
  });

  it("extracts runtime imports/exports accurately across static, inline-type, dynamic, and require forms", () => {
    const source = [
      'import type { TypeOnly } from "./type-only";',
      'import { type InlineTypeA, type InlineTypeB } from "./inline-type";',
      'import { type MixedType, runtimeVal } from "./mixed";',
      'import DefaultVal, { type DefaultInline } from "./default-plus-type";',
      'import "./side-effect";',
      'import {} from "./empty-named";',
      'export type { ExportTypeOnly } from "./export-type";',
      'export { type ExportInline } from "./export-inline-type";',
      'export { realExport } from "./export-runtime";',
      'export * from "./export-star";',
      'export * as ns from "./export-ns";',
      'import eqMod = require("./import-equals");',
      'export const lazy = () => import /* comment */ ("./dyn-comment");',
      "export const tmpl = () => import(`./dyn-template`);",
      '/* import("./in-comment") require("./in-comment-req") */',
      'const req = require("./cjs-req");',
      "void runtimeVal; void DefaultVal; void eqMod; void req;",
    ].join("\n");

    const sf = parseSource(source, "sample.ts");
    expect(extractRuntimeImportSpecifiers(sf, source)).toEqual([
      "./mixed",
      "./default-plus-type",
      "./side-effect",
      "./empty-named",
      "./export-runtime",
      "./export-star",
      "./export-ns",
      "./dyn-comment",
      "./dyn-template",
    ]);

    const withCjs = extractRuntimeImportSpecifiers(sf, source, {
      includeImportEquals: true,
      includeRequire: true,
    });
    expect(withCjs).toContain("./import-equals");
    expect(withCjs).toContain("./cjs-req");
    expect(withCjs).not.toContain("./in-comment");
    expect(withCjs).not.toContain("./in-comment-req");
  });

  it("handles isolated dynamic-import comment terminators and optional/generic require calls independently", () => {
    // Test each line terminator independently between `import` and `(` so one
    // dynamic import cannot mask a prefilter miss on another.
    for (const [label, source] of [
      ["bare CR", "export const a = () => import // c\r('./dyn-cr');"],
      ["U+2028 LS", "export const a = () => import // c\u2028('./dyn-ls');"],
      ["U+2029 PS", "export const a = () => import // c\u2029('./dyn-ps');"],
      ["block comment", "export const a = () => import /* c */ ('./dyn-blk');"],
    ] as const) {
      const specs = extractRuntimeImportSpecifiers(
        parseSource(source, "dyn.ts"),
        source,
      );
      expect(specs, label).toHaveLength(1);
    }

    // Isolated optional-chaining and generic `require` calls with no other triggers.
    for (const [label, source, expected] of [
      ["optional require", 'const a = require?.("./opt-req");', "./opt-req"],
      [
        "generic require",
        'const a = require<unknown>("./gen-req");',
        "./gen-req",
      ],
    ] as const) {
      const specs = extractRuntimeImportSpecifiers(
        parseSource(source, "req.ts"),
        source,
        { includeRequire: true },
      );
      expect(specs, label).toEqual([expected]);
    }
  });

  it("caches repo-root graphs by canonical options, isolates temp directories, blocks root escapes, and tolerates broken symlinks", () => {
    const repoA = getCachedModuleGraph(REPO_ROOT, {
      rootRelativePrefixes: ["src/", "messages/"],
    });
    const repoB = getCachedModuleGraph(REPO_ROOT, {
      rootRelativePrefixes: ["messages/", "src/", "src/"],
    });
    const repoWithCjs = getCachedModuleGraph(REPO_ROOT, {
      includeRequire: true,
    });
    expect(repoA).toBe(repoB);
    expect(repoA).not.toBe(repoWithCjs);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shbs-module-graph-"));
    try {
      fs.mkdirSync(path.join(dir, "src/sub"), { recursive: true });
      fs.mkdirSync(path.join(dir, "messages"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, "src/entry.ts"),
        [
          'import { a } from "./sub/";',
          'import { b } from "./sub/helper.js";',
          'import msg from "messages/en.json";',
          'import escape from "../../outside";',
          "export const v = [a, b, msg, escape];",
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(dir, "src/sub/index.ts"),
        "export const a = 1;\n",
      );
      fs.writeFileSync(
        path.join(dir, "src/sub/helper.tsx"),
        "export const b = 2;\n",
      );
      fs.writeFileSync(path.join(dir, "messages/en.json"), '{"ok":true}\n');

      // Attempt to add a broken symlink; skip gracefully if OS permissions disallow symlinks.
      try {
        fs.symlinkSync(
          path.join(dir, "src/sub/does-not-exist.ts"),
          path.join(dir, "src/sub/broken-link.ts"),
        );
      } catch {
        // Windows without Developer Mode / symlink privilege: skip broken-symlink creation.
      }

      const g1 = getCachedModuleGraph(dir, {
        rootRelativePrefixes: ["src/", "messages/"],
        includeJsAndJsonExtensions: true,
      });
      const g2 = getCachedModuleGraph(dir, {
        rootRelativePrefixes: ["src/", "messages/"],
        includeJsAndJsonExtensions: true,
      });
      expect(g1).not.toBe(g2);

      const entryMod = g1.getModule("src/entry.ts");
      expect(entryMod.runtimeTargets).toEqual([
        "src/sub/index.ts",
        "src/sub/helper.tsx",
        "messages/en.json",
      ]);
      expect(g1.getModule("messages/en.json")).toEqual({
        src: "",
        directive: null,
        runtimeTargets: [],
      });
      expect(
        stripJsComments(
          'const s = "// keep"; // drop\n/* drop */ const y = 1;',
        ),
      ).toBe('const s = "// keep"; \n const y = 1;');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates guardrail matchers across modifiers, helpers, hooks, options, and comment-bypass attempts", () => {
    const syntheticTimeoutFile = [
      'import { createSourceFile } from "typescript";',
      'import { readdirSync } from "node:fs";',
      'import { getCachedModuleGraph } from "./module-graph";',
      "function delegatedScan() { readdirSync('src'); createSourceFile('a.ts', '', 99, false); }",
      'it("missing timeout", () => { delegatedScan(); });',
      'it("too short", () => { delegatedScan(); }, 5_000);',
      'it("invalid vitest3 3rd-arg object", () => { delegatedScan(); }, { timeout: 15_000 });',
      'it.concurrent("concurrent missing", () => { delegatedScan(); });',
      'it.each([1])("each missing %i", () => { delegatedScan(); });',
      "beforeAll(() => { delegatedScan(); });",
      "beforeEach(() => { delegatedScan(); });",
      "beforeAll(delegatedScan);",
      'it("named callback missing", delegatedScan);',
      'it("ok numeric", () => { delegatedScan(); }, 15_000);',
      'it("ok named callback", delegatedScan, 15_000);',
      'it("ok options", { timeout: 15_000 }, () => { delegatedScan(); });',
      'it("ok quoted options", { "timeout": 15_000 }, () => { delegatedScan(); });',
      "beforeAll(() => { delegatedScan(); }, 15_000);",
      "beforeAll(delegatedScan, 15_000);",
      'it("single module lookup is not repo-wide", () => { getCachedModuleGraph().getModule("src/a.ts"); });',
    ].join("\n");

    const found = findUnboundedRepoWideAstTests(
      "synthetic.test.ts",
      syntheticTimeoutFile,
    );
    expect(found).toHaveLength(9);
    expect(
      found.map((line) => line.replace(/^synthetic\.test\.ts:\d+ /, "")),
    ).toEqual([
      '"missing timeout" (timeout=defaultms; expected >= 10_000ms)',
      '"too short" (timeout=5000ms; expected >= 10_000ms)',
      '"invalid vitest3 3rd-arg object" (timeout=defaultms; expected >= 10_000ms)',
      '"concurrent missing" (timeout=defaultms; expected >= 10_000ms)',
      '"each missing %i" (timeout=defaultms; expected >= 10_000ms)',
      '"beforeAll" (timeout=defaultms; expected >= 10_000ms)',
      '"beforeEach" (timeout=defaultms; expected >= 10_000ms)',
      '"beforeAll" (timeout=defaultms; expected >= 10_000ms)',
      '"named callback missing" (timeout=defaultms; expected >= 10_000ms)',
    ]);

    // Comments or type-only imports from module-graph must NOT suppress duplicate-walker detection.
    const commentedBypass = [
      'import ts from "typescript";',
      'import fs from "node:fs";',
      'import type { ModuleGraphCache } from "./module-graph";',
      "// getCachedModuleGraph",
      "export type T = ModuleGraphCache;",
      "function walk() { fs.readdirSync('src'); const sf = ts.createSourceFile('a.ts','',99,false); sf.statements.forEach(s => { if (ts.isImportDeclaration(s)) void s.moduleSpecifier; }); }",
    ].join("\n");
    expect(
      isDuplicateImportGraphWalker("bypass.test.ts", commentedBypass),
    ).toBe(true);

    // Single-file import AST inspection (even guarded by fs.existsSync) is allowed.
    const singleFileCheck = [
      'import ts from "typescript";',
      'import fs from "node:fs";',
      "if (fs.existsSync('a.ts')) { const sf = ts.createSourceFile('a.ts','',99,false); sf.statements.forEach(s => { if (ts.isImportDeclaration(s)) void s.moduleSpecifier; }); }",
    ].join("\n");
    expect(
      isDuplicateImportGraphWalker("single.test.ts", singleFileCheck),
    ).toBe(false);
  });

  it("enforces shared module-graph reuse and explicit timeouts on repo-wide AST-scanning tests", () => {
    const testFiles = walkTestFiles(SRC_ROOT);
    const duplicateImportGraphWalkers: string[] = [];
    const unboundedRepoAstTests: string[] = [];

    for (const absPath of testFiles) {
      const relPath = path.relative(REPO_ROOT, absPath).replaceAll("\\", "/");
      const source = fs.readFileSync(absPath, "utf8");
      const usesTsParse = source.includes("createSourceFile");
      const usesSharedGraph = source.includes("getCachedModuleGraph");
      if (!usesTsParse && !usesSharedGraph) continue;

      if (
        relPath !== "src/test/module-graph.test.ts" &&
        usesTsParse &&
        isDuplicateImportGraphWalker(relPath, source)
      ) {
        duplicateImportGraphWalkers.push(relPath);
      }

      unboundedRepoAstTests.push(
        ...findUnboundedRepoWideAstTests(relPath, source),
      );
    }

    expect(
      duplicateImportGraphWalkers,
      "Import-graph test suites must reuse src/test/module-graph.ts instead of hand-rolling uncached ts.createSourceFile walkers",
    ).toEqual([]);
    expect(
      unboundedRepoAstTests,
      "Repo-wide AST-scanning tests and hooks must hoist scans to module scope or pass an explicit >= 10_000ms timeout (prefer 15_000ms)",
    ).toEqual([]);
  }, 15_000);
});
