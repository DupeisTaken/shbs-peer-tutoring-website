import {
  chmodSync,
  constants,
  copyFileSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  utimesSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { regularRuntimeSource, requiredOperatorGraph } from "./runtime-cli-graph.mjs";

const EXCLUDED_RUNTIME_PACKAGES = new Set([
  "@electric-sql/pglite",
  "@electric-sql/pglite-tools",
  "@electric-sql/pglite-socket",
  "elkjs",
  "@prisma/client",
  "@prisma/query-plan-executor",
  "@prisma/streams-local",
  "mysql2",
  "@swc/core",
]);

/** Packages whose runtime entry points are self-contained data adapters only (do not walk UI-only deps). */
const SHALLOW_RUNTIME_PACKAGES = new Set(["@prisma/studio-core"]);

const MIGRATION_AND_RUNTIME_ROOT_PACKAGES = [
  "prisma",
  "@prisma/config",
  "@prisma/engines",
  "@prisma/client-runtime-utils",
  "@prisma/adapter-pg",
  "dotenv",
  "pg",
];

const NON_POSTGRES_PRISMA_DIALECT_RE =
  /^(?:@prisma\/client\/runtime|prisma\/build)\/query_compiler_(?:fast|small)_bg\.(?:mysql|sqlite|sqlserver|cockroachdb)\./;

const PRISMA_BUILD_UNUSED_FILES_RE =
  /^prisma\/build\/(?:schema_engine_bg\.wasm|query_compiler_(?:fast|small)_bg\.postgresql\.(?:wasm|js|mjs))$/;

const PRISMA_STUDIO_BUILD_FILES = new Set([
  "prisma/build/studio.js",
  "prisma/build/studio.css",
  "prisma/build/xdg-open",
]);

const PRUNED_PDFKIT_BUILD_FILES = new Set([
  "pdfkit/js/pdfkit.browser.js",
  "pdfkit/js/pdfkit.browser.mjs",
  "pdfkit/js/pdfkit.browser.old.js",
  "pdfkit/js/pdfkit.browser.old.mjs",
  "pdfkit/js/pdfkit.old.js",
  "pdfkit/js/pdfkit.standalone.js",
]);

const PRUNED_FONTKIT_BUILD_FILES = new Set([
  "fontkit/dist/browser.cjs",
  "fontkit/dist/browser-module.mjs",
]);

const PRUNED_GENERATED_PRISMA_FILES = new Set([
  "generated/prisma/query_compiler_fast_bg.wasm",
  "generated/prisma/edge.js",
  "generated/prisma/edge.mjs",
  "generated/prisma/index-browser.js",
  "generated/prisma/index-browser.mjs",
  "generated/prisma/wasm-edge-light-loader.mjs",
  "generated/prisma/wasm-worker-loader.mjs",
  "generated/prisma/runtime/index-browser.js",
  "generated/prisma/runtime/index-browser.mjs",
  "generated/prisma/runtime/wasm-compiler-edge.js",
  "generated/prisma/runtime/wasm-compiler-edge.mjs",
]);

function toPosix(relative) {
  return relative.split(path.sep).join("/");
}

export function packageNameFromRelative(posixRelative) {
  if (!posixRelative || posixRelative.startsWith(".")) return null;
  const parts = posixRelative.split("/");
  if (parts[0].startsWith("@")) {
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null;
  }
  return parts[0];
}

export function isExcludedRuntimePackage(pkgName) {
  if (!pkgName) return false;
  if (EXCLUDED_RUNTIME_PACKAGES.has(pkgName)) return true;
  if (
    pkgName.startsWith("@next/swc-") ||
    pkgName.startsWith("@swc/core-") ||
    pkgName.startsWith("@types/")
  ) {
    return true;
  }
  return false;
}

/**
 * Return true if a path inside `node_modules/` (POSIX relative, no leading slash)
 * is known non-runtime bloat safe to omit from the production Docker image:
 * - Dev/Studio/build-only packages (`@next/swc-*`, `@prisma/studio-core`, `@prisma/dev`,
 *   `@electric-sql/pglite*`, `elkjs`, `@swc/core*`, `mysql2`, `@types/*`, etc.)
 * - Non-PostgreSQL Prisma WASM query compilers (`mysql`, `sqlite`, `sqlserver`, `cockroachdb`)
 * - Prisma Studio static bundles (`prisma/build/studio.{js,css}`, `xdg-open`)
 * - Source maps (`*.map`), TypeScript declarations (`*.d.{ts,mts,cts}`), and uncompiled `effect/src/`
 */
export function isPrunedRuntimeNodeModuleFile(posixRelative) {
  if (!posixRelative) return false;
  const pkg = packageNameFromRelative(posixRelative);
  if (pkg && isExcludedRuntimePackage(pkg)) return true;
  // Also catch nested node_modules/<excluded> inside retained packages.
  for (const segment of posixRelative.split("/node_modules/").slice(1)) {
    const nested = packageNameFromRelative(segment);
    if (nested && isExcludedRuntimePackage(nested)) return true;
  }
  if (NON_POSTGRES_PRISMA_DIALECT_RE.test(posixRelative)) return true;
  if (PRISMA_BUILD_UNUSED_FILES_RE.test(posixRelative)) return true;
  if (PRISMA_STUDIO_BUILD_FILES.has(posixRelative)) return true;
  if (PRUNED_PDFKIT_BUILD_FILES.has(posixRelative)) return true;
  if (PRUNED_FONTKIT_BUILD_FILES.has(posixRelative)) return true;
  if (
    posixRelative === "@prisma/studio-core/dist/ui" ||
    posixRelative.startsWith("@prisma/studio-core/dist/ui/") ||
    /^@prisma\/studio-core\/dist\/metafile-(?:cjs|esm)\.json$/.test(
      posixRelative,
    ) ||
    posixRelative === "@prisma/dev/dist/runtime-assets" ||
    posixRelative.startsWith("@prisma/dev/dist/runtime-assets/") ||
    posixRelative === "@prisma/get-platform/dist/test-utils" ||
    posixRelative.startsWith("@prisma/get-platform/dist/test-utils/")
  ) {
    return true;
  }
  if (
    posixRelative === "effect/src" ||
    posixRelative.startsWith("effect/src/") ||
    posixRelative === "effect/dist/esm" ||
    posixRelative.startsWith("effect/dist/esm/")
  ) {
    return true;
  }
  if (
    posixRelative.endsWith(".map") ||
    posixRelative.endsWith(".d.ts") ||
    posixRelative.endsWith(".d.mts") ||
    posixRelative.endsWith(".d.cts")
  ) {
    return true;
  }
  return false;
}

/**
 * Return true if a POSIX app-relative path under `generated/prisma/` is a
 * non-runtime TypeScript declaration, unused raw edge/worker WASM binary, or
 * edge/browser/worker variant safe to omit from the Node.js production image.
 * Always retains Node runtime entrypoints (`index.js`, `default.js`,
 * `client.js`, `runtime/client.js`, `query_compiler_fast_bg.js`,
 * `query_compiler_fast_bg.wasm-base64.js`, `package.json`, `schema.prisma`).
 */
export function isPrunedGeneratedPrismaFile(posixAppPath) {
  if (!posixAppPath || !posixAppPath.startsWith("generated/prisma/")) {
    return false;
  }
  if (
    posixAppPath.endsWith(".d.ts") ||
    posixAppPath.endsWith(".d.mts") ||
    posixAppPath.endsWith(".d.cts")
  ) {
    return true;
  }
  return PRUNED_GENERATED_PRISMA_FILES.has(posixAppPath);
}

/**
 * Audit predicate for `compare-runtime-images.mjs`: only explicitly pruned bloat
 * paths under `node_modules/` (matching `isPrunedRuntimeNodeModuleFile` or
 * excluded scope directories such as `node_modules/@types`) and tightly scoped
 * non-runtime `generated/prisma/` artifacts (`isPrunedGeneratedPrismaFile`) may
 * be removed. All other application code, static assets, public fonts, retained
 * Node generated Prisma files, migrations, operator CLIs, and `entrypoint.sh`
 * must remain 100% present and byte-identical.
 */
export function isAllowlistedRemovedRuntimePath(posixAppPath) {
  if (!posixAppPath) return false;
  if (isPrunedGeneratedPrismaFile(posixAppPath)) return true;
  if (!posixAppPath.startsWith("node_modules/")) return false;
  const rel = posixAppPath.slice("node_modules/".length);
  if (!rel) return false;
  if (rel === "@types") return true;
  return isPrunedRuntimeNodeModuleFile(rel);
}

function contains(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== ".." &&
      !path.isAbsolute(relative))
  );
}

function overlaps(first, second) {
  return contains(first, second) || contains(second, first);
}

function sourceDirectory(value) {
  const resolved = path.resolve(value);
  if (!lstatSync(resolved).isDirectory())
    throw new Error(`Source must be a real directory: ${resolved}`);
  return realpathSync(resolved);
}

function assertFreshOutput(output) {
  // Existing outputs (including dangling links) are never replaced. Require an
  // existing parent, and refuse writes through symlink/junction ancestors.
  try {
    lstatSync(output);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    for (let parent = path.dirname(output); ; parent = path.dirname(parent)) {
      const metadata = lstatSync(parent);
      if (metadata.isSymbolicLink() || !metadata.isDirectory())
        throw new Error(`Output parent must be a real directory: ${parent}`);
      if (parent === path.dirname(parent)) break;
    }
    return;
  }
  throw new Error(`Output already exists: ${output}`);
}

function inventory(root, filter) {
  const entries = new Map();
  function visit(relative) {
    const posix = relative ? toPosix(relative) : "";
    if (posix && filter && !filter(posix)) return;
    const source = path.join(root, relative);
    const metadata = lstatSync(source);
    const type = metadata.isDirectory()
      ? "directory"
      : metadata.isFile()
        ? "file"
        : metadata.isSymbolicLink()
          ? "symlink"
          : null;
    if (!type) throw new Error(`Unsupported filesystem object: ${source}`);
    entries.set(relative, { source, metadata, type });
    // Never resolve a symlink, even when its target is a directory or outside
    // the input tree. Runtime-absolute and dangling links remain unchanged.
    if (type === "directory") {
      for (const name of readdirSync(source).sort())
        visit(path.join(relative, name));
    }
  }
  visit("");
  return entries;
}

function overlay(base, addition) {
  const merged = new Map(base);
  for (const [relative, entry] of addition) {
    const previous = merged.get(relative);
    if (previous && previous.type !== entry.type)
      throw new Error(
        `Conflicting filesystem types at ${relative || "."}: ${previous.type} / ${entry.type}`,
      );
    merged.set(relative, entry);
  }
  return merged;
}

function addParentDirectories(entries, root, relativePath) {
  const parts = relativePath.split(path.sep);
  let current = "";
  for (let i = 0; i < parts.length - 1; i++) {
    current = current ? path.join(current, parts[i]) : parts[i];
    if (!entries.has(current)) {
      const dirSource = path.join(root, current);
      const metadata = lstatSync(dirSource);
      if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
        throw new Error(`Parent must be a real directory: ${dirSource}`);
      }
      entries.set(current, { source: dirSource, metadata, type: "directory" });
    }
  }
}

function addFileEntry(entries, root, posixRelative, modeOverride) {
  const relative = posixRelative.split("/").join(path.sep);
  const source = path.join(root, relative);
  const metadata = lstatSync(source);
  if (metadata.isSymbolicLink() || !metadata.isFile()) {
    throw new Error(`Expected regular file: ${source}`);
  }
  addParentDirectories(entries, root, relative);
  const previous = entries.get(relative);
  if (previous && previous.type !== "file") {
    throw new Error(
      `Conflicting filesystem types at ${relative}: ${previous.type} / file`,
    );
  }
  entries.set(relative, { source, metadata, type: "file", modeOverride });
}

function addSubtree(entries, root, posixSubdir) {
  const relativeSubdir = posixSubdir.split("/").join(path.sep);
  const fullSubdir = path.join(root, relativeSubdir);
  const subMeta = lstatSync(fullSubdir);
  if (subMeta.isSymbolicLink() || !subMeta.isDirectory()) {
    throw new Error(`Expected real directory: ${fullSubdir}`);
  }
  addParentDirectories(entries, root, relativeSubdir);
  const subInventory = inventory(fullSubdir);
  for (const [rel, entry] of subInventory) {
    const combined = rel ? path.join(relativeSubdir, rel) : relativeSubdir;
    const previous = entries.get(combined);
    if (previous && previous.type !== entry.type) {
      throw new Error(
        `Conflicting filesystem types at ${combined}: ${previous.type} / ${entry.type}`,
      );
    }
    entries.set(combined, entry);
  }
}

/**
 * Compute the transitive production package closure needed for `rootPackages`,
 * excluding non-runtime dev/studio/non-Postgres packages.
 */
export function resolveRuntimePackageClosure(productionModulesRoot, rootPackages) {
  const selected = new Set();
  const queue = [...rootPackages];

  function readPackageManifest(pkgDir) {
    const manifestPath = path.join(pkgDir, "package.json");
    try {
      const meta = lstatSync(manifestPath);
      if (!meta.isFile() || meta.isSymbolicLink()) return null;
      return JSON.parse(readFileSync(manifestPath, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    }
  }

  function enqueueFromManifest(manifest) {
    if (!manifest || typeof manifest !== "object") return;
    for (const group of [manifest.dependencies, manifest.optionalDependencies]) {
      if (!group || typeof group !== "object") continue;
      for (const dep of Object.keys(group)) {
        if (!selected.has(dep) && !isExcludedRuntimePackage(dep)) {
          queue.push(dep);
        }
      }
    }
  }

  function scanNestedPackages(pkgDir) {
    const nestedRoot = path.join(pkgDir, "node_modules");
    let entries;
    try {
      if (!lstatSync(nestedRoot).isDirectory()) return;
      entries = readdirSync(nestedRoot).sort();
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return;
      throw error;
    }
    for (const name of entries) {
      if (name.startsWith(".")) continue;
      if (name.startsWith("@")) {
        const scopeDir = path.join(nestedRoot, name);
        let scoped;
        try {
          if (!lstatSync(scopeDir).isDirectory()) continue;
          scoped = readdirSync(scopeDir).sort();
        } catch {
          continue;
        }
        for (const child of scoped) {
          const fullName = `${name}/${child}`;
          if (isExcludedRuntimePackage(fullName)) continue;
          const childDir = path.join(scopeDir, child);
          enqueueFromManifest(readPackageManifest(childDir));
          scanNestedPackages(childDir);
        }
      } else {
        if (isExcludedRuntimePackage(name)) continue;
        const childDir = path.join(nestedRoot, name);
        enqueueFromManifest(readPackageManifest(childDir));
        scanNestedPackages(childDir);
      }
    }
  }

  while (queue.length > 0) {
    const pkgName = queue.shift();
    if (!pkgName || selected.has(pkgName) || isExcludedRuntimePackage(pkgName)) {
      continue;
    }
    const pkgDir = path.join(productionModulesRoot, ...pkgName.split("/"));
    let meta;
    try {
      meta = lstatSync(pkgDir);
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") continue;
      throw error;
    }
    if (!meta.isDirectory() && !meta.isSymbolicLink()) continue;
    selected.add(pkgName);
    if (meta.isDirectory() && !SHALLOW_RUNTIME_PACKAGES.has(pkgName)) {
      enqueueFromManifest(readPackageManifest(pkgDir));
      scanNestedPackages(pkgDir);
    }
  }
  return selected;
}

function collectSelectedProductionModules(productionModulesRoot, selectedPackages) {
  const entries = new Map();
  const rootMeta = lstatSync(productionModulesRoot);
  entries.set("", {
    source: productionModulesRoot,
    metadata: rootMeta,
    type: "directory",
  });

  // Collect each selected top-level package (including @scope parent dirs).
  for (const pkgName of [...selectedPackages].sort()) {
    const relativePkg = pkgName.split("/").join(path.sep);
    const fullPkg = path.join(productionModulesRoot, relativePkg);
    addParentDirectories(entries, productionModulesRoot, relativePkg);
    const subEntries = inventory(fullPkg, (rel) => {
      const fullPosix = `${pkgName}/${rel}`;
      return !isPrunedRuntimeNodeModuleFile(fullPosix);
    });
    for (const [rel, entry] of subEntries) {
      const combined = rel ? path.join(relativePkg, rel) : relativePkg;
      entries.set(combined, entry);
    }
  }

  // Keep .bin launchers only for retained packages (e.g., tsx, prisma).
  const binDir = path.join(productionModulesRoot, ".bin");
  try {
    const binMeta = lstatSync(binDir);
    if (binMeta.isDirectory()) {
      const keptBins = [];
      for (const name of readdirSync(binDir).sort()) {
        const entryPath = path.join(binDir, name);
        const meta = lstatSync(entryPath);
        if (meta.isSymbolicLink()) {
          const target = readlinkSync(entryPath).replace(/\\/g, "/");
          const match = /^\.\.\/(@[^/]+\/[^/]+|[^/]+)\//.exec(target);
          if (match && selectedPackages.has(match[1])) {
            keptBins.push([name, { source: entryPath, metadata: meta, type: "symlink" }]);
          }
        }
      }
      if (keptBins.length > 0) {
        entries.set(".bin", { source: binDir, metadata: binMeta, type: "directory" });
        for (const [name, entry] of keptBins) {
          entries.set(path.join(".bin", name), entry);
        }
      }
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  return entries;
}

function pruneEmptyDirectories(entries, scopePrefixPosix = null) {
  // Remove directories created solely as ancestors of pruned files (never root "").
  // When `scopePrefixPosix` is provided, only empty directories strictly under
  // that prefix are eligible for removal so unrelated empty app directories survive.
  const nonEmptyDirs = new Set([""]);
  for (const [relative, entry] of entries) {
    if (entry.type !== "directory") {
      let current = path.dirname(relative);
      while (current && current !== "." && !nonEmptyDirs.has(current)) {
        nonEmptyDirs.add(current);
        const parent = path.dirname(current);
        if (parent === current) break;
        current = parent;
      }
    }
  }
  const result = new Map();
  for (const [relative, entry] of entries) {
    if (entry.type === "directory" && !nonEmptyDirs.has(relative)) {
      if (
        scopePrefixPosix === null ||
        toPosix(relative).startsWith(scopePrefixPosix)
      ) {
        continue;
      }
    }
    result.set(relative, entry);
  }
  return result;
}

const DETERMINISTIC_DEPENDENCY_EPOCH = new Date(0);

function materialize(entries, destination, options = {}) {
  const fixedTimestamp = options.fixedTimestamp ?? null;
  const directories = [];
  // Parents precede children in both source inventories. Every winning entry is
  // written once, so an output symlink can never become a traversal directory.
  const ordered = [...entries.entries()].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  for (const [relative, entry] of ordered) {
    const target = path.join(destination, relative);
    const atime = fixedTimestamp ?? entry.metadata.atime;
    const mtime = fixedTimestamp ?? entry.metadata.mtime;
    if (entry.type === "directory") {
      mkdirSync(target);
      directories.push([target, entry.metadata]);
    } else if (entry.type === "symlink") {
      symlinkSync(readlinkSync(entry.source), target);
      lutimesSync(target, atime, mtime);
    } else {
      copyFileSync(entry.source, target, constants.COPYFILE_EXCL);
      chmodSync(target, (entry.modeOverride ?? entry.metadata.mode) & 0o7777);
      utimesSync(target, atime, mtime);
    }
  }
  // Apply directory permissions last: read-only input modes must not prevent
  // child creation. Source timestamps (or a fixed constant epoch for
  // consolidated dependencies) keep unchanged dependency trees stable.
  for (const [target, metadata] of directories.reverse()) {
    chmodSync(target, metadata.mode & 0o7777);
    utimesSync(
      target,
      fixedTimestamp ?? metadata.atime,
      fixedTimestamp ?? metadata.mtime,
    );
  }
}

function operatorEntriesFor(operatorRoot) {
  // Load graph inspection lazily so 3-argument assembly runs never load TypeScript.
  const require = createRequire(import.meta.url);
  const { regularRuntimeSource, requiredOperatorFiles } = require(
    "./runtime-cli-graph.mjs",
  );
  const required = requiredOperatorFiles(operatorRoot);
  const entries = new Map();
  const files = [...required]
    .filter((file) => !file.startsWith("generated/"))
    .sort();
  for (const file of files) {
    if (file === "node_modules" || file.startsWith("node_modules/"))
      throw new Error(
        `Operator file must not overlap with node_modules: ${file}`,
      );
    const source = regularRuntimeSource(operatorRoot, file);
    const parts = file.split("/");
    for (let depth = 1; depth < parts.length; depth++) {
      const relativeDir = path.join(...parts.slice(0, depth));
      if (!entries.has(relativeDir)) {
        const dirSource = path.join(operatorRoot, ...parts.slice(0, depth));
        entries.set(relativeDir, {
          source: dirSource,
          metadata: lstatSync(dirSource),
          type: "directory",
        });
      }
    }
    entries.set(path.join(...parts), {
      source,
      metadata: lstatSync(source),
      type: "file",
    });
  }
  return entries;
}

/**
 * Compute the disjoint app and dependency entry maps that `assembleRuntime`
 * materializes, without writing to disk. Exported so deployment tests verify
 * the real assembler plan directly against the repository instead of duplicating
 * its file list.
 */
export function planRuntimeAssembly(
  standalonePath,
  productionModulesPath,
  options = {},
) {
  const standalone = sourceDirectory(standalonePath);
  const productionModules = sourceDirectory(productionModulesPath);
  const appRoot = options.appRoot ? sourceDirectory(options.appRoot) : null;
  const staticSourceRoot = options.staticSourceRoot
    ? sourceDirectory(options.staticSourceRoot)
    : appRoot;
  let operatorRoot = null;
  if (options?.includeOperatorCli !== undefined) {
    if (
      typeof options.includeOperatorCli !== "string" ||
      options.includeOperatorCli.length === 0
    )
      throw new Error("Operator CLI root must be a non-empty directory path");
    operatorRoot = sourceDirectory(options.includeOperatorCli);
  }
  if (overlaps(standalone, productionModules))
    throw new Error("Source and output trees must not overlap");

  const source = inventory(standalone);
  const app = new Map();
  const tracedModules = new Map();
  for (const [relative, entry] of source) {
    if (relative === "node_modules") {
      if (entry.type !== "directory")
        throw new Error("Standalone node_modules must be a real directory");
      tracedModules.set("", entry);
    } else if (relative.startsWith(`node_modules${path.sep}`)) {
      const modRel = relative.slice("node_modules".length + 1);
      if (appRoot && isPrunedRuntimeNodeModuleFile(toPosix(modRel))) continue;
      tracedModules.set(modRel, entry);
    } else {
      app.set(relative, entry);
    }
  }
  let finalApp = app;
  let dependencies;
  let selectedPackages = null;
  if (appRoot) {
    const operatorGraph = requiredOperatorGraph(appRoot);
    const rootPackages = new Set([
      ...MIGRATION_AND_RUNTIME_ROOT_PACKAGES,
      ...operatorGraph.packages,
    ]);
    selectedPackages = resolveRuntimePackageClosure(
      productionModules,
      rootPackages,
    );
    const prunedProduction = collectSelectedProductionModules(
      productionModules,
      selectedPackages,
    );
    dependencies = pruneEmptyDirectories(overlay(tracedModules, prunedProduction));

    // Consolidate static assets, public files, Prisma artifacts, operator CLI
    // sources, and executable entrypoint into one deduplicated app tree.
    addSubtree(app, staticSourceRoot, ".next/static");
    addSubtree(app, appRoot, "public");
    addSubtree(app, appRoot, "generated");
    addSubtree(app, appRoot, "prisma");
    addFileEntry(app, appRoot, "prisma.config.ts");
    addFileEntry(app, appRoot, "package.json");
    addFileEntry(app, appRoot, "tsconfig.json");
    addFileEntry(app, appRoot, "entrypoint.sh", 0o755);
    for (const file of [...operatorGraph.files].sort()) {
      if (
        file === "package.json" ||
        file === "tsconfig.json" ||
        file.startsWith("generated/")
      ) {
        continue;
      }
      regularRuntimeSource(appRoot, file);
      addFileEntry(app, appRoot, file);
    }
    // Prune non-runtime generated/prisma artifacts across the final consolidated
    // app inventory (covering both Next standalone traced files and appRoot),
    // scoping empty-directory cleanup to generated/prisma/ so unrelated empty
    // application directories remain intact.
    for (const relative of [...app.keys()]) {
      if (isPrunedGeneratedPrismaFile(toPosix(relative))) {
        app.delete(relative);
      }
    }
    finalApp = pruneEmptyDirectories(app, "generated/prisma/");
  } else {
    if (operatorRoot !== null) {
      finalApp = overlay(app, operatorEntriesFor(operatorRoot));
    }
    dependencies = overlay(tracedModules, inventory(productionModules));
  }
  return {
    standalone,
    productionModules,
    appRoot,
    operatorRoot,
    app: finalApp,
    dependencies,
    selectedPackages,
  };
}

/** Assemble fresh disjoint trees; production dependencies win file collisions.
 * When `options.appRoot` is provided, performs consolidated production staging:
 * - Prunes dev/studio/build/non-Postgres bloat from `node_modules` while keeping
 *   the complete Next standalone traced runtime + Prisma migrate + operator CLI closure.
 * - Consolidates `.next/static`, `public`, `generated`, `prisma`, `prisma.config.ts`,
 *   `package.json`, `tsconfig.json`, executable `entrypoint.sh`, and the complete
 *   operator CLI source graph into the single `/runtime-output/app` tree so the final
 *   Docker runner stage copies only two disjoint, deduplicated layers.
 */
export function assembleRuntime(
  standalonePath,
  productionModulesPath,
  outputPath,
  options = {},
) {
  const standalone = sourceDirectory(standalonePath);
  const productionModules = sourceDirectory(productionModulesPath);
  const output = path.resolve(outputPath);
  const appRoot = options.appRoot ? sourceDirectory(options.appRoot) : null;
  assertFreshOutput(output);
  const physicalOutput = path.join(
    realpathSync(path.dirname(output)),
    path.basename(output),
  );
  let operatorRoot = null;
  if (options?.includeOperatorCli !== undefined) {
    if (
      typeof options.includeOperatorCli !== "string" ||
      options.includeOperatorCli.length === 0
    )
      throw new Error("Operator CLI root must be a non-empty directory path");
    operatorRoot = sourceDirectory(options.includeOperatorCli);
  }
  if (
    overlaps(standalone, productionModules) ||
    overlaps(standalone, physicalOutput) ||
    overlaps(productionModules, physicalOutput) ||
    (operatorRoot !== null && overlaps(operatorRoot, physicalOutput)) ||
    (appRoot && overlaps(appRoot, physicalOutput))
  )
    throw new Error("Source and output trees must not overlap");

  const plan = planRuntimeAssembly(standalone, productionModules, options);
  mkdirSync(output);
  const appPath = path.join(output, "app");
  const dependenciesPath = path.join(output, "dependencies", "node_modules");
  mkdirSync(path.dirname(dependenciesPath));
  materialize(plan.app, appPath);
  materialize(
    plan.dependencies,
    dependenciesPath,
    appRoot ? { fixedTimestamp: DETERMINISTIC_DEPENDENCY_EPOCH } : undefined,
  );
  return { appPath, dependenciesPath, selectedPackages: plan.selectedPackages };
}

function parseCliArgs(argv) {
  const positional = [];
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--app-root") {
      const value = argv[++i];
      if (!value || options.appRoot || options.includeOperatorCli) return null;
      options.appRoot = value;
    } else if (arg === "--include-operator-cli") {
      const value = argv[++i];
      if (!value || options.appRoot || options.includeOperatorCli) return null;
      options.includeOperatorCli = value;
    } else if (arg.startsWith("--")) {
      return null;
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== 3) return null;
  return {
    standalonePath: positional[0],
    productionModulesPath: positional[1],
    outputPath: positional[2],
    options,
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (!parsed) {
    console.error(
      "Usage: node scripts/assemble-runtime.mjs STANDALONE PRODUCTION_NODE_MODULES FRESH_OUTPUT [--app-root APP_ROOT | --include-operator-cli REPO_ROOT]",
    );
    process.exitCode = 64;
  } else {
    try {
      assembleRuntime(
        parsed.standalonePath,
        parsed.productionModulesPath,
        parsed.outputPath,
        parsed.options,
      );
    } catch (error) {
      console.error(`Runtime assembly failed: ${error.message}`);
      process.exitCode = 1;
    }
  }
}
