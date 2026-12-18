import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { assertCurrentMainSha } from "./ci-publish.mjs";
import { DEFAULT_RELEASE_TAG } from "./unpack-help-assets.mjs";

const SHA_PATTERN = /^[a-f0-9]{40}$/;
const REPOSITORY_PATTERN = /^[\w.-]+\/[\w.-]+$/;
const REQUIRED_BUNDLE_FILES = [
  ".validation/help-assets-bundle/help-assets-baked.tar.gz",
  ".validation/help-assets-bundle/help-assets-baked.tar.gz.sha256",
  ".validation/help-assets-bundle/captures.json",
];
const PDF_DIR = ".validation/help-handbooks-pdf";

function validateMainContext(env, actionLabel) {
  const {
    GITHUB_REF: ref,
    GITHUB_EVENT_NAME: event,
    GITHUB_SHA: sha,
    GITHUB_REPOSITORY: repository,
  } = env;
  if (
    ref !== "refs/heads/main" ||
    !["push", "workflow_dispatch"].includes(event)
  ) {
    throw new Error(`Only main push/dispatch runs may ${actionLabel}.`);
  }
  if (!SHA_PATTERN.test(sha ?? "") || !REPOSITORY_PATTERN.test(repository ?? "")) {
    throw new Error("Missing or malformed GitHub main-branch metadata.");
  }
  return { sha, repository };
}

function validateReleaseInputs(env) {
  const cropMode = env.INPUT_CROP_MODE || "focused";
  const maxImageKb = env.INPUT_MAX_IMAGE_KB || "110";
  const quality = env.INPUT_QUALITY || "85";
  if (cropMode !== "focused" && cropMode !== "full-viewport") {
    throw new Error(`Invalid INPUT_CROP_MODE: ${cropMode}`);
  }
  if (!/^[1-9][0-9]{0,3}$/.test(maxImageKb)) {
    throw new Error(`Invalid INPUT_MAX_IMAGE_KB: ${maxImageKb}`);
  }
  if (
    !/^[1-9][0-9]?$/.test(quality) ||
    Number(quality) < 50 ||
    Number(quality) > 98
  ) {
    throw new Error(`Invalid INPUT_QUALITY: ${quality}`);
  }
  return { cropMode, maxImageKb, quality };
}

function isMissingReleaseError(error) {
  const stderr = String(error?.stderr ?? error?.message ?? "");
  return /release not found|not found|HTTP 404/i.test(stderr);
}

export function collectHelpAssetReleaseFiles(
  fsOps = { existsSync, readdirSync },
) {
  for (const file of REQUIRED_BUNDLE_FILES) {
    if (!fsOps.existsSync(file)) {
      throw new Error(`Missing required help-assets release file: ${file}`);
    }
  }
  if (!fsOps.existsSync(PDF_DIR)) {
    throw new Error(
      `Missing required Geist PDF handbooks directory: ${PDF_DIR}`,
    );
  }
  const pdfs = fsOps
    .readdirSync(PDF_DIR)
    .filter((name) => name.endsWith(".pdf"))
    .sort()
    .map((name) => `${PDF_DIR}/${name}`);
  if (pdfs.length === 0) {
    throw new Error(
      `No Geist PDF handbooks (.pdf) found in ${PDF_DIR}; refusing to publish help-assets-latest without PDFs.`,
    );
  }
  return [...REQUIRED_BUNDLE_FILES, ...pdfs];
}

// Inject only the command and fs boundaries in tests: exercise stale-SHA guards
// and release publication without gh CLI auth, network access, or disk mutation.
export function publishHelpAssetsRelease(
  env,
  run,
  { fsOps = { existsSync, readdirSync }, tag = DEFAULT_RELEASE_TAG } = {},
) {
  const { sha, repository } = validateMainContext(
    env,
    "publish help-assets releases",
  );
  const { cropMode, maxImageKb, quality } = validateReleaseInputs(env);
  const files = collectHelpAssetReleaseFiles(fsOps);

  // Refuse before issuing any GitHub Release API calls if main already moved on.
  assertCurrentMainSha(sha, run, "publish");

  let releaseExists = false;
  try {
    run("gh", ["release", "view", tag, "--repo", repository]);
    releaseExists = true;
  } catch (error) {
    if (!isMissingReleaseError(error)) {
      throw error;
    }
  }

  // Re-check origin/main immediately before mutating help-assets-latest.
  assertCurrentMainSha(sha, run, "publish");

  const notes = `Automatically baked Help screenshots and Geist PDF handbooks from \`${sha.slice(0, 12)}\` (crop_mode=${cropMode}, max_image_kb=${maxImageKb}, quality=${quality}).`;
  if (releaseExists) {
    run("gh", [
      "release",
      "upload",
      tag,
      ...files,
      "--clobber",
      "--repo",
      repository,
    ]);
    run("gh", [
      "release",
      "edit",
      tag,
      "--target",
      sha,
      "--notes",
      notes,
      "--repo",
      repository,
    ]);
  } else {
    run("gh", [
      "release",
      "create",
      tag,
      ...files,
      "--target",
      sha,
      "--title",
      "Help Assets (Latest)",
      "--prerelease",
      "--notes",
      notes,
      "--repo",
      repository,
    ]);
  }
}

export function dispatchDockerBuild(env, run) {
  const { sha, repository } = validateMainContext(
    env,
    "dispatch docker-build.yml",
  );
  // Recheck origin/main immediately before dispatching a full 4-runner image
  // build so superseded bakes never trigger redundant CI waves.
  assertCurrentMainSha(sha, run, "dispatch docker-build.yml for");
  run("gh", [
    "workflow",
    "run",
    "docker-build.yml",
    "--ref",
    "main",
    "--repo",
    repository,
  ]);
}

function defaultRun(command, args) {
  const output = execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (output.trim()) console.log(output.trim());
  return output;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const mode = process.argv[2];
  try {
    if (mode === "release") {
      publishHelpAssetsRelease(process.env, defaultRun);
    } else if (mode === "dispatch") {
      dispatchDockerBuild(process.env, defaultRun);
    } else {
      throw new Error(
        `Usage: node scripts/ci-publish-help-assets.mjs <release|dispatch> (got ${JSON.stringify(mode ?? "")})`,
      );
    }
  } catch (error) {
    if (error && typeof error === "object" && "stderr" in error && error.stderr) {
      const stderrText = String(error.stderr).trim();
      if (stderrText) console.error(stderrText);
    }
    throw error;
  }
}
