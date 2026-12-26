#!/usr/bin/env node
/**
 * Deterministic, checkout-local hash-gated wrapper for `prisma generate`.
 *
 * - Invokes `node_modules/prisma/build/index.js generate --no-hints` directly
 *   (avoiding `npx` launcher overhead on Windows).
 * - Stores both input AND output SHA-256 fingerprints in
 *   `.validation/prisma-gen-stamp.json` (outside `generated/` so runtime Docker
 *   assembly never copies stamp files, while still detecting external regeneration,
 *   partial/corrupted outputs, or mid-generation schema edits).
 * - Exhaustively verifies local ownership of `.validation`, `generated`,
 *   `generated/prisma`, and every existing file/subdirectory under `generated/prisma`
 *   BEFORE invoking Prisma (never short-circuiting on missing files).
 * - Serializes concurrent wrapper invocations per checkout via an atomic lockfile.
 */
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const STAMP_VERSION = 3;
const MALFORMED_LOCK_GRACE_MS = 5_000;
const LOCK_WAIT_MS = 15_000;
const INSTALLED_PRISMA_PACKAGES = [
  "prisma",
  "@prisma/client",
  "@prisma/client-runtime-utils",
];
const REQUIRED_INPUT_FILES = [
  "prisma/schema.prisma",
  "prisma.config.ts",
  "src/server/database-url.ts",
];
const OWNED_DIRECTORIES = [
  "generated",
  path.join("generated", "prisma"),
  path.join("generated", "prisma", "runtime"),
  ".validation",
];
export const REQUIRED_GENERATED_FILES = [
  "generated/prisma/index.js",
  "generated/prisma/index.d.ts",
  "generated/prisma/package.json",
  "generated/prisma/schema.prisma",
  "generated/prisma/runtime/client.js",
  "generated/prisma/runtime/client.d.ts",
  "generated/prisma/query_compiler_fast_bg.js",
  "generated/prisma/query_compiler_fast_bg.wasm",
  "generated/prisma/query_compiler_fast_bg.wasm-base64.js",
];

/**
 * Return true if `targetPath` exists and is a symbolic link or Windows junction.
 * @param {string} targetPath
 */
export function isSymbolicLinkOrJunction(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return false;
    }
    throw error;
  }
}

/**
 * Read a package version from `node_modules/<pkg>/package.json` if present.
 * @param {string} root
 * @param {string} pkg
 */
function readInstalledVersion(root, pkg) {
  const pkgJsonPath = path.join(root, "node_modules", pkg, "package.json");
  if (!fs.existsSync(pkgJsonPath)) return null;
  const parsed = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
  return typeof parsed.version === "string" ? parsed.version : null;
}

/**
 * Recursively verify that no existing entry inside `dir` is a symlink/junction.
 * @param {string} dir
 * @param {string} root
 */
function assertNoSymlinksInSubtree(dir, root) {
  let stat;
  try {
    stat = fs.lstatSync(dir);
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return;
    }
    throw error;
  }
  if (stat.isSymbolicLink()) {
    const rel = path.relative(root, dir).replaceAll("\\", "/");
    throw new Error(
      `Refusing to run prisma generate: "${rel}" is a symlink or junction (${dir}).`,
    );
  }
  if (!stat.isDirectory()) return;
  for (const entry of fs.readdirSync(dir)) {
    assertNoSymlinksInSubtree(path.join(dir, entry), root);
  }
}

/**
 * Exhaustively verify ownership of `.validation`, stamp/lock files, `generated/`,
 * `generated/prisma/`, and every existing file or directory beneath `generated/prisma/`
 * (plus every path in `REQUIRED_GENERATED_FILES`) BEFORE trusting or writing anything.
 * @param {string} root
 * @param {string} stampPath
 * @param {string} lockPath
 */
export function assertOwnedLocalPaths(root, stampPath, lockPath) {
  for (const dir of OWNED_DIRECTORIES) {
    const absDir = path.join(root, dir);
    if (isSymbolicLinkOrJunction(absDir)) {
      throw new Error(
        `Refusing to run prisma generate: "${dir}" is a symlink or junction (${absDir}). ` +
          "Each checkout must own its own local generated/prisma and .validation directories.",
      );
    }
  }
  for (const metaPath of [stampPath, lockPath]) {
    if (isSymbolicLinkOrJunction(metaPath)) {
      throw new Error(
        `Refusing to run prisma generate: metadata path is a symlink (${metaPath}).`,
      );
    }
  }
  for (const rel of REQUIRED_GENERATED_FILES) {
    const abs = path.join(root, rel);
    if (isSymbolicLinkOrJunction(abs)) {
      throw new Error(
        `Refusing to trust or overwrite generated artifact "${rel}": symlink detected (${abs}).`,
      );
    }
  }
  assertNoSymlinksInSubtree(path.join(root, "generated", "prisma"), root);
}

/**
 * Compute a deterministic SHA-256 fingerprint for Prisma codegen inputs.
 * @param {string} root
 */
export function computePrismaGenFingerprint(root) {
  const hash = createHash("sha256");
  hash.update(`stampVersion:${STAMP_VERSION}\n`);
  hash.update(`platform:${process.platform}\n`);
  hash.update(`arch:${process.arch}\n`);

  const prismaVersion = readInstalledVersion(root, "prisma");
  const clientVersion = readInstalledVersion(root, "@prisma/client");
  const runtimeUtilsVersion = readInstalledVersion(
    root,
    "@prisma/client-runtime-utils",
  );
  hash.update(`prisma:${prismaVersion ?? "missing"}\n`);
  hash.update(`@prisma/client:${clientVersion ?? "missing"}\n`);
  hash.update(
    `@prisma/client-runtime-utils:${runtimeUtilsVersion ?? "missing"}\n`,
  );

  for (const rel of REQUIRED_INPUT_FILES) {
    const abs = path.join(root, rel);
    hash.update(`file:${rel}\n`);
    if (fs.existsSync(abs)) {
      hash.update(fs.readFileSync(abs));
    } else {
      hash.update("MISSING");
    }
    hash.update("\n---\n");
  }

  return {
    hash: hash.digest("hex"),
    stampVersion: STAMP_VERSION,
    platform: process.platform,
    arch: process.arch,
    prismaVersion,
    clientVersion,
  };
}

/**
 * Compute the combined SHA-256 output digest across all required generated
 * artifacts, or return `null` if any required artifact is missing or empty.
 * Assumes `assertOwnedLocalPaths` has already run (and still uses `lstatSync`).
 * @param {string} root
 */
export function computeGeneratedOutputHash(root) {
  const hash = createHash("sha256");
  for (const rel of REQUIRED_GENERATED_FILES) {
    const abs = path.join(root, rel);
    let stat;
    try {
      stat = fs.lstatSync(abs);
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        return null;
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw new Error(
        `Refusing to trust generated artifact "${rel}": symlink detected (${abs}).`,
      );
    }
    if (!stat.isFile() || stat.size === 0) {
      return null;
    }
    hash.update(`out:${rel}\n`);
    hash.update(fs.readFileSync(abs));
    hash.update("\n---\n");
  }
  return hash.digest("hex");
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (
      Boolean(error) &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "EPERM"
    );
  }
}

function sleepSync(ms) {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

/**
 * Capture high-resolution file identity and modification/change metadata across all
 * codegen inputs so even an in-flight A -> B -> A edit that reverts back to the same
 * content before generation completes is detected and refused.
 * @param {string} root
 */
function captureInputMetadata(root) {
  const trackedPaths = [
    ...REQUIRED_INPUT_FILES,
    ...INSTALLED_PRISMA_PACKAGES.map((pkg) =>
      path.join("node_modules", pkg, "package.json"),
    ),
  ];
  return trackedPaths
    .map((rel) => {
      const abs = path.join(root, rel);
      try {
        const stat = fs.statSync(abs, { bigint: true });
        return `${rel}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
      } catch (error) {
        if (
          error &&
          typeof error === "object" &&
          "code" in error &&
          error.code === "ENOENT"
        ) {
          return `${rel}:MISSING`;
        }
        throw error;
      }
    })
    .join("\n");
}

function parseLockRecord(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === "object" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.token === "string" &&
      parsed.token.length > 0
    ) {
      return { pid: parsed.pid, token: parsed.token };
    }
  } catch {
    return null;
  }
  return null;
}

function isLockReclaimable(lockPath, malformedLockGraceMs, isAlive) {
  let stat;
  let raw;
  try {
    stat = fs.lstatSync(lockPath);
    if (stat.isSymbolicLink()) return false;
    raw = fs.readFileSync(lockPath, "utf8");
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return false;
    }
    throw error;
  }

  const parsed = parseLockRecord(raw);
  if (parsed) {
    // Never reclaim a lock whose owner process is still alive.
    return !isAlive(parsed.pid);
  }
  // Recover truncated/corrupted locks only after a grace window so a live creator
  // writing its payload immediately after open("wx") is never clobbered.
  return Date.now() - stat.mtimeMs >= malformedLockGraceMs;
}

function tryReclaimStaleLock(lockPath, malformedLockGraceMs, isAlive) {
  const reclaimLockPath = `${lockPath}.reclaim`;
  const reclaimToken = randomUUID();
  let acquired = false;
  try {
    const fd = fs.openSync(reclaimLockPath, "wx");
    try {
      fs.writeFileSync(
        fd,
        JSON.stringify({
          pid: process.pid,
          token: reclaimToken,
          createdAt: Date.now(),
        }),
        "utf8",
      );
    } finally {
      fs.closeSync(fd);
    }
    acquired = true;
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "EEXIST"
    ) {
      // If a prior reclaimer crashed, clean up its dead/aged reclaim sentinel.
      if (isLockReclaimable(reclaimLockPath, malformedLockGraceMs, isAlive)) {
        try {
          fs.unlinkSync(reclaimLockPath);
        } catch {
          /* another contender already removed it */
        }
      }
      return false;
    }
    throw error;
  }

  try {
    if (isLockReclaimable(lockPath, malformedLockGraceMs, isAlive)) {
      try {
        fs.unlinkSync(lockPath);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  } finally {
    if (acquired) {
      try {
        const current = parseLockRecord(
          fs.readFileSync(reclaimLockPath, "utf8"),
        );
        if (current?.token === reclaimToken && current.pid === process.pid) {
          fs.unlinkSync(reclaimLockPath);
        }
      } catch {
        /* ignore already removed */
      }
    }
  }
}

/**
 * Acquire an exclusive checkout-local lockfile under `.validation/` so concurrent
 * wrapper invocations never race on `generated/prisma` or stamp publication.
 * @param {string} lockPath
 * @param {{ lockWaitMs?: number, malformedLockGraceMs?: number, isAlive?: (pid: number) => boolean }} [options]
 */
export function acquireGenerationLock(lockPath, options = {}) {
  const lockWaitMs = options.lockWaitMs ?? LOCK_WAIT_MS;
  const malformedLockGraceMs =
    options.malformedLockGraceMs ?? MALFORMED_LOCK_GRACE_MS;
  const isAlive = options.isAlive ?? isProcessAlive;
  const token = randomUUID();

  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + lockWaitMs;
  while (true) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeFileSync(
          fd,
          JSON.stringify({
            pid: process.pid,
            token,
            createdAt: Date.now(),
          }),
          "utf8",
        );
      } finally {
        fs.closeSync(fd);
      }
      return () => {
        try {
          const stat = fs.lstatSync(lockPath);
          if (stat.isSymbolicLink()) return;
          const current = parseLockRecord(fs.readFileSync(lockPath, "utf8"));
          if (current?.token === token && current.pid === process.pid) {
            fs.unlinkSync(lockPath);
          }
        } catch {
          /* ignore already removed */
        }
      };
    } catch (error) {
      if (!(
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "EEXIST"
      )) {
        throw error;
      }
      if (
        isLockReclaimable(lockPath, malformedLockGraceMs, isAlive) &&
        tryReclaimStaleLock(lockPath, malformedLockGraceMs, isAlive)
      ) {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out waiting for Prisma generation lock (${lockPath}).`,
        );
      }
      sleepSync(25);
    }
  }
}

/**
 * Atomically write the checkout-local stamp file under `.validation/`.
 * @param {string} stampPath
 * @param {Record<string, unknown>} payload
 */
function writeStampAtomically(stampPath, payload) {
  fs.mkdirSync(path.dirname(stampPath), { recursive: true });
  const tempPath = `${stampPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  fs.renameSync(tempPath, stampPath);
}

function readSavedStamp(stampPath) {
  if (!fs.existsSync(stampPath)) return null;
  try {
    const saved = JSON.parse(fs.readFileSync(stampPath, "utf8"));
    if (
      saved &&
      saved.stampVersion === STAMP_VERSION &&
      typeof saved.hash === "string" &&
      typeof saved.outputHash === "string"
    ) {
      return { hash: saved.hash, outputHash: saved.outputHash };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Run hash-gated Prisma codegen for `root`.
 * @param {{ root?: string, force?: boolean, checkOnly?: boolean, runGenerate?: (root: string, cliPath: string) => number }} [options]
 */
export function runPrismaGenerateIfNeeded(options = {}) {
  const root = options.root ?? process.cwd();
  const force = options.force ?? false;
  const checkOnly = options.checkOnly ?? false;
  const stampPath = path.join(root, ".validation", "prisma-gen-stamp.json");
  const lockPath = path.join(root, ".validation", "prisma-gen.lock");

  assertOwnedLocalPaths(root, stampPath, lockPath);

  const checkFreshness = () => {
    const fingerprint = computePrismaGenFingerprint(root);
    const saved = readSavedStamp(stampPath);
    const currentOutputHash = computeGeneratedOutputHash(root);
    const isFresh =
      !force &&
      currentOutputHash !== null &&
      saved !== null &&
      saved.hash === fingerprint.hash &&
      saved.outputHash === currentOutputHash;
    return { fingerprint, saved, currentOutputHash, isFresh };
  };

  if (checkOnly) {
    const { fingerprint, saved, currentOutputHash, isFresh } = checkFreshness();
    if (isFresh) {
      return {
        status: "skipped",
        hash: fingerprint.hash,
        outputHash: currentOutputHash,
      };
    }
    let reason = "fingerprint_changed";
    if (currentOutputHash === null) {
      reason = "missing_artifacts";
    } else if (
      saved !== null &&
      saved.hash === fingerprint.hash &&
      saved.outputHash !== currentOutputHash
    ) {
      reason = "output_changed";
    }
    return { status: "stale", hash: fingerprint.hash, reason };
  }

  const releaseLock = acquireGenerationLock(lockPath, {
    lockWaitMs: options.lockWaitMs,
    malformedLockGraceMs: options.malformedLockGraceMs,
    isAlive: options.isAlive,
  });
  try {
    assertOwnedLocalPaths(root, stampPath, lockPath);
    const initial = checkFreshness();
    if (initial.isFresh) {
      return {
        status: "skipped",
        hash: initial.fingerprint.hash,
        outputHash: initial.currentOutputHash,
      };
    }

    const cliPath = path.join(
      root,
      "node_modules",
      "prisma",
      "build",
      "index.js",
    );
    if (!fs.existsSync(cliPath)) {
      throw new Error(
        `Prisma CLI not found at ${cliPath}. Install dependencies before generating.`,
      );
    }

    // Retry once if inputs mutated concurrently during generation (including
    // A -> B -> A reverts detected via high-resolution stat metadata); refuse to
    // publish a stamp when inputs drift across attempts.
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      assertOwnedLocalPaths(root, stampPath, lockPath);
      const beforeMeta = captureInputMetadata(root);
      const beforeFingerprint = computePrismaGenFingerprint(root);

      let exitCode = 1;
      if (options.runGenerate) {
        exitCode = options.runGenerate(root, cliPath);
      } else {
        const res = spawnSync(
          process.execPath,
          [cliPath, "generate", "--no-hints"],
          {
            cwd: root,
            stdio: "inherit",
          },
        );
        if (res.error) {
          throw new Error(
            `Failed to spawn prisma generate: ${res.error.message}`,
          );
        }
        exitCode = res.status ?? 1;
      }

      if (exitCode !== 0) {
        return { status: "failed", exitCode, hash: beforeFingerprint.hash };
      }

      assertOwnedLocalPaths(root, stampPath, lockPath);
      const afterFingerprint = computePrismaGenFingerprint(root);
      const afterMeta = captureInputMetadata(root);
      if (
        afterFingerprint.hash !== beforeFingerprint.hash ||
        afterMeta !== beforeMeta
      ) {
        if (attempt === 1) continue;
        throw new Error(
          "Prisma generation inputs changed during generation; refusing to publish a mismatched freshness stamp.",
        );
      }

      const nextOutputHash = computeGeneratedOutputHash(root);
      if (nextOutputHash === null) {
        throw new Error(
          "prisma generate succeeded but essential generated/prisma artifacts are missing.",
        );
      }

      writeStampAtomically(stampPath, {
        ...afterFingerprint,
        outputHash: nextOutputHash,
        generatedAt: new Date().toISOString(),
      });
      return {
        status: "generated",
        hash: afterFingerprint.hash,
        outputHash: nextOutputHash,
      };
    }

    throw new Error("Unexpected prisma generation loop termination.");
  } finally {
    releaseLock();
  }
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const args = new Set(process.argv.slice(2));
  const force = args.has("--force");
  const checkOnly = args.has("--check");
  const result = runPrismaGenerateIfNeeded({ force, checkOnly });
  if (result.status === "skipped") {
    console.info(
      `[prisma-generate] Up to date (${result.hash.slice(0, 12)}); skipped regeneration.`,
    );
  } else if (result.status === "stale") {
    console.error(
      `[prisma-generate] Stale (${result.reason}); run \`npm run prisma:generate\`.`,
    );
    process.exitCode = 1;
  } else if (result.status === "failed") {
    process.exitCode = result.exitCode;
  }
}
