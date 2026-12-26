import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(
  fileURLToPath(new URL("../..", import.meta.url)),
);
const SRC_ROOT = path.join(REPO_ROOT, "src");
const SESSION_PLANNING_ROOT = path.join(SRC_ROOT, "server", "session-planning");
const SESSION_PLANNING_INDEX = "src/server/session-planning/index.ts";

/**
 * Known temporary client-boundary leaks that are tracked for removal.
 * Currently empty; any newly introduced client-boundary leak must be fixed rather than allowlisted.
 */
const KNOWN_TEMPORARY_LEAKS = new Set<string>([]);

/**
 * Dev-only `/ui-gallery` route (gated out in production by `src/app/ui-gallery/page.tsx`)
 * intentionally imports EN/ZH message catalogs directly to render synthetic component previews.
 */
const DEV_ONLY_GALLERY_MESSAGE_IMPORTS = new Set<string>([
  "src/app/ui-gallery/gallery.tsx -> messages/en.json",
  "src/app/ui-gallery/gallery.tsx -> messages/zh.json",
  "src/app/ui-gallery/recipes.tsx -> messages/en.json",
  "src/app/ui-gallery/recipes.tsx -> messages/zh.json",
]);

/**
 * Existing internal `session-planning/* -> ./index` runtime back-imports.
 * Currently empty; no sibling under `src/server/session-planning/` may import `./index`.
 */
const KNOWN_SESSION_PLANNING_INDEX_BACK_IMPORTS = new Set<string>([]);

type ModuleDirective = "use client" | "use server" | null;

type ParsedModule = {
  directive: ModuleDirective;
  runtimeImports: string[];
};

type RuntimeCliGraphFn = (
  root: string,
  entry: string,
) => { files: Set<string>; packages: Set<string> };

function toRepoRelative(absPath: string): string {
  return path.relative(REPO_ROOT, absPath).replaceAll("\\", "/");
}

function isTestFile(repoRelPath: string): boolean {
  return (
    /\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs)$/.test(repoRelPath) ||
    repoRelPath.startsWith("src/test/")
  );
}

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(fullPath, out);
    } else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name)) {
      const rel = toRepoRelative(fullPath);
      if (!isTestFile(rel)) out.push(rel);
    }
  }
  return out;
}

function scriptKindFor(repoRelPath: string): ts.ScriptKind {
  if (repoRelPath.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (repoRelPath.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (repoRelPath.endsWith(".ts")) return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

function getModuleDirective(sourceFile: ts.SourceFile): ModuleDirective {
  for (const stmt of sourceFile.statements) {
    if (ts.isExpressionStatement(stmt) && ts.isStringLiteral(stmt.expression)) {
      const value = stmt.expression.text;
      if (value === "use client" || value === "use server") return value;
      continue;
    }
    break;
  }
  return null;
}

function extractRuntimeSpecifiers(sourceFile: ts.SourceFile): string[] {
  const specifiers: string[] = [];

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node)) {
      if (ts.isStringLiteral(node.moduleSpecifier)) {
        const clause = node.importClause;
        if (!clause) {
          // Side-effect import: `import "./module"`
          specifiers.push(node.moduleSpecifier.text);
        } else if (!clause.isTypeOnly) {
          let hasRuntimeBinding = Boolean(clause.name);
          if (!hasRuntimeBinding && clause.namedBindings) {
            if (ts.isNamespaceImport(clause.namedBindings)) {
              hasRuntimeBinding = true;
            } else if (ts.isNamedImports(clause.namedBindings)) {
              // Under ESM and `verbatimModuleSyntax: true`, `import {} from "./mod"`
              // remains a runtime side-effect import.
              hasRuntimeBinding =
                clause.namedBindings.elements.length === 0 ||
                clause.namedBindings.elements.some(
                  (element) => !element.isTypeOnly,
                );
            }
          }
          if (hasRuntimeBinding) {
            specifiers.push(node.moduleSpecifier.text);
          }
        }
      }
      return;
    }

    if (ts.isExportDeclaration(node)) {
      if (
        !node.isTypeOnly &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        const clause = node.exportClause;
        if (!clause || ts.isNamespaceExport(clause)) {
          specifiers.push(node.moduleSpecifier.text);
        } else if (
          ts.isNamedExports(clause) &&
          (clause.elements.length === 0 ||
            clause.elements.some((element) => !element.isTypeOnly))
        ) {
          specifiers.push(node.moduleSpecifier.text);
        }
      }
      return;
    }

    if (ts.isImportEqualsDeclaration(node)) {
      if (
        !node.isTypeOnly &&
        ts.isExternalModuleReference(node.moduleReference) &&
        ts.isStringLiteral(node.moduleReference.expression)
      ) {
        specifiers.push(node.moduleReference.expression.text);
      }
      return;
    }

    if (ts.isCallExpression(node)) {
      const firstArg = node.arguments[0];
      if (firstArg && ts.isStringLiteralLike(firstArg)) {
        const isDynamicImport =
          node.expression.kind === ts.SyntaxKind.ImportKeyword;
        const isRequireCall =
          ts.isIdentifier(node.expression) &&
          node.expression.text === "require";
        if (isDynamicImport || isRequireCall) {
          specifiers.push(firstArg.text);
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return specifiers;
}

function resolveLocalModule(
  fromRepoRelPath: string,
  specifier: string,
): string | null {
  let base: string;
  if (specifier.startsWith("~/")) {
    base = path.posix.normalize(`src/${specifier.slice(2)}`);
  } else if (specifier.startsWith(".")) {
    base = path.posix.normalize(
      path.posix.join(path.posix.dirname(fromRepoRelPath), specifier),
    );
  } else if (
    specifier.startsWith("src/") ||
    specifier.startsWith("messages/")
  ) {
    // tsconfig.json sets `"baseUrl": "."`, so root-relative imports resolve locally.
    base = path.posix.normalize(specifier);
  } else {
    return null;
  }

  // Strip trailing slash (e.g. `./` or `~/server/session-planning/`) so candidate joins stay canonical.
  const trimmedBase = base.replace(/\/+$/, "");
  const withoutJsExtension = trimmedBase.replace(/\.(js|jsx|mjs|cjs)$/, "");
  const candidates = [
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
    ...(withoutJsExtension !== trimmedBase
      ? [`${withoutJsExtension}.ts`, `${withoutJsExtension}.tsx`]
      : []),
  ];

  for (const candidate of candidates) {
    const abs = path.resolve(REPO_ROOT, candidate);
    const rel = toRepoRelative(abs);
    if (rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) continue;
    if (existsSync(abs) && statSync(abs).isFile()) {
      return rel;
    }
  }
  return null;
}

function createModuleParser() {
  const cache = new Map<string, ParsedModule>();

  return function parseModule(repoRelPath: string): ParsedModule {
    const existing = cache.get(repoRelPath);
    if (existing) return existing;

    if (!/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(repoRelPath)) {
      const nonScript: ParsedModule = { directive: null, runtimeImports: [] };
      cache.set(repoRelPath, nonScript);
      return nonScript;
    }

    const sourceText = readFileSync(path.join(REPO_ROOT, repoRelPath), "utf8");
    const sourceFile = ts.createSourceFile(
      repoRelPath,
      sourceText,
      ts.ScriptTarget.Latest,
      true,
      scriptKindFor(repoRelPath),
    );
    const directive = getModuleDirective(sourceFile);
    const runtimeImports: string[] = [];
    for (const specifier of extractRuntimeSpecifiers(sourceFile)) {
      const resolved = resolveLocalModule(repoRelPath, specifier);
      if (resolved) runtimeImports.push(resolved);
    }

    const parsed: ParsedModule = { directive, runtimeImports };
    cache.set(repoRelPath, parsed);
    return parsed;
  };
}

function isForbiddenClientTarget(repoRelPath: string): boolean {
  return (
    repoRelPath.startsWith("src/server/") ||
    repoRelPath.startsWith("src/lib/help/") ||
    (repoRelPath.startsWith("messages/") && repoRelPath.endsWith(".json")) ||
    repoRelPath === "src/env.js" ||
    repoRelPath === "src/lib/account-error-catalog.ts" ||
    repoRelPath === "src/server/i18n/account-error-catalog.ts" ||
    repoRelPath === "src/lib/about-content.ts" ||
    repoRelPath === "src/lib/privacy-policy.ts"
  );
}

describe("architecture guardrails", () => {
  it("prevents 'use client' modules from transitively importing server-only or heavy server catalogs", () => {
    const parseModule = createModuleParser();
    const nonTestSrcFiles = walkSourceFiles(SRC_ROOT).sort();
    const clientEntries = nonTestSrcFiles.filter((file) => {
      const source = readFileSync(path.join(REPO_ROOT, file), "utf8");
      if (!source.includes("use client")) return false;
      return parseModule(file).directive === "use client";
    });
    expect(clientEntries.length).toBeGreaterThan(0);

    const observedLeaks = new Map<string, string[]>();

    for (const entry of clientEntries) {
      const visited = new Set<string>([entry]);
      const queue: Array<{ file: string; chain: string[] }> = [
        { file: entry, chain: [entry] },
      ];

      while (queue.length > 0) {
        const current = queue.shift();
        if (!current) break;

        for (const target of parseModule(current.file).runtimeImports) {
          if (visited.has(target)) continue;
          visited.add(target);

          // `"use server"` modules form a valid Server Action boundary from client components.
          if (parseModule(target).directive === "use server") continue;

          const nextChain = [...current.chain, target];
          if (isForbiddenClientTarget(target)) {
            observedLeaks.set(`${entry} -> ${target}`, nextChain);
            continue;
          }
          queue.push({ file: target, chain: nextChain });
        }
      }
    }

    const allowedLeaks = new Set<string>([
      ...KNOWN_TEMPORARY_LEAKS,
      ...DEV_ONLY_GALLERY_MESSAGE_IMPORTS,
    ]);

    const unexpectedLeaks = [...observedLeaks.entries()]
      .filter(([key]) => !allowedLeaks.has(key))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, chain]) => `${key} (via ${chain.join(" -> ")})`);

    const staleAllowlistEntries = [...allowedLeaks]
      .filter((key) => !observedLeaks.has(key))
      .sort();

    expect(
      unexpectedLeaks,
      "Unexpected client-boundary runtime imports",
    ).toEqual([]);
    expect(
      staleAllowlistEntries,
      "Stale entries in KNOWN_TEMPORARY_LEAKS / DEV_ONLY_GALLERY_MESSAGE_IMPORTS should be removed",
    ).toEqual([]);
  }, 30_000);

  it("keeps operator CLI runtime closures isolated from src/env.js and src/server/db.ts", async () => {
    // Load via file URL so `tsc --noEmit` (which enables checkJs and omits `**/*.mjs`)
    // does not pull the untyped Node-only script into the TypeScript program.
    const runtimeCliGraphUrl = pathToFileURL(
      path.join(REPO_ROOT, "scripts", "runtime-cli-graph.mjs"),
    ).href;
    const { runtimeCliGraph } = (await import(runtimeCliGraphUrl)) as {
      runtimeCliGraph: RuntimeCliGraphFn;
    };

    const operatorEntries = [
      "scripts/create-admin.ts",
      "scripts/reconcile-person-sources.ts",
      "scripts/recovery.ts",
    ] as const;

    for (const entry of operatorEntries) {
      const graph = runtimeCliGraph(REPO_ROOT, entry);
      expect(graph.files.has(entry), `${entry} in graph`).toBe(true);
      expect(
        graph.files.has("src/env.js"),
        `${entry} must not reach src/env.js`,
      ).toBe(false);
      expect(
        graph.files.has("src/server/db.ts"),
        `${entry} must not reach src/server/db.ts`,
      ).toBe(false);
    }
  }, 30_000);

  it("prevents internal src/server/session-planning/* modules from importing ./index", () => {
    const parseModule = createModuleParser();
    const sessionPlanningFiles = walkSourceFiles(SESSION_PLANNING_ROOT)
      .filter((file) => file !== SESSION_PLANNING_INDEX)
      .sort();
    expect(sessionPlanningFiles.length).toBeGreaterThan(0);

    const observedBackImports = sessionPlanningFiles.filter((file) =>
      parseModule(file).runtimeImports.includes(SESSION_PLANNING_INDEX),
    );

    const unexpectedBackImports = observedBackImports.filter(
      (file) => !KNOWN_SESSION_PLANNING_INDEX_BACK_IMPORTS.has(file),
    );
    const staleBackImportAllowlist = [
      ...KNOWN_SESSION_PLANNING_INDEX_BACK_IMPORTS,
    ]
      .filter((file) => !observedBackImports.includes(file))
      .sort();

    expect(
      unexpectedBackImports,
      "Unexpected runtime back-imports of src/server/session-planning/index.ts",
    ).toEqual([]);
    expect(
      staleBackImportAllowlist,
      "Stale entries in KNOWN_SESSION_PLANNING_INDEX_BACK_IMPORTS should be removed",
    ).toEqual([]);
  }, 30_000);
});
