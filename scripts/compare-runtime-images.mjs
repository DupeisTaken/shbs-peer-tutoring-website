import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isAllowlistedRemovedRuntimePath } from "./assemble-runtime.mjs";
import { regularRuntimeSource, requiredOperatorFiles } from "./runtime-cli-graph.mjs";

const root = path.resolve(import.meta.dirname, "..");
const run = (command, args, options = {}) =>
  execFileSync(command, args, {
    cwd: root,
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
const json = (file, value) =>
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
const sha = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function needsStorageComparison(files) {
  return files.some(
    (file) =>
      [
        "Dockerfile",
        ".dockerignore",
        ".github/workflows/docker-build.yml",
        "scripts/test_image_storage_metrics.py",
        "scripts/runtime-cli-graph.mjs",
        "scripts/runtime-cli-graph.test.mjs",
      ].includes(file) ||
      /^scripts\/(assemble-runtime|runtime-file-inventory|compare-runtime-images|image_storage_metrics)(\.|_)/.test(
        file,
      ),
  );
}

export function pinBase(source, digest) {
  source = source.replaceAll("\r\n", "\n");
  assert.match(digest, /^sha256:[a-f0-9]{64}$/);
  const nodeBases = [...source.matchAll(/^FROM node:22-alpine\b(.*)$/gm)];
  const stages = nodeBases.map((match) => {
    const stageMatch = /^\s+AS\s+(\S+)\s*$/.exec(match[1]);
    assert.ok(
      stageMatch,
      "Review changed Node base/stages before comparing layouts",
    );
    return stageMatch[1];
  });
  const layout = stages.join(",");
  assert.ok(
    layout === "deps,build,runner" || layout === "base,runner",
    "Review changed Node base/stages before comparing layouts",
  );
  return source.replace(
    /^FROM node:22-alpine AS /gm,
    `FROM node@${digest} AS `,
  );
}

const NEXT_BUILD_LINE_RE =
  /^RUN (?:--mount=type=cache,\S+ )?(?:NODE_OPTIONS=--max-old-space-size=\d+ )?npm run build$/gm;
const SHARED_NEXT_LINE = "COPY --from=shared-next /.next /app/.next";

export function withExportNextStage(source) {
  source = source.replaceAll("\r\n", "\n");
  assert.equal(
    source.match(NEXT_BUILD_LINE_RE)?.length,
    1,
    "Expected one common Next build",
  );
  return (
    source.trimEnd() +
    "\n\nFROM scratch AS export-next\n" +
    "COPY --from=build /app/.next/standalone /.next/standalone\n" +
    "COPY --from=build /app/.next/static /.next/static\n"
  );
}

export function withSharedNextBuild(source) {
  source = source.replaceAll("\r\n", "\n");
  assert.equal(
    source.match(NEXT_BUILD_LINE_RE)?.length,
    1,
    "Expected one common Next build",
  );
  return source.replace(
    /^RUN (?:--mount=type=cache,\S+ )?(?:NODE_OPTIONS=--max-old-space-size=\d+ )?npm run build$/m,
    SHARED_NEXT_LINE,
  );
}

export function withAppProbe(source) {
  source = source.replaceAll("\r\n", "\n");
  const buildPattern =
    /^(?:RUN (?:--mount=type=cache,\S+ )?(?:NODE_OPTIONS=--max-old-space-size=\d+ )?npm run build|COPY --from=shared-next \/\.next \/app\/\.next)$/gm;
  assert.equal(
    source.match(buildPattern)?.length,
    1,
    "Expected one common Next build",
  );
  // Only final-stage copies/assembly repeat. The expensive Next build stays a
  // shared cached step, avoiding independently generated BUILD_ID differences.
  return source.replace(
    /^(?:RUN (?:--mount=type=cache,\S+ )?(?:NODE_OPTIONS=--max-old-space-size=\d+ )?npm run build|COPY --from=shared-next \/\.next \/app\/\.next)$/m,
    "$&\nRUN printf '\\n// controlled-image-storage-probe\\n' >> /app/.next/standalone/server.js",
  );
}

const AUTOMATED_OPERATOR_ASSEMBLY =
  "RUN node scripts/assemble-runtime.mjs .next/standalone /runtime-production/node_modules /runtime-output --include-operator-cli /app";
const LEGACY_CONSOLIDATED_ASSEMBLY_RE =
  /^RUN node scripts\/assemble-runtime\.mjs \.next\/standalone \/runtime-production\/node_modules \/runtime-output --app-root \/app$/;
const MOUNTED_CONSOLIDATED_ASSEMBLY_RE =
  /^RUN --mount=type=bind,from=prod-deps,source=\/app\/node_modules,target=\/runtime-production\/node_modules node scripts\/assemble-runtime\.mjs \.next\/standalone \/runtime-production\/node_modules \/runtime-output --app-root \/app$/;
const BASELINE_ASSEMBLER_FILES = [
  "scripts/assemble-runtime.mjs",
  "scripts/runtime-cli-graph.mjs",
];
const STORAGE_CACHE_REF_RE =
  /^ghcr\.io\/[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?(?:\/[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)+:buildcache$/;

export function storageCacheArgs(rawRef = process.env.STORAGE_CACHE_REF) {
  const trimmed = typeof rawRef === "string" ? rawRef.trim() : "";
  if (!trimmed) return [];
  assert.ok(
    STORAGE_CACHE_REF_RE.test(trimmed) && !trimmed.includes(".."),
    `Invalid STORAGE_CACHE_REF (expected lowercase ghcr.io/<repo>:buildcache): ${trimmed}`,
  );
  return ["--cache-from", `type=registry,ref=${trimmed}`];
}

export function withBaselineAssembler(source, files) {
  source = source.replaceAll("\r\n", "\n");
  if (!files || files.length === 0) return source;
  for (const file of files) {
    assert.ok(
      BASELINE_ASSEMBLER_FILES.includes(file),
      `Unsupported baseline assembler override file: ${file}`,
    );
  }
  const stages = [...source.matchAll(/^FROM .+ AS runtime-files[ \t]*$/gm)];
  assert.equal(stages.length, 1, "Expected one explicit runtime-files stage");
  const insertAt = stages[0].index + stages[0][0].length;
  const copies = files
    .map(
      (file) => `COPY --from=baseline-assembler /${file} /app/${file}`,
    )
    .join("\n");
  return (
    source.slice(0, insertAt) +
    "\n# Controlled comparison: execute the baseline revision's own runtime assembler.\n" +
    copies +
    source.slice(insertAt)
  );
}

export function extractBaselineAssembler(
  revision,
  destination,
  git = (args) => run("git", args),
) {
  const listed = git([
    "ls-tree",
    "-r",
    "--name-only",
    revision,
    "--",
    ...BASELINE_ASSEMBLER_FILES,
  ])
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .sort();
  if (listed.length === 0) {
    return { dir: null, files: [] };
  }
  const dir = path.join(destination, "baseline-assembler");
  const files = [];
  for (const file of listed) {
    assert.ok(
      BASELINE_ASSEMBLER_FILES.includes(file),
      `Unexpected baseline assembler file: ${file}`,
    );
    const content = git(["show", `${revision}:${file}`]);
    const target = path.join(dir, ...file.split("/"));
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
    files.push({
      path: file,
      sha256: createHash("sha256").update(content).digest("hex"),
    });
  }
  return { dir, files };
}

// A historical Dockerfile can omit newly required operator files. Compare its
// layout with the current explicit payload, without masking runtime differences
// or charging a duplicate final-layer COPY as required application growth.
export function withCommonOperatorPayload(baseline, candidate, requiredFiles) {
  assert.ok(requiredFiles instanceof Set, "The current required operator graph must be supplied");
  baseline = baseline.replaceAll("\r\n", "\n");
  candidate = candidate.replaceAll("\r\n", "\n");
  const prepared = (source) => {
    const stages = [...source.matchAll(/^FROM .+ AS runtime-files\s*$/gm)];
    assert.equal(stages.length, 1, "Expected one explicit runtime-files stage");
    const start = stages[0].index + stages[0][0].length;
    const next = /^FROM /m.exec(source.slice(start));
    assert.ok(next, "Expected a final stage after runtime-files");
    const end = start + next.index;
    assert.match(source.slice(end), /^COPY --from=runtime-files --chown=nextjs:nodejs \/runtime-output\/app \.\/\s*$/m,
      "Prepared operator payload must reach the final application layer");
    const stageBody = source.slice(start, end);
    const files = new Set();
    let automatedAssembly = false;
    let isConsolidated = false;
    for (const { collapsed } of collectRunInstructions(stageBody)) {
      if (collapsed === AUTOMATED_OPERATOR_ASSEMBLY) {
        automatedAssembly = true;
        continue;
      }
      if (
        LEGACY_CONSOLIDATED_ASSEMBLY_RE.test(collapsed) ||
        MOUNTED_CONSOLIDATED_ASSEMBLY_RE.test(collapsed)
      ) {
        isConsolidated = true;
        continue;
      }
      if (
        /--mount=/i.test(collapsed) &&
        /\bassemble-runtime\.mjs\b/.test(collapsed)
      ) {
        assert.fail(
          "Runtime assembly bind mount must be the exact read-only prod-deps mount",
        );
      }
    }
    for (const raw of stageBody.split("\n")) {
      const line = raw.trim();
      if (!/^COPY\b/i.test(line)) continue;
      if (/^COPY --from=(?:runtime-deps|prod-deps) \/app\/node_modules \/runtime-production\/node_modules$/.test(line)) continue;
      const match = /^COPY --from=build \/app\/(\S+) \/runtime-output\/app\/(\S+)\s*$/.exec(line);
      assert.ok(match, "Operator payload copies must name one exact file and destination");
      const [file, target] = match.slice(1);
      assert.ok(/^(?:(?:package|tsconfig)\.json|(?:src|scripts|messages)\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.(?:ts|tsx|js|mjs|json))$/.test(file),
        "Operator payload must be a canonical source file");
      assert.equal(file, target, "Operator payload source and destination must match");
      assert.ok(!files.has(file), "Operator payload has a duplicate explicit file");
      files.add(file);
    }
    if (automatedAssembly) {
      for (const file of requiredFiles) {
        if (file.startsWith("generated/")) continue;
        assert.ok(!files.has(file), "Operator payload has a duplicate explicit file");
        files.add(file);
      }
    } else if (isConsolidated) {
      for (const file of requiredFiles) {
        if (/^(?:src|scripts|messages)\//.test(file)) files.add(file);
      }
    }
    return { files, end };
  };
  const before = prepared(baseline);
  const after = prepared(candidate);
  const runner = baseline.slice(before.end).replace(/\\\n\s*/g, " ");
  const direct = runner.split("\n").flatMap((raw) => {
    const line = raw.trim().replace(/\s+/g, " ");
    if (!/^COPY\b/i.test(line)) return [];
    if (/^COPY --from=runtime-files --chown=nextjs:nodejs \/runtime-output\/(?:app \.\/|dependencies\/node_modules \.\/node_modules)$/.test(line) ||
      line === "COPY --chown=nextjs:nodejs entrypoint.sh ./entrypoint.sh") return [];
    // Never silently ignore JSON, wildcard, quoted or alternative-stage copies:
    // they may already ship the source and would inflate a normalized baseline.
    assert.ok(/^COPY --from=build(?: --chown=nextjs:nodejs)? \/app\//.test(line), "Unsupported baseline runner COPY");
    const args = line.split(/\s+/).slice(line.includes("--chown=") ? 3 : 2);
    assert.ok(args.length >= 2, "Baseline COPY requires sources and a destination");
    const destination = args.pop();
    const canonical = /^(?:\/app\/|\.\/)(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]*\/?$/;
    assert.ok(canonical.test(destination) && !destination.split("/").includes(".."), "Unsupported baseline COPY destination");
    assert.ok(args.length === 1 || destination.endsWith("/"), "Multiple COPY sources require an exact directory destination");
    // Docker treats an existing directory as a directory even without '/'. A
    // differently named destination cannot safely be inferred to be a file.
    assert.ok(destination.endsWith("/") || path.posix.basename(destination) === path.posix.basename(args[0]),
      "Ambiguous baseline COPY destination requires an explicit trailing slash");
    return args.map((source) => {
      assert.ok(/^\/app\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\/?$/.test(source) &&
        !source.split("/").some((part) => part === "." || part === ".."), "Unsupported baseline COPY source");
      return {
        source: source.replace(/^\/app\//, "").replace(/\/$/, ""),
        target: path.posix.normalize(destination.endsWith("/") ? path.posix.join(destination, path.posix.basename(source)) : destination).replace(/^\/app\//, ""),
        directoryTarget: path.posix.normalize(destination).replace(/^\/app\//, "").replace(/\/$/, ""),
      };
    });
  });
  // A source already shipped by the old runner is not a new payload addition.
  // Adding it to the prepared layer would manufacture baseline duplication.
  const addedFiles = [...after.files].filter((file) => !before.files.has(file) &&
    !direct.some(({ source, target, directoryTarget }) =>
      (file === source && file === target) || (file.startsWith(`${source}/`) && source === directoryTarget)),
  ).sort();
  for (const file of addedFiles)
    assert.ok(requiredFiles.has(file), `Prepared addition is outside the required operator graph: ${file}`);
  if (!addedFiles.length) return { source: baseline, addedFiles };
  const copies = addedFiles.map((file) => `COPY --from=build /app/${file} /runtime-output/app/${file}`).join("\n");
  return {
    source: baseline.slice(0, before.end) + "# Controlled comparison: current explicit operator payload.\n" + copies + "\n\n" + baseline.slice(before.end),
    addedFiles,
  };
}

function runnerStageInfo(source) {
  const stages = [...source.matchAll(/^[ \t]*FROM .+ AS runner[ \t]*$/gim)];
  assert.equal(stages.length, 1, "Expected one explicit runner stage");
  const start = stages[0].index + stages[0][0].length;
  const next = /^[ \t]*FROM\s+/im.exec(source.slice(start));
  const end = next ? start + next.index : source.length;
  return { start, end, body: source.slice(start, end) };
}

const CONTINUATION_EOL_RE = /\\[ \t]*$/;

function collectRunInstructions(body) {
  const instructions = [];
  let offset = 0;
  while (offset < body.length) {
    const lineEnd = body.indexOf("\n", offset);
    const nextOffset = lineEnd === -1 ? body.length : lineEnd + 1;
    const line = body.slice(offset, lineEnd === -1 ? body.length : lineEnd);
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      offset = nextOffset;
      continue;
    }
    const spanStart = offset + (/^\s*/.exec(line)?.[0].length ?? 0);
    let spanEnd = lineEnd === -1 ? body.length : lineEnd;
    let curNext = nextOffset;
    let curLine = line;
    const logicalParts = [];
    const pushLogical = (text) => {
      logicalParts.push(
        CONTINUATION_EOL_RE.test(text)
          ? text.replace(CONTINUATION_EOL_RE, "")
          : text,
      );
    };
    pushLogical(line.slice(spanStart - offset));
    while (CONTINUATION_EOL_RE.test(curLine) && curNext < body.length) {
      const contEnd = body.indexOf("\n", curNext);
      const contLine = body.slice(curNext, contEnd === -1 ? body.length : contEnd);
      spanEnd = contEnd === -1 ? body.length : contEnd;
      curNext = contEnd === -1 ? body.length : contEnd + 1;
      // BuildKit ignores blank lines and # comment lines inside a \ continuation.
      if (!contLine.trim() || contLine.trimStart().startsWith("#")) continue;
      pushLogical(contLine);
      curLine = contLine;
    }
    const collapsed = logicalParts.join("").trim().replace(/\s+/g, " ");
    if (/^RUN\s+/i.test(collapsed)) {
      const raw = body.slice(spanStart, spanEnd);
      instructions.push({ spanStart, spanEnd, raw, collapsed });
    }
    offset = curNext;
  }
  return instructions;
}

const CANDIDATE_RUNTIME_OS_UPGRADE_RAW_RE =
  /^(RUN[ \t]+)(apk upgrade --no-cache(?:[ \t]*\\\n[ \t]*&&[ \t]+|[ \t]+&&(?:[ \t]*\\\n[ \t]*|[ \t]+)))(apk add --no-cache openssl(?:\s|$))/;
const CANDIDATE_RUNTIME_OS_UPGRADE_COLLAPSED_RE =
  /^RUN apk upgrade --no-cache && apk add --no-cache openssl(?:$| )/;
const BASELINE_RUNTIME_OS_SETUP_RAW_RE =
  /^(RUN[ \t]+)(apk add --no-cache openssl(?:\s|$))/;
const BASELINE_RUNTIME_OS_SETUP_COLLAPSED_RE =
  /^RUN apk add --no-cache openssl(?:$| )/;

// A historical runner stage can omit `apk upgrade --no-cache` before installing
// OpenSSL. When a candidate adds only that single-layer upstream OS security
// upgrade, apply the exact same `apk upgrade --no-cache` prefix to the
// historical baseline's runner OS setup so storage gates measure packaging
// layout rather than OCI overlay bytes from upstream Alpine CVE patches.
export function withCommonRuntimeOsUpgrades(baseline, candidate) {
  baseline = baseline.replaceAll("\r\n", "\n");
  candidate = candidate.replaceAll("\r\n", "\n");
  const beforeStage = runnerStageInfo(baseline);
  const afterStage = runnerStageInfo(candidate);
  const beforeRuns = collectRunInstructions(beforeStage.body);
  const afterRuns = collectRunInstructions(afterStage.body);

  const afterUpgradeRuns = afterRuns.filter((inst) =>
    /\bapk\s+upgrade\b/i.test(inst.collapsed),
  );
  if (afterUpgradeRuns.length === 0) {
    return { source: baseline, normalizedRuntimeOsUpgrade: false };
  }
  const beforeUpgradeRuns = beforeRuns.filter((inst) =>
    /\bapk\s+upgrade\b/i.test(inst.collapsed),
  );
  if (beforeUpgradeRuns.length > 0) {
    return { source: baseline, normalizedRuntimeOsUpgrade: false };
  }
  // Only authorize normalization when the candidate applies a single,
  // consolidated `apk upgrade --no-cache && apk add --no-cache openssl` layer.
  if (afterUpgradeRuns.length !== 1) {
    return { source: baseline, normalizedRuntimeOsUpgrade: false };
  }
  const candidateUpgrade = afterUpgradeRuns[0];
  const candMatch = CANDIDATE_RUNTIME_OS_UPGRADE_RAW_RE.exec(candidateUpgrade.raw);
  if (
    !candMatch ||
    !CANDIDATE_RUNTIME_OS_UPGRADE_COLLAPSED_RE.test(candidateUpgrade.collapsed) ||
    (candidateUpgrade.collapsed.match(/\bapk\s+upgrade\b/gi)?.length ?? 0) !== 1
  ) {
    return { source: baseline, normalizedRuntimeOsUpgrade: false };
  }

  const beforeTargets = beforeRuns.filter(
    (inst) =>
      BASELINE_RUNTIME_OS_SETUP_RAW_RE.test(inst.raw) &&
      BASELINE_RUNTIME_OS_SETUP_COLLAPSED_RE.test(inst.collapsed),
  );
  if (beforeTargets.length === 0) {
    return { source: baseline, normalizedRuntimeOsUpgrade: false };
  }
  assert.equal(
    beforeTargets.length,
    1,
    "Ambiguous baseline runner OS package setup",
  );
  const target = beforeTargets[0];
  const baseMatch = BASELINE_RUNTIME_OS_SETUP_RAW_RE.exec(target.raw);
  const upgradePrefix = candMatch[2];
  const updatedRun =
    baseMatch[1] + upgradePrefix + target.raw.slice(baseMatch[1].length);
  const updatedBody =
    beforeStage.body.slice(0, target.spanStart) +
    updatedRun +
    beforeStage.body.slice(target.spanEnd);
  return {
    source:
      baseline.slice(0, beforeStage.start) +
      updatedBody +
      baseline.slice(beforeStage.end),
    normalizedRuntimeOsUpgrade: true,
  };
}

export function runtimeConfig(image) {
  const keys = [
    "Cmd",
    "Entrypoint",
    "Env",
    "User",
    "WorkingDir",
    "ExposedPorts",
    "Volumes",
    "StopSignal",
    "Healthcheck",
    "Shell",
  ];
  return {
    architecture: image.Architecture,
    os: image.Os,
    config: Object.fromEntries(
      keys.map((key) => [key, image.Config[key] ?? null]),
    ),
  };
}

const isDigest = (value) =>
  typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);

export function identityDiagnostics(metadata, image) {
  const selected = (value) =>
    isDigest(value) ? value : value === undefined ? "missing" : "invalid";
  // Never log arbitrary metadata values, config contents or Buildx provenance.
  return {
    configDigest: selected(metadata?.["containerimage.config.digest"]),
    manifestDigest: selected(metadata?.["containerimage.digest"]),
    imageId: selected(image?.Id),
  };
}

export function buildIdentity(metadata, image) {
  const hasConfig = Object.hasOwn(metadata ?? {}, "containerimage.config.digest");
  const configDigest = hasConfig ? metadata["containerimage.config.digest"] : null;
  const manifestDigest = metadata?.["containerimage.digest"];
  assert.ok(
    (!hasConfig || isDigest(configDigest)) &&
      isDigest(manifestDigest) && isDigest(image?.Id),
    "Missing or invalid build image identity",
  );
  // Classic Docker identifies an image by its config; the containerd store can
  // identify it by its manifest. Buildx --load intentionally omits the config
  // digest for containerd. Defer that config binding to a verified archive
  // manifest whose hash must equal this independently recorded build digest.
  assert.ok(
    image.Id === configDigest || image.Id === manifestDigest,
    "Loaded image identity does not match the Buildx result",
  );
  return { configDigest, manifestDigest };
}

export function assertMeasuredIdentity(image, identity, exported, currentImage) {
  assert.equal(
    currentImage?.Id,
    image.Id,
    "Tag identity changed during measurement",
  );
  assert.ok(
    isDigest(exported?.config_digest),
    "Exported config identity does not match the Buildx result",
  );
  if (identity.configDigest === null) {
    assert.ok(
      Array.isArray(exported.manifest_digests) &&
        exported.manifest_digests.includes(identity.manifestDigest),
      "Exported manifest identity does not match the Buildx result",
    );
  } else {
    assert.equal(
      exported.config_digest,
      identity.configDigest,
      "Exported config identity does not match the Buildx result",
    );
  }
  assert.deepEqual(
    exported.layers.map((layer) => layer.diff_id),
    image.RootFS.Layers,
    "Exported layer identities changed during measurement",
  );
  return { ...identity, configDigest: exported.config_digest };
}

export function compareInventories(baseline, candidate) {
  const differences = [];
  const first = new Map(baseline.map((entry) => [entry.path, entry]));
  const second = new Map(candidate.map((entry) => [entry.path, entry]));
  for (const name of new Set([...first.keys(), ...second.keys()])) {
    if (JSON.stringify(first.get(name)) !== JSON.stringify(second.get(name)))
      differences.push(name);
  }
  return differences.sort();
}

/**
 * Audit runtime /app inventory differences strictly:
 * - Zero unexpected additions
 * - Zero modifications to retained files/links/modes/ownership
 * - Zero removals outside allowlisted pruned `node_modules/` bloat paths
 */
export function auditRuntimeInventoryDelta(baseline, candidate) {
  const first = new Map(baseline.map((entry) => [entry.path, entry]));
  const second = new Map(candidate.map((entry) => [entry.path, entry]));
  const added = [];
  const modified = [];
  const removedAllowed = [];
  const removedUnexpected = [];
  for (const name of [...new Set([...first.keys(), ...second.keys()])].sort()) {
    const beforeEntry = first.get(name);
    const afterEntry = second.get(name);
    if (!beforeEntry && afterEntry) {
      added.push(name);
    } else if (beforeEntry && !afterEntry) {
      if (isAllowlistedRemovedRuntimePath(name)) removedAllowed.push(name);
      else removedUnexpected.push(name);
    } else if (JSON.stringify(beforeEntry) !== JSON.stringify(afterEntry)) {
      modified.push(name);
    }
  }
  return { added, modified, removedAllowed, removedUnexpected };
}

export function baselineRevision(
  requested = process.env.STORAGE_BASE_REF,
  git = (args) => run("git", args),
) {
  // Manual runs have no event.before; compare against the actual first parent
  // instead of HEAD itself, which would silently skip every packaging change.
  const revision = requested || git(["rev-parse", "HEAD^"]).trim();
  assert.match(revision ?? "", /^[a-f0-9]{40}$/);
  assert.notEqual(
    revision,
    "0".repeat(40),
    "A real baseline commit is required",
  );
  git(["cat-file", "-e", `${revision}^{commit}`]);
  return revision;
}

function scope() {
  const revision = baselineRevision();
  const files = run("git", ["diff", "--name-only", revision, "HEAD", "--"])
    .trim()
    .split(/\r?\n/);
  const compare = needsStorageComparison(files);
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(process.env.GITHUB_OUTPUT, `compare=${compare}\n`);
  console.log(JSON.stringify({ baselineRevision: revision, compare }));
}

function imageInventory(imageId) {
  const name = `shbs-storage-inventory-${randomUUID()}`;
  try {
    return JSON.parse(
      run("docker", [
        "run",
        "--rm",
        "--name",
        name,
        "--read-only",
        "--network",
        "none",
        "--entrypoint",
        "node",
        "--mount",
        `type=bind,src=${path.join(root, "scripts/runtime-file-inventory.mjs")},dst=/tmp/inventory.mjs,readonly`,
        imageId,
        "/tmp/inventory.mjs",
        "/app",
      ]),
    );
  } finally {
    // Only this task-owned inventory container, including after a client timeout.
    try {
      run("docker", ["rm", "-f", name], { stdio: "ignore" });
    } catch {
      /* --rm normally removed it */
    }
  }
}

function compare(output) {
  assert.equal(
    process.env.CI,
    "true",
    "Build comparison is restricted to an isolated CI job",
  );
  const revision = baselineRevision();
  const destination = path.resolve(output);
  const relative = path.relative(root, destination);
  assert.ok(
    relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative),
    "Generated Dockerfiles must be outside the build context",
  );
  mkdirSync(destination); // A pre-existing output is never overwritten.
  const manifest = JSON.parse(
    run("docker", [
      "buildx",
      "imagetools",
      "inspect",
      "node:22-alpine",
      "--format",
      "{{json .Manifest}}",
    ]),
  );
  const base = manifest.manifests?.find(
    (item) =>
      item.platform?.os === "linux" && item.platform?.architecture === "amd64",
  );
  assert.ok(base, "Expected the Linux amd64 Node base manifest");
  const baselineDockerfile = run("git", ["show", `${revision}:Dockerfile`]);
  const candidateDockerfile = readFileSync(path.join(root, "Dockerfile"), "utf8");
  const commonPayload = withCommonOperatorPayload(baselineDockerfile, candidateDockerfile, requiredOperatorFiles(root));
  const commonRuntimeOs = withCommonRuntimeOsUpgrades(commonPayload.source, candidateDockerfile);
  const baselineAssembler = extractBaselineAssembler(revision, destination);
  const cacheArgs = storageCacheArgs(process.env.STORAGE_CACHE_REF);
  const payloadNormalization = {
    scope: "Historical layout with current explicit operator source additions and matching runner OS security upgrades; not the historical released image. Final runtime file/configuration equality and storage gates remain mandatory.",
    baselineDockerfileRevision: revision,
    baselineDockerfileSha256: createHash("sha256").update(baselineDockerfile).digest("hex"),
    candidateDockerfileSha256: createHash("sha256").update(candidateDockerfile).digest("hex"),
    normalizedRuntimeOsUpgrade: commonRuntimeOs.normalizedRuntimeOsUpgrade,
    baselineAssemblerFiles: baselineAssembler.files,
    addedFiles: commonPayload.addedFiles.map((file) => ({
      path: file,
      sha256: createHash("sha256").update(readFileSync(regularRuntimeSource(root, file))).digest("hex"),
    })),
  };
  // Save normalization before builds, so failed comparisons remain reviewable.
  json(path.join(destination, "payload-normalization.json"), payloadNormalization);
  const original = pinBase(commonRuntimeOs.source, base.digest);
  const candidate = pinBase(candidateDockerfile, base.digest);
  if (/\bassemble-runtime\.mjs\b/.test(original)) {
    assert.ok(
      baselineAssembler.files.some(
        (entry) => entry.path === "scripts/assemble-runtime.mjs",
      ),
      `Baseline revision ${revision} is missing scripts/assemble-runtime.mjs required by its Dockerfile`,
    );
  }
  const sharedBaseline = withBaselineAssembler(
    withSharedNextBuild(original),
    baselineAssembler.files.map((entry) => entry.path),
  );
  const sharedNextDir = path.join(destination, "shared-next");
  // Build candidate unmodified first so its real Next.js standalone/static build
  // (and BUILD_ID/prerender-manifest) can be shared verbatim into baseline even
  // when candidate optimizes earlier build stages (preventing false BUILD_ID drift).
  // Baseline runs its own historical runtime assembler scripts from `revision` so
  // candidate pruning/packaging changes are independently audited against baseline.
  const layouts = [
    { role: "candidate", tag: "shbs-storage-candidate:a", source: candidate, exportNext: true },
    { role: "candidateProbe", tag: "shbs-storage-candidate:b", source: withAppProbe(candidate) },
    { role: "baseline", tag: "shbs-storage-baseline:a", source: sharedBaseline, useSharedNext: true, useBaselineAssembler: Boolean(baselineAssembler.dir) },
    { role: "baselineProbe", tag: "shbs-storage-baseline:b", source: withAppProbe(sharedBaseline), useSharedNext: true, useBaselineAssembler: Boolean(baselineAssembler.dir) },
  ];
  for (const layout of layouts) {
    const file = path.join(destination, `${layout.role}.Dockerfile`);
    // Raw Buildx metadata may include provenance. Only the selected digests go
    // into selected JSON reports; the workflow never uploads this raw metadata.
    const metadataFile = path.join(destination, `${layout.role}.build-metadata`);
    writeFileSync(file, layout.source);
    console.log(`Building controlled ${layout.role} layout`);
    const buildArgs = [
      "buildx",
      "build",
      "--load",
      "--platform",
      "linux/amd64",
      "--file",
      file,
      "--tag",
      layout.tag,
      "--metadata-file",
      metadataFile,
      ...cacheArgs,
    ];
    if (layout.useSharedNext) {
      buildArgs.push("--build-context", `shared-next=${sharedNextDir}`);
    }
    if (layout.useBaselineAssembler && baselineAssembler.dir) {
      buildArgs.push("--build-context", `baseline-assembler=${baselineAssembler.dir}`);
    }
    buildArgs.push(".");
    run("docker", buildArgs, { stdio: "inherit", timeout: 420_000 });
    if (layout.exportNext) {
      const exportFile = path.join(destination, "export-next.Dockerfile");
      writeFileSync(exportFile, withExportNextStage(layout.source));
      console.log("Exporting shared Next standalone/static build output for baseline equivalence");
      run(
        "docker",
        [
          "buildx",
          "build",
          "--platform",
          "linux/amd64",
          "--file",
          exportFile,
          "--target",
          "export-next",
          "--output",
          `type=local,dest=${sharedNextDir}`,
          ...cacheArgs,
          ".",
        ],
        { stdio: "inherit", timeout: 420_000 },
      );
    }
    layout.image = JSON.parse(
      run("docker", ["image", "inspect", layout.tag]),
    )[0];
    const metadata = JSON.parse(readFileSync(metadataFile, "utf8"));
    json(
      path.join(destination, `${layout.role}.identity.json`),
      identityDiagnostics(metadata, layout.image),
    );
    layout.identity = buildIdentity(metadata, layout.image);
    // Inventory the bound immutable image, not a mutable tag name.
    layout.inventory = imageInventory(layout.image.Id);
  }
  const byRole = Object.fromEntries(layouts.map((layout) => [layout.role, layout]));
  const orderedLayouts = [
    byRole.baseline,
    byRole.candidate,
    byRole.baselineProbe,
    byRole.candidateProbe,
  ];
  const [before, after, beforeProbe, afterProbe] = orderedLayouts;
  const applicationAudit = auditRuntimeInventoryDelta(
    before.inventory,
    after.inventory,
  );
  const probeAudit = auditRuntimeInventoryDelta(
    beforeProbe.inventory,
    afterProbe.inventory,
  );
  const checks = {
    applicationAdded: applicationAudit.added,
    applicationModified: applicationAudit.modified,
    applicationRemovedUnexpected: applicationAudit.removedUnexpected,
    applicationRemovedAllowedCount: applicationAudit.removedAllowed.length,
    probeAdded: probeAudit.added,
    probeModified: probeAudit.modified,
    probeRemovedUnexpected: probeAudit.removedUnexpected,
    probeRemovedAllowedCount: probeAudit.removedAllowed.length,
    baselineProbeChanges: compareInventories(
      before.inventory,
      beforeProbe.inventory,
    ),
    candidateProbeChanges: compareInventories(
      after.inventory,
      afterProbe.inventory,
    ),
  };
  json(path.join(destination, "file-equivalence.json"), checks);
  assert.deepEqual(
    checks.applicationAdded,
    [],
    "Unexpected files added to runtime /app",
  );
  assert.deepEqual(
    checks.applicationModified,
    [],
    "Retained runtime /app content, links, modes or ownership changed",
  );
  assert.deepEqual(
    checks.applicationRemovedUnexpected,
    [],
    "Unexpected non-bloat files removed from runtime /app",
  );
  assert.deepEqual(checks.probeAdded, []);
  assert.deepEqual(checks.probeModified, []);
  assert.deepEqual(checks.probeRemovedUnexpected, []);
  assert.deepEqual(checks.baselineProbeChanges, ["server.js"]);
  assert.deepEqual(checks.candidateProbeChanges, ["server.js"]);
  for (const layout of orderedLayouts.slice(1))
    assert.deepEqual(runtimeConfig(layout.image), runtimeConfig(before.image));
  const metricsFile = path.join(destination, "layer-metrics.json");
  run(
    "python3",
    [
      "scripts/image_storage_metrics.py",
      before.tag,
      beforeProbe.tag,
      after.tag,
      afterProbe.tag,
      metricsFile,
    ],
    { stdio: "inherit", timeout: 180_000 },
  );
  const metrics = JSON.parse(readFileSync(metricsFile, "utf8"));
  for (const layout of orderedLayouts) {
    layout.identity = assertMeasuredIdentity(
      layout.image,
      layout.identity,
      metrics.images[layout.tag],
      JSON.parse(run("docker", ["image", "inspect", layout.tag]))[0],
    );
  }
  json(path.join(destination, "comparison.json"), {
    sourceRevision: run("git", ["rev-parse", "HEAD"]).trim(),
    baselineDockerfileRevision: revision,
    payloadNormalization,
    baseDigest: base.digest,
    platform: "linux/amd64",
    checks,
    images: orderedLayouts.map((layout) => ({
      role: layout.role,
      tag: layout.tag,
      id: layout.image.Id,
      ...layout.identity,
      dockerSizeBytes: layout.image.Size,
      inventoryCount: layout.inventory.length,
      inventorySha256: sha(layout.inventory),
      rootfsDiffIds: layout.image.RootFS.Layers,
    })),
    metrics,
    limitations:
      "Controlled same-build app-file probe; layer payload/chain proxies are not registry compression, actual production disk savings or a forecast of every release.",
  });
  assert.ok(
    after.image.Size <= before.image.Size,
    "Candidate single-image Docker size grew",
  );
  // Pair metric assertions are also enforced by the archive summarizer CLI.
  console.log(
    `Runtime file/config equivalence passed. Docker image bytes: ${before.image.Size} -> ${after.image.Size}`,
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  try {
    if (process.argv[2] === "scope" && process.argv.length === 3) scope();
    else if (process.argv[2] === "compare" && process.argv.length === 4)
      compare(process.argv[3]);
    else
      throw new Error(
        "Usage: node scripts/compare-runtime-images.mjs scope | compare FRESH_CI_OUTPUT_DIRECTORY",
      );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
