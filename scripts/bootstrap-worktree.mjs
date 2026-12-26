#!/usr/bin/env node
/**
 * Diagnostic-first local worktree doctor & safe bootstrap helper (`npm run worktree:doctor`).
 *
 * Default mode is strictly READ-ONLY: inspects checkout identity, `node_modules`
 * ownership & lockfile parity, `SHBS_WORKSPACE_ROOT` containment & root safety
 * (for both shared junctions and explicitly configured local roots), local
 * `generated/prisma` freshness, `.env` presence (never copies secrets), and
 * `.next` output state.
 *
 * Pass `--setup` to run local `scripts/prisma-generate-if-needed.mjs` ONLY when
 * dependency ownership and lockfile parity checks pass. Never mutates shared
 * junctions, never runs `npm ci` against a junction, and never touches any DB.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isSymbolicLinkOrJunction,
  runPrismaGenerateIfNeeded,
} from "./prisma-generate-if-needed.mjs";

function sha256File(filePath) {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

/**
 * Return true when `candidate` resolves to a filesystem root (`E:\`, `/`, or UNC root).
 * @param {string} candidate
 * @param {{ isWindows?: boolean }} [options]
 */
export function isFilesystemRoot(candidate, options = {}) {
  const isWin = options.isWindows ?? process.platform === "win32";
  const pathApi = isWin ? path.win32 : path.posix;
  const resolved = pathApi.resolve(candidate);
  return pathApi.parse(resolved).root === resolved;
}

/**
 * Return true when `parent` is an absolute path containing `child` (inclusive)
 * on the same volume/root, respecting platform case sensitivity.
 * @param {string} parent
 * @param {string} child
 * @param {{ isWindows?: boolean }} [options]
 */
export function isPathContained(parent, child, options = {}) {
  const isWin = options.isWindows ?? process.platform === "win32";
  const pathApi = isWin ? path.win32 : path.posix;
  if (!pathApi.isAbsolute(parent) || !pathApi.isAbsolute(child)) {
    return false;
  }
  const normParent = pathApi.normalize(parent);
  const normChild = pathApi.normalize(child);
  const compareParent = isWin ? normParent.toLowerCase() : normParent;
  const compareChild = isWin ? normChild.toLowerCase() : normChild;
  const rel = pathApi.relative(compareParent, compareChild);
  if (rel === "") return true;
  if (pathApi.isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${pathApi.sep}`);
}

/**
 * Compute the nearest common ancestor directory for two absolute paths on the
 * same volume, preserving POSIX case sensitivity and root `/`. Returns `null`
 * if the two paths live on incompatible roots (e.g. `C:\` vs `E:\`).
 * @param {string} a
 * @param {string} b
 * @param {{ isWindows?: boolean }} [options]
 */
export function commonAncestor(a, b, options = {}) {
  const isWin = options.isWindows ?? process.platform === "win32";
  const pathApi = isWin ? path.win32 : path.posix;
  const absA = pathApi.resolve(a);
  const absB = pathApi.resolve(b);
  const parsedA = pathApi.parse(absA);
  const parsedB = pathApi.parse(absB);

  const rootA = isWin ? parsedA.root.toLowerCase() : parsedA.root;
  const rootB = isWin ? parsedB.root.toLowerCase() : parsedB.root;
  if (rootA !== rootB) return null;

  const restA = absA
    .slice(parsedA.root.length)
    .split(pathApi.sep)
    .filter(Boolean);
  const restB = absB
    .slice(parsedB.root.length)
    .split(pathApi.sep)
    .filter(Boolean);

  const shared = [];
  for (let i = 0; i < Math.min(restA.length, restB.length); i += 1) {
    const segA = isWin ? restA[i]?.toLowerCase() : restA[i];
    const segB = isWin ? restB[i]?.toLowerCase() : restB[i];
    if (segA !== segB) break;
    shared.push(restA[i]);
  }
  return shared.length === 0
    ? parsedA.root
    : pathApi.join(parsedA.root, ...shared);
}

/**
 * Validate the effective `SHBS_WORKSPACE_ROOT` (configured or Next's default
 * `checkoutRoot`) against `checkoutRoot` and optional `dependencyTarget`
 * (resolved realpath of a shared `node_modules` junction).
 * @param {{ configuredRoot?: string, checkoutRoot: string, dependencyTarget?: string | null, isWindows?: boolean }} params
 */
export function evaluateWorkspaceRoot({
  configuredRoot,
  checkoutRoot,
  dependencyTarget,
  isWindows,
}) {
  const isWin = isWindows ?? process.platform === "win32";
  const pathApi = isWin ? path.win32 : path.posix;
  const trimmed = configuredRoot?.trim() ?? "";

  if (!dependencyTarget) {
    // Checkout-local node_modules: default root (`checkoutRoot`) is already valid.
    // Still validate explicitly configured SHBS_WORKSPACE_ROOT values.
    if (!trimmed) {
      return { ok: true, recommended: checkoutRoot, issue: null };
    }
    if (!pathApi.isAbsolute(trimmed)) {
      return {
        ok: false,
        recommended: checkoutRoot,
        issue: `SHBS_WORKSPACE_ROOT="${trimmed}" must be an absolute path (or unset for a checkout-local node_modules).`,
      };
    }
    if (!isPathContained(trimmed, checkoutRoot, { isWindows: isWin })) {
      return {
        ok: false,
        recommended: checkoutRoot,
        issue: `SHBS_WORKSPACE_ROOT="${trimmed}" does not contain this checkout ("${checkoutRoot}"). Unset it or point it at a containing directory.`,
      };
    }
    if (isFilesystemRoot(trimmed, { isWindows: isWin })) {
      return {
        ok: false,
        recommended: checkoutRoot,
        issue: `SHBS_WORKSPACE_ROOT="${trimmed}" points to a filesystem root, which severely degrades Turbopack dev caching and RAM. Unset it for a checkout-local node_modules.`,
      };
    }
    return { ok: true, recommended: checkoutRoot, issue: null };
  }

  const recommended = commonAncestor(checkoutRoot, dependencyTarget, {
    isWindows: isWin,
  });

  if (recommended === null) {
    return {
      ok: false,
      recommended: null,
      issue:
        "Checkout and shared node_modules reside on different drives/volumes; no common SHBS_WORKSPACE_ROOT exists. Use a checkout-local install or a same-volume sibling worktree.",
    };
  }

  if (!trimmed) {
    // Next.js defaults workspaceRoot to `checkoutRoot` when SHBS_WORKSPACE_ROOT is unset.
    if (
      !isPathContained(checkoutRoot, dependencyTarget, { isWindows: isWin })
    ) {
      if (isFilesystemRoot(recommended, { isWindows: isWin })) {
        return {
          ok: false,
          recommended,
          issue: `SHBS_WORKSPACE_ROOT is unset and the nearest common ancestor with shared node_modules is filesystem root "${recommended}". Prefer a lockfile-matching node_modules under a narrow worktree parent directory.`,
        };
      }
      return {
        ok: false,
        recommended,
        issue: `SHBS_WORKSPACE_ROOT is unset; Next.js defaults to this checkout directory which does not contain shared node_modules (${dependencyTarget}). Set SHBS_WORKSPACE_ROOT="${recommended}".`,
      };
    }
    return { ok: true, recommended, issue: null };
  }

  if (!pathApi.isAbsolute(trimmed)) {
    return {
      ok: false,
      recommended,
      issue: `SHBS_WORKSPACE_ROOT="${trimmed}" must be an absolute path containing both checkout and node_modules (recommended: "${recommended}").`,
    };
  }
  if (
    !isPathContained(trimmed, checkoutRoot, { isWindows: isWin }) ||
    !isPathContained(trimmed, dependencyTarget, { isWindows: isWin })
  ) {
    return {
      ok: false,
      recommended,
      issue: `SHBS_WORKSPACE_ROOT="${trimmed}" does not contain both this checkout and its shared node_modules target (recommended: "${recommended}").`,
    };
  }
  if (isFilesystemRoot(trimmed, { isWindows: isWin })) {
    return {
      ok: false,
      recommended,
      issue: `SHBS_WORKSPACE_ROOT="${trimmed}" points to a filesystem root, which severely degrades Turbopack dev caching and RAM. Narrow it to "${recommended}" or move shared node_modules under a narrower worktree parent.`,
    };
  }
  return { ok: true, recommended, issue: null };
}

/**
 * Inspect worktree setup and optionally run local Prisma codegen (`setupMode`).
 * @param {{ root?: string, setupMode?: boolean, configuredWorkspaceRoot?: string, runGenerate?: (root: string, cliPath: string) => number }} [options]
 */
export function runWorktreeDoctor(options = {}) {
  const root = options.root ?? process.cwd();
  const setupMode = options.setupMode ?? false;
  const configuredWorkspaceRoot =
    options.configuredWorkspaceRoot ?? process.env.SHBS_WORKSPACE_ROOT;

  let branch = "unknown";
  let head = "unknown";
  try {
    branch = execFileSync("git", ["branch", "--show-current"], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    head = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: root,
      encoding: "utf8",
    }).trim();
  } catch {
    /* ignore outside git */
  }

  console.info(`[worktree:doctor] Checkout: ${root}`);
  console.info(`[worktree:doctor] Branch: ${branch || "(detached)"} @ ${head}`);

  const issues = [];
  let depsReadyForPrisma = false;
  const nmPath = path.join(root, "node_modules");

  // Inspect link ownership BEFORE existsSync so dangling junctions are classified accurately.
  if (isSymbolicLinkOrJunction(nmPath)) {
    if (!fs.existsSync(nmPath)) {
      issues.push(
        "node_modules is a broken/dangling symlink or junction. Remove the broken link before recreating a valid junction or running `npm ci`.",
      );
    } else {
      const realTarget = fs.realpathSync(nmPath);
      const targetCheckout = path.dirname(realTarget);
      console.info(
        `[worktree:doctor] node_modules: junction/symlink -> ${realTarget}`,
      );

      const localLock = path.join(root, "package-lock.json");
      const targetLock = path.join(targetCheckout, "package-lock.json");
      let lockParityOk = false;
      if (!fs.existsSync(localLock)) {
        issues.push(
          "Local package-lock.json is missing; cannot verify shared node_modules parity.",
        );
      } else if (!fs.existsSync(targetLock)) {
        issues.push(
          `Shared node_modules target (${targetCheckout}) has no package-lock.json; cannot verify dependency parity before setup.`,
        );
      } else {
        const localHash = sha256File(localLock);
        const targetHash = sha256File(targetLock);
        if (localHash !== targetHash) {
          issues.push(
            `Shared node_modules lockfile mismatch! Checkout=${localHash.slice(0, 12)} vs Target=${targetHash.slice(0, 12)}. Use an isolated install or a lockfile-matching sibling worktree.`,
          );
        } else {
          lockParityOk = true;
          console.info(
            "[worktree:doctor] Lockfile parity: OK (exact SHA-256 match)",
          );
        }
      }

      const rootEval = evaluateWorkspaceRoot({
        configuredRoot: configuredWorkspaceRoot,
        checkoutRoot: root,
        dependencyTarget: realTarget,
      });
      if (!rootEval.ok && rootEval.issue) {
        issues.push(rootEval.issue);
      } else if (configuredWorkspaceRoot?.trim()) {
        console.info(
          `[worktree:doctor] SHBS_WORKSPACE_ROOT="${configuredWorkspaceRoot.trim()}" (OK)`,
        );
      }

      depsReadyForPrisma = lockParityOk;
    }
  } else if (!fs.existsSync(nmPath)) {
    issues.push(
      "Missing node_modules. Run `npm ci` for an isolated install, or link a lockfile-matching sibling node_modules inside the same worktree parent.",
    );
  } else {
    console.info(
      "[worktree:doctor] node_modules: checkout-local directory (OK)",
    );
    const localRootEval = evaluateWorkspaceRoot({
      configuredRoot: configuredWorkspaceRoot,
      checkoutRoot: root,
      dependencyTarget: null,
    });
    if (!localRootEval.ok && localRootEval.issue) {
      issues.push(localRootEval.issue);
    } else if (configuredWorkspaceRoot?.trim()) {
      console.info(
        `[worktree:doctor] SHBS_WORKSPACE_ROOT="${configuredWorkspaceRoot.trim()}" (OK)`,
      );
    }
    depsReadyForPrisma = true;
  }

  // Prisma client ownership & freshness check
  const genLinked =
    isSymbolicLinkOrJunction(path.join(root, "generated")) ||
    isSymbolicLinkOrJunction(path.join(root, "generated", "prisma")) ||
    isSymbolicLinkOrJunction(path.join(root, ".validation"));
  if (genLinked) {
    issues.push(
      "generated/, generated/prisma, or .validation is a symlink/junction. Each worktree must own local directories.",
    );
  } else if (depsReadyForPrisma) {
    const check = runPrismaGenerateIfNeeded({ root, checkOnly: true });
    if (check.status === "skipped") {
      console.info(
        `[worktree:doctor] generated/prisma: up to date (${check.hash.slice(0, 12)})`,
      );
    } else if (setupMode) {
      console.info(
        "[worktree:doctor] --setup: generating local Prisma client...",
      );
      const gen = runPrismaGenerateIfNeeded({
        root,
        runGenerate: options.runGenerate,
      });
      if (gen.status === "failed") {
        issues.push(`prisma generate failed with exit code ${gen.exitCode}.`);
      } else {
        console.info(
          `[worktree:doctor] generated/prisma: generated (${gen.hash.slice(0, 12)})`,
        );
      }
    } else {
      issues.push(
        `generated/prisma is stale (${check.reason}). Run \`npm run prisma:generate\` or \`npm run worktree:doctor -- --setup\`.`,
      );
    }
  } else if (setupMode) {
    issues.push(
      "Skipping --setup prisma generate because node_modules ownership/parity checks failed.",
    );
  }

  if (fs.existsSync(path.join(root, ".env"))) {
    console.info("[worktree:doctor] .env: present");
  } else {
    console.info(
      "[worktree:doctor] .env: absent (create from .env.example for local DB/dev, or pass SKIP_ENV_VALIDATION=1 for offline build/checks).",
    );
  }

  if (fs.existsSync(path.join(root, ".next", "dev", "lock"))) {
    console.warn(
      "[worktree:doctor] .next/dev/lock exists — another `next dev` may own this checkout. Do not run `npm run check` or `npm run build` concurrently.",
    );
  }

  if (issues.length > 0) {
    console.warn("\n[worktree:doctor] Action items:");
    for (const item of issues) {
      console.warn(`  - ${item}`);
    }
    return { ok: false, issues };
  }
  console.info("\n[worktree:doctor] All checks passed.");
  return { ok: true, issues };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const args = new Set(process.argv.slice(2));
  const result = runWorktreeDoctor({ setupMode: args.has("--setup") });
  if (!result.ok) {
    process.exitCode = 1;
  }
}
