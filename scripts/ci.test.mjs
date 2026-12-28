import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, symlinkSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import yaml from "js-yaml";
import { publishImage } from "./ci-publish.mjs";
import {
  collectHelpAssetReleaseFiles,
  dispatchDockerBuild,
  publishHelpAssetsRelease,
} from "./ci-publish-help-assets.mjs";
import {
  evaluateRehearsalScope,
  matchedRecoveryRehearsalFiles,
  needsRecoveryRehearsal,
} from "./ci-rehearsal-scope.mjs";
import {
  classifySourceTestFiles,
  discoverSourceTestFiles,
} from "./vitest-projects.ts";
import { profileMatrix } from "./scheduling-profile/aggregate-partitions.mjs";
import { groupSlots, profileGroups } from "./scheduling-profile/group-plan.mjs";
import { renderWorker } from "./scheduling-profile/generate-workflow.mjs";
import {
  isAllowedHelpTarEntry,
  unpackHelpAssets,
  unpackHelpAssetsWithFallback,
  validateTarListing,
  verifyArchiveChecksum,
  verifyExtractedCaptures,
} from "./unpack-help-assets.mjs";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";

const root = path.resolve(import.meta.dirname, "..");
const workflow = yaml.load(
  readFileSync(path.join(root, ".github/workflows/docker-build.yml"), "utf8"),
);
const { checks, tests, image, verify, publish } = workflow.jobs;
const warmCache = workflow.jobs["warm-cache"];

test("typed lint has a bounded step-only heap without weakening the full check", () => {
  const staticSteps = checks.steps.filter(
    (step) => step.name === "Generate route types, lint and type-check",
  );
  assert.equal(staticSteps.length, 1);
  const [staticStep] = staticSteps;
  assert.equal(staticStep.run, "npm run check");
  assert.deepEqual(staticStep.env, {
    NODE_OPTIONS: "--max-old-space-size=8192",
  });
  assert.equal(staticStep.if, undefined);
  assert.equal(staticStep["continue-on-error"], undefined);
  assert.equal(checks["continue-on-error"], undefined);
  const packageJson = JSON.parse(
    readFileSync(path.join(root, "package.json"), "utf8"),
  );
  assert.equal(
    packageJson.scripts.check,
    "next typegen && eslint . --max-warnings=0 --cache --cache-location .eslintcache && tsc --noEmit",
  );
  assert.equal(workflow.env?.NODE_OPTIONS, undefined);
  for (const [name, job] of Object.entries(workflow.jobs)) {
    assert.equal(job.env?.NODE_OPTIONS, undefined, `${name} job heap scope`);
    for (const step of job.steps ?? []) {
      if (step === staticStep) continue;
      assert.equal(
        step.env?.NODE_OPTIONS,
        undefined,
        `${name}: ${step.name} heap scope`,
      );
    }
  }
});

test("the stable verify gate rejects failure, cancellation, skips and missing jobs including recovery rehearsal", () => {
  assert.deepEqual(verify.needs, [
    "checks",
    "tests",
    "image",
    "image-storage",
    "recovery-rehearsal",
  ]);
  assert.equal(verify.if, "${{ always() }}");
  const gate = verify.steps[0];
  assert.equal(gate.env.NEEDS_JSON, "${{ toJSON(needs) }}");
  assert.equal(gate.env.EVENT_NAME, "${{ github.event_name }}");
  assert.equal(gate.env.REHEARSE_REQUIRED, "${{ needs.checks.outputs.rehearse }}");
  assert.equal(
    gate.env.STORAGE_COMPARE_REQUIRED,
    "${{ needs.checks.outputs.storage-compare }}",
  );
  const runGate = (
    results,
    eventName = "pull_request",
    rehearseRequired = "false",
    storageCompareRequired = "false",
  ) => {
    const failures = [];
    vm.runInNewContext(gate.with.script, {
      process: {
        env: {
          NEEDS_JSON: JSON.stringify(results),
          EVENT_NAME: eventName,
          REHEARSE_REQUIRED: rehearseRequired,
          STORAGE_COMPARE_REQUIRED: storageCompareRequired,
        },
      },
      core: { setFailed: (message) => failures.push(message) },
    });
    return failures;
  };
  // Execute the actual gate for every core combination when storage-compare and rehearsal are not required.
  const states = ["success", "failure", "cancelled", "skipped", undefined];
  const coreJobs = ["checks", "tests", "image"];
  for (const checkResult of states)
    for (const testResult of states)
      for (const imageResult of states) {
        const results = Object.fromEntries([
          ...[checkResult, testResult, imageResult].flatMap((result, index) =>
            result ? [[coreJobs[index], { result }]] : [],
          ),
          ["image-storage", { result: "skipped" }],
          ["recovery-rehearsal", { result: "skipped" }],
        ]);
        const failures = runGate(results, "pull_request", "false", "false");
        assert.equal(
          failures.length,
          [checkResult, testResult, imageResult].filter(
            (result) => result !== "success",
          ).length,
        );
      }
  // Verify fail-closed image-storage gating across scope outputs.
  const allCoreGreen = Object.fromEntries(
    coreJobs.map((job) => [job, { result: "success" }]),
  );
  for (const [storageRequired, storageResult, shouldPass] of [
    ["true", "success", true],
    ["true", "failure", false],
    ["true", "cancelled", false],
    ["true", "skipped", false],
    ["true", undefined, false],
    ["false", "skipped", true],
    ["false", "success", true],
    ["false", "failure", false],
    ["false", "cancelled", false],
    ["", "skipped", false],
    ["unexpected", "skipped", false],
  ]) {
    const results = {
      ...allCoreGreen,
      ...(storageResult ? { "image-storage": { result: storageResult } } : {}),
      "recovery-rehearsal": { result: "skipped" },
    };
    const failures = runGate(results, "pull_request", "false", storageRequired);
    assert.equal(
      failures.length === 0,
      shouldPass,
      JSON.stringify({ storageRequired, storageResult, failures }),
    );
  }
  // Verify fail-closed recovery-rehearsal gating across events and scope outputs.
  for (const [eventName, rehearseRequired, rehearseResult, shouldPass] of [
    ["pull_request", "true", "success", true],
    ["pull_request", "true", "failure", false],
    ["pull_request", "true", "cancelled", false],
    ["pull_request", "true", "skipped", false],
    ["pull_request", "true", undefined, false],
    ["pull_request", "false", "skipped", true],
    ["pull_request", "false", "success", true],
    ["pull_request", "false", "failure", false],
    ["pull_request", "false", "cancelled", false],
    ["pull_request", "", "skipped", false],
    ["pull_request", "unexpected", "skipped", false],
    ["push", "false", "skipped", true],
    ["push", "false", "failure", false],
    ["push", "", "skipped", false],
    ["workflow_dispatch", "false", "skipped", true],
  ]) {
    const results = {
      ...allCoreGreen,
      "image-storage": { result: "skipped" },
      ...(rehearseResult ? { "recovery-rehearsal": { result: rehearseResult } } : {}),
    };
    const failures = runGate(results, eventName, rehearseRequired, "false");
    assert.equal(
      failures.length === 0,
      shouldPass,
      JSON.stringify({ eventName, rehearseRequired, rehearseResult, failures }),
    );
  }
});

test("recovery rehearsal runs under verify for schema/recovery PRs and stays callable on demand", () => {
  const rehearsalCall = workflow.jobs["recovery-rehearsal"];
  assert.deepEqual(rehearsalCall.needs, ["checks", "image", "image-storage"]);
  assert.match(
    rehearsalCall.if,
    /always\(\) && !cancelled\(\)/,
    "recovery-rehearsal must still run when image-storage is legitimately skipped",
  );
  assert.match(
    rehearsalCall.if,
    /github\.event_name == 'pull_request' && needs\.checks\.outputs\.rehearse == 'true'/,
  );
  assert.match(
    rehearsalCall.if,
    /needs\.checks\.outputs\.storage-compare == 'false' && needs\.image-storage\.result == 'skipped'/,
  );
  assert.equal(rehearsalCall.uses, "./.github/workflows/recovery-rehearsal.yml");
  assert.equal(
    checks.outputs?.rehearse,
    "${{ steps.rehearsal-scope.outputs.rehearse }}",
  );
  const scopeStep = checks.steps.find((step) => step.id === "rehearsal-scope");
  assert.equal(scopeStep?.run, "node scripts/ci-rehearsal-scope.mjs");
  assert.equal(
    scopeStep?.env?.REHEARSAL_BASE_REF,
    "${{ github.event.pull_request.base.sha }}",
  );
  assert.equal(checks.steps[0]?.with?.["fetch-depth"], 0);

  const rehearsalWorkflow = yaml.load(
    readFileSync(
      path.join(root, ".github/workflows/recovery-rehearsal.yml"),
      "utf8",
    ),
  );
  assert.deepEqual(Object.keys(rehearsalWorkflow.on).sort(), [
    "workflow_call",
    "workflow_dispatch",
  ]);
  assert.deepEqual(Object.keys(rehearsalWorkflow.jobs), ["rehearse"]);
  assert.equal(rehearsalWorkflow.jobs.rehearse["timeout-minutes"], 25);

  assert.equal(needsRecoveryRehearsal(["src/app/page.tsx", "messages/en.json"]), false);
  assert.equal(needsRecoveryRehearsal(["prisma/schema.prisma"]), true);
  assert.equal(
    needsRecoveryRehearsal(["prisma/migrations/20261201150000_room_allowed_slots/migration.sql"]),
    true,
  );
  assert.equal(needsRecoveryRehearsal(["src/server/recovery/operator-cli.ts"]), true);
  assert.equal(needsRecoveryRehearsal(["src/server/recovery/adapters/card.ts"]), true);
  assert.equal(needsRecoveryRehearsal(["src/server/recovery/receipt.ts"]), true);
  assert.equal(needsRecoveryRehearsal(["scripts/ci-rehearsal-scope.mjs"]), true);
  assert.deepEqual(
    matchedRecoveryRehearsalFiles(["README.md", "scripts/recovery.ts", "prisma/schema.prisma"]),
    ["prisma/schema.prisma", "scripts/recovery.ts"],
  );

  assert.deepEqual(
    evaluateRehearsalScope({ eventName: "push", baseRef: "" }),
    { rehearse: false, baseRef: null, matchedFiles: [], reason: "non-pull-request" },
  );
  assert.throws(() =>
    evaluateRehearsalScope({ eventName: "pull_request", baseRef: "" }),
  );
  assert.throws(() =>
    evaluateRehearsalScope({ eventName: "pull_request", baseRef: "0".repeat(40) }),
  );
  const fakeSha = "a".repeat(40);
  assert.equal(
    evaluateRehearsalScope({
      eventName: "pull_request",
      baseRef: fakeSha,
      git: (args) => (args[0] === "diff" ? "src/app/page.tsx\n" : ""),
    }).rehearse,
    false,
  );
  assert.equal(
    evaluateRehearsalScope({
      eventName: "pull_request",
      baseRef: fakeSha,
      git: (args) => (args[0] === "diff" ? "prisma/schema.prisma\n" : ""),
    }).rehearse,
    true,
  );
});

test("packaging comparison follows image verification and runs only for relevant changes", () => {
  const storage = workflow.jobs["image-storage"];
  assert.deepEqual(storage.needs, ["checks", "image"]);
  assert.equal(
    storage.if,
    "needs.checks.outputs.storage-compare == 'true'",
  );
  assert.deepEqual(storage.permissions, {
    contents: "read",
    packages: "read",
  });
  assert.equal(
    checks.outputs?.["storage-compare"],
    "${{ steps.storage-scope.outputs.compare }}",
  );
  const checkScope = checks.steps.find((step) => step.id === "storage-scope");
  assert.equal(checkScope?.run, "node scripts/compare-runtime-images.mjs scope");
  assert.equal(
    checkScope?.env?.STORAGE_BASE_REF,
    "${{ inputs.storage-baseline || github.event.pull_request.base.sha || github.event.before }}",
  );
  assert.equal(
    storage.env.STORAGE_BASE_REF,
    "${{ inputs.storage-baseline || github.event.pull_request.base.sha || github.event.before }}",
  );
  assert.equal(storage.steps[0].with["fetch-depth"], 0);
  assert.equal(
    workflow.on.workflow_dispatch.inputs["storage-baseline"].required,
    false,
  );
  const scope = storage.steps.find((step) => step.id === "scope");
  assert.equal(scope.run, "node scripts/compare-runtime-images.mjs scope");
  const scopeGuard = storage.steps.find(
    (step) => step.name === "Verify packaging comparison scope agreement",
  );
  assert.ok(scopeGuard, "image-storage must fail closed if local scope disagrees with checks");
  assert.equal(scopeGuard.env?.LOCAL_COMPARE, "${{ steps.scope.outputs.compare }}");
  assert.match(scopeGuard.run, /LOCAL_COMPARE.*!=.*"true"/);
  const buildxStep = storage.steps.find((step) =>
    step.uses?.startsWith("docker/setup-buildx-action@"),
  );
  assert.equal(buildxStep?.with?.cleanup, false);
  const repoStep = storage.steps.find((step) => step.id === "repo");
  assert.equal(repoStep?.if, undefined);
  assert.equal(repoStep?.env?.GITHUB_REPOSITORY, "${{ github.repository }}");
  assert.match(repoStep?.run ?? "", /tr '\[:upper:\]' '\[:lower:\]'/);
  const loginStep = storage.steps.find((step) => step.id === "ghcr-login");
  assert.equal(
    loginStep?.uses,
    "docker/login-action@8aa5831fb8d48d8f76594c7ddde61ae58019f550",
  );
  assert.equal(
    loginStep?.if,
    "(github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository) && github.actor != 'dependabot[bot]'",
  );
  assert.equal(loginStep?.["continue-on-error"], true);
  assert.deepEqual(loginStep?.with, {
    registry: "ghcr.io",
    username: "${{ github.actor }}",
    password: "${{ secrets.GITHUB_TOKEN }}",
  });
  assert.equal(
    storage.steps.some(
      (step) =>
        step.name === "Expose cache authentication to the comparison build" ||
        String(step.with?.script ?? "").includes("ACTIONS_RUNTIME_TOKEN"),
    ),
    false,
    "unused GHA cache token exposure must stay removed from image-storage",
  );
  const comparison = storage.steps.find(
    (step) =>
      step.name ===
      "Compare identical runtime files and retained image layouts",
  );
  assert.equal(comparison.if, undefined);
  assert.equal(
    comparison.env?.STORAGE_CACHE_REF,
    "${{ steps.ghcr-login.outcome == 'success' && format('ghcr.io/{0}:buildcache', steps.repo.outputs.lower) || '' }}",
  );
  assert.match(comparison.run, /\$RUNNER_TEMP\/runtime-storage-comparison/);
  const graphTools = storage.steps.find((step) => step.name === "Install locked source-graph inspection tools");
  assert.equal(graphTools.if, undefined);
  assert.equal(graphTools.run, "npm ci --ignore-scripts");
  assert.ok(storage.steps.indexOf(scopeGuard) > storage.steps.indexOf(scope));
  assert.ok(storage.steps.indexOf(graphTools) > storage.steps.indexOf(scopeGuard));
  assert.ok(storage.steps.indexOf(graphTools) < storage.steps.indexOf(comparison));
  assert.ok(storage.steps.indexOf(repoStep) < storage.steps.indexOf(comparison));
  assert.ok(storage.steps.indexOf(loginStep) < storage.steps.indexOf(comparison));
  const evidence = storage.steps.find(
    (step) => step.uses?.startsWith("actions/upload-artifact@"),
  );
  assert.equal(evidence.with["retention-days"], 7);
  assert.ok(
    checks.steps.some(
      (step) => step.run === "python3 scripts/test_image_storage_metrics.py",
    ),
  );
});


test("parallel jobs retain checks, isolated databases, bounded workers and failure reports", () => {
  for (const job of [checks, tests]) assert.equal(job.needs, undefined);
  assert.equal(image.needs, "checks");
  for (const job of Object.values(workflow.jobs)) {
    if (job.uses) {
      assert.equal(job.uses, "./.github/workflows/recovery-rehearsal.yml");
      continue;
    }
    assert.equal(job["timeout-minutes"], job === verify ? 2 : 30);
    for (const step of job.steps) assert.ok(step.name);
  }
  for (const command of [
    "node scripts/install-deps.mjs",
    "npm run check",
    "npm run docs:check",
    "npm run test:ci",
    "npm run test:lint-glob",
    "npm run test:pr-size",
    "npm run test:deployment",
    "npm run test:recovery",
    "npm audit",
  ]) {
    assert.ok(
      checks.steps.some((step) => step.run === command),
      command,
    );
  }
  // Pin the measured capacity and contiguous IDs; coverage below exercises the
  // actual installed Vitest sequencer for every matrix entry, without fixtures.
  assert.deepEqual(tests.strategy.matrix.shard, [1, 2, 3]);
  assert.equal(
    tests.name,
    "tests (${{ matrix.shard }}/${{ strategy.job-total }})",
  );
  assert.equal(tests.strategy["fail-fast"], false);
  assert.equal(tests.services.postgres.env.POSTGRES_DB, "shbs_shipping_test");
  assert.match(
    tests.services.postgres.options,
    /--tmpfs \/var\/lib\/postgresql\/data:rw,noexec,nosuid,size=2g\b/,
    "ephemeral shard Postgres must use bounded tmpfs PGDATA to avoid hosted-disk fsync stalls",
  );
  assert.equal(image.services.postgres.env.POSTGRES_DB, "shbs_boot_test");
  assert.match(
    image.services.postgres.options,
    /--tmpfs \/var\/lib\/postgresql\/data:rw,noexec,nosuid,size=512m\b/,
    "ephemeral smoke Postgres must use bounded tmpfs PGDATA",
  );
  assert.match(
    image.services.postgres.options,
    /--health-cmd "pg_isready -h 127\.0\.0\.1 -U postgres -d shbs_boot_test"/,
    "fast smoke Postgres healthcheck must probe TCP 127.0.0.1 rather than initdb local sockets",
  );
  assert.match(image.services.postgres.options, /--health-interval 1s\b/);
  assert.match(image.services.postgres.options, /--health-retries 25\b/);
  assert.match(tests.env.DATABASE_URL, /localhost:5432\/shbs_shipping_test$/);
  assert.match(image.env.DATABASE_URL, /localhost:5432\/shbs_boot_test$/);
  assert.ok(tests.steps.some((step) => step.run === "npm run db:migrate"));
  assert.ok(
    tests.steps.some(
      (step) =>
        step.run?.includes("prisma migrate diff") &&
        step.run.includes("--exit-code"),
    ),
  );
  const runStep = tests.steps.find((step) => step.name === "Run test shard");
  assert.equal(runStep.env?.SHARD_INDEX, "${{ matrix.shard }}");
  assert.equal(runStep.env?.SHARD_TOTAL, "${{ strategy.job-total }}");
  assert.equal(runStep.env?.SHBS_TEST_DB_WORKERS, "2");
  assert.equal(runStep.env?.SHBS_TEST_DB_POOL_MAX, "8");
  assert.equal(
    runStep.env?.DATABASE_POOL_MAX,
    undefined,
    "DATABASE_POOL_MAX must be scoped to integration-db rather than leaking into zero-DB unit tests",
  );
  const run = runStep.run;
  assert.ok(
    run.includes('--shard="${SHARD_INDEX}/${SHARD_TOTAL}"'),
    "the shard denominator must follow the actual matrix size via env binding",
  );
  assert.match(
    tests.services.postgres.options,
    /--health-cmd "pg_isready -h 127\.0\.0\.1 -U postgres -d shbs_shipping_test"/,
    "fast Postgres healthchecks must probe TCP 127.0.0.1 rather than initdb local sockets",
  );
  assert.match(
    run,
    /--reporter=json --outputFile.json=\.validation\/test-results.json/,
  );
  const report = tests.steps.find(
    (step) => step.uses?.startsWith("actions/upload-artifact@"),
  );
  assert.equal(report.if, "${{ !cancelled() }}");
  assert.equal(report.with["include-hidden-files"], true);
  assert.equal(report.with.path, ".validation/test-results.json");
});

function matrixSize(matrix) {
  if (!matrix) return 1;
  // Resolve dynamic matrices from their real generator before counting them.
  // Reject unfamiliar shapes instead of silently treating new fanout as one job.
  assert.equal(typeof matrix, "object");
  if (Object.hasOwn(matrix, "include")) {
    assert.deepEqual(Object.keys(matrix), ["include"]);
    return matrix.include.length;
  }
  if (Object.hasOwn(matrix, "group")) {
    assert.deepEqual(Object.keys(matrix), ["group"]);
    return matrix.group.length;
  }
  assert.deepEqual(Object.keys(matrix), ["shard"]);
  return matrix.shard.length;
}

function peakRunnerSlots(workflowJobs) {
  const jobs = Object.entries(workflowJobs);
  const ancestors = (id) => {
    const needs = workflowJobs[id].needs ?? [];
    return new Set(
      [needs].flat().flatMap((parent) => [parent, ...ancestors(parent)]),
    );
  };
  const dependencies = new Map(jobs.map(([id]) => [id, ancestors(id)]));
  let peak = 0;
  // Any concurrently running jobs form an antichain in the dependency graph.
  // Count matrix slots, not just job definitions; include verify and publish.
  for (let mask = 1; mask < 2 ** jobs.length; mask++) {
    const simultaneous = jobs.filter((_, index) => mask & (1 << index));
    if (
      simultaneous.some(([id]) =>
        simultaneous.some(([other]) => dependencies.get(id).has(other)),
      )
    )
      continue;
    const slots = simultaneous.reduce((total, [, job]) => {
      const matrix = job.strategy?.matrix;
      return (
        total +
        Math.min(matrixSize(matrix), job.strategy?.["max-parallel"] ?? Infinity)
      );
    }, 0);
    peak = Math.max(peak, slots);
  }
  return peak;
}

test("PR capacity includes every automatic workflow and the full profile population", () => {
  const directory = path.join(root, ".github/workflows");
  const automatic = Object.fromEntries(
    readdirSync(directory)
      .filter((name) => /\.ya?ml$/.test(name))
      .sort()
      .map((name) => [
        name,
        yaml.load(readFileSync(path.join(directory, name), "utf8")),
      ])
      .filter(([, definition]) => {
        const events = typeof definition.on === "object" && !Array.isArray(definition.on)
          ? Object.keys(definition.on) : [definition.on].flat();
        return events.some((event) => ["pull_request", "pull_request_target"].includes(event));
      }),
  );
  assert.deepEqual(
    Object.keys(automatic),
    [
      "docker-build.yml",
      "pr-size.yml",
      "production-network-observation.yml",
      "scheduling-profile.yml",
    ],
    "new automatic workflows need an explicit capacity review",
  );

  const profile = automatic["scheduling-profile.yml"];
  assert.deepEqual(profile.jobs.profile.strategy.matrix, { group: profileGroups() });
  assert.equal(profile.jobs.profile.strategy["max-parallel"], 4,
    "each PR has four additional scheduling benchmark slots, independent of core CI");
  assert.equal(profile.jobs.preflight.strategy, undefined);
  const population = profileMatrix().include;
  assert.equal(population.filter((row) => row.mode === "latency").length, 60);
  assert.equal(
    population.filter((row) => row.mode === "diagnostic").length,
    10,
  );
  assert.equal(groupSlots("preflight").length, 5);
  assert.equal(profileGroups().length, 8);
  assert.deepEqual(
    ["preflight", ...profileGroups()].flatMap(groupSlots)
      .map((row) => JSON.stringify(row))
      .sort(),
    population.map((row) => JSON.stringify(row)).sort(),
    "preflight and remaining jobs must cover the complete population exactly once",
  );

  // Each reusable group currently occupies exactly one runner. A worker
  // workflow that adds jobs must also update the capacity calculation.
  const workerPath = "./.github/workflows/scheduling-profile-worker.yml";
  const worker = yaml.load(readFileSync(path.join(root, workerPath), "utf8"));
  assert.equal(readFileSync(path.join(root, workerPath), "utf8").replaceAll("\r\n", "\n"), renderWorker(),
    "the checked-in worker must match the complete generated serial plan");
  assert.deepEqual(Object.keys(worker.jobs), ["measure"]);
  assert.ok(worker.jobs.measure["runs-on"]);
  assert.equal(worker.jobs.measure.strategy, undefined);
  for (const id of ["preflight", "profile"])
    assert.equal(profile.jobs[id].uses, workerPath);

  const counts = Object.fromEntries(
    Object.entries(automatic).map(([name, definition]) => {
      return [
        name,
        {
          displayed: Object.values(definition.jobs).reduce(
            (total, job) =>
              total + matrixSize(job.strategy?.matrix),
            0,
          ),
          peak: peakRunnerSlots(definition.jobs),
        },
      ];
    }),
  );
  assert.deepEqual(counts, {
    "docker-build.yml": { displayed: 10, peak: 4 },
    "pr-size.yml": { displayed: 1, peak: 1 },
    "production-network-observation.yml": { displayed: 1, peak: 1 },
    "scheduling-profile.yml": { displayed: 11, peak: 4 },
  });
  const scenarios = [
    ["docker-build.yml", "pr-size.yml"],
    ["docker-build.yml", "pr-size.yml", "scheduling-profile.yml"],
    Object.keys(automatic),
  ].map((names) =>
    names.reduce(
      (total, name) => ({
        displayed: total.displayed + counts[name].displayed,
        peak: total.peak + counts[name].peak,
      }),
      { displayed: 0, peak: 0 },
    ),
  );
  assert.deepEqual(scenarios, [
    { displayed: 11, peak: 5 },
    { displayed: 22, peak: 9 },
    { displayed: 23, peak: 10 },
  ]);
  assert.equal(
    4 * scenarios[0].peak,
    20,
    "four core-only PR runs fit the planning budget",
  );
  assert.ok(3 * scenarios[1].peak > 20, "three profiled PR runs can queue");
});

test("shards run after local setup without retries or dropped coverage", () => {
  assert.equal(tests["continue-on-error"], undefined);
  assert.equal(tests.strategy["max-parallel"], 3);
  const runIndex = tests.steps.findIndex(
    (step) => step.name === "Run test shard",
  );
  for (const command of ["node scripts/install-deps.mjs", "npm run db:migrate"]) {
    const setupIndex = tests.steps.findIndex((step) => step.run === command);
    assert.ok(setupIndex >= 0 && setupIndex < runIndex, command);
  }
  const run = tests.steps[runIndex];
  assert.equal(
    run.if,
    undefined,
    "every shard must run for every checked revision",
  );
  assert.equal(run["continue-on-error"], undefined);
  assert.ok(
    !/--(?:retry|bail|passWithNoTests|testNamePattern|exclude)/.test(run.run),
  );
});

test("Vitest projects and shards cover every independently discovered test file exactly once without running fixtures", async () => {
  // Independently enumerate src/**/*.test.{ts,tsx} directly via fs without
  // reusing discoverSourceTestFiles as its own oracle.
  const independentFiles = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && /\.test\.tsx?$/.test(entry.name)) {
        independentFiles.push(path.relative(root, full).split(path.sep).join("/"));
      }
    }
  };
  walk(path.join(root, "src"));
  independentFiles.sort();
  assert.ok(independentFiles.length > 0);
  assert.deepEqual(
    discoverSourceTestFiles(root),
    independentFiles,
    "discoverSourceTestFiles must match independent filesystem enumeration",
  );

  const classified = classifySourceTestFiles(root);
  const classifiedAll = Object.values(classified).flat();
  assert.equal(
    new Set(classifiedAll).size,
    classifiedAll.length,
    "no test file may belong to multiple Vitest projects",
  );
  assert.deepEqual(
    classifiedAll.sort(),
    independentFiles,
    "Vitest project classification must cover every src/**/*.test.{ts,tsx} file",
  );
  assert.ok(
    classified["unit-fork"].includes("src/server/database-url.test.ts"),
    "timezone-mutating database-url.test.ts must remain in the fork pool",
  );
  const propertySuitesInDb = classified["integration-db"].filter((rel) =>
    rel.startsWith("src/test/properties/"),
  );
  assert.deepEqual(
    propertySuitesInDb,
    [],
    "zero-DB property suites must stay out of integration-db",
  );

  // Permit newly added test files (which use fallbackMs), validate every
  // recorded measurement, and reject stale entries for deleted/renamed files.
  const timings = JSON.parse(
    readFileSync(path.join(root, "scripts/ci-shard-timings.json"), "utf8"),
  );
  assert.ok(
    typeof timings.fallbackMs === "number" &&
      Number.isFinite(timings.fallbackMs) &&
      timings.fallbackMs > 0,
    "fallbackMs must be a positive finite number",
  );
  const independentSet = new Set(independentFiles);
  const staleTimings = [];
  for (const [rel, duration] of Object.entries(timings.durationsMs)) {
    assert.ok(
      typeof duration === "number" && Number.isFinite(duration) && duration > 0,
      `invalid shard duration for ${rel}: ${String(duration)}`,
    );
    if (!independentSet.has(rel)) staleTimings.push(rel);
  }
  assert.deepEqual(
    staleTimings,
    [],
    `scripts/ci-shard-timings.json contains stale entries: ${staleTimings.join(", ")}`,
  );

  // filesOnly listing does not apply sharding in Vitest 4. Use its resolved
  // sequencer with discovered specifications; never collect/import DB fixtures.
  const { createVitest } = await import("vitest/node");
  const expectedCacheRoot = path.resolve(root, ".validation", "vite");
  const shards = [];
  let all;
  for (const index of tests.strategy.matrix.shard) {
    const ctx = await createVitest("test", {
      root,
      watch: false,
      shard: index + "/" + tests.strategy.matrix.shard.length,
    });
    try {
      const projectNames = ctx.projects.map((p) => p.name).sort();
      assert.deepEqual(projectNames, [
        "integration-db",
        "ui-jsdom",
        "unit-fork",
        "unit-node",
      ]);
      for (const project of ctx.projects) {
        const resolvedCache = path.resolve(project.vite.config.cacheDir);
        assert.ok(
          resolvedCache === expectedCacheRoot ||
            resolvedCache.startsWith(`${expectedCacheRoot}${path.sep}`),
          `project ${project.name} cacheDir must stay under .validation/vite (got ${resolvedCache})`,
        );
      }
      const specs = await ctx.globTestSpecifications();
      const discovered = specs.map((spec) => spec.moduleId).sort();
      if (all) assert.deepEqual(discovered, all);
      else all = discovered;
      const sequencer = new ctx.config.sequence.sequencer(ctx);
      const files = (await sequencer.shard(specs)).map((spec) => spec.moduleId);
      shards.push(files);
    } finally {
      await ctx.close();
    }
  }
  assert.equal(
    all.length,
    independentFiles.length,
    "Vitest must discover the exact independent test population",
  );
  for (const shard of shards) assert.ok(shard.length > 0);
  const combined = shards.flat();
  assert.equal(
    new Set(combined).size,
    combined.length,
    "no file may appear in multiple shards",
  );
  assert.deepEqual(combined.sort(), all, "no file may be dropped");
});

test("Vitest projects obey --maxWorkers=1, prevent VITEST_MAX_WORKERS inflation on integration-db, and scope DATABASE_POOL_MAX", async () => {
  const { createVitest } = await import("vitest/node");
  const prevDbWorkers = process.env.SHBS_TEST_DB_WORKERS;
  const prevPoolMax = process.env.SHBS_TEST_DB_POOL_MAX;
  const prevVitestMax = process.env.VITEST_MAX_WORKERS;
  try {
    // 1. CLI --maxWorkers=1 clamps every project, even when SHBS_TEST_DB_WORKERS=2.
    process.env.SHBS_TEST_DB_WORKERS = "2";
    process.env.SHBS_TEST_DB_POOL_MAX = "8";
    delete process.env.VITEST_MAX_WORKERS;
    const serialCtx = await createVitest("test", {
      root,
      watch: false,
      maxWorkers: 1,
    });
    try {
      for (const project of serialCtx.projects) {
        assert.equal(
          project.config.maxWorkers,
          1,
          `project ${project.name} must obey root maxWorkers=1`,
        );
        if (project.name === "integration-db") {
          assert.equal(project.config.env?.DATABASE_POOL_MAX, "8");
        } else {
          assert.equal(project.config.env?.DATABASE_POOL_MAX, undefined);
        }
      }
    } finally {
      await serialCtx.close();
    }

    // 2. --no-file-parallelism clamps every project to maxWorkers=1.
    const noParallelCtx = await createVitest("test", {
      root,
      watch: false,
      fileParallelism: false,
    });
    try {
      for (const project of noParallelCtx.projects) {
        assert.equal(
          project.config.maxWorkers,
          1,
          `project ${project.name} must obey fileParallelism=false`,
        );
      }
    } finally {
      await noParallelCtx.close();
    }

    // 3. Combined VITEST_MAX_WORKERS + explicit serial CLI overrides must stay at 1.
    for (const [envVal, cliOpts, label] of [
      ["3", { maxWorkers: 1 }, "VITEST_MAX_WORKERS=3 + maxWorkers=1"],
      ["3", { fileParallelism: false }, "VITEST_MAX_WORKERS=3 + fileParallelism=false"],
      ["invalid", { maxWorkers: 1 }, "VITEST_MAX_WORKERS=invalid + maxWorkers=1"],
      ["invalid", { fileParallelism: false }, "VITEST_MAX_WORKERS=invalid + fileParallelism=false"],
    ]) {
      process.env.SHBS_TEST_DB_WORKERS = "2";
      process.env.VITEST_MAX_WORKERS = envVal;
      const combinedCtx = await createVitest("test", {
        root,
        watch: false,
        ...cliOpts,
      });
      try {
        for (const project of combinedCtx.projects) {
          assert.equal(
            project.config.maxWorkers,
            1,
            `${label} must clamp project ${project.name} to 1`,
          );
        }
      } finally {
        await combinedCtx.close();
      }
    }

    // 4. VITEST_MAX_WORKERS cannot silently inflate integration-db above SHBS_TEST_DB_WORKERS=1.
    process.env.SHBS_TEST_DB_WORKERS = "1";
    delete process.env.SHBS_TEST_DB_POOL_MAX;
    process.env.VITEST_MAX_WORKERS = "3";
    const envCtx = await createVitest("test", { root, watch: false });
    try {
      const dbProject = envCtx.projects.find((p) => p.name === "integration-db");
      assert.ok(dbProject);
      assert.equal(dbProject.config.maxWorkers, 1);
    } finally {
      await envCtx.close();
    }
  } finally {
    if (prevDbWorkers === undefined) delete process.env.SHBS_TEST_DB_WORKERS;
    else process.env.SHBS_TEST_DB_WORKERS = prevDbWorkers;
    if (prevPoolMax === undefined) delete process.env.SHBS_TEST_DB_POOL_MAX;
    else process.env.SHBS_TEST_DB_POOL_MAX = prevPoolMax;
    if (prevVitestMax === undefined) delete process.env.VITEST_MAX_WORKERS;
    else process.env.VITEST_MAX_WORKERS = prevVitestMax;
  }
});

test("failed globalSetup rerun fails closed, failed teardown sets non-zero CLI exit code, and drop reaper rejects unowned targets", async () => {
  // 1. Verify scripts/drop-owned-test-dbs.mjs refuses unowned DB names and non-local URLs.
  const dropScript = path.join(root, "scripts/drop-owned-test-dbs.mjs");
  for (const envOverrides of [
    {
      SHBS_CLEANUP_ADMIN_URL: "postgresql://postgres:postgres@127.0.0.1:5432/postgres",
      SHBS_CLEANUP_RUN_ID: "a1b2c3d4",
      SHBS_CLEANUP_DBS: JSON.stringify(["shbs_shipping_test"]),
    },
    {
      SHBS_CLEANUP_ADMIN_URL: "postgresql://postgres:postgres@127.0.0.1:5432/postgres",
      SHBS_CLEANUP_RUN_ID: "a1b2c3d4",
      SHBS_CLEANUP_DBS: JSON.stringify(["shbs_shipping_r99999999_w1_test"]),
    },
    {
      SHBS_CLEANUP_ADMIN_URL: "postgresql://postgres:postgres@db.example.test:5432/postgres",
      SHBS_CLEANUP_RUN_ID: "a1b2c3d4",
      SHBS_CLEANUP_DBS: JSON.stringify(["shbs_shipping_ra1b2c3d4_w1_test"]),
    },
    {
      SHBS_CLEANUP_ADMIN_URL: "postgresql://postgres:postgres@127.0.0.1:5432/postgres",
      SHBS_CLEANUP_RUN_ID: "a1b2c3d4",
      SHBS_CLEANUP_DBS: JSON.stringify({ not: "an-array" }),
    },
  ]) {
    const res = spawnSync(process.execPath, [dropScript], {
      env: { ...process.env, ...envOverrides },
      encoding: "utf8",
    });
    assert.notEqual(res.status, 0);
  }
  // Verify malformed admin URL fails non-zero without echoing credentials.
  const badUrlRes = spawnSync(process.execPath, [dropScript], {
    env: {
      ...process.env,
      SHBS_CLEANUP_ADMIN_URL: "postgresql://postgres:super-secret-token@:bad-port/postgres",
      SHBS_CLEANUP_RUN_ID: "a1b2c3d4",
      SHBS_CLEANUP_DBS: JSON.stringify(["shbs_shipping_ra1b2c3d4_w1_test"]),
    },
    encoding: "utf8",
  });
  assert.notEqual(badUrlRes.status, 0);
  assert.doesNotMatch(`${badUrlRes.stdout}${badUrlRes.stderr}`, /super-secret-token/);

  // 2. Simulate a failed globalSetup followed by a watch rerun on the same Vitest
  // project: Vitest caches _globalSetups before awaiting setup, so the rerun runs
  // with missing provided context and setup.ts must fail closed before test code runs.
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "shbs-vitest-guard-"));
  const vitestBin = path.join(root, "node_modules/vitest/vitest.mjs");
  const setupFile = path.join(root, "src/test/setup.ts");
  try {
    const failingSetupPath = path.join(tempDir, "failing-setup.mjs");
    writeFileSync(
      failingSetupPath,
      'export default async function() { throw new Error("template DB occupied"); }\n',
    );
    const sentinelTestPath = path.join(tempDir, "sentinel.test.ts");
    const markerPath = path.join(tempDir, "ran.marker");
    writeFileSync(
      sentinelTestPath,
      `import { writeFileSync } from "node:fs";\nimport { it, expect } from "vitest";\nit("must never run without pool context", () => { writeFileSync(${JSON.stringify(markerPath)}, "ran"); expect(true).toBe(true); });\n`,
    );
    const { createVitest } = await import("vitest/node");
    const ctx = await createVitest(
      "test",
      {
        root,
        config: false,
        watch: false,
        reporters: [{}],
        pool: "forks",
        maxWorkers: 1,
        globals: true,
        setupFiles: [setupFile],
        globalSetup: [failingSetupPath],
        include: [sentinelTestPath],
      },
      { resolve: { tsconfigPaths: true } },
    );
    const prevDbUrl = process.env.DATABASE_URL;
    const prevExitCode = process.exitCode;
    process.env.DATABASE_URL =
      "postgresql://postgres:postgres@127.0.0.1:5432/shbs_shipping_test";
    try {
      const specs = [ctx.projects[0].createSpecification(sentinelTestPath)];
      await assert.rejects(
        () => ctx.initializeGlobalSetup(specs),
        /template DB occupied/,
      );
      // Second run on the same project mimics a watch rerun after failed setup.
      await ctx.runTestSpecifications(specs, false);
      assert.equal(
        existsSync(markerPath),
        false,
        "test body must never execute when globalSetup did not provide isolation context",
      );
      const files = ctx.state.getFiles();
      const errorMessages = files
        .flatMap((file) => file.result?.errors ?? [])
        .map((err) => String(err.message ?? err));
      assert.ok(
        errorMessages.some((msg) =>
          msg.includes("globalSetup did not provide database isolation context"),
        ),
        `expected missing pool context error, got: ${JSON.stringify(errorMessages)}`,
      );
    } finally {
      if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDbUrl;
      await ctx.close();
      process.exitCode = prevExitCode;
    }

    // 3. Verify that a globalSetup teardown setting process.exitCode = 1 causes
    // Vitest CLI to exit non-zero even when all tests pass.
    const failingTeardownPath = path.join(tempDir, "failing-teardown.mjs");
    writeFileSync(
      failingTeardownPath,
      'export default async function() { return async () => { process.exitCode = 1; throw new Error("simulated drop failure"); }; }\n',
    );
    const passingTestPath = path.join(tempDir, "passing.test.ts");
    writeFileSync(
      passingTestPath,
      'import { it, expect } from "vitest";\nit("passes", () => expect(1).toBe(1));\n',
    );
    const teardownConfigPath = path.join(tempDir, "teardown.vitest.config.mjs");
    writeFileSync(
      teardownConfigPath,
      `export default { root: ${JSON.stringify(tempDir)}, test: { globalSetup: [${JSON.stringify(failingTeardownPath)}], include: ["passing.test.ts"], pool: "forks", maxWorkers: 1 } };\n`,
    );
    const teardownRun = spawnSync(
      process.execPath,
      [vitestBin, "run", "--config", teardownConfigPath],
      { cwd: root, encoding: "utf8" },
    );
    const teardownOutput = `${teardownRun.stdout ?? ""}\n${teardownRun.stderr ?? ""}`;
    assert.notEqual(
      teardownRun.status,
      0,
      `teardown cleanup failure must produce a non-zero Vitest CLI exit code; output:\n${teardownOutput}`,
    );
    assert.match(
      teardownOutput,
      /1 passed/,
      `expected passing test before teardown failure; output:\n${teardownOutput}`,
    );
    assert.match(
      teardownOutput,
      /simulated drop failure/,
      `expected teardown error diagnostic in output; output:\n${teardownOutput}`,
    );

    // 4. Verify exclusive TCP slot leasing stays collision-free across a real
    // Vitest 4 groupOrder 0 (threads) -> groupOrder 1 (forks) transition where
    // Vitest's own VITEST_POOL_ID can duplicate across concurrent workers.
    const leaseLogPath = path.join(tempDir, "lease-events.jsonl");
    const leaseModuleUrl = new URL("../src/test/db-pool-lease.ts", import.meta.url).href;
    const leaseGlobalSetupPath = path.join(tempDir, "lease-global-setup.ts");
    writeFileSync(
      leaseGlobalSetupPath,
      `import { startDbSlotLeaseServer } from ${JSON.stringify(leaseModuleUrl)};
export default async function(project) {
  const server = await startDbSlotLeaseServer(2);
  project.provide("testLeaseInfo", { port: server.port, token: server.token });
  return async () => { await server.close(); };
}
`,
    );
    const leaseSetupPath = path.join(tempDir, "lease-setup.ts");
    writeFileSync(
      leaseSetupPath,
      `import { inject } from "vitest";
import { acquireDbSlotLease } from ${JSON.stringify(leaseModuleUrl)};
const info = inject("testLeaseInfo");
const lease = await acquireDbSlotLease(info.port, info.token, 10_000);
process.env.TEST_LEASED_SLOT = String(lease.slotId);
`,
    );
    const g0Files = [];
    for (let i = 1; i <= 2; i++) {
      const f = path.join(tempDir, `g0-${i}.test.ts`);
      writeFileSync(
        f,
        `import { it, expect } from "vitest";
it("g0-${i}", async () => { await new Promise((r) => setTimeout(r, 80)); expect(true).toBe(true); });
`,
      );
      g0Files.push(path.basename(f));
    }
    const g1Files = [];
    for (let i = 1; i <= 6; i++) {
      const f = path.join(tempDir, `g1-${i}.test.ts`);
      writeFileSync(
        f,
        `import { appendFileSync } from "node:fs";
import { it, expect } from "vitest";
it("g1-${i}", async () => {
  const slot = Number(process.env.TEST_LEASED_SLOT);
  const start = Date.now();
  await new Promise((r) => setTimeout(r, ${i === 1 ? 260 : 90}));
  const end = Date.now();
  appendFileSync(${JSON.stringify(leaseLogPath)}, JSON.stringify({ file: "g1-${i}", slot, start, end, pid: process.pid }) + "\\n");
  expect([1, 2]).toContain(slot);
});
`,
      );
      g1Files.push(path.basename(f));
    }
    const leaseCtx = await createVitest("test", {
      root: tempDir,
      config: false,
      watch: false,
      reporters: [{}],
      projects: [
        {
          test: {
            name: "g0",
            pool: "threads",
            maxWorkers: 2,
            include: g0Files,
            sequence: { groupOrder: 0 },
          },
        },
        {
          test: {
            name: "g1",
            pool: "forks",
            isolate: true,
            maxWorkers: 2,
            include: g1Files,
            globalSetup: [leaseGlobalSetupPath],
            setupFiles: [leaseSetupPath],
            sequence: { groupOrder: 1 },
          },
        },
      ],
    });
    const prevLeaseExit = process.exitCode;
    try {
      await leaseCtx.start();
    } finally {
      await leaseCtx.close();
      process.exitCode = prevLeaseExit;
    }
    const events = readFileSync(leaseLogPath, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    assert.equal(events.length, 6, "all 6 g1 files must complete");
    assert.deepEqual(
      [...new Set(events.map((e) => e.slot))].sort(),
      [1, 2],
      "both leased DB slots must be exercised in parallel",
    );
    for (let i = 0; i < events.length; i++) {
      for (let j = i + 1; j < events.length; j++) {
        const a = events[i];
        const b = events[j];
        if (a.slot !== b.slot) continue;
        const overlaps = a.start < b.end && b.start < a.end;
        assert.equal(
          overlaps,
          false,
          `overlapping workers shared slot ${a.slot}: ${JSON.stringify([a, b])}`,
        );
      }
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("sharding assigns shorter measured files around the longest file", async () => {
  const { durationsMs } = JSON.parse(
    readFileSync(path.join(root, "scripts/ci-shard-timings.json"), "utf8"),
  );
  const byDuration = Object.keys(durationsMs).sort(
    (a, b) => durationsMs[b] - durationsMs[a],
  );
  const longest = byDuration[0];
  const shortest = byDuration.slice(-2);
  const { createVitest } = await import("vitest/node");
  const ctx = await createVitest("test", { root, watch: false });
  try {
    // Put the long file last in discovery order. Its weight should give it a
    // shard to itself, with the two short files sharing the other runner.
    const specs = [...shortest, longest].map((file) =>
      ctx.projects[0].createSpecification(path.join(root, file)),
    );
    for (const [index, expected] of [
      [1, [longest]],
      [2, shortest],
    ]) {
      ctx.config.shard = { index, count: 2 };
      const sequencer = new ctx.config.sequence.sequencer(ctx);
      const assigned = await sequencer.shard(specs);
      const paths = assigned.map((file) =>
        path.relative(root, file.moduleId).split(path.sep).join("/"),
      );
      assert.deepEqual(paths.sort(), [...expected].sort());
    }
  } finally {
    await ctx.close();
  }
});

test("unmeasured specs are distributed reproducibly when discovery order changes", async () => {
  const { createVitest } = await import("vitest/node");
  const ctx = await createVitest("test", { root, watch: false });
  try {
    const specs = Array.from({ length: 12 }, (_, index) =>
      ctx.projects[0].createSpecification(
        path.join(root, "ci-fixture", `new-${index}.test.ts`),
      ),
    );
    const assigned = [];
    for (let index = 1; index <= 3; index++) {
      ctx.config.shard = { index, count: 3 };
      const sequencer = new ctx.config.sequence.sequencer(ctx);
      const ids = async (input) =>
        (await sequencer.shard(input)).map((spec) => spec.moduleId).sort();
      const files = await ids(specs);
      assert.equal(
        files.length,
        4,
        "equal fallback weights should fill all three shards",
      );
      assert.deepEqual(await ids([...specs].reverse()), files);
      assigned.push(...files);
    }
    assert.deepEqual(
      assigned.sort(),
      specs.map((spec) => spec.moduleId).sort(),
    );
  } finally {
    await ctx.close();
  }
});

test("the required image build reads cache without optional export or ignored verification failures", () => {
  const buildx = image.steps.find((step) =>
    step.uses?.startsWith("docker/setup-buildx-action@"),
  );
  const repoStep = image.steps.find((step) => step.id === "repo");
  const loginStep = image.steps.find((step) =>
    step.uses?.startsWith("docker/login-action@"),
  );
  const build = image.steps.find((step) => step.id === "build");
  assert.match(
    String(build.with["build-args"] ?? ""),
    /\bSHBS_SKIP_TYPECHECK=1\b/,
    "image job (gated on checks) passes SHBS_SKIP_TYPECHECK=1 to avoid duplicate tsc in next build",
  );
  const smokeInstall = image.steps.find(
    (step) => step.name === "Install smoke-test dependencies",
  );
  assert.match(
    String(smokeInstall?.run ?? ""),
    /npm --prefix \.github\/smoke-deps ci --ignore-scripts/,
  );
  assert.match(
    String(smokeInstall?.run ?? ""),
    /ln -s \.github\/smoke-deps\/node_modules node_modules/,
    "smoke dependencies must be linked at root node_modules so native ESM imports resolve without NODE_PATH",
  );
  assert.match(
    String(smokeInstall?.run ?? ""),
    /node --input-type=module -e 'await import\("jsdom"\); await import\("jsqr"\); await import\("pngjs"\);'/,
    "image job must preflight native ESM resolution for all smoke dependencies",
  );
  assert.ok(
    checks.steps.some(
      (step) => step.run === "npm --prefix .github/smoke-deps audit",
    ),
    "checks job must audit the separate .github/smoke-deps manifest",
  );
  const rootPkg = JSON.parse(
    readFileSync(path.join(root, "package.json"), "utf8"),
  );
  const smokePkg = JSON.parse(
    readFileSync(path.join(root, ".github/smoke-deps/package.json"), "utf8"),
  );
  assert.equal(
    existsSync(path.join(root, ".github/smoke-deps/package-lock.json")),
    true,
    ".github/smoke-deps/package-lock.json must be committed",
  );
  const rootLock = JSON.parse(
    readFileSync(path.join(root, "package-lock.json"), "utf8"),
  );
  const smokeLock = JSON.parse(
    readFileSync(path.join(root, ".github/smoke-deps/package-lock.json"), "utf8"),
  );
  for (const dep of ["jsdom", "jsqr", "pngjs"]) {
    assert.equal(
      smokePkg.dependencies?.[dep],
      rootPkg.devDependencies?.[dep],
      `.github/smoke-deps ${dep} must match root package.json devDependencies`,
    );
    assert.equal(
      smokeLock.packages?.[`node_modules/${dep}`]?.version,
      rootLock.packages?.[`node_modules/${dep}`]?.version,
      `.github/smoke-deps locked ${dep} version must match root package-lock.json`,
    );
  }
  // Verify Node ESM import resolution through a root node_modules symlink from
  // an isolated directory outside the repository (the workflow preflight runs
  // the same import check directly against the slim .github/smoke-deps install).
  const esmTempDir = mkdtempSync(path.join(os.tmpdir(), "shbs-smoke-esm-"));
  try {
    symlinkSync(
      path.join(root, "node_modules"),
      path.join(esmTempDir, "node_modules"),
      process.platform === "win32" ? "junction" : "dir",
    );
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        'await import("jsdom"); await import("jsqr"); await import("pngjs");',
      ],
      { cwd: esmTempDir, stdio: "pipe" },
    );
  } finally {
    rmSync(esmTempDir, { recursive: true, force: true });
  }
  const trivy = image.steps.find(
    (step) =>
      step.uses ===
      "aquasecurity/trivy-action@ed142fd0673e97e23eac54620cfb913e5ce36c25",
  );
  const smoke = image.steps.find(
    (step) => step.run === "bash scripts/smoke-image.sh shbs-smoke:local",
  );
  assert.equal(
    smoke?.env?.NODE_PATH,
    undefined,
    "smoke step must not rely on NODE_PATH (ignored by Node ESM)",
  );
  assert.equal(buildx?.with?.cleanup, false);
  assert.ok(repoStep, "image job must normalize repository name to lowercase");
  assert.ok(image.steps.indexOf(repoStep) < image.steps.indexOf(build));
  assert.equal(repoStep.env?.GITHUB_REPOSITORY, "${{ github.repository }}");
  assert.match(repoStep.run, /tr '\[:upper:\]' '\[:lower:\]'/);
  assert.ok(loginStep, "image job must authenticate read-only GHCR cache pulls on trusted events");
  assert.equal(loginStep.id, "ghcr-login");
  assert.equal(loginStep["continue-on-error"], true);
  assert.ok(image.steps.indexOf(loginStep) < image.steps.indexOf(build));
  assert.equal(
    loginStep.uses,
    "docker/login-action@8aa5831fb8d48d8f76594c7ddde61ae58019f550",
  );
  assert.equal(
    loginStep.if,
    "(github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository) && github.actor != 'dependabot[bot]'",
  );
  assert.deepEqual(loginStep.with, {
    registry: "ghcr.io",
    username: "${{ github.actor }}",
    password: "${{ secrets.GITHUB_TOKEN }}",
  });
  assert.equal(build.with["build-args"], "SHBS_SKIP_TYPECHECK=1");
  const cacheFromRaw = String(build.with["cache-from"] ?? "").trim();
  assert.doesNotMatch(
    cacheFromRaw,
    /\$\{\{\s*github\.repository\s*\}\}/,
    "cache-from must use a normalized lowercase repository name, never raw github.repository",
  );
  assert.equal(
    cacheFromRaw,
    "${{ steps.ghcr-login.outcome == 'success' && format('type=registry,ref=ghcr.io/{0}:buildcache', steps.repo.outputs.lower) || '' }}",
  );
  assert.equal(
    build.with["cache-to"],
    undefined,
    "cache backend timeouts do not bound the full preparation/upload phase",
  );
  assert.equal(build.if, undefined);
  assert.ok(trivy, "image job must scan the built image with Trivy");
  assert.ok(image.steps.indexOf(trivy) > image.steps.indexOf(build));
  assert.equal(trivy.if, undefined);
  assert.deepEqual(trivy.with, {
    "image-ref": "shbs-smoke:local",
    format: "table",
    "exit-code": "1",
    "ignore-unfixed": true,
    "vuln-type": "os,library",
    scanners: "vuln,secret",
    severity: "CRITICAL,HIGH",
    "skip-dirs": "/usr/local/lib/node_modules/npm,/usr/local/lib/node_modules/corepack",
  });
  assert.equal(smoke.if, undefined);
  assert.equal(image["continue-on-error"], undefined);
  for (const step of image.steps) {
    if (step === loginStep) {
      assert.equal(step["continue-on-error"], true);
      continue;
    }
    assert.equal(
      step["continue-on-error"],
      undefined,
      `${step.name} must still fail the required image job`,
    );
  }
});

test("publishing receives only the smoke-tested artifact and cannot bypass the gate", () => {
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.deepEqual(publish.needs, ["verify", "image"]);
  assert.deepEqual(publish.permissions, {
    contents: "read",
    packages: "write",
    attestations: "write",
    "id-token": "write",
  });
  assert.deepEqual(image.permissions, {
    contents: "read",
    packages: "read",
  });
  assert.deepEqual(workflow.jobs["image-storage"].permissions, {
    contents: "read",
    packages: "read",
  });
  for (const job of [checks, tests, verify]) {
    assert.equal(job.permissions?.packages, undefined);
    assert.equal(job.permissions?.attestations, undefined);
    assert.equal(job.permissions?.["id-token"], undefined);
  }
  for (const [name, job] of Object.entries(workflow.jobs)) {
    if (name !== "publish" && name !== "warm-cache") {
      assert.notEqual(
        job.permissions?.packages,
        "write",
        `${name} must never grant packages: write`,
      );
    }
    if (name !== "publish") {
      assert.equal(job.permissions?.attestations, undefined, `${name} attestations`);
      assert.equal(job.permissions?.["id-token"], undefined, `${name} id-token`);
    }
  }
  assert.equal(
    workflow.concurrency["cancel-in-progress"],
    "${{ github.ref != 'refs/heads/main' }}",
  );
  assert.match(
    workflow.concurrency.group,
    /github\.workflow.*pull_request\.number.*github\.ref/,
  );
  assert.deepEqual(Object.keys(workflow.on), [
    "push",
    "pull_request",
    "workflow_dispatch",
  ]);
  assert.equal(workflow.on.pull_request, null, "stacked PRs remain covered");
  const publishRefCondition =
    "github.ref == 'refs/heads/main' && (github.event_name == 'push' || github.event_name == 'workflow_dispatch')";
  const publishJobCondition =
    "${{ always() && !cancelled() && needs.verify.result == 'success' && needs.image.result == 'success' && " +
    publishRefCondition +
    " }}";
  assert.equal(publish.if, publishJobCondition);
  const build = image.steps.find((step) => step.id === "build");
  assert.equal(build.with.load, true);
  assert.notEqual(build.with.push, true);
  assert.equal(build.with.tags, "shbs-smoke:local");
  assert.equal(build.with.labels, "${{ steps.meta.outputs.labels }}");
  const smokeIndex = image.steps.findIndex(
    (step) => step.run === "bash scripts/smoke-image.sh shbs-smoke:local",
  );
  const saveIndex = image.steps.findIndex(
    (step) => step.name === "Save tested image",
  );
  const archiveIndex = image.steps.findIndex((step) => step.id === "archive");
  assert.ok(
    smokeIndex > image.steps.indexOf(build) &&
      saveIndex > smokeIndex &&
      archiveIndex > saveIndex,
  );
  for (const step of [image.steps[saveIndex], image.steps[archiveIndex]])
    assert.equal(step.if, publishRefCondition);
  assert.equal(image.steps[archiveIndex].with["if-no-files-found"], "error");
  assert.equal(image.steps[archiveIndex].with["retention-days"], 1);
  assert.equal(image.outputs["image-id"], "${{ steps.build.outputs.imageid }}");
  assert.equal(
    image.outputs["artifact-id"],
    "${{ steps.archive.outputs.artifact-id }}",
  );
  const download = publish.steps.find(
    (step) => step.uses?.startsWith("actions/download-artifact@"),
  );
  assert.equal(
    download.with["artifact-ids"],
    "${{ needs.image.outputs.artifact-id }}",
  );
  assert.equal(download.with["merge-multiple"], true);
  assert.equal(download.with["run-id"], undefined);
  const promote = publish.steps.find(
    (step) => step.run === "node scripts/ci-publish.mjs",
  );
  assert.equal(
    promote.env.EXPECTED_IMAGE_ID,
    "${{ needs.image.outputs.image-id }}",
  );
  const steps = Object.values(workflow.jobs).flatMap((job) => job.steps ?? []);
  assert.equal(
    steps.filter((step) => step.uses?.startsWith("docker/build-push-action@"))
      .length,
    1,
  );
  assert.ok(!steps.some((step) => step.run === "npm run build"));

  // Publish must attest SLSA provenance for the exact pushed digest and stop immediately
  // afterward; BuildKit cache warming is isolated in a separate warm-cache job without OIDC/attestation scopes.
  const promoteIndex = publish.steps.indexOf(promote);
  const digestStep = publish.steps.find((step) => step.id === "published-digest");
  const attestStep = publish.steps.find(
    (step) =>
      step.uses ===
      "actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8",
  );
  assert.ok(digestStep && publish.steps.indexOf(digestStep) > promoteIndex);
  assert.match(digestStep.run, /docker inspect --format '\{\{index \.RepoDigests 0\}\}'/);
  assert.ok(attestStep && publish.steps.indexOf(attestStep) > publish.steps.indexOf(digestStep));
  assert.equal(
    publish.steps.indexOf(attestStep),
    publish.steps.length - 1,
    "publish job must end immediately after actions/attest-build-provenance",
  );
  assert.equal(
    attestStep.with["subject-name"],
    "${{ steps.published-digest.outputs.name }}",
  );
  assert.equal(
    attestStep.with["subject-digest"],
    "${{ steps.published-digest.outputs.digest }}",
  );
  assert.equal(attestStep.with["push-to-registry"], true);
  assert.equal(attestStep["continue-on-error"], undefined);

  assert.ok(warmCache, "warm-cache job must exist as a separate post-publish job");
  assert.equal(warmCache.needs, "publish");
  assert.equal(
    warmCache["continue-on-error"],
    true,
    "warm-cache job must set job-level continue-on-error: true so transient setup/login failures never mark a successful publish red",
  );
  assert.deepEqual(warmCache.permissions, {
    contents: "read",
    packages: "write",
  });
  assert.equal(warmCache.permissions["id-token"], undefined);
  assert.equal(warmCache.permissions.attestations, undefined);
  const warmUnpackStep = warmCache.steps.find(
    (step) => step.run === "node scripts/unpack-help-assets.mjs",
  );
  const warmBuildxStep = warmCache.steps.find(
    (step) =>
      step.uses ===
      "docker/setup-buildx-action@f87e5991a6d7451dcb8d9637bfbc97413f497069",
  );
  const warmCacheAuthStep = warmCache.steps.find(
    (step) =>
      step.name === "Expose cache authentication for cache warming" ||
      String(step.with?.script ?? "").includes("ACTIONS_RUNTIME_TOKEN"),
  );
  const warmCacheStep = warmCache.steps.find(
    (step) => step.name === "Warm GHCR BuildKit cache (main only)",
  );
  assert.equal(
    warmUnpackStep,
    undefined,
    "warm-cache targets pre-source build-cache-anchor and needs no help asset unpack",
  );
  assert.equal(
    warmCacheAuthStep,
    undefined,
    "unused GHA cache token exposure must stay removed from warm-cache",
  );
  assert.ok(warmBuildxStep && warmCacheStep);
  assert.equal(warmBuildxStep.with?.cleanup, false);
  assert.ok(
    warmCache.steps.indexOf(warmCacheStep) > warmCache.steps.indexOf(warmBuildxStep),
  );
  assert.equal(warmBuildxStep["continue-on-error"], true);
  assert.equal(warmCacheStep["continue-on-error"], true);
  assert.doesNotMatch(warmCacheStep.run, /type=gha/);
  assert.match(warmCacheStep.run, /--target build-cache-anchor/);
  assert.match(warmCacheStep.run, /:buildcache,mode=max/);
});

test("checks restores/saves TypeScript incremental metadata safely, lints SQL migrations, and monthly dependency review replaces Dependabot PRs", () => {
  const restoreStep = checks.steps.find(
    (step) =>
      step.uses ===
      "actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9",
  );
  const saveStep = checks.steps.find(
    (step) =>
      step.uses ===
      "actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9",
  );
  const checkStep = checks.steps.find((step) => step.run === "npm run check");
  assert.ok(restoreStep && saveStep && checkStep);
  assert.ok(checks.steps.indexOf(restoreStep) < checks.steps.indexOf(checkStep));
  assert.ok(checks.steps.indexOf(saveStep) > checks.steps.indexOf(checkStep));
  assert.equal(restoreStep.with?.path, "tsconfig.tsbuildinfo");
  assert.equal(saveStep.with?.path, "tsconfig.tsbuildinfo");
  assert.equal(
    restoreStep.with?.key,
    "${{ runner.os }}-tsbuildinfo-${{ hashFiles('package-lock.json', 'tsconfig.json') }}-${{ github.sha }}",
  );
  assert.equal(
    String(restoreStep.with?.["restore-keys"] ?? "").trim(),
    "${{ runner.os }}-tsbuildinfo-${{ hashFiles('package-lock.json', 'tsconfig.json') }}-",
  );
  assert.equal(
    saveStep.if,
    "github.ref == 'refs/heads/main' && (github.event_name == 'push' || github.event_name == 'workflow_dispatch')",
  );
  assert.equal(saveStep.with?.key, restoreStep.with?.key);

  const migrationStep = checks.steps.find(
    (step) => step.name === "Lint new SQL migrations",
  );
  assert.ok(migrationStep);
  assert.equal(
    migrationStep.run,
    'node scripts/check-migrations.mjs --base-ref "$MIGRATION_BASE_REF"',
  );
  assert.deepEqual(migrationStep.env, {
    MIGRATION_BASE_REF:
      "${{ github.event.pull_request.base.sha || (github.event_name == 'push' && github.event.before != '0000000000000000000000000000000000000000' && github.event.before) || '' }}",
  });
  assert.equal(migrationStep.if, undefined);
  assert.equal(migrationStep["continue-on-error"], undefined);

  assert.equal(
    existsSync(path.join(root, ".github/dependabot.yml")),
    false,
    ".github/dependabot.yml must stay removed so Dependabot does not open automated version-update PRs",
  );
  const depWorkflow = yaml.load(
    readFileSync(
      path.join(root, ".github/workflows/dependency-review-issue.yml"),
      "utf8",
    ),
  );
  assert.deepEqual(Object.keys(depWorkflow.on), ["schedule", "workflow_dispatch"]);
  assert.deepEqual(depWorkflow.on.schedule, [{ cron: "0 6 1 * *" }]);
  assert.deepEqual(depWorkflow.permissions, { contents: "read" });
  assert.equal(
    depWorkflow.jobs.collect.permissions,
    undefined,
    "collect job must stay read-only",
  );
  assert.equal(depWorkflow.jobs.report.needs, "collect");
  assert.deepEqual(depWorkflow.jobs.report.permissions, {
    contents: "read",
    issues: "write",
  });
  const downloadStep = depWorkflow.jobs.report.steps.find((step) =>
    step.uses?.startsWith("actions/download-artifact@"),
  );
  assert.equal(
    downloadStep?.with?.["artifact-ids"],
    "${{ needs.collect.outputs.artifact-id }}",
  );
});

test("publish runs on main when transitive recovery-rehearsal is skipped and fails closed otherwise", () => {
  const transitiveAncestors = (jobId, visited = new Set()) => {
    for (const parent of [workflow.jobs[jobId]?.needs ?? []].flat()) {
      if (visited.has(parent)) continue;
      visited.add(parent);
      transitiveAncestors(parent, visited);
    }
    return [...visited];
  };
  const publishAncestors = transitiveAncestors("publish");
  assert.ok(
    publishAncestors.includes("recovery-rehearsal"),
    "regression precondition: recovery-rehearsal is a transitive ancestor of publish via verify",
  );

  // Model GitHub Actions job-level `if` evaluation: without an explicit status-check
  // function, GitHub implicitly prepends `success()`, which returns false whenever any
  // transitive `needs` ancestor is skipped, failed, cancelled, or missing.
  const evaluateJobIf = (
    rawExpression,
    {
      results,
      ref = "refs/heads/main",
      eventName = "push",
      workflowCancelled = false,
    },
  ) => {
    const trimmed = rawExpression.trim();
    const unwrapped =
      trimmed.startsWith("${{") && trimmed.endsWith("}}")
        ? trimmed.slice(3, -2).trim()
        : trimmed;
    const hasStatusFunction = /\b(?:always|success|failure|cancelled)\s*\(/.test(
      unwrapped,
    );
    const expr = hasStatusFunction ? unwrapped : `success() && (${unwrapped})`;
    const directNeeds = Object.fromEntries(
      [publish.needs].flat().map((id) => [id, { result: results[id] }]),
    );
    return Boolean(
      vm.runInNewContext(expr, {
        always: () => true,
        cancelled: () => Boolean(workflowCancelled),
        success: () =>
          !workflowCancelled &&
          publishAncestors.every((id) => results[id] === "success"),
        failure: () => publishAncestors.some((id) => results[id] === "failure"),
        needs: directNeeds,
        github: { ref, event_name: eventName },
      }),
    );
  };

  const mainGreenWithSkippedRehearsal = {
    checks: "success",
    tests: "success",
    image: "success",
    "image-storage": "success",
    "recovery-rehearsal": "skipped",
    verify: "success",
  };

  // Sanity-check the harness: the previous implicit-success condition skipped publish on main.
  assert.equal(
    evaluateJobIf(
      "github.ref == 'refs/heads/main' && (github.event_name == 'push' || github.event_name == 'workflow_dispatch')",
      { results: mainGreenWithSkippedRehearsal },
    ),
    false,
    "without a status check function, skipped transitive recovery-rehearsal causes implicit success() to skip publish",
  );

  // Publish must run for push and workflow_dispatch on main even when recovery-rehearsal skipped.
  for (const eventName of ["push", "workflow_dispatch"]) {
    assert.equal(
      evaluateJobIf(publish.if, {
        results: mainGreenWithSkippedRehearsal,
        eventName,
      }),
      true,
      `${eventName} on main with skipped recovery-rehearsal should publish`,
    );
    assert.equal(
      evaluateJobIf(publish.if, {
        results: { ...mainGreenWithSkippedRehearsal, "recovery-rehearsal": "success" },
        eventName,
      }),
      true,
      `${eventName} on main with succeeded recovery-rehearsal should publish`,
    );
  }

  // Cancellations must always block publication even if verify and image already succeeded.
  for (const eventName of ["push", "workflow_dispatch"]) {
    assert.equal(
      evaluateJobIf(publish.if, {
        results: mainGreenWithSkippedRehearsal,
        eventName,
        workflowCancelled: true,
      }),
      false,
      `cancelled ${eventName} run must never publish`,
    );
  }

  // Every non-success direct dependency state for verify or image must block publication.
  const states = ["success", "failure", "cancelled", "skipped", undefined];
  for (const verifyResult of states) {
    for (const imageResult of states) {
      const expected = verifyResult === "success" && imageResult === "success";
      assert.equal(
        evaluateJobIf(publish.if, {
          results: {
            ...mainGreenWithSkippedRehearsal,
            verify: verifyResult,
            image: imageResult,
          },
        }),
        expected,
        JSON.stringify({ verifyResult, imageResult }),
      );
    }
  }

  // PRs, other events, and non-main refs must never publish.
  for (const [ref, eventName] of [
    ["refs/heads/main", "pull_request"],
    ["refs/heads/main", "pull_request_target"],
    ["refs/heads/main", "schedule"],
    ["refs/pull/945/merge", "pull_request"],
    ["refs/heads/feature", "push"],
    ["refs/heads/feature", "workflow_dispatch"],
    ["refs/tags/v1.0.0", "push"],
    ["refs/heads/main-backup", "push"],
  ]) {
    assert.equal(
      evaluateJobIf(publish.if, {
        results: mainGreenWithSkippedRehearsal,
        ref,
        eventName,
      }),
      false,
      JSON.stringify({ ref, eventName }),
    );
  }

  // End-to-end gate check: execute verify's real script and feed its outcome into publish.if.
  const runVerifyThenPublish = ({
    upstream,
    eventName = "push",
    ref = "refs/heads/main",
    rehearseRequired = "false",
    workflowCancelled = false,
  }) => {
    const failures = [];
    const needsForVerify = Object.fromEntries(
      Object.entries(upstream)
        .filter(([, result]) => result !== undefined)
        .map(([job, result]) => [job, { result }]),
    );
    vm.runInNewContext(verify.steps[0].with.script, {
      process: {
        env: {
          NEEDS_JSON: JSON.stringify(needsForVerify),
          EVENT_NAME: eventName,
          REHEARSE_REQUIRED: rehearseRequired,
        },
      },
      core: { setFailed: (message) => failures.push(message) },
    });
    const verifyResult = failures.length === 0 ? "success" : "failure";
    return {
      verifyResult,
      publishRuns: evaluateJobIf(publish.if, {
        results: { ...upstream, verify: verifyResult },
        ref,
        eventName,
        workflowCancelled,
      }),
    };
  };

  const baseUpstream = {
    checks: "success",
    tests: "success",
    image: "success",
    "image-storage": "success",
    "recovery-rehearsal": "skipped",
  };
  assert.deepEqual(runVerifyThenPublish({ upstream: baseUpstream }), {
    verifyResult: "success",
    publishRuns: true,
  });
  for (const job of ["checks", "tests", "image", "image-storage"]) {
    for (const badState of ["failure", "cancelled", "skipped", undefined]) {
      assert.deepEqual(
        runVerifyThenPublish({
          upstream: { ...baseUpstream, [job]: badState },
        }),
        { verifyResult: "failure", publishRuns: false },
        `${job}=${badState} must fail verify and block publish`,
      );
    }
  }
  for (const [rehearseRequired, rehearseResult] of [
    ["false", "failure"],
    ["false", "cancelled"],
    ["false", undefined],
    ["true", "skipped"],
    ["", "skipped"],
  ]) {
    assert.deepEqual(
      runVerifyThenPublish({
        upstream: { ...baseUpstream, "recovery-rehearsal": rehearseResult },
        rehearseRequired,
      }),
      { verifyResult: "failure", publishRuns: false },
      JSON.stringify({ rehearseRequired, rehearseResult }),
    );
  }
});

const sha = "a".repeat(40);
const imageId = `sha256:${"b".repeat(64)}`;
const environment = {
  GITHUB_REF: "refs/heads/main",
  GITHUB_EVENT_NAME: "push",
  GITHUB_SHA: sha,
  GITHUB_REPOSITORY: "Example/School",
  IMAGE_ARCHIVE: "/tmp/verified image.tar",
  EXPECTED_IMAGE_ID: imageId,
};

function promotion(options = {}) {
  const calls = [];
  let remoteReads = 0;
  const run = (command, args) => {
    calls.push([command, ...args]);
    if (options.fail === `${command} ${args[0]}`)
      throw new Error("Command failed");
    if (command === "git")
      return `${(options.heads ?? [sha, sha])[remoteReads++] ?? ""}\trefs/heads/main\n`;
    if (args[0] === "image") return `${options.imageId ?? imageId}\n`;
    return "";
  };
  let error;
  try {
    publishImage({ ...environment, ...options.env }, run);
  } catch (caught) {
    error = caught;
  }
  return { calls, error, pushes: calls.filter((call) => call[1] === "push") };
}

for (const event of ["push", "workflow_dispatch"]) {
  test(`${event}: load and identify the tested image, then push revision before latest`, () => {
    const result = promotion({ env: { GITHUB_EVENT_NAME: event } });
    assert.ifError(result.error);
    assert.deepEqual(result.calls, [
      ["docker", "load", "--input", environment.IMAGE_ARCHIVE],
      ["docker", "image", "inspect", "--format", "{{.Id}}", "shbs-smoke:local"],
      ["docker", "tag", imageId, "ghcr.io/example/school:sha-aaaaaaa"],
      ["git", "ls-remote", "origin", "refs/heads/main"],
      ["docker", "push", "ghcr.io/example/school:sha-aaaaaaa"],
      ["docker", "tag", imageId, "ghcr.io/example/school:latest"],
      ["git", "ls-remote", "origin", "refs/heads/main"],
      ["docker", "push", "ghcr.io/example/school:latest"],
    ]);
  });
}

test("PRs, other refs, and incomplete metadata cannot perform any Docker or Git operations", () => {
  for (const env of [
    { GITHUB_EVENT_NAME: "pull_request" },
    { GITHUB_EVENT_NAME: "pull_request_target" },
    { GITHUB_REF: "refs/heads/feature" },
    { GITHUB_REF: "refs/tags/main" },
    { GITHUB_SHA: "" },
    { GITHUB_REPOSITORY: "" },
    { EXPECTED_IMAGE_ID: "" },
    { IMAGE_ARCHIVE: "" },
  ]) {
    const result = promotion({ env });
    assert.ok(result.error);
    assert.deepEqual(result.calls, []);
  }
});

test("a missing, mismatched, or unloadable image cannot be pushed", () => {
  for (const options of [
    { imageId: "sha256:wrong" },
    { fail: "docker load" },
    { fail: "docker image" },
  ]) {
    const result = promotion(options);
    assert.ok(result.error);
    assert.deepEqual(result.pushes, []);
  }
});

test("stale/missing main and failed remote lookups cannot publish", () => {
  for (const options of [
    { heads: ["c".repeat(40)] },
    { heads: [""] },
    { fail: "git ls-remote" },
  ]) {
    const result = promotion(options);
    assert.ok(result.error);
    assert.deepEqual(result.pushes, []);
  }
});

test("main advancing during revision upload prevents promotion to latest", () => {
  const result = promotion({ heads: [sha, "c".repeat(40)] });
  assert.match(result.error.message, /stale commit/);
  assert.deepEqual(result.pushes, [
    ["docker", "push", "ghcr.io/example/school:sha-aaaaaaa"],
  ]);
});

test("failed revision upload cannot continue to latest", () => {
  const result = promotion({ fail: "docker push" });
  assert.match(result.error.message, /Command failed/);
  assert.equal(result.pushes.length, 1);
  assert.ok(
    !result.calls.some((call) =>
      call.includes("ghcr.io/example/school:latest"),
    ),
  );
});

test("docker-build unpacks baked help assets before image build and help-assets publishes main-only rolling release", () => {
  const unpackIndex = image.steps.findIndex(
    (step) => step.run === "node scripts/unpack-help-assets.mjs",
  );
  const buildIndex = image.steps.findIndex((step) => step.id === "build");
  assert.ok(unpackIndex >= 0 && unpackIndex < buildIndex);
  assert.equal(
    image.steps[unpackIndex].env?.GH_TOKEN,
    "${{ secrets.GITHUB_TOKEN }}",
  );

  const helpWorkflow = yaml.load(
    readFileSync(path.join(root, ".github/workflows/help-assets.yml"), "utf8"),
  );
  assert.deepEqual(Object.keys(helpWorkflow.on), ["push", "workflow_dispatch"]);
  assert.deepEqual(helpWorkflow.on.push.branches, ["main"]);
  assert.ok(
    Array.isArray(helpWorkflow.on.push.paths) &&
      helpWorkflow.on.push.paths.length > 0,
    "help-assets.yml push trigger must be path-scoped",
  );
  for (const requiredPath of [
    "src/app/**",
    "src/styles/**",
    "src/lib/help/**",
    "src/lib/student-views.ts",
    "src/server/help/**",
    "messages/en.json",
    "messages/zh.json",
    "prisma/policies.ts",
    "prisma/default-subject-levels.ts",
    "scripts/capture-help-screenshots.ts",
    "scripts/help-capture/**",
    "scripts/ci-publish.mjs",
    "scripts/ci-publish-help-assets.mjs",
    ".github/help-playwright/**",
    ".github/workflows/help-assets.yml",
  ]) {
    assert.ok(
      helpWorkflow.on.push.paths.includes(requiredPath),
      `help-assets.yml push.paths must include ${requiredPath}`,
    );
  }
  assert.equal(
    helpWorkflow.concurrency?.["cancel-in-progress"],
    "${{ github.ref != 'refs/heads/main' }}",
  );
  assert.deepEqual(helpWorkflow.permissions, { contents: "read" });
  // Keep build/Playwright/server execution strictly read-only; isolate write scopes to publish.
  assert.equal(helpWorkflow.jobs.bake.permissions, undefined);
  assert.equal(helpWorkflow.jobs.bake.env?.AUTH_TRUST_HOST, "true");
  assert.equal(
    helpWorkflow.jobs.bake.env?.HELP_IMAGE_MAX_KB,
    "${{ inputs.max_image_kb || '110' }}",
  );
  assert.equal(
    helpWorkflow.jobs.bake.env?.HELP_IMAGE_QUALITY,
    "${{ inputs.quality || '85' }}",
  );
  assert.equal(
    helpWorkflow.jobs.bake.outputs?.["bundle-artifact-id"],
    "${{ steps.upload-bundle.outputs.artifact-id }}",
  );
  assert.equal(
    helpWorkflow.jobs.bake.outputs?.["pdf-artifact-id"],
    "${{ steps.upload-pdfs.outputs.artifact-id }}",
  );

  // Scope the 6 GiB Node heap strictly to `npm run build` inside `bake` so main builds do not OOM.
  const helpBuildSteps = helpWorkflow.jobs.bake.steps.filter(
    (step) => step.run === "npm run build",
  );
  assert.equal(helpBuildSteps.length, 1);
  const [helpBuildStep] = helpBuildSteps;
  assert.deepEqual(helpBuildStep.env, {
    SHBS_BUILD_CPUS: "2",
    NODE_OPTIONS: "--max-old-space-size=6144",
  });
  assert.equal(helpWorkflow.env?.NODE_OPTIONS, undefined);
  for (const [jobName, job] of Object.entries(helpWorkflow.jobs)) {
    assert.equal(job.env?.NODE_OPTIONS, undefined, `help-assets ${jobName} job heap scope`);
    for (const step of job.steps ?? []) {
      if (step === helpBuildStep) continue;
      assert.equal(
        step.env?.NODE_OPTIONS,
        undefined,
        `help-assets ${jobName}: ${step.name} heap scope`,
      );
    }
  }

  // Install Playwright strictly from its dedicated lockfile with --ignore-scripts.
  const playwrightStep = helpWorkflow.jobs.bake.steps.find((step) =>
    step.name?.includes("Install Playwright Chromium runtime"),
  );
  assert.ok(playwrightStep);
  assert.doesNotMatch(
    playwrightStep.run,
    /\bnpm\b[^\n]*\binstall\b/,
    "Playwright installation must use locked npm ci instead of unpinned npm install",
  );
  assert.match(
    playwrightStep.run,
    /\.github\/help-playwright\/package\.json \.github\/help-playwright\/package-lock\.json/,
  );
  assert.match(
    playwrightStep.run,
    /npm --prefix \/tmp\/help-playwright ci --ignore-scripts/,
  );
  const playwrightPkg = JSON.parse(
    readFileSync(path.join(root, ".github/help-playwright/package.json"), "utf8"),
  );
  const playwrightLock = JSON.parse(
    readFileSync(
      path.join(root, ".github/help-playwright/package-lock.json"),
      "utf8",
    ),
  );
  assert.match(
    playwrightPkg.dependencies?.playwright ?? "",
    /^\d+\.\d+\.\d+$/,
    "Playwright dependency must be pinned to an exact version",
  );
  assert.equal(playwrightLock.lockfileVersion, 3);
  assert.match(
    playwrightLock.packages?.["node_modules/playwright"]?.integrity ?? "",
    /^sha512-/,
  );
  assert.match(
    playwrightLock.packages?.["node_modules/playwright-core"]?.integrity ?? "",
    /^sha512-/,
  );

  const validateStep = helpWorkflow.jobs.bake.steps.find(
    (step) => step.name === "Validate workflow inputs",
  );
  assert.ok(validateStep, "help-assets.yml must validate workflow inputs");
  assert.equal(
    validateStep.env?.INPUT_LOCALES,
    "${{ inputs.locales || 'en,zh' }}",
  );
  assert.equal(
    validateStep.env?.INPUT_RENDER_PDFS,
    "${{ github.event_name != 'workflow_dispatch' || inputs.render_pdfs == true }}",
  );
  assert.equal(
    validateStep.env?.WILL_PUBLISH_RELEASE,
    "${{ github.ref == 'refs/heads/main' && (github.event_name == 'push' || inputs.publish_release == true) }}",
  );
  assert.equal(
    validateStep.env?.INPUT_EXPORT_MARKDOWN,
    "${{ github.event_name == 'workflow_dispatch' && inputs.export_markdown == true }}",
  );
  const localeRegexMatch = validateStep.run.match(
    /\[\[ ! "\$INPUT_LOCALES" =~ ([^\s]+) \]\]/,
  );
  assert.ok(
    localeRegexMatch,
    "Validate workflow inputs must guard INPUT_LOCALES with an explicit regex",
  );
  const localeRegex = new RegExp(localeRegexMatch[1]);
  for (const valid of ["en", "zh", "en,zh", "zh,en"]) {
    assert.equal(localeRegex.test(valid), true, `valid locale input: ${valid}`);
  }
  for (const invalid of [
    "",
    " ",
    "fr",
    "en,fr",
    "fr,zh",
    "en,en",
    "zh,zh",
    "en,zh,en",
    "en,",
    ",zh",
    "en,,zh",
    "en, zh",
    "EN",
    "zh-CN",
  ]) {
    assert.equal(
      localeRegex.test(invalid),
      false,
      `invalid locale input must be rejected: ${JSON.stringify(invalid)}`,
    );
  }
  assert.match(
    validateStep.run,
    /\$WILL_PUBLISH_RELEASE" == "true" && "\$INPUT_LOCALES" != "en,zh" && "\$INPUT_LOCALES" != "zh,en"/,
    "partial-locale main publish_release dispatches must fail fast in Validate workflow inputs",
  );
  assert.match(
    validateStep.run,
    /\$WILL_PUBLISH_RELEASE" == "true" && "\$INPUT_RENDER_PDFS" != "true"/,
    "main publish_release dispatches without render_pdfs must fail fast in Validate workflow inputs",
  );
  assert.match(
    validateStep.run,
    /\$INPUT_EXPORT_MARKDOWN" == "true" && "\$INPUT_LOCALES" != "en,zh" && "\$INPUT_LOCALES" != "zh,en"/,
    "partial-locale export_markdown dispatches must fail fast in Validate workflow inputs",
  );

  const verifyStep = helpWorkflow.jobs.bake.steps.find((step) =>
    step.name.includes("Verify baked screenshot manifest"),
  );
  assert.ok(verifyStep);
  assert.equal(
    verifyStep.env?.INPUT_LOCALES,
    "${{ inputs.locales || 'en,zh' }}",
  );
  assert.match(
    verifyStep.run,
    /check-help-captures\.ts --require-captures --locales="\$INPUT_LOCALES"/,
  );
  const exportMarkdownStep = helpWorkflow.jobs.bake.steps.find((step) =>
    step.name.includes("Export illustrated Markdown and annotated WebPs"),
  );
  assert.ok(exportMarkdownStep);
  assert.equal(
    exportMarkdownStep.if,
    "${{ github.event_name == 'workflow_dispatch' && inputs.export_markdown }}",
  );
  assert.equal(exportMarkdownStep.run, "npm run help:export");
  const packageStep = helpWorkflow.jobs.bake.steps.find((step) =>
    step.name.includes("Package baked runtime screenshot bundle"),
  );
  assert.ok(packageStep);
  assert.match(packageStep.run, /--exclude=docs\/guides\/help\/assets\/annotated/);
  assert.doesNotMatch(packageStep.run, /annotations\.json/);

  const uploadBundleStep = helpWorkflow.jobs.bake.steps.find(
    (step) => step.id === "upload-bundle",
  );
  assert.ok(uploadBundleStep);
  const uploadMarkdownStep = helpWorkflow.jobs.bake.steps.find(
    (step) => step.id === "upload-markdown",
  );
  assert.ok(
    uploadMarkdownStep,
    "help-assets.yml must upload illustrated Markdown and annotated WebPs when export_markdown is enabled",
  );
  assert.ok(
    helpWorkflow.jobs.bake.steps.indexOf(uploadMarkdownStep) >
      helpWorkflow.jobs.bake.steps.indexOf(exportMarkdownStep),
  );
  assert.equal(
    uploadMarkdownStep.if,
    "${{ github.event_name == 'workflow_dispatch' && inputs.export_markdown }}",
  );
  assert.equal(uploadMarkdownStep.uses, uploadBundleStep.uses);
  assert.equal(
    uploadMarkdownStep.with?.name,
    "help-markdown-export-${{ github.run_number }}",
  );
  assert.equal(
    uploadMarkdownStep.with?.["retention-days"],
    uploadBundleStep.with?.["retention-days"],
  );
  assert.equal(uploadMarkdownStep.with?.["if-no-files-found"], "error");
  assert.deepEqual(
    String(uploadMarkdownStep.with?.path ?? "")
      .trim()
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean),
    [
      "docs/guides/help/*.md",
      "docs/guides/help/annotations.json",
      "docs/guides/help/assets/annotated/",
    ],
  );

  const helpPublish = helpWorkflow.jobs.publish;
  assert.ok(helpPublish, "help-assets.yml must isolate release publication in a dedicated job");
  assert.equal(helpPublish.needs, "bake");
  assert.equal(
    helpPublish.if,
    "github.ref == 'refs/heads/main' && (github.event_name == 'push' || (inputs.publish_release == true && inputs.render_pdfs == true && (inputs.locales == '' || inputs.locales == 'en,zh' || inputs.locales == 'zh,en')))",
  );
  const evaluateHelpPublishIf = (scenario) => {
    const {
      ref = "refs/heads/main",
      eventName = "push",
      publishRelease = true,
      locales = "en,zh",
    } = scenario;
    const renderPdfs = Object.hasOwn(scenario, "renderPdfs")
      ? scenario.renderPdfs
      : true;
    return Boolean(
      vm.runInNewContext(helpPublish.if, {
        github: { ref, event_name: eventName },
        inputs: { publish_release: publishRelease, render_pdfs: renderPdfs, locales },
      }),
    );
  };
  for (const [scenario, expected] of [
    [{ eventName: "push", locales: "", renderPdfs: undefined }, true],
    [{ eventName: "workflow_dispatch", publishRelease: true, renderPdfs: true, locales: "en,zh" }, true],
    [{ eventName: "workflow_dispatch", publishRelease: true, renderPdfs: true, locales: "zh,en" }, true],
    [{ eventName: "workflow_dispatch", publishRelease: true, renderPdfs: true, locales: "" }, true],
    [{ eventName: "workflow_dispatch", publishRelease: true, renderPdfs: false, locales: "en,zh" }, false],
    [{ eventName: "workflow_dispatch", publishRelease: true, renderPdfs: undefined, locales: "en,zh" }, false],
    [{ eventName: "workflow_dispatch", publishRelease: true, renderPdfs: true, locales: "zh" }, false],
    [{ eventName: "workflow_dispatch", publishRelease: true, renderPdfs: true, locales: "en" }, false],
    [{ eventName: "workflow_dispatch", publishRelease: true, renderPdfs: true, locales: "fr" }, false],
    [{ eventName: "workflow_dispatch", publishRelease: false, renderPdfs: true, locales: "en,zh" }, false],
    [{ ref: "refs/heads/feature", eventName: "workflow_dispatch", publishRelease: true, renderPdfs: true, locales: "en,zh" }, false],
    [{ ref: "refs/heads/feature", eventName: "workflow_dispatch", publishRelease: true, renderPdfs: true, locales: "zh" }, false],
  ]) {
    assert.equal(
      evaluateHelpPublishIf(scenario),
      expected,
      JSON.stringify(scenario),
    );
  }
  assert.deepEqual(helpPublish.permissions, {
    contents: "write",
    actions: "write",
    attestations: "write",
    "id-token": "write",
  });
  const helpAttestStep = helpPublish.steps.find(
    (step) =>
      step.uses ===
      "actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8",
  );
  assert.ok(
    helpAttestStep,
    "help-assets.yml publish must attest help-assets-baked.tar.gz with SHA-pinned actions/attest-build-provenance",
  );
  assert.equal(
    helpAttestStep.with?.["subject-path"],
    ".validation/help-assets-bundle/help-assets-baked.tar.gz",
  );
  assert.ok(
    helpWorkflow.jobs.bake.steps.some(
      (step) => step.run === "node scripts/install-deps.mjs",
    ),
    "help-assets.yml bake must install dependencies via node scripts/install-deps.mjs",
  );
  const downloadBundle = helpPublish.steps.find((step) =>
    step.name?.includes("Download verified screenshot bundle"),
  );
  assert.equal(
    downloadBundle?.with?.["artifact-ids"],
    "${{ needs.bake.outputs.bundle-artifact-id }}",
  );
  const downloadPdfs = helpPublish.steps.find((step) =>
    step.name?.includes("Download Geist PDF handbooks"),
  );
  assert.ok(downloadPdfs, "publish job must download Geist PDF handbooks");
  assert.equal(
    downloadPdfs.if,
    undefined,
    "publish job must unconditionally download Geist PDF handbooks",
  );
  assert.equal(
    downloadPdfs.with?.["artifact-ids"],
    "${{ needs.bake.outputs.pdf-artifact-id }}",
  );
  const reverifyStep = helpPublish.steps.find((step) =>
    step.name?.includes("Re-verify bundle integrity"),
  );
  assert.ok(reverifyStep);
  assert.match(reverifyStep.run, /verifyArchiveChecksum/);
  assert.match(reverifyStep.run, /validateTarListing/);
  const releaseStep = helpPublish.steps.find((step) =>
    step.name?.includes("Publish rolling help-assets-latest release"),
  );
  assert.ok(releaseStep);
  assert.equal(
    releaseStep.run,
    "node scripts/ci-publish-help-assets.mjs release",
  );
  const rebuildStep = helpPublish.steps.find((step) =>
    step.name?.includes("Trigger image build with updated help assets"),
  );
  assert.ok(rebuildStep);
  assert.equal(
    rebuildStep.run,
    "node scripts/ci-publish-help-assets.mjs dispatch",
  );
});

const helpPublishEnv = {
  GITHUB_REF: "refs/heads/main",
  GITHUB_EVENT_NAME: "push",
  GITHUB_SHA: sha,
  GITHUB_REPOSITORY: "Example/School",
  INPUT_CROP_MODE: "focused",
  INPUT_MAX_IMAGE_KB: "110",
  INPUT_QUALITY: "85",
};

function makeHelpFsOps({
  missingRequired = null,
  pdfs = ["shbs-help-public-zh.pdf", "shbs-help-public-en.pdf"],
} = {}) {
  const existing = new Set([
    ".validation/help-assets-bundle/help-assets-baked.tar.gz",
    ".validation/help-assets-bundle/help-assets-baked.tar.gz.sha256",
    ".validation/help-assets-bundle/captures.json",
  ]);
  if (missingRequired) existing.delete(missingRequired);
  if (pdfs !== null) existing.add(".validation/help-handbooks-pdf");
  return {
    existsSync: (target) => existing.has(target),
    readdirSync: () => pdfs ?? [],
  };
}

function runHelpRelease(options = {}) {
  const calls = [];
  let remoteReads = 0;
  const run = (command, args) => {
    calls.push([command, ...args]);
    if (options.fail === `${command} ${args[0]}` || options.fail === `${command} ${args[0]} ${args[1]}`) {
      const err = new Error(options.failMessage ?? "Command failed");
      if (options.failStderr) err.stderr = options.failStderr;
      throw err;
    }
    if (command === "git") {
      return `${(options.heads ?? [sha, sha])[remoteReads++] ?? ""}\trefs/heads/main\n`;
    }
    return "";
  };
  let error;
  try {
    publishHelpAssetsRelease({ ...helpPublishEnv, ...options.env }, run, {
      fsOps: options.fsOps ?? makeHelpFsOps(),
    });
  } catch (caught) {
    error = caught;
  }
  return {
    calls,
    error,
    mutations: calls.filter(
      (call) =>
        call[0] === "gh" &&
        call[1] === "release" &&
        ["upload", "edit", "create"].includes(call[2]),
    ),
  };
}

for (const event of ["push", "workflow_dispatch"]) {
  test(`help-assets ${event}: verifies origin/main before updating existing help-assets-latest release`, () => {
    const result = runHelpRelease({ env: { GITHUB_EVENT_NAME: event } });
    assert.ifError(result.error);
    assert.deepEqual(result.calls, [
      ["git", "ls-remote", "origin", "refs/heads/main"],
      ["gh", "release", "view", "help-assets-latest", "--repo", "Example/School"],
      ["git", "ls-remote", "origin", "refs/heads/main"],
      [
        "gh",
        "release",
        "upload",
        "help-assets-latest",
        ".validation/help-assets-bundle/help-assets-baked.tar.gz",
        ".validation/help-assets-bundle/help-assets-baked.tar.gz.sha256",
        ".validation/help-assets-bundle/captures.json",
        ".validation/help-handbooks-pdf/shbs-help-public-en.pdf",
        ".validation/help-handbooks-pdf/shbs-help-public-zh.pdf",
        "--clobber",
        "--repo",
        "Example/School",
      ],
      [
        "gh",
        "release",
        "edit",
        "help-assets-latest",
        "--target",
        sha,
        "--notes",
        `Automatically baked Help screenshots and Geist PDF handbooks from \`${sha.slice(0, 12)}\` (crop_mode=focused, max_image_kb=110, quality=85).`,
        "--repo",
        "Example/School",
      ],
    ]);
  });
}

test("help-assets release creates help-assets-latest when missing (404) and propagates other view errors", () => {
  const created = runHelpRelease({
    fail: "gh release view",
    failStderr: "release not found",
    fsOps: makeHelpFsOps(),
  });
  assert.ifError(created.error);
  assert.equal(created.mutations.length, 1);
  assert.equal(created.mutations[0][2], "create");
  assert.ok(created.mutations[0].includes("--prerelease"));
  assert.ok(
    created.mutations[0].includes(
      ".validation/help-handbooks-pdf/shbs-help-public-en.pdf",
    ),
  );
  assert.ok(
    created.mutations[0].includes(
      ".validation/help-handbooks-pdf/shbs-help-public-zh.pdf",
    ),
  );

  const authErr = runHelpRelease({
    fail: "gh release view",
    failStderr: "HTTP 502 Bad Gateway",
  });
  assert.ok(authErr.error);
  assert.deepEqual(authErr.mutations, []);
});

test("help-assets release fails closed when Geist PDF handbooks are missing or empty", () => {
  assert.throws(
    () => collectHelpAssetReleaseFiles(makeHelpFsOps({ pdfs: null })),
    /Missing required Geist PDF handbooks directory/,
  );
  assert.throws(
    () => collectHelpAssetReleaseFiles(makeHelpFsOps({ pdfs: [] })),
    /No Geist PDF handbooks \(\.pdf\) found/,
  );
  assert.throws(
    () =>
      collectHelpAssetReleaseFiles(
        makeHelpFsOps({ pdfs: ["README.txt", "manifest.json"] }),
      ),
    /No Geist PDF handbooks \(\.pdf\) found/,
  );

  for (const pdfs of [null, [], ["README.txt"]]) {
    const blocked = runHelpRelease({ fsOps: makeHelpFsOps({ pdfs }) });
    assert.ok(blocked.error, JSON.stringify({ pdfs }));
    assert.deepEqual(
      blocked.calls,
      [],
      "missing/empty PDFs must fail before any git or gh calls",
    );
  }
});

test("help-assets release rejects non-main refs, malformed inputs, missing files, and stale origin/main", () => {
  for (const env of [
    { GITHUB_EVENT_NAME: "pull_request" },
    { GITHUB_REF: "refs/heads/feature" },
    { GITHUB_SHA: "not-a-sha" },
    { GITHUB_REPOSITORY: "" },
    { INPUT_CROP_MODE: "invalid" },
    { INPUT_MAX_IMAGE_KB: "0" },
    { INPUT_QUALITY: "49" },
    { INPUT_QUALITY: "99" },
  ]) {
    const result = runHelpRelease({ env });
    assert.ok(result.error, JSON.stringify(env));
    assert.deepEqual(result.calls, []);
  }

  assert.throws(
    () =>
      collectHelpAssetReleaseFiles(
        makeHelpFsOps({
          missingRequired: ".validation/help-assets-bundle/captures.json",
        }),
      ),
    /Missing required help-assets release file/,
  );

  for (const options of [
    { heads: ["c".repeat(40)] },
    { heads: [""] },
    { fail: "git ls-remote" },
  ]) {
    const result = runHelpRelease(options);
    assert.ok(result.error);
    assert.deepEqual(result.mutations, []);
    assert.equal(
      result.calls.filter((call) => call[0] === "gh").length,
      0,
      "stale commit must make zero gh calls",
    );
  }

  // Main advancing between gh release view and gh release upload must block clobbering.
  const raced = runHelpRelease({ heads: [sha, "c".repeat(40)] });
  assert.match(raced.error?.message ?? "", /stale commit/);
  assert.deepEqual(raced.mutations, []);
});

test("help-assets docker-build dispatch verifies origin/main and blocks stale commits", () => {
  const runDispatch = (options = {}) => {
    const calls = [];
    const run = (command, args) => {
      calls.push([command, ...args]);
      if (options.fail === `${command} ${args[0]}`) {
        throw new Error("Command failed");
      }
      if (command === "git") {
        return `${options.head ?? sha}\trefs/heads/main\n`;
      }
      return "";
    };
    let error;
    try {
      dispatchDockerBuild({ ...helpPublishEnv, ...options.env }, run);
    } catch (caught) {
      error = caught;
    }
    return { calls, error };
  };

  for (const event of ["push", "workflow_dispatch"]) {
    const ok = runDispatch({ env: { GITHUB_EVENT_NAME: event } });
    assert.ifError(ok.error);
    assert.deepEqual(ok.calls, [
      ["git", "ls-remote", "origin", "refs/heads/main"],
      [
        "gh",
        "workflow",
        "run",
        "docker-build.yml",
        "--ref",
        "main",
        "--repo",
        "Example/School",
      ],
    ]);
  }

  for (const options of [
    { env: { GITHUB_EVENT_NAME: "pull_request" } },
    { env: { GITHUB_REF: "refs/heads/feature" } },
    { head: "c".repeat(40) },
    { head: "" },
    { fail: "git ls-remote" },
  ]) {
    const blocked = runDispatch(options);
    assert.ok(blocked.error, JSON.stringify(options));
    assert.equal(
      blocked.calls.filter((call) => call[0] === "gh").length,
      0,
      "stale or non-main run must never dispatch docker-build.yml",
    );
  }
});

test("all CI workflows and composite actions enforce SHA-pinned actions, non-persisted checkout credentials, explicit permissions, and zero inline expression injection", () => {
  const workflowDir = path.join(root, ".github/workflows");
  const workflowFiles = readdirSync(workflowDir)
    .filter((name) => /\.ya?ml$/.test(name))
    .sort()
    .map((name) => path.join(workflowDir, name));

  const actionFiles = [];
  const actionsDir = path.join(root, ".github/actions");
  for (const entry of readdirSync(actionsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    for (const candidate of ["action.yml", "action.yaml"]) {
      const full = path.join(actionsDir, entry.name, candidate);
      try {
        readFileSync(full, "utf8");
        actionFiles.push(full);
      } catch {
        // Optional filename variant
      }
    }
  }

  const pinnedUsesPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*@[a-f0-9]{40}$/;

  const inspectSteps = (steps, label) => {
    for (const [index, step] of (steps ?? []).entries()) {
      const stepLabel = `${label} step[${index}] (${step.name ?? step.uses ?? "unnamed"})`;
      if (typeof step.uses === "string" && !step.uses.startsWith("./")) {
        assert.match(
          step.uses,
          pinnedUsesPattern,
          `${stepLabel} must pin external actions to a 40-character commit SHA`,
        );
        if (step.uses.startsWith("actions/checkout@")) {
          assert.equal(
            step.with?.["persist-credentials"],
            false,
            `${stepLabel} must set persist-credentials: false`,
          );
        }
      }
      if (typeof step.run === "string") {
        assert.doesNotMatch(
          step.run,
          /\$\{\{/,
          `${stepLabel} must bind GitHub expressions via env: instead of inline shell interpolation`,
        );
      }
      if (typeof step.with?.script === "string") {
        assert.doesNotMatch(
          step.with.script,
          /\$\{\{/,
          `${stepLabel} must pass GitHub expressions via env: or context instead of inline script interpolation`,
        );
      }
    }
  };

  for (const file of workflowFiles) {
    const rel = path.relative(root, file).replaceAll("\\", "/");
    const doc = yaml.load(readFileSync(file, "utf8"));
    assert.ok(
      doc.permissions && typeof doc.permissions === "object",
      `${rel} must declare explicit top-level permissions`,
    );
    assert.equal(
      doc.permissions.contents,
      "read",
      `${rel} must keep top-level contents permission read-only`,
    );
    for (const [perm, level] of Object.entries(doc.permissions)) {
      assert.equal(
        level,
        "read",
        `${rel} top-level permission "${perm}" must not be writable (scope writes to dedicated jobs)`,
      );
    }
    for (const [jobId, job] of Object.entries(doc.jobs ?? {})) {
      if (typeof job.uses === "string" && !job.uses.startsWith("./")) {
        assert.match(
          job.uses,
          pinnedUsesPattern,
          `${rel} job:${jobId} reusable workflow must be SHA-pinned`,
        );
      }
      inspectSteps(job.steps, `${rel} job:${jobId}`);
    }
  }

  for (const file of actionFiles) {
    const rel = path.relative(root, file).replaceAll("\\", "/");
    const doc = yaml.load(readFileSync(file, "utf8"));
    inspectSteps(doc.runs?.steps, rel);
  }
});

test("unpack-help-assets enforces strict tar paths, checksums, and graceful missing-release fallback", () => {
  assert.equal(isAllowedHelpTarEntry("docs/guides/help/captures.json"), true);
  assert.equal(
    isAllowedHelpTarEntry("docs/guides/help/assets/use-help-catalogue-step-1.en.jpg"),
    true,
  );
  for (const bad of [
    "../escape.jpg",
    "/etc/passwd",
    "docs/guides/help/assets/evil.sh",
    "docs/guides/help/assets/../other.json",
    "src/server/db.ts",
  ]) {
    assert.equal(isAllowedHelpTarEntry(bad), false, bad);
  }

  assert.deepEqual(
    validateTarListing(
      [
        "drwxr-xr-x runner/runner 0 2026-11-23 00:00 docs/guides/help/assets/",
        "-rw-r--r-- runner/runner 120 2026-11-23 00:00 docs/guides/help/captures.json",
        "-rw-r--r-- runner/runner 400 2026-11-23 00:00 docs/guides/help/assets/use-help-catalogue-step-1.en.jpg",
      ].join("\n"),
    ),
    [
      "docs/guides/help/captures.json",
      "docs/guides/help/assets/use-help-catalogue-step-1.en.jpg",
    ],
  );
  assert.throws(
    () =>
      validateTarListing(
        "lrwxrwxrwx runner/runner 0 2026-11-23 00:00 docs/guides/help/captures.json -> /etc/passwd",
      ),
    /Disallowed tar entry type/,
  );
  assert.throws(
    () =>
      validateTarListing(
        "-rw-r--r-- runner/runner 10 2026-11-23 00:00 docs/guides/help/assets/use-help-catalogue-step-1.en.jpg",
      ),
    /missing docs\/guides\/help\/captures\.json/,
  );

  const payload = Buffer.from("synthetic-tarball-bytes");
  const digest = createHash("sha256").update(payload).digest("hex");
  assert.equal(
    verifyArchiveChecksum(payload, `${digest}  help-assets-baked.tar.gz\n`),
    digest,
  );
  assert.throws(
    () => verifyArchiveChecksum(payload, `${"0".repeat(64)}  help-assets-baked.tar.gz\n`),
    /SHA-256 mismatch/,
  );

  const missingResult = unpackHelpAssets({
    env: { GITHUB_REPOSITORY: "Example/School" },
    exec: () => {
      const err = new Error("release not found");
      err.stderr = "release not found";
      throw err;
    },
  });
  assert.deepEqual(missingResult, { status: "missing-release", count: 0 });

  const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), "shbs-unpack-test-"));
  try {
    mkdirSync(path.join(fixtureRoot, "docs/guides/help/assets"), { recursive: true });
    const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const jpgSha = createHash("sha256").update(jpgBytes).digest("hex");
    writeFileSync(
      path.join(fixtureRoot, "docs/guides/help/assets/example-step-1.en.jpg"),
      jpgBytes,
    );
    writeFileSync(
      path.join(fixtureRoot, "docs/guides/help/captures.json"),
      JSON.stringify({
        screenshots: [{ file: "example-step-1.en.jpg", sha256: jpgSha }],
      }),
    );
    assert.equal(verifyExtractedCaptures(fixtureRoot), 1);

    writeFileSync(
      path.join(fixtureRoot, "docs/guides/help/assets/example-step-1.en.jpg"),
      Buffer.from([0xff, 0xd8, 0x00, 0xd9]),
    );
    assert.throws(() => verifyExtractedCaptures(fixtureRoot), /checksum mismatch/);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("unpack-help-assets falls back to public HTTPS release download when gh is unauthenticated", async () => {
  const missingFallback = await unpackHelpAssetsWithFallback({
    env: { GITHUB_REPOSITORY: "Example/School" },
    exec: () => {
      const err = new Error("gh auth login required");
      err.stderr = "To get started with GitHub CLI, please run: gh auth login";
      throw err;
    },
    fetchImpl: async () => ({ status: 404, ok: false }),
  });
  assert.deepEqual(missingFallback, { status: "missing-release", count: 0 });
});

test("every Python test script under scripts/ is wired into docker-build.yml checks", () => {
  const pythonTests = [];
  function walk(dir, prefix) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "__pycache__") continue;
        walk(full, rel);
      } else if (entry.isFile() && /^test_.*\.py$/.test(entry.name)) {
        pythonTests.push(`scripts/${rel}`);
      }
    }
  }
  walk(path.join(root, "scripts"), "");
  assert.ok(pythonTests.length >= 4, `Expected Python script tests, found ${pythonTests.join(", ")}`);
  const runCommands = (checks.steps ?? [])
    .map((step) => step.run)
    .filter((run) => typeof run === "string");
  for (const scriptPath of pythonTests.sort()) {
    assert.ok(
      runCommands.some(
        (cmd) =>
          cmd.includes(`python3 ${scriptPath}`) ||
          cmd.includes(`python3 -B ${scriptPath}`),
      ),
      `Unwired Python test script in docker-build.yml checks: ${scriptPath}`,
    );
  }
});

test("Dockerfile scopes 6 GiB build heap to npm run build without setting persistent ENV NODE_OPTIONS, and recovery-rehearsal aligns", () => {
  const dockerfile = readFileSync(path.join(root, "Dockerfile"), "utf8").replaceAll(
    "\r\n",
    "\n",
  );
  const buildStage =
    dockerfile.split(/^FROM .+ AS build\s*$/m)[1]?.split(/^FROM /m)[0] ?? "";
  assert.ok(buildStage, "Dockerfile must declare a build stage");
  const buildRunMatches = buildStage.match(
    /^RUN --mount=type=cache,target=\/app\/\.next\/cache NODE_OPTIONS=--max-old-space-size=6144 npm run build$/gm,
  );
  assert.equal(
    buildRunMatches?.length,
    1,
    "Dockerfile build stage must scope NODE_OPTIONS=--max-old-space-size=6144 inline to the cached npm run build RUN step",
  );
  const joinedLines = dockerfile.replace(/\\\n\s*/g, " ").split("\n");
  for (const line of joinedLines) {
    if (/^\s*ENV\b/i.test(line)) {
      assert.doesNotMatch(
        line,
        /\bNODE_OPTIONS\b/,
        "Dockerfile must not set a persistent ENV NODE_OPTIONS directive",
      );
    }
  }

  const rehearsalRaw = readFileSync(
    path.join(root, ".github/workflows/recovery-rehearsal.yml"),
    "utf8",
  );
  assert.doesNotMatch(
    rehearsalRaw,
    /matching docker-build\.yml/i,
    "recovery-rehearsal.yml comment must not inaccurately claim parity with docker-build.yml's 8 GiB check heap",
  );
  const rehearsalWorkflow = yaml.load(rehearsalRaw);
  assert.equal(rehearsalWorkflow.env?.NODE_OPTIONS, undefined);
  assert.equal(rehearsalWorkflow.jobs.rehearse.env?.NODE_OPTIONS, undefined);
  const buildSteps = rehearsalWorkflow.jobs.rehearse.steps.filter(
    (step) => step.env?.NODE_OPTIONS !== undefined,
  );
  assert.equal(buildSteps.length, 1);
  assert.equal(buildSteps[0].env.NODE_OPTIONS, "--max-old-space-size=6144");
  assert.match(buildSteps[0].run, /\bnpm run build\b/);
});

test("pr-size workflow excludes Python test_* and *_test files from effective code counts", () => {
  const prSizeWorkflow = yaml.load(
    readFileSync(path.join(root, ".github/workflows/pr-size.yml"), "utf8"),
  );
  const script = prSizeWorkflow.jobs.label.steps.find(
    (step) => typeof step.with?.script === "string",
  )?.with.script;
  assert.ok(script, "pr-size.yml must contain its sizing script");
  assert.ok(
    script.includes('":(glob,exclude)**/test_*.py"'),
    "pr-size.yml testExclusions must exclude **/test_*.py",
  );
  assert.ok(
    script.includes('":(glob,exclude)**/*_test.py"'),
    "pr-size.yml testExclusions must exclude **/*_test.py",
  );
});

test("CI workflows install dependencies with --ignore-scripts via scripts/install-deps.mjs and package-lock install scripts stay allowlisted", () => {
  const installScript = readFileSync(
    path.join(root, "scripts/install-deps.mjs"),
    "utf8",
  );
  assert.match(installScript, /"ci",\s*"--ignore-scripts"/);
  assert.match(installScript, /@prisma\/engines\/scripts\/postinstall\.js/);
  assert.match(installScript, /esbuild\/install\.js/);
  assert.match(installScript, /prisma\/build\/index\.js",\s*"generate"/);

  const rehearsalWorkflow = yaml.load(
    readFileSync(
      path.join(root, ".github/workflows/recovery-rehearsal.yml"),
      "utf8",
    ),
  );
  assert.ok(
    rehearsalWorkflow.jobs.rehearse.steps.some(
      (step) => step.run === "node scripts/install-deps.mjs",
    ),
    "recovery-rehearsal.yml must install dependencies via node scripts/install-deps.mjs",
  );

  // Guard against unexpected transitive install scripts entering package-lock.json.
  const lockfile = JSON.parse(
    readFileSync(path.join(root, "package-lock.json"), "utf8"),
  );
  const actualInstallScriptPackages = Object.entries(lockfile.packages ?? {})
    .filter(([pkgPath, meta]) => pkgPath !== "" && meta?.hasInstallScript === true)
    .map(([pkgPath]) => pkgPath)
    .sort();
  const auditedAllowlist = new Set([
    "node_modules/@alicloud/openapi-core",
    "node_modules/@parcel/watcher",
    "node_modules/@prisma/engines",
    "node_modules/esbuild",
    "node_modules/fsevents",
    "node_modules/next-intl/node_modules/@swc/core",
    "node_modules/prisma",
    "node_modules/unrs-resolver",
  ]);
  const unexpected = actualInstallScriptPackages.filter(
    (pkg) => !auditedAllowlist.has(pkg),
  );
  assert.deepEqual(
    unexpected,
    [],
    `Unexpected package(s) with hasInstallScript in package-lock.json: ${unexpected.join(", ")}`,
  );
});

test("test:ci executes the E2E harness safety invariant suite", () => {
  const packageJson = JSON.parse(
    readFileSync(path.join(root, "package.json"), "utf8"),
  );
  const tokens = String(packageJson.scripts["test:ci"] ?? "").split(/\s+/);
  assert.ok(
    tokens.includes("scripts/e2e/e2e-harness.test.mjs"),
    "package.json scripts.test:ci must include scripts/e2e/e2e-harness.test.mjs",
  );
});
