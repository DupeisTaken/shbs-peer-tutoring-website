import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  existsSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_REPOSITORY = "DupeisTaken/shbs-peer-tutoring-website";
export const DEFAULT_RELEASE_TAG = "help-assets-latest";
export const ARCHIVE_NAME = "help-assets-baked.tar.gz";
export const CHECKSUM_NAME = "help-assets-baked.tar.gz.sha256";

const ALLOWED_FILE =
  /^docs\/guides\/help\/(?:captures\.json|assets\/[a-z0-9]+(?:-[a-z0-9]+)*\.(?:en|zh)\.jpg)$/;
const ALLOWED_DIR = /^docs(?:\/guides(?:\/help(?:\/assets)?)?)?\/?$/;
const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

// Strict GNU tar (`tar -tvzf`) and BSD/libarchive tar (`tar -tvzf`) line parsers.
// Require an exact single-space separator after the timestamp field so leading,
// embedded, or trailing whitespace in entry paths is preserved verbatim and rejected.
const GNU_TAR_VERBOSE_LINE =
  /^([-d][rwxstST-]{9}[.+@]?)\s+\S+\s+\d+\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})? (.+)$/;
const BSD_TAR_VERBOSE_LINE =
  /^([-d][rwxstST-]{9}[.+@]?)\s+\d+\s+\S+\s+\S+\s+\d+\s+(?:[A-Za-z]{3}\s+\d{1,2}|\d{1,2}\s+[A-Za-z]{3})\s+(?:\d{2}:\d{2}|\d{4}) (.+)$/;

function hasControlChar(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function validateRepositoryName(repo) {
  if (typeof repo !== "string" || !REPOSITORY_PATTERN.test(repo)) {
    throw new Error(`Invalid GitHub repository identifier: ${String(repo)}`);
  }
  const [owner, name] = repo.split("/");
  if (
    owner === "." ||
    owner === ".." ||
    name === "." ||
    name === ".." ||
    owner.startsWith("-")
  ) {
    throw new Error(`Invalid GitHub repository identifier: ${repo}`);
  }
  return repo;
}

export function isAllowedHelpTarEntry(rawEntry) {
  if (typeof rawEntry !== "string") return false;
  if (/\s/.test(rawEntry) || hasControlChar(rawEntry)) return false;
  const entry = rawEntry.replace(/^\.\//, "");
  if (!entry || entry.startsWith("/") || entry.includes("\\")) return false;
  if (entry.split("/").some((segment) => segment === "..")) return false;
  return ALLOWED_FILE.test(entry) || ALLOWED_DIR.test(entry);
}

function splitTarLines(
  output,
  label,
  { stripCrLf = process.platform === "win32" } = {},
) {
  if (typeof output !== "string") {
    throw new Error(`Invalid ${label} output`);
  }
  const normalized = stripCrLf ? output.replace(/\r\n/g, "\n") : output;
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function isAllowedTarEntryForType(typeChar, rawEntry) {
  if (!isAllowedHelpTarEntry(rawEntry)) return false;
  const entry = rawEntry.replace(/^\.\//, "");
  return typeChar === "-" ? ALLOWED_FILE.test(entry) : ALLOWED_DIR.test(entry);
}

/** Validate `tar -tvzf` verbose lines (and optionally cross-check 1:1 against
 * verbatim `tar -tzf` paths) so symlinks, hardlinks, device nodes, whitespace
 * or control-character names, and unexpected paths are rejected before any
 * byte is written to the workspace. */
export function validateTarListing(verboseOutput, plainOutput, options = {}) {
  const lines = splitTarLines(verboseOutput, "tar verbose listing", options);
  if (lines.length === 0) {
    throw new Error("Baked help archive is empty");
  }
  const parsedEntries = [];
  const files = [];
  for (const line of lines) {
    if (!line || hasControlChar(line)) {
      throw new Error(
        `Disallowed control character or blank line in help archive listing: ${JSON.stringify(line)}`,
      );
    }
    const typeChar = line[0];
    if (typeChar !== "-" && typeChar !== "d") {
      throw new Error(`Disallowed tar entry type in help archive: ${line}`);
    }
    const match =
      GNU_TAR_VERBOSE_LINE.exec(line) ?? BSD_TAR_VERBOSE_LINE.exec(line);
    const entry = match?.[2];
    if (!entry || !isAllowedTarEntryForType(typeChar, entry)) {
      throw new Error(`Disallowed path in help archive: ${line}`);
    }
    parsedEntries.push({ typeChar, rawEntry: entry });
    if (typeChar === "-") {
      files.push(entry.replace(/^\.\//, ""));
    }
  }
  if (plainOutput !== undefined) {
    const plainLines = splitTarLines(plainOutput, "tar plain listing", options);
    if (plainLines.length !== parsedEntries.length) {
      throw new Error(
        `Tar listing entry count mismatch (verbose=${parsedEntries.length}, plain=${plainLines.length})`,
      );
    }
    for (let i = 0; i < plainLines.length; i += 1) {
      const plainEntry = plainLines[i];
      const { typeChar, rawEntry } = parsedEntries[i];
      if (
        plainEntry !== rawEntry ||
        !isAllowedTarEntryForType(typeChar, plainEntry)
      ) {
        throw new Error(
          `Disallowed or mismatched tar entry in help archive: ${JSON.stringify(plainEntry)}`,
        );
      }
    }
  }
  if (!files.includes("docs/guides/help/captures.json")) {
    throw new Error("Baked help archive is missing docs/guides/help/captures.json");
  }
  return files;
}

export function verifyArchiveChecksum(archiveBytes, checksumText) {
  const match = /^\s*([a-f0-9]{64})(?:\s+\*?(\S+))?\s*$/i.exec(checksumText);
  if (!match) {
    throw new Error("Malformed SHA-256 checksum file for baked help archive");
  }
  const expected = match[1].toLowerCase();
  const listedName = match[2];
  if (listedName && path.posix.basename(listedName) !== ARCHIVE_NAME) {
    throw new Error(`Checksum file targets unexpected archive: ${listedName}`);
  }
  const actual = createHash("sha256").update(archiveBytes).digest("hex");
  if (actual !== expected) {
    throw new Error(
      `Baked help archive SHA-256 mismatch (expected ${expected}, got ${actual})`,
    );
  }
  return actual;
}

export function verifyExtractedCaptures(rootDir) {
  const manifestPath = path.join(rootDir, "docs/guides/help/captures.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (!manifest || !Array.isArray(manifest.screenshots)) {
    throw new Error("Extracted captures.json is missing a screenshots array");
  }
  for (const shot of manifest.screenshots) {
    if (
      typeof shot?.file !== "string" ||
      !/^[a-z0-9]+(?:-[a-z0-9]+)*\.(?:en|zh)\.jpg$/.test(shot.file)
    ) {
      throw new Error(`Invalid screenshot filename in captures.json: ${shot?.file}`);
    }
    if (typeof shot.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(shot.sha256)) {
      throw new Error(`Invalid screenshot sha256 in captures.json: ${shot.file}`);
    }
    const imagePath = path.join(rootDir, "docs/guides/help/assets", shot.file);
    if (!existsSync(imagePath)) {
      throw new Error(`Missing extracted screenshot file: ${shot.file}`);
    }
    const actual = createHash("sha256").update(readFileSync(imagePath)).digest("hex");
    if (actual !== shot.sha256) {
      throw new Error(`Extracted screenshot checksum mismatch: ${shot.file}`);
    }
  }
  return manifest.screenshots.length;
}

function defaultExec(command, args, options = {}) {
  return execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  });
}

function isMissingReleaseError(error) {
  const stderr = String(error?.stderr ?? error?.message ?? "");
  return /release not found|not found|HTTP 404/i.test(stderr);
}

function isGhUnavailableOrUnauthenticated(error) {
  if (error?.code === "ENOENT") return true;
  const stderr = String(error?.stderr ?? error?.message ?? "");
  return /gh auth login|not logged into|authentication|GITHUB_TOKEN|GH_TOKEN/i.test(
    stderr,
  );
}

async function downloadReleaseViaHttps({
  repo,
  tag,
  stagingDir,
  fetchImpl = globalThis.fetch,
}) {
  const validatedRepo = validateRepositoryName(repo);
  if (typeof fetchImpl !== "function") {
    throw new Error("Fetch API is unavailable for public release download");
  }
  const baseUrl = `https://github.com/${validatedRepo}/releases/download/${encodeURIComponent(tag)}`;
  const checksumRes = await fetchImpl(`${baseUrl}/${CHECKSUM_NAME}`);
  if (checksumRes.status === 404) {
    return { status: "missing-release" };
  }
  if (!checksumRes.ok) {
    throw new Error(
      `Failed to download ${CHECKSUM_NAME} from ${repo}@${tag} (HTTP ${checksumRes.status})`,
    );
  }
  const archiveRes = await fetchImpl(`${baseUrl}/${ARCHIVE_NAME}`);
  if (archiveRes.status === 404) {
    return { status: "missing-release" };
  }
  if (!archiveRes.ok) {
    throw new Error(
      `Failed to download ${ARCHIVE_NAME} from ${repo}@${tag} (HTTP ${archiveRes.status})`,
    );
  }
  writeFileSync(
    path.join(stagingDir, CHECKSUM_NAME),
    await checksumRes.text(),
    "utf8",
  );
  writeFileSync(
    path.join(stagingDir, ARCHIVE_NAME),
    Buffer.from(await archiveRes.arrayBuffer()),
  );
  return { status: "downloaded" };
}

export function verifyArchiveAttestation({
  archivePath,
  repo,
  exec = defaultExec,
}) {
  const validatedRepo = validateRepositoryName(repo);
  exec("gh", [
    "attestation",
    "verify",
    archivePath,
    "--repo",
    validatedRepo,
    "--signer-workflow",
    `${validatedRepo}/.github/workflows/help-assets.yml`,
  ]);
  return true;
}

function isAttestationVerificationEnabled(env, verifyAttestation) {
  if (typeof verifyAttestation === "boolean") return verifyAttestation;
  const raw = env?.HELP_ASSETS_VERIFY_ATTESTATION?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

function extractAndVerifyStaging({
  stagingDir,
  rootDir,
  tag,
  repo,
  exec,
  verifyAttestation = false,
}) {
  const archivePath = path.join(stagingDir, ARCHIVE_NAME);
  const checksumPath = path.join(stagingDir, CHECKSUM_NAME);
  const sha = verifyArchiveChecksum(
    readFileSync(archivePath),
    readFileSync(checksumPath, "utf8"),
  );
  let attestationVerified = false;
  if (verifyAttestation) {
    try {
      verifyArchiveAttestation({ archivePath, repo, exec });
      attestationVerified = true;
    } catch (error) {
      throw new Error(
        `Baked help archive attestation verification failed for ${repo}@${tag}: ${error?.stderr || error?.message || String(error)}`,
      );
    }
  }
  const tarExecOpts = { env: { ...process.env, LC_ALL: "C" } };
  const verboseListing = exec("tar", ["-tvzf", archivePath], tarExecOpts);
  const plainListing = exec("tar", ["-tzf", archivePath], tarExecOpts);
  validateTarListing(verboseListing, plainListing);
  exec("tar", ["-xzf", archivePath, "-C", rootDir], tarExecOpts);
  const count = verifyExtractedCaptures(rootDir);
  console.log(
    `Unpacked ${count} verified baked help screenshots from release '${tag}' (${sha.slice(0, 12)}).`,
  );
  return {
    status: "unpacked",
    count,
    sha,
    ...(attestationVerified ? { attestationVerified: true } : {}),
  };
}

export function unpackHelpAssets({
  env = process.env,
  rootDir = process.cwd(),
  exec = defaultExec,
  repo: explicitRepo,
  verifyAttestation,
} = {}) {
  const repo = explicitRepo?.trim() || env.GITHUB_REPOSITORY?.trim();
  const tag = env.HELP_ASSETS_RELEASE_TAG?.trim() || DEFAULT_RELEASE_TAG;
  const requireAttestation = isAttestationVerificationEnabled(
    env,
    verifyAttestation,
  );
  if (!repo) {
    console.log(
      "GITHUB_REPOSITORY is unset; skipping baked help-assets release download.",
    );
    return { status: "skipped", count: 0 };
  }
  validateRepositoryName(repo);

  try {
    exec("gh", ["release", "view", tag, "--repo", repo, "--json", "tagName"]);
  } catch (error) {
    if (isMissingReleaseError(error)) {
      console.log(
        `Release '${tag}' is not published yet on ${repo}; building with clean text-only Help manifest.`,
      );
      return { status: "missing-release", count: 0 };
    }
    throw error;
  }

  const stagingDir = mkdtempSync(path.join(os.tmpdir(), "shbs-help-assets-"));
  try {
    exec("gh", [
      "release",
      "download",
      tag,
      "--repo",
      repo,
      "--pattern",
      ARCHIVE_NAME,
      "--pattern",
      CHECKSUM_NAME,
      "--dir",
      stagingDir,
    ]);
    return extractAndVerifyStaging({
      stagingDir,
      rootDir,
      tag,
      repo,
      exec,
      verifyAttestation: requireAttestation,
    });
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

/** Async entry point that prefers `gh` (authenticated CI/local) and falls back
 * to public GitHub HTTPS release downloads when `gh` is unavailable or unauthenticated. */
export async function unpackHelpAssetsWithFallback({
  env = process.env,
  rootDir = process.cwd(),
  exec = defaultExec,
  fetchImpl = globalThis.fetch,
  repo: explicitRepo,
  verifyAttestation,
} = {}) {
  const repo = explicitRepo?.trim() || env.GITHUB_REPOSITORY?.trim();
  const tag = env.HELP_ASSETS_RELEASE_TAG?.trim() || DEFAULT_RELEASE_TAG;
  const requireAttestation = isAttestationVerificationEnabled(
    env,
    verifyAttestation,
  );
  if (!repo) {
    console.log(
      "GITHUB_REPOSITORY is unset; skipping baked help-assets release download.",
    );
    return { status: "skipped", count: 0 };
  }
  validateRepositoryName(repo);

  try {
    return unpackHelpAssets({
      env,
      rootDir,
      exec,
      repo,
      verifyAttestation: requireAttestation,
    });
  } catch (error) {
    if (!isGhUnavailableOrUnauthenticated(error)) {
      throw error;
    }
  }

  const stagingDir = mkdtempSync(path.join(os.tmpdir(), "shbs-help-assets-"));
  try {
    const download = await downloadReleaseViaHttps({
      repo,
      tag,
      stagingDir,
      fetchImpl,
    });
    if (download.status === "missing-release") {
      console.log(
        `Release '${tag}' is not published yet on ${repo}; building with clean text-only Help manifest.`,
      );
      return { status: "missing-release", count: 0 };
    }
    return extractAndVerifyStaging({
      stagingDir,
      rootDir,
      tag,
      repo,
      exec,
      verifyAttestation: requireAttestation,
    });
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(import.meta.filename)
) {
  const args = process.argv.slice(2);
  const repoFlag = args.find((a) => a.startsWith("--repo="));
  const repo =
    repoFlag !== undefined
      ? validateRepositoryName(repoFlag.slice(7).trim())
      : args.includes("--default-repo")
        ? DEFAULT_REPOSITORY
        : undefined;
  const verifyAttestation = args.includes("--verify-attestation")
    ? true
    : undefined;
  await unpackHelpAssetsWithFallback({ repo, verifyAttestation });
}
