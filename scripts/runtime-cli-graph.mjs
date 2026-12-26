import assert from "node:assert/strict";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);

export function regularRuntimeSource(root, relative) {
  assert.ok(typeof relative === "string" && relative.length > 0 &&
    !relative.includes("\\") && !relative.startsWith("/") &&
    relative.split("/").every((part) => part && part !== "." && part !== ".."),
  "Runtime source must have a canonical relative path");
  const base = path.resolve(root);
  for (let parent = base; ; parent = path.dirname(parent)) {
    const metadata = lstatSync(parent);
    assert.ok(metadata.isDirectory() && !metadata.isSymbolicLink(), "Runtime source root and ancestors must be real directories");
    if (parent === path.dirname(parent)) break;
  }
  let current = base;
  const parts = relative.split("/");
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index]);
    const metadata = lstatSync(current);
    assert.ok(!metadata.isSymbolicLink(), "Runtime sources and their parents must not be symbolic links");
    assert.ok(index === parts.length - 1 ? metadata.isFile() : metadata.isDirectory(),
      "Runtime source must be a regular file under real directories");
  }
  const physical = path.relative(realpathSync(base), realpathSync(current));
  assert.ok(physical && physical !== ".." && !physical.startsWith(`..${path.sep}`) && !path.isAbsolute(physical),
    "Runtime source must stay inside its repository");
  return current;
}

function hasDeclareModifier(ts, node) {
  return Boolean(
    ts.canHaveModifiers?.(node) &&
      ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword),
  );
}

function unwrapTypeExpression(ts, node) {
  let current = node;
  while (current) {
    if (
      ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isTypeAssertionExpression(current)
    ) {
      current = current.expression;
      continue;
    }
    break;
  }
  return current;
}

function stringLiteralValue(ts, node) {
  const current = unwrapTypeExpression(ts, node);
  if (!current) return null;
  if (
    ts.isStringLiteral(current) ||
    ts.isNoSubstitutionTemplateLiteral(current)
  ) {
    return current.text;
  }
  return null;
}

// TypeScript is loaded only for graph inspection. Packaging scope detection needs
// no npm installation; the scoped CI comparison installs locked tools first.
export function runtimeImports(source, fileName) {
  if (fileName.endsWith(".json")) {
    JSON.parse(source);
    return [];
  }
  const ts = require("typescript");
  const sourceFile = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.ES2022,
    false,
  );
  const imports = [];
  const visit = (node) => {
    if (hasDeclareModifier(ts, node)) return;
    if (
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeAliasDeclaration(node)
    ) {
      return;
    }
    if (
      ts.isHeritageClause(node) &&
      node.token === ts.SyntaxKind.ImplementsKeyword
    ) {
      return;
    }
    if (ts.isExpressionWithTypeArguments(node)) {
      visit(node.expression);
      return;
    }
    if (ts.isTypeNode(node)) {
      return;
    }
    if (ts.isImportDeclaration(node)) {
      // Preserve exact `verbatimModuleSyntax: true` semantics: only declaration-level
      // `import type` elides the edge; `import { type X } from "./x"` retains it.
      if (!node.importClause?.isTypeOnly) {
        const spec = stringLiteralValue(ts, node.moduleSpecifier);
        if (spec !== null) imports.push(spec);
      }
      return;
    }
    if (ts.isExportDeclaration(node)) {
      // Preserve exact `verbatimModuleSyntax: true` semantics: only declaration-level
      // `export type` elides the edge; `export { type Y } from "./y"` retains it.
      if (!node.isTypeOnly && node.moduleSpecifier) {
        const spec = stringLiteralValue(ts, node.moduleSpecifier);
        if (spec !== null) imports.push(spec);
      }
      return;
    }
    if (ts.isImportEqualsDeclaration(node)) {
      if (
        !node.isTypeOnly &&
        ts.isExternalModuleReference(node.moduleReference)
      ) {
        const spec = stringLiteralValue(ts, node.moduleReference.expression);
        if (spec !== null) imports.push(spec);
      }
      return;
    }
    if (ts.isCallExpression(node)) {
      if (
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length >= 1
      ) {
        const spec = stringLiteralValue(ts, node.arguments[0]);
        if (spec !== null) imports.push(spec);
      } else if (node.arguments.length === 1) {
        const callee = unwrapTypeExpression(ts, node.expression);
        if (callee && ts.isIdentifier(callee) && callee.text === "require") {
          const spec = stringLiteralValue(ts, node.arguments[0]);
          if (spec !== null) imports.push(spec);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return imports;
}

export function runtimeCliGraph(root, entry, importsCache = new Map()) {
  const files = new Set(["package.json", "tsconfig.json"]);
  const packages = new Set(["tsx"]);
  const visit = (file) => {
    if (files.has(file)) return;
    files.add(file);
    // Generated client artifacts are shipped whole and verified by image smoke.
    if (file.startsWith("generated/")) return;
    let specifiers = importsCache.get(file);
    if (!specifiers) {
      const source = readFileSync(regularRuntimeSource(root, file), "utf8");
      specifiers = runtimeImports(source, file);
      importsCache.set(file, specifiers);
    }
    for (const specifier of specifiers) {
      if (isBuiltin(specifier)) continue;
      if (!specifier.startsWith(".") && !specifier.startsWith("~/")) {
        packages.add(specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/"));
        continue;
      }
      const base = specifier.startsWith("~/") ? `src/${specifier.slice(2)}`
        : path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
      assert.ok(!base.startsWith("../"), `CLI import escapes the repository: ${file} -> ${specifier}`);
      if (base.startsWith("generated/")) { visit(base); continue; }
      const resolved = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`, `${base}/index.ts`, `${base}/index.js`]
        .find((candidate) => {
          let metadata;
          try { metadata = lstatSync(path.join(root, candidate)); }
          catch (error) { if (error.code === "ENOENT" || error.code === "ENOTDIR") return false; throw error; }
          // Runtime resolution would choose this entry before a later extension.
          // A symlink must reject the graph, never authorize a different file.
          assert.ok(!metadata.isSymbolicLink(), "Operator import resolution must not follow or skip symbolic links");
          return metadata.isFile();
        });
      assert.ok(resolved, `Cannot resolve CLI import: ${file} -> ${specifier}`);
      visit(resolved);
    }
  };
  visit(entry);
  return { files, packages };
}

export function requiredOperatorGraph(root) {
  const manifest = JSON.parse(readFileSync(regularRuntimeSource(root, "package.json"), "utf8"));
  const files = new Set();
  const packages = new Set();
  const importsCache = new Map();
  for (const command of ["admin:create", "identity:reconcile", "recovery"]) {
    const match = /^tsx (scripts\/[\w-]+\.ts)$/.exec(manifest.scripts[command]);
    assert.ok(match, `Review the runtime launcher for ${command}`);
    const graph = runtimeCliGraph(root, match[1], importsCache);
    for (const dependency of graph.packages) {
      assert.ok(Object.hasOwn(manifest.dependencies, dependency), `${command} requires production dependency ${dependency}`);
      packages.add(dependency);
    }
    for (const forbidden of ["src/env.js", "src/server/db.ts"])
      assert.ok(!graph.files.has(forbidden), `${command} must keep its database-only environment contract: ${forbidden}`);
    for (const file of graph.files) files.add(file);
  }
  return { files, packages };
}

export function requiredOperatorFiles(root) {
  return requiredOperatorGraph(root).files;
}
