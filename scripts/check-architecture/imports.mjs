import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
/** @type {typeof import("typescript") | null} */
let cachedTs = null;

function getTypeScript() {
  if (!cachedTs) cachedTs = require("typescript");
  return cachedTs;
}

/** @param {typeof import("typescript")} ts @param {import("typescript").Node} node */
function unwrapExpression(ts, node) {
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

/** @param {typeof import("typescript")} ts @param {import("typescript").Node} node */
function literalSpecifier(ts, node) {
  const unwrapped = unwrapExpression(ts, node);
  if (
    ts.isStringLiteral(unwrapped) ||
    ts.isNoSubstitutionTemplateLiteral(unwrapped)
  ) {
    return unwrapped.text;
  }
  return null;
}

/**
 * Collect binding names introduced by a parameter/variable/binding pattern.
 * @param {typeof import("typescript")} ts
 * @param {import("typescript").BindingName | undefined} name
 * @param {Set<string>} out
 */
function collectBindingNames(ts, name, out) {
  if (!name) return;
  if (ts.isIdentifier(name)) {
    out.add(name.text);
    return;
  }
  for (const el of name.elements) {
    if (ts.isOmittedExpression(el)) continue;
    collectBindingNames(ts, el.name, out);
  }
}

/**
 * Check whether an initializer is a standard module-relative
 * `createRequire(import.meta.url)` (or `module.createRequire(import.meta.url)`
 * / `createRequire(__filename)`) binding, which provides real `require` rather
 * than shadowing it with an unrelated value.
 * @param {typeof import("typescript")} ts
 * @param {import("typescript").Expression | undefined} initializer
 */
function isModuleRelativeCreateRequire(ts, initializer) {
  if (!initializer) return false;
  const expr = unwrapExpression(ts, initializer);
  if (!ts.isCallExpression(expr) || expr.arguments.length !== 1) return false;
  const callee = unwrapExpression(ts, expr.expression);
  const isCreateRequireCall =
    (ts.isIdentifier(callee) && callee.text === "createRequire") ||
    (ts.isPropertyAccessExpression(callee) &&
      callee.name.text === "createRequire");
  if (!isCreateRequireCall) return false;

  const arg = unwrapExpression(ts, expr.arguments[0]);
  if (ts.isIdentifier(arg) && arg.text === "__filename") return true;
  if (
    ts.isPropertyAccessExpression(arg) &&
    arg.name.text === "url" &&
    ts.isMetaProperty(arg.expression) &&
    arg.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
    arg.expression.name.text === "meta"
  ) {
    return true;
  }
  return false;
}

/**
 * Check whether a `VariableDeclarationList` introduces a shadowing `require`
 * binding (i.e. binds `require` to anything other than `createRequire(import.meta.url)`).
 * When `ignoreUninitVar` is true (CommonJS module top-level), an uninitialized
 * `var require;` does not overwrite the wrapper parameter; inside nested
 * functions/IIFEs/static blocks, even an uninitialized `var require;` creates
 * a fresh `undefined` local binding.
 * @param {typeof import("typescript")} ts
 * @param {import("typescript").VariableDeclarationList} declList
 * @param {boolean} ignoreUninitVar
 */
function declListShadowsRequire(ts, declList, ignoreUninitVar) {
  for (const decl of declList.declarations) {
    /** @type {Set<string>} */
    const names = new Set();
    collectBindingNames(ts, decl.name, names);
    if (!names.has("require")) continue;
    if (ignoreUninitVar && !decl.initializer) continue;
    if (
      ts.isIdentifier(decl.name) &&
      isModuleRelativeCreateRequire(ts, decl.initializer)
    ) {
      continue;
    }
    return true;
  }
  return false;
}

/**
 * Return true if `rootNode` (within a nested function/IIFE/static-block
 * hoisting scope) declares any hoisted `var require` (initialized or
 * uninitialized) that shadows outer `require`.
 * Stops at nested function/class-static-block boundaries.
 * @param {typeof import("typescript")} ts
 * @param {import("typescript").Node} rootNode
 */
function scopeHasHoistedVarRequire(ts, rootNode) {
  let found = false;

  /** @param {import("typescript").Node} node */
  function scan(node) {
    if (found) return;
    if (
      node !== rootNode &&
      (ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isGetAccessorDeclaration(node) ||
        ts.isSetAccessorDeclaration(node) ||
        ts.isConstructorDeclaration(node) ||
        ts.isClassStaticBlockDeclaration(node))
    ) {
      return;
    }
    if (ts.isVariableDeclarationList(node)) {
      const isLexical =
        (node.flags &
          (ts.NodeFlags.Let | ts.NodeFlags.Const | ts.NodeFlags.Using)) !==
        0;
      if (!isLexical && declListShadowsRequire(ts, node, false)) {
        found = true;
        return;
      }
    }
    ts.forEachChild(node, scan);
  }

  scan(rootNode);
  return found;
}

/**
 * Return true if `statements` declare a lexical/module binding shadowing
 * `require` (excluding module-relative `createRequire(import.meta.url)`).
 * @param {typeof import("typescript")} ts
 * @param {readonly import("typescript").Statement[]} statements
 */
function blockLexicallyShadowsRequire(ts, statements) {
  for (const stmt of statements) {
    if (ts.isVariableStatement(stmt)) {
      const isLexical =
        (stmt.declarationList.flags &
          (ts.NodeFlags.Let | ts.NodeFlags.Const | ts.NodeFlags.Using)) !==
        0;
      if (isLexical && declListShadowsRequire(ts, stmt.declarationList, false)) {
        return true;
      }
    } else if (
      (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) &&
      stmt.name?.text === "require"
    ) {
      return true;
    } else if (ts.isImportDeclaration(stmt) && stmt.importClause) {
      if (stmt.importClause.name?.text === "require") return true;
      const nb = stmt.importClause.namedBindings;
      if (nb) {
        if (ts.isNamespaceImport(nb) && nb.name.text === "require") return true;
        if (
          ts.isNamedImports(nb) &&
          nb.elements.some((spec) => spec.name.text === "require")
        ) {
          return true;
        }
      }
    } else if (
      ts.isImportEqualsDeclaration(stmt) &&
      stmt.name.text === "require"
    ) {
      return true;
    }
  }
  return false;
}

/** @param {typeof import("typescript")} ts @param {import("typescript").Node} node */
function hasStaticModifier(ts, node) {
  return Boolean(
    ts.canHaveModifiers?.(node) &&
      ts
        .getModifiers(node)
        ?.some((mod) => mod.kind === ts.SyntaxKind.StaticKeyword),
  );
}

/**
 * Extract static/eager runtime import specifiers using TypeScript's AST with
 * exact `verbatimModuleSyntax` semantics:
 *  - Static `import`/`export ... from` and `import x = require(...)` (eliding
 *    only declaration-level `import type` / `export type`).
 *  - Eagerly evaluated module-init `require("<literal>")` calls (including
 *    class `extends`, computed class member names, static field initializers,
 *    class static blocks, and non-generator IIFEs with parameter defaults;
 *    skipping deferred function/method/generator/instance-field bodies and
 *    respecting lexical, loop, parameter, and hoisted `var` shadowing as well
 *    as module-relative `createRequire(import.meta.url)`).
 *  - Lazy dynamic `import()` is intentionally excluded because it is the
 *    standard ESM cycle-breaker.
 * @param {string} source
 * @param {string} fileName
 * @returns {string[]}
 */
export function staticRuntimeImports(source, fileName) {
  const ts = getTypeScript();
  const sourceFile = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.ES2022,
    false,
  );
  /** @type {string[]} */
  const imports = [];

  for (const stmt of sourceFile.statements) {
    if (ts.isImportDeclaration(stmt)) {
      if (
        !stmt.importClause?.isTypeOnly &&
        ts.isStringLiteral(stmt.moduleSpecifier)
      ) {
        imports.push(stmt.moduleSpecifier.text);
      }
      continue;
    }
    if (ts.isExportDeclaration(stmt)) {
      if (
        !stmt.isTypeOnly &&
        stmt.moduleSpecifier &&
        ts.isStringLiteral(stmt.moduleSpecifier)
      ) {
        imports.push(stmt.moduleSpecifier.text);
      }
      continue;
    }
    if (
      ts.isImportEqualsDeclaration(stmt) &&
      !stmt.isTypeOnly &&
      ts.isExternalModuleReference(stmt.moduleReference) &&
      ts.isStringLiteral(stmt.moduleReference.expression)
    ) {
      imports.push(stmt.moduleReference.expression.text);
    }
  }

  // At module top level (CommonJS wrapper), `require` is already a parameter,
  // so only lexical declarations shadow the whole module upfront; initialized
  // `var require = ...` or `for (var require of/in ...)` overwrites `require`
  // sequentially at execution order.
  const topLexicallyShadowed = blockLexicallyShadowsRequire(
    ts,
    sourceFile.statements,
  );
  let topVarOverwritten = false;

  /**
   * Visit an immediately invoked function/arrow expression (IIFE, `new (fn)()`,
   * or `(fn).call(...)` / `(fn).apply(...)`).
   * @param {import("typescript").FunctionExpression | import("typescript").ArrowFunction} fn
   * @param {boolean} requireShadowed
   */
  function visitImmediateFunction(fn, requireShadowed) {
    let paramShadowed =
      requireShadowed ||
      (ts.isFunctionExpression(fn) && fn.name?.text === "require");
    for (const param of fn.parameters) {
      if (param.initializer) {
        visitEager(param.initializer, paramShadowed, false);
      }
      paramShadowed = visitBindingPatternEager(
        param.name,
        paramShadowed,
        false,
      );
    }
    if (!fn.asteriskToken) {
      const bodyShadowed =
        paramShadowed || scopeHasHoistedVarRequire(ts, fn.body);
      visitEager(fn.body, bodyShadowed, false);
    }
  }

  /**
   * @param {import("typescript").ClassLikeDeclaration} cls
   * @param {boolean} requireShadowed
   * @param {boolean} inTopHoistScope
   */
  function visitClass(cls, requireShadowed, inTopHoistScope) {
    if (ts.canHaveDecorators?.(cls)) {
      for (const dec of ts.getDecorators(cls) ?? []) {
        visitEager(dec.expression, requireShadowed, inTopHoistScope);
      }
    }
    for (const clause of cls.heritageClauses ?? []) {
      if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
      for (const heritageType of clause.types) {
        visitEager(heritageType.expression, requireShadowed, inTopHoistScope);
      }
    }
    const classInnerShadowed =
      requireShadowed || cls.name?.text === "require";
    for (const member of cls.members) {
      if (ts.canHaveDecorators?.(member)) {
        for (const dec of ts.getDecorators(member) ?? []) {
          visitEager(dec.expression, classInnerShadowed, inTopHoistScope);
        }
      }
      if (
        "name" in member &&
        member.name &&
        ts.isComputedPropertyName(member.name)
      ) {
        visitEager(member.name.expression, classInnerShadowed, inTopHoistScope);
      }
      if (ts.isClassStaticBlockDeclaration(member)) {
        const blockShadowed =
          classInnerShadowed ||
          scopeHasHoistedVarRequire(ts, member) ||
          blockLexicallyShadowsRequire(ts, member.body.statements);
        for (const stmt of member.body.statements) {
          visitEager(stmt, blockShadowed, false);
        }
      } else if (
        ts.isPropertyDeclaration(member) &&
        hasStaticModifier(ts, member) &&
        member.initializer
      ) {
        visitEager(member.initializer, classInnerShadowed, false);
      }
    }
  }

  /**
   * Walk eagerly evaluated expressions inside a binding pattern (computed
   * property names and default initializers), returning whether the pattern
   * introduces a `"require"` binding.
   * @param {import("typescript").BindingName | undefined} name
   * @param {boolean} requireShadowed
   * @param {boolean} inTopHoistScope
   * @returns {boolean}
   */
  function visitBindingPatternEager(name, requireShadowed, inTopHoistScope) {
    if (!name) return requireShadowed;
    if (ts.isIdentifier(name)) {
      return requireShadowed || name.text === "require";
    }
    let shadowed = requireShadowed;
    for (const el of name.elements) {
      if (ts.isOmittedExpression(el)) continue;
      if (el.propertyName && ts.isComputedPropertyName(el.propertyName)) {
        visitEager(el.propertyName.expression, shadowed, inTopHoistScope);
      }
      if (el.initializer) {
        visitEager(el.initializer, shadowed, inTopHoistScope);
      }
      shadowed = visitBindingPatternEager(el.name, shadowed, inTopHoistScope);
    }
    return shadowed;
  }

  /**
   * @param {import("typescript").Node} node
   * @param {boolean} requireShadowed
   * @param {boolean} inTopHoistScope
   */
  function visitEager(node, requireShadowed, inTopHoistScope) {
    const isShadowed = () =>
      requireShadowed || (inTopHoistScope && topVarOverwritten);

    if (
      ts.isTypeNode(node) ||
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeAliasDeclaration(node)
    ) {
      return;
    }
    if (
      ts.isMethodDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node)
    ) {
      if (node.name && ts.isComputedPropertyName(node.name)) {
        visitEager(node.name.expression, isShadowed(), inTopHoistScope);
      }
      return;
    }
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isConstructorDeclaration(node)
    ) {
      return;
    }
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      visitClass(node, isShadowed(), inTopHoistScope);
      return;
    }
    if (ts.isVariableDeclarationList(node)) {
      const isLexical =
        (node.flags &
          (ts.NodeFlags.Let | ts.NodeFlags.Const | ts.NodeFlags.Using)) !==
        0;
      for (const decl of node.declarations) {
        if (decl.initializer) {
          visitEager(decl.initializer, isShadowed(), inTopHoistScope);
        }
        visitBindingPatternEager(decl.name, isShadowed(), inTopHoistScope);
        if (inTopHoistScope && !isLexical && decl.initializer) {
          /** @type {Set<string>} */
          const names = new Set();
          collectBindingNames(ts, decl.name, names);
          if (
            names.has("require") &&
            !(
              ts.isIdentifier(decl.name) &&
              isModuleRelativeCreateRequire(ts, decl.initializer)
            )
          ) {
            topVarOverwritten = true;
          }
        }
      }
      return;
    }
    if (ts.isBlock(node)) {
      const nextShadowed =
        isShadowed() || blockLexicallyShadowsRequire(ts, node.statements);
      for (const stmt of node.statements) {
        visitEager(stmt, nextShadowed, inTopHoistScope);
      }
      return;
    }
    if (ts.isSwitchStatement(node)) {
      visitEager(node.expression, isShadowed(), inTopHoistScope);
      const allCaseStmts = node.caseBlock.clauses.flatMap((c) => [
        ...c.statements,
      ]);
      const switchShadowed =
        isShadowed() || blockLexicallyShadowsRequire(ts, allCaseStmts);
      for (const clause of node.caseBlock.clauses) {
        if (ts.isCaseClause(clause)) {
          visitEager(clause.expression, switchShadowed, inTopHoistScope);
        }
        for (const stmt of clause.statements) {
          visitEager(stmt, switchShadowed, inTopHoistScope);
        }
      }
      return;
    }
    if (ts.isForStatement(node)) {
      let loopShadowed = isShadowed();
      if (node.initializer && ts.isVariableDeclarationList(node.initializer)) {
        const isLexical =
          (node.initializer.flags &
            (ts.NodeFlags.Let | ts.NodeFlags.Const | ts.NodeFlags.Using)) !==
          0;
        if (isLexical && declListShadowsRequire(ts, node.initializer, false)) {
          loopShadowed = true;
        }
      }
      if (node.initializer) {
        visitEager(node.initializer, loopShadowed, inTopHoistScope);
      }
      const postInitShadowed =
        loopShadowed || (inTopHoistScope && topVarOverwritten);
      if (node.condition) {
        visitEager(node.condition, postInitShadowed, inTopHoistScope);
      }
      if (node.incrementor) {
        visitEager(node.incrementor, postInitShadowed, inTopHoistScope);
      }
      visitEager(node.statement, postInitShadowed, inTopHoistScope);
      return;
    }
    if (ts.isForOfStatement(node) || ts.isForInStatement(node)) {
      let loopShadowed = isShadowed();
      let varAssignsRequire = false;
      if (ts.isVariableDeclarationList(node.initializer)) {
        const isLexical =
          (node.initializer.flags &
            (ts.NodeFlags.Let | ts.NodeFlags.Const | ts.NodeFlags.Using)) !==
          0;
        const bindsRequire = declListShadowsRequire(
          ts,
          node.initializer,
          false,
        );
        if (isLexical && bindsRequire) {
          loopShadowed = true;
        } else if (!isLexical && bindsRequire) {
          varAssignsRequire = true;
        }
      }
      visitEager(node.expression, loopShadowed, inTopHoistScope);
      if (varAssignsRequire) {
        loopShadowed = true;
        if (inTopHoistScope) topVarOverwritten = true;
      }
      if (ts.isVariableDeclarationList(node.initializer)) {
        for (const decl of node.initializer.declarations) {
          visitBindingPatternEager(decl.name, loopShadowed, inTopHoistScope);
        }
      } else {
        visitEager(node.initializer, loopShadowed, inTopHoistScope);
      }
      visitEager(node.statement, loopShadowed, inTopHoistScope);
      return;
    }
    if (ts.isCatchClause(node)) {
      const nextShadowed = visitBindingPatternEager(
        node.variableDeclaration?.name,
        isShadowed(),
        inTopHoistScope,
      );
      visitEager(node.block, nextShadowed, inTopHoistScope);
      return;
    }
    if (ts.isNewExpression(node)) {
      const callee = unwrapExpression(ts, node.expression);
      for (const arg of node.arguments ?? []) {
        visitEager(arg, isShadowed(), inTopHoistScope);
      }
      if (ts.isFunctionExpression(callee)) {
        visitImmediateFunction(callee, isShadowed());
      } else {
        visitEager(node.expression, isShadowed(), inTopHoistScope);
      }
      return;
    }
    if (ts.isCallExpression(node)) {
      const callee = unwrapExpression(ts, node.expression);
      if (
        !isShadowed() &&
        node.arguments.length === 1 &&
        ts.isIdentifier(callee) &&
        callee.text === "require"
      ) {
        const spec = literalSpecifier(ts, node.arguments[0]);
        if (spec !== null) imports.push(spec);
      }
      if (ts.isFunctionExpression(callee) || ts.isArrowFunction(callee)) {
        for (const arg of node.arguments) {
          visitEager(arg, isShadowed(), inTopHoistScope);
        }
        visitImmediateFunction(callee, isShadowed());
        return;
      }
      if (
        ts.isPropertyAccessExpression(callee) &&
        (callee.name.text === "call" || callee.name.text === "apply")
      ) {
        const targetFn = unwrapExpression(ts, callee.expression);
        if (ts.isFunctionExpression(targetFn) || ts.isArrowFunction(targetFn)) {
          for (const arg of node.arguments) {
            visitEager(arg, isShadowed(), inTopHoistScope);
          }
          visitImmediateFunction(targetFn, isShadowed());
          return;
        }
      }
      visitEager(node.expression, isShadowed(), inTopHoistScope);
      for (const arg of node.arguments) {
        visitEager(arg, isShadowed(), inTopHoistScope);
      }
      return;
    }
    ts.forEachChild(node, (child) =>
      visitEager(child, isShadowed(), inTopHoistScope),
    );
  }

  for (const stmt of sourceFile.statements) {
    if (
      ts.isImportDeclaration(stmt) ||
      ts.isExportDeclaration(stmt) ||
      ts.isImportEqualsDeclaration(stmt)
    ) {
      continue;
    }
    visitEager(stmt, topLexicallyShadowed, true);
  }

  return imports;
}

const TS_EXTENSION_SUBSTITUTIONS = [
  [".js", [".ts", ".tsx"]],
  [".jsx", [".tsx", ".ts"]],
  [".mjs", [".mts"]],
  [".cjs", [".cts"]],
];

const INDEX_EXTENSIONS = [
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "mts",
  "cts",
];

/**
 * Resolve a relative or `~/` specifier against the known workspace file set,
 * preserving directory-only intent (`./d/`, `.`, `..`), normalizing both alias
 * and relative paths, and applying TypeScript emitted-JS extension substitution
 * with accurate TS-importer precedence.
 * @param {string} fromFile
 * @param {string} specifier
 * @param {ReadonlySet<string>} fileSet
 * @returns {string | null}
 */
export function resolveArchitectureImport(fromFile, specifier, fileSet) {
  if (!specifier.startsWith(".") && !specifier.startsWith("~/")) return null;

  const directoryOnly =
    specifier === "." ||
    specifier === ".." ||
    specifier.endsWith("/") ||
    specifier.endsWith("/.") ||
    specifier.endsWith("/..");

  const rawBase = specifier.startsWith("~/")
    ? path.posix.normalize(`src/${specifier.slice(2)}`)
    : path.posix.normalize(
        path.posix.join(path.posix.dirname(fromFile), specifier),
      );
  const base = rawBase.replace(/\/+$/, "");
  if (base.length === 0 || base === ".." || base.startsWith("../")) {
    return null;
  }

  const indexPrefix = base === "." ? "" : `${base}/`;
  const indexCandidates = INDEX_EXTENSIONS.map(
    (ext) => `${indexPrefix}index.${ext}`,
  );
  if (directoryOnly) {
    for (const candidate of indexCandidates) {
      if (fileSet.has(candidate)) return candidate;
    }
    return null;
  }

  const isTsImporter = /\.(ts|tsx|mts|cts)$/.test(fromFile);
  /** @type {string[]} */
  const candidates = [];

  if (isTsImporter) {
    for (const [jsExt, tsExts] of TS_EXTENSION_SUBSTITUTIONS) {
      if (base.endsWith(jsExt)) {
        const stem = base.slice(0, -jsExt.length);
        for (const tsExt of tsExts) candidates.push(`${stem}${tsExt}`);
      }
    }
    candidates.push(base);
  } else {
    candidates.push(base);
    for (const [jsExt, tsExts] of TS_EXTENSION_SUBSTITUTIONS) {
      if (base.endsWith(jsExt)) {
        const stem = base.slice(0, -jsExt.length);
        for (const tsExt of tsExts) candidates.push(`${stem}${tsExt}`);
      }
    }
  }

  // Match TypeScript `moduleResolution: "Bundler"` order: classic extensionless
  // files and classic directory indexes resolve ahead of explicit-extension-only
  // ESM/CJS extensions (.mjs/.cjs/.mts/.cts).
  candidates.push(
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.jsx`,
    `${indexPrefix}index.ts`,
    `${indexPrefix}index.tsx`,
    `${indexPrefix}index.js`,
    `${indexPrefix}index.jsx`,
    `${base}.mjs`,
    `${base}.cjs`,
    `${base}.mts`,
    `${base}.cts`,
    `${indexPrefix}index.mjs`,
    `${indexPrefix}index.cjs`,
    `${indexPrefix}index.mts`,
    `${indexPrefix}index.cts`,
  );

  for (const candidate of candidates) {
    if (fileSet.has(candidate)) return candidate;
  }
  return null;
}

/**
 * Find all static/eager runtime import cycles (Tarjan strongly connected
 * components with length > 1, plus self-imports).
 * @param {string} rootDir
 * @param {readonly string[]} files
 * @param {ReadonlyMap<string, string>} [sourceByFile]
 * @returns {string[][]}
 */
export function findRuntimeImportCycles(rootDir, files, sourceByFile) {
  const fileSet = new Set(files);
  /** @type {Map<string, string[]>} */
  const adj = new Map();

  for (const file of files) {
    const source =
      sourceByFile?.get(file) ?? readFileSync(path.join(rootDir, file), "utf8");
    const specifiers = staticRuntimeImports(source, file);
    /** @type {Set<string>} */
    const targets = new Set();
    for (const specifier of specifiers) {
      const resolved = resolveArchitectureImport(file, specifier, fileSet);
      if (resolved) targets.add(resolved);
    }
    adj.set(file, [...targets].sort());
  }

  let nextIndex = 0;
  /** @type {Map<string, number>} */
  const index = new Map();
  /** @type {Map<string, number>} */
  const lowlink = new Map();
  /** @type {Set<string>} */
  const onStack = new Set();
  /** @type {string[]} */
  const stack = [];
  /** @type {string[][]} */
  const cycles = [];

  /** @param {string} v */
  function strongConnect(v) {
    index.set(v, nextIndex);
    lowlink.set(v, nextIndex);
    nextIndex += 1;
    stack.push(v);
    onStack.add(v);

    for (const w of adj.get(v) ?? []) {
      if (!index.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v) ?? 0, lowlink.get(w) ?? 0));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v) ?? 0, index.get(w) ?? 0));
      }
    }

    if (lowlink.get(v) === index.get(v)) {
      /** @type {string[]} */
      const component = [];
      let w;
      do {
        w = stack.pop();
        if (w !== undefined) {
          onStack.delete(w);
          component.push(w);
        }
      } while (w !== v && w !== undefined);

      if (component.length > 1 || (adj.get(v) ?? []).includes(v)) {
        component.sort();
        cycles.push(component);
      }
    }
  }

  for (const file of files) {
    if (!index.has(file)) strongConnect(file);
  }

  cycles.sort((a, b) => (a[0] ?? "").localeCompare(b[0] ?? ""));
  return cycles;
}
