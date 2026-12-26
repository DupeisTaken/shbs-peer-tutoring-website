#!/usr/bin/env node
/**
 * Checkout-local cache ownership guard.
 *
 * Refuses to read or write checkout-local caches under `.validation/` if
 * `.validation` or any cache path component/file is a symbolic link or Windows
 * junction, preventing one worktree from silently mutating another checkout's
 * ESLint, Prettier, TypeScript, or Prisma freshness caches.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Verify that `root` owns every existing path segment from `root` down to each
 * target path in `targetPaths` (no symlinks or Windows junctions).
 *
 * @param {string} root
 * @param {string[]} targetPaths
 */
export function assertOwnedCachePaths(root, targetPaths) {
  const absRoot = path.resolve(root);
  const checked = new Set();

  for (const rawTarget of targetPaths) {
    const absTarget = path.isAbsolute(rawTarget)
      ? path.resolve(rawTarget)
      : path.resolve(absRoot, rawTarget);
    const rel = path.relative(absRoot, absTarget);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(
        `Refusing to use cache path outside checkout root: "${rawTarget}" (${absTarget}).`,
      );
    }

    const segments = rel.split(path.sep).filter(Boolean);
    let current = absRoot;
    for (const seg of segments) {
      current = path.join(current, seg);
      if (checked.has(current)) continue;
      checked.add(current);
      try {
        const stat = fs.lstatSync(current);
        if (stat.isSymbolicLink()) {
          const displayRel = path
            .relative(absRoot, current)
            .replaceAll("\\", "/");
          throw new Error(
            `Refusing to use checkout-local cache path "${displayRel}": symlink or junction detected (${current}). ` +
              "Each checkout must own its own .validation directory and cache files.",
          );
        }
      } catch (error) {
        if (
          error &&
          typeof error === "object" &&
          "code" in error &&
          error.code === "ENOENT"
        ) {
          break;
        }
        throw error;
      }
    }
  }
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const targets = process.argv.slice(2);
  if (targets.length === 0) {
    console.error(
      "Usage: node scripts/local-cache-guard.mjs <relative-cache-path> [...]",
    );
    process.exit(2);
  }
  try {
    assertOwnedCachePaths(process.cwd(), targets);
  } catch (error) {
    console.error(
      `[local-cache-guard] ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}
