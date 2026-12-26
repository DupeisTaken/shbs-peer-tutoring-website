import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ISSUE_MARKER = "<!-- shbs-monthly-dependency-review -->";
export const ISSUE_LABEL = "enhancement";
export const DEFAULT_TITLE = "Monthly dependency review";

const SEVERITY_ORDER = {
  critical: 0,
  high: 1,
  moderate: 2,
  low: 3,
  info: 4,
};

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

/**
 * Parse a loose semver string (with optional leading `v`) into numeric parts.
 * Returns null if the string does not start with `major.minor.patch` or `major.minor` / `major`.
 */
export function parseSemver(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/^v/i, "");
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(
    trimmed,
  );
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: match[2] === undefined ? 0 : Number(match[2]),
    patch: match[3] === undefined ? 0 : Number(match[3]),
    prerelease: match[4] ?? null,
    raw: raw.trim(),
  };
}

/**
 * Compare two parsed semver objects (a - b).
 * Stable releases sort above prereleases of the same major.minor.patch.
 */
export function compareSemver(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease === b.prerelease) return 0;
  if (a.prerelease === null) return 1;
  if (b.prerelease === null) return -1;
  return a.prerelease.localeCompare(b.prerelease);
}

/**
 * Classify the semver bump from `current` to `latest`.
 * Returns "none" when `latest` is not newer than `current`.
 */
export function classifySemverUpdate(current, latest) {
  const from = parseSemver(current);
  const to = parseSemver(latest);
  if (!from || !to) {
    if (!current || !latest || current === latest) return "none";
    return "other";
  }
  if (compareSemver(to, from) <= 0) return "none";
  if (to.major > from.major) return "major";
  if (to.minor > from.minor) return "minor";
  if (to.patch > from.patch) return "patch";
  return "prerelease";
}

/**
 * Parse `npm outdated --json` output into minor/patch vs major groups.
 * Local `file:` overrides (such as tools/next-lint-glob) are excluded.
 */
export function parseNpmOutdated(rawText, packageJson = {}) {
  const trimmed = (rawText ?? "").trim();
  if (!trimmed) {
    return { minorAndPatch: [], major: [] };
  }
  const parsed = JSON.parse(trimmed);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { minorAndPatch: [], major: [] };
  }

  const deps = packageJson.dependencies ?? {};
  const devDeps = packageJson.devDependencies ?? {};
  const minorAndPatch = [];
  const major = [];

  for (const [name, entry] of Object.entries(parsed)) {
    if (!entry || typeof entry !== "object") continue;
    const declaredRange = deps[name] ?? devDeps[name];
    if (typeof declaredRange === "string" && declaredRange.startsWith("file:")) {
      continue;
    }

    const current = typeof entry.current === "string" ? entry.current : "";
    const wanted = typeof entry.wanted === "string" ? entry.wanted : current;
    const latest = typeof entry.latest === "string" ? entry.latest : wanted;
    const changeType = classifySemverUpdate(current, latest);
    if (changeType === "none") continue;

    const scope =
      Object.hasOwn(deps, name)
        ? "dependencies"
        : Object.hasOwn(devDeps, name)
          ? "devDependencies"
          : (entry.type ?? "dependencies");

    const record = {
      name,
      scope,
      current,
      wanted,
      latest,
      changeType,
    };

    if (changeType === "major") {
      major.push(record);
    } else {
      minorAndPatch.push(record);
    }
  }

  const byName = (a, b) => a.name.localeCompare(b.name);
  minorAndPatch.sort(byName);
  major.sort(byName);
  return { minorAndPatch, major };
}

/**
 * Parse `npm audit --json` (v2 format) into a sorted advisory list.
 */
export function parseNpmAudit(rawText) {
  const trimmed = (rawText ?? "").trim();
  if (!trimmed) return [];
  const parsed = JSON.parse(trimmed);
  const vulnerabilities = parsed?.vulnerabilities;
  if (!vulnerabilities || typeof vulnerabilities !== "object") return [];

  const rows = [];
  for (const [name, entry] of Object.entries(vulnerabilities)) {
    if (!entry || typeof entry !== "object") continue;
    const severity = String(entry.severity ?? "info").toLowerCase();
    const viaEntries = Array.isArray(entry.via) ? entry.via : [];
    const titles = [];
    for (const item of viaEntries) {
      if (typeof item === "string") {
        titles.push(`via ${item}`);
      } else if (item && typeof item === "object" && typeof item.title === "string") {
        titles.push(item.title);
      }
    }

    let fixSummary = "No automatic fix";
    if (entry.fixAvailable === true) {
      fixSummary = "Available";
    } else if (entry.fixAvailable && typeof entry.fixAvailable === "object") {
      const fix = entry.fixAvailable;
      fixSummary = `${fix.name ?? name}@${fix.version ?? "latest"}${fix.isSemVerMajor ? " (major)" : ""}`;
    }

    rows.push({
      name,
      severity,
      isDirect: Boolean(entry.isDirect),
      fixAvailable: fixSummary,
      summary: titles.length > 0 ? [...new Set(titles)].join("; ") : "See npm audit",
    });
  }

  rows.sort((a, b) => {
    const sevDiff =
      (SEVERITY_ORDER[a.severity] ?? 99) - (SEVERITY_ORDER[b.severity] ?? 99);
    if (sevDiff !== 0) return sevDiff;
    return a.name.localeCompare(b.name);
  });

  return rows;
}

/**
 * Extract external Docker base images from Dockerfile `FROM` directives,
 * skipping internal multi-stage aliases (e.g. `FROM base AS deps`).
 */
export function extractDockerfileBaseImages(dockerfileText) {
  const stageAliases = new Set();
  const seenImages = new Map();

  for (const rawLine of String(dockerfileText ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/i.exec(
      line,
    );
    if (!match) continue;
    const imageRef = match[1];
    const alias = match[2];
    if (alias) stageAliases.add(alias.toLowerCase());

    if (stageAliases.has(imageRef.toLowerCase()) && !imageRef.includes(":") && !imageRef.includes("/") && !imageRef.includes("@")) {
      continue;
    }

    // Strip any immutable @sha256:... digest before splitting repository:tag so
    // digest colons and registry host ports never corrupt repository/tag parsing.
    const atIndex = imageRef.indexOf("@");
    const refWithoutDigest = atIndex > 0 ? imageRef.slice(0, atIndex) : imageRef;
    const lastSlash = refWithoutDigest.lastIndexOf("/");
    const colonIndex = refWithoutDigest.lastIndexOf(":");
    const hasTag = colonIndex > lastSlash;
    const repository = hasTag ? refWithoutDigest.slice(0, colonIndex) : refWithoutDigest;
    const tag = hasTag ? refWithoutDigest.slice(colonIndex + 1) : "latest";
    const key = `${repository}:${tag}`;
    if (!seenImages.has(key)) {
      seenImages.set(key, { imageRef: key, repository, tag });
    }
  }

  return [...seenImages.values()];
}

/**
 * Evaluate a Node.js base image against `https://nodejs.org/dist/index.json`,
 * strictly filtering to official LTS lines (`entry.lts` is a non-empty string)
 * so non-LTS odd releases (such as Node 25) are never recommended.
 */
export function findLatestNodeLts(releaseIndex, currentMajor) {
  if (!Array.isArray(releaseIndex)) return null;

  let latestLts = null;
  let latestInCurrentLine = null;

  for (const entry of releaseIndex) {
    if (!entry || typeof entry.version !== "string") continue;
    const parsed = parseSemver(entry.version);
    if (!parsed || parsed.prerelease !== null) continue;

    const isLts = typeof entry.lts === "string" && entry.lts.length > 0;
    if (isLts) {
      if (!latestLts || compareSemver(parsed, latestLts.parsed) > 0) {
        latestLts = {
          major: parsed.major,
          version: entry.version,
          codename: entry.lts,
          parsed,
        };
      }
    }

    if (parsed.major === currentMajor) {
      if (
        !latestInCurrentLine ||
        compareSemver(parsed, latestInCurrentLine.parsed) > 0
      ) {
        latestInCurrentLine = {
          version: entry.version,
          lts: isLts ? entry.lts : null,
          parsed,
        };
      }
    }
  }

  if (!latestLts) return null;
  return {
    currentMajor,
    latestLtsMajor: latestLts.major,
    latestLtsVersion: latestLts.version,
    latestLtsCodename: latestLts.codename,
    latestCurrentLineVersion: latestInCurrentLine?.version ?? null,
    hasLtsMajorUpgrade: latestLts.major > currentMajor,
  };
}

/**
 * Inspect Dockerfile base images and return actionable LTS upgrade entries.
 */
export function evaluateDockerUpdates(baseImages, nodeReleaseIndex) {
  const updates = [];
  for (const img of baseImages) {
    if (img.repository !== "node") continue;
    const tagMatch = /^(\d+)(-.+)?$/.exec(img.tag);
    if (!tagMatch) continue;
    const currentMajor = Number(tagMatch[1]);
    const suffix = tagMatch[2] ?? "";
    const lts = findLatestNodeLts(nodeReleaseIndex, currentMajor);
    if (!lts || !lts.hasLtsMajorUpgrade) continue;

    updates.push({
      image: img.repository,
      currentTag: img.tag,
      latestTag: `${lts.latestLtsMajor}${suffix}`,
      latestVersion: lts.latestLtsVersion,
      codename: lts.latestLtsCodename,
      changeType: "major",
    });
  }
  return updates;
}

/**
 * Extract unique SHA-pinned external GitHub Actions across workflow and
 * composite action YAML files, along with their version tag comment (`# vX.Y.Z`).
 */
export function extractPinnedActions(workflowFiles) {
  const byRepo = new Map();
  const usesRegex =
    /^\s*(?:-\s+)?uses:\s*([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\/[A-Za-z0-9_.-]+)*@([a-f0-9]{40})(?:\s+#\s*(v?[0-9A-Za-z._-]+))?/;

  for (const { file, content } of workflowFiles) {
    for (const line of String(content ?? "").split(/\r?\n/)) {
      const match = usesRegex.exec(line);
      if (!match) continue;
      const repo = match[1];
      const sha = match[2];
      const tag = match[3] ?? null;

      let entry = byRepo.get(repo);
      if (!entry) {
        entry = {
          repo,
          shas: new Set(),
          tags: new Set(),
          files: new Set(),
        };
        byRepo.set(repo, entry);
      }
      entry.shas.add(sha);
      if (tag) entry.tags.add(tag);
      entry.files.add(file);
    }
  }

  return [...byRepo.values()]
    .map((entry) => ({
      repo: entry.repo,
      shas: [...entry.shas].sort(),
      tags: [...entry.tags].sort(),
      files: [...entry.files].sort(),
    }))
    .sort((a, b) => a.repo.localeCompare(b.repo));
}

/**
 * Compare pinned action version comments against latest GitHub Release tags.
 */
export function comparePinnedActions(pinnedActions, latestReleasesByRepo) {
  const updates = [];
  for (const action of pinnedActions) {
    const latestTag = latestReleasesByRepo?.[action.repo];
    if (!latestTag) continue;

    // Pick the lowest pinned tag across files so drift in any workflow is surfaced.
    const parsedTags = action.tags
      .map((t) => ({ raw: t, parsed: parseSemver(t) }))
      .filter((item) => item.parsed !== null)
      .sort((a, b) => compareSemver(a.parsed, b.parsed));

    const currentTag = parsedTags[0]?.raw ?? action.tags[0] ?? "(untagged SHA)";
    const changeType = parsedTags[0]
      ? classifySemverUpdate(parsedTags[0].raw, latestTag)
      : "other";

    if (changeType === "none") continue;
    updates.push({
      repo: action.repo,
      currentTag,
      latestTag,
      changeType,
      files: action.files,
    });
  }
  return updates.sort((a, b) => a.repo.localeCompare(b.repo));
}

function escapeCell(value) {
  return String(value ?? "")
    .replaceAll("|", "\\|")
    .replace(/\r?\n/g, " ")
    .trim();
}

/**
 * Render the structured dependency report and Markdown issue body.
 */
export function renderDependencyReport({
  generatedAt,
  repository = "",
  sha = "",
  runUrl = "",
  npmAudit = [],
  npmOutdated = { minorAndPatch: [], major: [] },
  dockerUpdates = [],
  actionUpdates = [],
  warnings = [],
}) {
  const counts = {
    securityAdvisories: npmAudit.length,
    npmMinorAndPatch: npmOutdated.minorAndPatch.length,
    npmMajor: npmOutdated.major.length,
    dockerBaseImages: dockerUpdates.length,
    githubActions: actionUpdates.length,
  };

  const totalUpdates =
    counts.securityAdvisories +
    counts.npmMinorAndPatch +
    counts.npmMajor +
    counts.dockerBaseImages +
    counts.githubActions;

  const hasUpdates = totalUpdates > 0;
  const dateLabel = String(generatedAt ?? new Date().toISOString()).slice(0, 10);
  const shortSha = sha ? sha.slice(0, 7) : "unknown";

  const digestPayload = JSON.stringify({
    npmAudit,
    npmOutdated,
    dockerUpdates,
    actionUpdates,
  });
  const digest = createHash("sha256").update(digestPayload).digest("hex").slice(0, 12);

  const lines = [
    ISSUE_MARKER,
    `Automated monthly dependency scan for \`${repository || "this repository"}\`. Automated Dependabot version-update PRs are disabled; use this issue to have an agent or maintainer batch, verify, and open PRs once updates are resolved.`,
    "",
    `- **Last scanned (UTC):** ${dateLabel}`,
    `- **Revision:** \`${shortSha}\``,
    ...(runUrl ? [`- **Workflow run:** ${runUrl}`] : []),
    `- **Findings digest:** \`${digest}\``,
    "",
    "## Summary",
    "",
    "| Category | Count |",
    "| --- | ---: |",
    `| npm security advisories (\`npm audit\`) | ${counts.securityAdvisories} |`,
    `| npm minor & patch updates | ${counts.npmMinorAndPatch} |`,
    `| npm major updates | ${counts.npmMajor} |`,
    `| Docker base image LTS updates | ${counts.dockerBaseImages} |`,
    `| Pinned GitHub Actions updates | ${counts.githubActions} |`,
    "",
  ];

  if (npmAudit.length > 0) {
    lines.push(
      "## Security advisories (`npm audit`)",
      "",
      "| Package | Severity | Direct | Fix | Summary |",
      "| --- | --- | --- | --- | --- |",
    );
    for (const row of npmAudit) {
      lines.push(
        `| \`${escapeCell(row.name)}\` | ${escapeCell(row.severity)} | ${row.isDirect ? "yes" : "transitive"} | ${escapeCell(row.fixAvailable)} | ${escapeCell(row.summary)} |`,
      );
    }
    lines.push("");
  }

  if (npmOutdated.minorAndPatch.length > 0) {
    lines.push(
      "## npm — Minor & patch updates",
      "",
      "| Package | Scope | Current | Wanted | Latest | Bump |",
      "| --- | --- | --- | --- | --- | --- |",
    );
    for (const row of npmOutdated.minorAndPatch) {
      lines.push(
        `| \`${escapeCell(row.name)}\` | ${escapeCell(row.scope)} | \`${escapeCell(row.current)}\` | \`${escapeCell(row.wanted)}\` | \`${escapeCell(row.latest)}\` | ${escapeCell(row.changeType)} |`,
      );
    }
    lines.push("");
  }

  if (npmOutdated.major.length > 0) {
    lines.push(
      "## npm — Major updates",
      "",
      "| Package | Scope | Current | Latest |",
      "| --- | --- | --- | --- |",
    );
    for (const row of npmOutdated.major) {
      lines.push(
        `| \`${escapeCell(row.name)}\` | ${escapeCell(row.scope)} | \`${escapeCell(row.current)}\` | \`${escapeCell(row.latest)}\` |`,
      );
    }
    lines.push("");
  }

  if (dockerUpdates.length > 0) {
    lines.push(
      "## Docker base images (LTS only)",
      "",
      "| Image | Current tag | Latest LTS tag | Latest LTS release |",
      "| --- | --- | --- | --- |",
    );
    for (const row of dockerUpdates) {
      lines.push(
        `| \`${escapeCell(row.image)}\` | \`${escapeCell(row.currentTag)}\` | \`${escapeCell(row.latestTag)}\` | \`${escapeCell(row.latestVersion)}\` (${escapeCell(row.codename)}) |`,
      );
    }
    lines.push("");
  }

  if (actionUpdates.length > 0) {
    lines.push(
      "## Pinned GitHub Actions",
      "",
      "| Action | Pinned | Latest release | Bump | Workflows |",
      "| --- | --- | --- | --- | --- |",
    );
    for (const row of actionUpdates) {
      const filesList = row.files.map((f) => `\`${escapeCell(f)}\``).join(", ");
      lines.push(
        `| \`${escapeCell(row.repo)}\` | \`${escapeCell(row.currentTag)}\` | \`${escapeCell(row.latestTag)}\` | ${escapeCell(row.changeType)} | ${filesList} |`,
      );
    }
    lines.push("");
  }

  if (!hasUpdates) {
    lines.push("No pending dependency updates or `npm audit` advisories were found in this scan.", "");
  }

  if (warnings.length > 0) {
    lines.push("## Scan warnings", "");
    for (const warning of warnings) {
      lines.push(`- ${warning}`);
    }
    lines.push("");
  }

  lines.push(
    "## Agent handoff checklist",
    "",
    "- Group compatible `npm` minor/patch updates into one PR and verify with `npm run check`, `npm audit`, `npm run test:ci`, and `npm test -- --maxWorkers=1`.",
    "- Isolate major upgrades (`typescript`, `eslint`, `jsdom`, `react-markdown`, Node LTS) into dedicated PRs with breaking-change verification.",
    "- Keep every external GitHub Action pinned to a 40-character commit SHA (`npm run test:ci` enforces SHA pinning).",
    "- Close this issue once the desired updates are resolved; the next monthly scan will open a fresh issue when new updates appear.",
  );

  return {
    marker: ISSUE_MARKER,
    label: ISSUE_LABEL,
    title: DEFAULT_TITLE,
    hasUpdates,
    totalUpdates,
    counts,
    digest,
    warnings,
    body: lines.join("\n"),
  };
}

/**
 * Decide whether to update an existing open review issue or create a new one.
 * Ignores pull requests returned by GitHub's issues endpoint and preserves
 * unrelated labels when ensuring the required category label is present.
 */
export function planIssueSync({ openIssues, marker = ISSUE_MARKER, title, body, label = ISSUE_LABEL }) {
  const existing = (openIssues ?? []).find(
    (issue) =>
      issue &&
      !issue.pull_request &&
      typeof issue.body === "string" &&
      issue.body.includes(marker),
  );

  if (existing) {
    const existingLabels = (existing.labels ?? [])
      .map((item) => (typeof item === "string" ? item : item?.name))
      .filter((name) => typeof name === "string" && name.length > 0);
    const hasLabel = existingLabels.includes(label);
    return {
      action: "update",
      issueNumber: existing.number,
      title,
      body,
      labels: hasLabel ? existingLabels : [...existingLabels, label],
    };
  }

  return {
    action: "create",
    title,
    body,
    labels: [label],
  };
}

function runCommandAllowNonZero(command, args, cwd) {
  const isWinCmd = process.platform === "win32" && /\.cmd$/i.test(command);
  const bin = isWinCmd ? (process.env.ComSpec || "cmd.exe") : command;
  const binArgs = isWinCmd ? ["/d", "/s", "/c", command, ...args] : args;
  try {
    return execFileSync(bin, binArgs, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 20 * 1024 * 1024,
    });
  } catch (error) {
    if (error && typeof error.stdout === "string" && error.stdout.trim()) {
      return error.stdout;
    }
    throw error;
  }
}

async function fetchJsonWithTimeout(url, headers = {}, timeoutMs = 15_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { headers, signal: controller.signal });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} from ${url}`);
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

function loadWorkflowFiles(rootDir) {
  const results = [];
  const workflowDir = path.join(rootDir, ".github/workflows");
  try {
    for (const name of readdirSync(workflowDir).sort()) {
      if (!/\.ya?ml$/.test(name)) continue;
      const full = path.join(workflowDir, name);
      results.push({
        file: path.relative(rootDir, full).replaceAll("\\", "/"),
        content: readFileSync(full, "utf8"),
      });
    }
  } catch {
    // No workflows directory
  }

  const actionsDir = path.join(rootDir, ".github/actions");
  try {
    for (const entry of readdirSync(actionsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      for (const candidate of ["action.yml", "action.yaml"]) {
        const full = path.join(actionsDir, entry.name, candidate);
        try {
          results.push({
            file: path.relative(rootDir, full).replaceAll("\\", "/"),
            content: readFileSync(full, "utf8"),
          });
        } catch {
          // Optional filename variant
        }
      }
    }
  } catch {
    // No composite actions directory
  }

  return results;
}

export async function collectDependencyReport({
  rootDir = REPO_ROOT,
  env = process.env,
  fetchJson = fetchJsonWithTimeout,
  runCommand = runCommandAllowNonZero,
  now = new Date(),
} = {}) {
  const warnings = [];
  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
  const packageJson = JSON.parse(
    readFileSync(path.join(rootDir, "package.json"), "utf8"),
  );

  let npmOutdated = { minorAndPatch: [], major: [] };
  try {
    const outdatedText = runCommand(npmBin, ["outdated", "--json"], rootDir);
    npmOutdated = parseNpmOutdated(outdatedText, packageJson);
  } catch (error) {
    warnings.push(`npm outdated check failed: ${error?.message ?? String(error)}`);
  }

  let npmAudit = [];
  try {
    const auditText = runCommand(npmBin, ["audit", "--json"], rootDir);
    npmAudit = parseNpmAudit(auditText);
  } catch (error) {
    warnings.push(`npm audit check failed: ${error?.message ?? String(error)}`);
  }

  let dockerUpdates = [];
  try {
    const dockerfileText = readFileSync(path.join(rootDir, "Dockerfile"), "utf8");
    const baseImages = extractDockerfileBaseImages(dockerfileText);
    if (baseImages.some((img) => img.repository === "node")) {
      const nodeIndex = await fetchJson("https://nodejs.org/dist/index.json");
      dockerUpdates = evaluateDockerUpdates(baseImages, nodeIndex);
    }
  } catch (error) {
    warnings.push(`Docker base image check failed: ${error?.message ?? String(error)}`);
  }

  let actionUpdates = [];
  try {
    const workflowFiles = loadWorkflowFiles(rootDir);
    const pinnedActions = extractPinnedActions(workflowFiles);
    const token = env.GH_TOKEN || env.GITHUB_TOKEN || "";
    const headers = {
      Accept: "application/vnd.github+json",
      "User-Agent": "shbs-dependency-review-report",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
    const latestReleasesByRepo = {};
    for (const action of pinnedActions) {
      try {
        const release = await fetchJson(
          `https://api.github.com/repos/${action.repo}/releases/latest`,
          headers,
        );
        if (typeof release?.tag_name === "string" && release.tag_name) {
          latestReleasesByRepo[action.repo] = release.tag_name;
        }
      } catch (error) {
        warnings.push(
          `GitHub Action release lookup failed for ${action.repo}: ${error?.message ?? String(error)}`,
        );
      }
    }
    actionUpdates = comparePinnedActions(pinnedActions, latestReleasesByRepo);
  } catch (error) {
    warnings.push(`GitHub Actions check failed: ${error?.message ?? String(error)}`);
  }

  const repository = env.GITHUB_REPOSITORY ?? "";
  const sha = env.GITHUB_SHA ?? "";
  const serverUrl = env.GITHUB_SERVER_URL ?? "https://github.com";
  const runId = env.GITHUB_RUN_ID ?? "";
  const runUrl =
    repository && runId ? `${serverUrl}/${repository}/actions/runs/${runId}` : "";

  return renderDependencyReport({
    generatedAt: now.toISOString(),
    repository,
    sha,
    runUrl,
    npmAudit,
    npmOutdated,
    dockerUpdates,
    actionUpdates,
    warnings,
  });
}

function parseCliArgs(argv) {
  let outputPath = null;
  let writeGithubOutput = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--output" && argv[i + 1]) {
      outputPath = argv[++i];
    } else if (arg === "--github-output") {
      writeGithubOutput = true;
    }
  }
  return { outputPath, writeGithubOutput };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const { outputPath, writeGithubOutput } = parseCliArgs(process.argv.slice(2));
  const report = await collectDependencyReport();
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (outputPath) {
    writeFileSync(outputPath, serialized, "utf8");
  } else {
    process.stdout.write(serialized);
  }
  if (writeGithubOutput && process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `has-updates=${report.hasUpdates ? "true" : "false"}\ntotal-updates=${report.totalUpdates}\n`,
      "utf8",
    );
  }
}
