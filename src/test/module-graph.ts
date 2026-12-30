import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export type ModuleDirective = "use client" | "use server" | null;

export interface ParsedModule {
  src: string;
  directive: ModuleDirective;
  runtimeTargets: string[];
  strippedCode?: string;
}

export interface ModuleGraphOptions {
  /** Also extract `import x = require("...")` module references. Default `false`. */
  includeImportEquals?: boolean;
  /** Also extract literal `require("...")` call expressions. Default `false`. */
  includeRequire?: boolean;
  /** Additional root-relative specifier prefixes (e.g. `["src/", "messages/"]` for `baseUrl: "."`). */
  rootRelativePrefixes?: readonly string[];
  /** Include `.js`/`.jsx`/`.mjs`/`.cjs`/`.json` and `.js`→`.ts`/`.tsx` fallback candidates. Default `false`. */
  includeJsAndJsonExtensions?: boolean;
}

const REPO_ROOT = path.resolve(
  fileURLToPath(new URL("../..", import.meta.url)),
);

const DYNAMIC_IMPORT_RE =
  /\bimport(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\r\n\u2028\u2029]*(?:\r\n|[\r\n\u2028\u2029]|$))*\(/;
// Conservative token prefilter so optional/generic calls (`require?.("./a")`,
// `require<T>("./a")`) always reach the real TypeScript AST walker.
const REQUIRE_TOKEN_RE = /\brequire\b/;

const SCRIPT_FILE_RE = /\.(ts|tsx|js|jsx|mjs|cjs)$/;

function scriptKindFor(filePath: string): ts.ScriptKind {
  if (filePath.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (filePath.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (filePath.endsWith(".ts")) return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

/**
 * Inspect leading directive prologue statements for `"use client"` or `"use server"`.
 * More reliable than fixed-byte regex slices when leading license/JSDoc comments exist.
 */
export function getModuleDirective(sf: ts.SourceFile): ModuleDirective {
  for (const stmt of sf.statements) {
    if (ts.isExpressionStatement(stmt) && ts.isStringLiteral(stmt.expression)) {
      const value = stmt.expression.text;
      if (value === "use client" || value === "use server") return value;
      continue;
    }
    break;
  }
  return null;
}

/**
 * Returns `true` when an `ImportDeclaration` carries no runtime bindings
 * (`import type ...` or `import { type A, type B } from ...`).
 * Preserves bare side-effect imports (`import "./mod"`) and empty named imports
 * (`import {} from "./mod"`).
 */
export function isTypeOnlyImportDeclaration(
  node: ts.ImportDeclaration,
): boolean {
  const clause = node.importClause;
  if (!clause) return false;
  if (clause.isTypeOnly) return true;
  if (clause.name) return false;
  if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
    return (
      clause.namedBindings.elements.length > 0 &&
      clause.namedBindings.elements.every((el) => el.isTypeOnly)
    );
  }
  return false;
}

/**
 * Returns `true` when an `ExportDeclaration` carries no runtime exports
 * (`export type ...` or `export { type A, type B } from ...`).
 * Preserves wildcard (`export * from "./mod"`) and empty named re-exports (`export {} from "./mod"`).
 */
export function isTypeOnlyExportDeclaration(
  node: ts.ExportDeclaration,
): boolean {
  if (node.isTypeOnly) return true;
  if (node.exportClause && ts.isNamedExports(node.exportClause)) {
    return (
      node.exportClause.elements.length > 0 &&
      node.exportClause.elements.every((el) => el.isTypeOnly)
    );
  }
  return false;
}

function collectTopLevelSpecifier(
  node: ts.Node,
  specifiers: string[],
  includeImportEquals: boolean,
): boolean {
  if (ts.isImportDeclaration(node)) {
    if (
      !isTypeOnlyImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    }
    return true;
  }
  if (ts.isExportDeclaration(node)) {
    if (
      !isTypeOnlyExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    }
    return true;
  }
  if (includeImportEquals && ts.isImportEqualsDeclaration(node)) {
    if (
      !node.isTypeOnly &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      specifiers.push(node.moduleReference.expression.text);
    }
    return true;
  }
  return false;
}

/**
 * Extract runtime module specifiers via TypeScript's AST.
 *
 * Skips full-tree AST traversal unless the source text could contain a dynamic
 * `import(...)` (or `require(...)` when `includeRequire` is enabled), inspecting
 * only top-level `sf.statements` on the common path.
 */
export function extractRuntimeImportSpecifiers(
  sf: ts.SourceFile,
  source: string,
  options: Pick<
    ModuleGraphOptions,
    "includeImportEquals" | "includeRequire"
  > = {},
): string[] {
  const includeImportEquals = options.includeImportEquals ?? false;
  const includeRequire = options.includeRequire ?? false;
  const specifiers: string[] = [];

  const needsFullWalk =
    DYNAMIC_IMPORT_RE.test(source) ||
    (includeRequire && REQUIRE_TOKEN_RE.test(source));

  if (!needsFullWalk) {
    for (const stmt of sf.statements) {
      collectTopLevelSpecifier(stmt, specifiers, includeImportEquals);
    }
    return specifiers;
  }

  const visit = (node: ts.Node) => {
    if (collectTopLevelSpecifier(node, specifiers, includeImportEquals)) return;
    if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const arg = node.arguments[0]!;
      if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
        const isDynamicImport =
          node.expression.kind === ts.SyntaxKind.ImportKeyword;
        const isRequireCall =
          includeRequire &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === "require";
        if (isDynamicImport || isRequireCall) {
          specifiers.push(arg.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return specifiers;
}

/**
 * Strips line and block comments while preserving string/template literals so
 * lightweight regex scanners never match example calls inside comments.
 */
export function stripJsComments(source: string): string {
  return source.replace(
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    (match, literal: string | undefined) => literal ?? "",
  );
}

/**
 * Per-`rootDir` cache of directory file listings, resolved local import edges,
 * and parsed TypeScript AST metadata. Reuse via `getCachedModuleGraph()` so
 * repo-wide static guardrail tests share a single pass over source files without
 * cross-contaminating isolated synthetic temp-dir fixtures.
 */
export class ModuleGraphCache {
  private readonly dirFiles = new Map<string, Set<string> | null>();
  private readonly resolvedImports = new Map<string, string | null>();
  private readonly modules = new Map<string, ParsedModule>();
  private readonly normalizedRoot: string;
  private readonly includeImportEquals: boolean;
  private readonly includeRequire: boolean;
  private readonly rootRelativePrefixes: readonly string[];
  private readonly includeJsAndJsonExtensions: boolean;

  constructor(rootDir: string, options: ModuleGraphOptions = {}) {
    this.normalizedRoot = path.resolve(rootDir);
    this.includeImportEquals = options.includeImportEquals ?? false;
    this.includeRequire = options.includeRequire ?? false;
    this.rootRelativePrefixes = options.rootRelativePrefixes ?? [];
    this.includeJsAndJsonExtensions =
      options.includeJsAndJsonExtensions ?? false;
  }

  isFile(absPath: string): boolean {
    const resolved = path.resolve(absPath);
    const dir = path.dirname(resolved);
    const name = path.basename(resolved);
    let files = this.dirFiles.get(dir);
    if (files === undefined) {
      try {
        files = new Set<string>();
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.isFile()) {
            files.add(entry.name);
          } else if (entry.isSymbolicLink()) {
            try {
              if (fs.statSync(path.join(dir, entry.name)).isFile()) {
                files.add(entry.name);
              }
            } catch {
              // Ignore broken symlinks without invalidating sibling entries.
            }
          }
        }
      } catch {
        files = null;
      }
      this.dirFiles.set(dir, files);
    }
    return files?.has(name) ?? false;
  }

  resolveImport(fromFile: string, spec: string): string | null {
    const cacheKey = `${fromFile}\0${spec}`;
    const cached = this.resolvedImports.get(cacheKey);
    if (cached !== undefined) return cached;

    let baseRel: string;
    if (spec.startsWith("~/")) {
      baseRel = path.posix.normalize(`src/${spec.slice(2)}`);
    } else if (spec.startsWith(".")) {
      baseRel = path.posix.normalize(
        path.posix.join(
          path.posix.dirname(fromFile.replaceAll("\\", "/")),
          spec,
        ),
      );
    } else if (
      this.rootRelativePrefixes.some((prefix) => spec.startsWith(prefix))
    ) {
      baseRel = path.posix.normalize(spec);
    } else {
      this.resolvedImports.set(cacheKey, null);
      return null;
    }

    const trimmedBase = baseRel.replace(/\/+$/, "");
    const candidates = this.includeJsAndJsonExtensions
      ? (() => {
          const withoutJsExt = trimmedBase.replace(/\.(js|jsx|mjs|cjs)$/, "");
          return [
            trimmedBase,
            `${trimmedBase}.ts`,
            `${trimmedBase}.tsx`,
            `${trimmedBase}.js`,
            `${trimmedBase}.jsx`,
            `${trimmedBase}.mjs`,
            `${trimmedBase}.cjs`,
            `${trimmedBase}.json`,
            `${trimmedBase}/index.ts`,
            `${trimmedBase}/index.tsx`,
            `${trimmedBase}/index.js`,
            `${trimmedBase}/index.jsx`,
            `${trimmedBase}/index.mjs`,
            ...(withoutJsExt !== trimmedBase
              ? [`${withoutJsExt}.ts`, `${withoutJsExt}.tsx`]
              : []),
          ];
        })()
      : [
          trimmedBase,
          `${trimmedBase}.ts`,
          `${trimmedBase}.tsx`,
          `${trimmedBase}/index.ts`,
          `${trimmedBase}/index.tsx`,
        ];

    for (const candidate of candidates) {
      const abs = path.resolve(this.normalizedRoot, candidate);
      const rel = path.relative(this.normalizedRoot, abs).replaceAll("\\", "/");
      if (rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) {
        continue;
      }
      if (this.isFile(abs)) {
        this.resolvedImports.set(cacheKey, rel);
        return rel;
      }
    }

    this.resolvedImports.set(cacheKey, null);
    return null;
  }

  getModule(file: string): ParsedModule {
    const normalizedFile = file.replaceAll("\\", "/");
    const cached = this.modules.get(normalizedFile);
    if (cached) return cached;

    if (!SCRIPT_FILE_RE.test(normalizedFile)) {
      const nonScript: ParsedModule = {
        src: "",
        directive: null,
        runtimeTargets: [],
      };
      this.modules.set(normalizedFile, nonScript);
      return nonScript;
    }

    const src = fs.readFileSync(
      path.join(this.normalizedRoot, normalizedFile),
      "utf8",
    );
    const sf = ts.createSourceFile(
      normalizedFile,
      src,
      ts.ScriptTarget.Latest,
      false,
      scriptKindFor(normalizedFile),
    );
    const directive = getModuleDirective(sf);
    const runtimeTargets: string[] = [];
    for (const spec of extractRuntimeImportSpecifiers(sf, src, {
      includeImportEquals: this.includeImportEquals,
      includeRequire: this.includeRequire,
    })) {
      const target = this.resolveImport(normalizedFile, spec);
      if (target) runtimeTargets.push(target);
    }

    const parsed: ParsedModule = { src, directive, runtimeTargets };
    this.modules.set(normalizedFile, parsed);
    return parsed;
  }

  getStrippedCode(file: string): string {
    const mod = this.getModule(file);
    mod.strippedCode ??= stripJsComments(mod.src);
    return mod.strippedCode;
  }
}

const repoGraphCaches = new Map<string, ModuleGraphCache>();

/**
 * Returns a process-cached `ModuleGraphCache` for the repository root (keyed by
 * resolution/extraction options), or a fresh isolated instance for any synthetic
 * temp directory fixture.
 */
export function getCachedModuleGraph(
  rootDir: string = REPO_ROOT,
  options: ModuleGraphOptions = {},
): ModuleGraphCache {
  const normalizedRoot = path.resolve(rootDir);
  if (normalizedRoot !== REPO_ROOT) {
    return new ModuleGraphCache(normalizedRoot, options);
  }
  const key = JSON.stringify({
    includeImportEquals: options.includeImportEquals ?? false,
    includeRequire: options.includeRequire ?? false,
    rootRelativePrefixes: [
      ...new Set(options.rootRelativePrefixes ?? []),
    ].sort(),
    includeJsAndJsonExtensions: options.includeJsAndJsonExtensions ?? false,
  });
  let cache = repoGraphCaches.get(key);
  if (!cache) {
    cache = new ModuleGraphCache(normalizedRoot, options);
    repoGraphCaches.set(key, cache);
  }
  return cache;
}
