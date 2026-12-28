import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import yaml from "js-yaml";
import { planRuntimeAssembly } from "./assemble-runtime.mjs";
import { runtimeImports, runtimeCliGraph as inspectRuntimeCliGraph } from "./runtime-cli-graph.mjs";
import {
  DEFAULT_REFERRER_POLICY,
  EXPECTED_FALLBACK_ENFORCED_CSP_DIRECTIVES,
  NEXT_CONFIG_REDIRECT_ROUTES,
  ROUTE_REFERRER_POLICIES,
  STATIC_FALLBACK_ROUTES,
  assertPublicSecurityHeaders,
  expectedReferrerPolicyForRoute,
  routes as securityHeaderProbeRoutes,
} from "./security-headers-probe.mjs";

const root = path.resolve(import.meta.dirname, "..");
const bash = process.env.SHBS_TEST_BASH ?? "bash";

const runtimeCliGraph = (entry, projectRoot = root) => inspectRuntimeCliGraph(projectRoot, entry);

test("image context omits GitHub help derivatives while retaining CI-baked capture path and PDF fonts", () => {
  const rules = readFileSync(path.join(root, ".dockerignore"), "utf8")
    .split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
  assert.equal(rules.filter((rule) => rule === "docs/guides/help/assets/annotated/").length, 1);
  const captures = JSON.parse(readFileSync(path.join(root, "docs/guides/help/captures.json"), "utf8"));
  assert.ok(Array.isArray(captures.screenshots), "capture manifest must declare a screenshots array");
  // Conservatively reject positive path/basename rules matching any runtime
  // input (including CI-baked raw JPEGs and PDF fonts).
  for (const required of new Set([
    ...captures.screenshots.map(({ file }) => `docs/guides/help/assets/${file}`),
    "docs/guides/help/assets/example-step-1.en.jpg",
    "docs/guides/help/captures.json",
    "public/fonts/help/noto-sans-sc.otf",
    "public/fonts/public-qr/shbs-public-qr.otf",
  ])) {
    for (const rule of rules.filter((value) => !value.startsWith("!"))) {
      const pattern = rule.replace(/^\//, "").replace(/\/$/, "");
      const patterns = pattern.includes("/") ? [pattern] : [pattern, `**/${pattern}`];
      assert.equal(patterns.some((value) => path.matchesGlob(required, value) || path.matchesGlob(required, `${value}/**`)), false,
        `${rule} must not exclude required help input ${required}`);
    }
  }
  const config = readFileSync(path.join(root, "next.config.js"), "utf8");
  assert.match(config, /["']\.\/docs\/guides\/help\/assets\/\*\.jpg["']/);
  assert.match(config, /["']\.\/public\/fonts\/help\/noto-sans-sc\.otf["']/);
  assert.match(config, /["']\.\/node_modules\/geist\/dist\/fonts\/geist-sans\/Geist-Regular\.ttf["']/);
  assert.match(config, /["']\.\/node_modules\/geist\/dist\/fonts\/geist-sans\/Geist-Medium\.ttf["']/);
  assert.match(config, /["']\.\/node_modules\/geist\/dist\/fonts\/geist-sans\/Geist-SemiBold\.ttf["']/);
  assert.match(config, /["']\.\/node_modules\/geist\/dist\/fonts\/geist-sans\/Geist-Bold\.ttf["']/);
  assert.match(config, /["']\.\/node_modules\/geist\/dist\/fonts\/geist-mono\/GeistMono-Regular\.ttf["']/);
  const qrIncludes = /["']\/api\/public-qr["']\s*:\s*\[([^\]]*)\]/.exec(config)?.[1] ?? "";
  assert.match(qrIncludes, /["']\.\/node_modules\/geist\/dist\/fonts\/geist-sans\/Geist-Regular\.ttf["']/);
  assert.match(qrIncludes, /["']\.\/public\/fonts\/public-qr\/shbs-public-qr\.otf["']/);
});

const cachedPlans = new Map();

/**
 * Execute the real `assemble-runtime.mjs` planner against the actual repository
 * tree (and real `node_modules`) so operator-CLI completeness checks inspect
 * what `assemble-runtime.mjs` actually stages rather than a self-synthesized list.
 */
function realRuntimePlan(mode) {
  let plan = cachedPlans.get(mode);
  if (!plan) {
    const scratch = mkdtempSync(path.join(tmpdir(), "shbs-deploy-plan-"));
    try {
      const standalone = path.join(scratch, "standalone");
      const staticSource = path.join(scratch, "static-root");
      mkdirSync(standalone, { recursive: true });
      mkdirSync(path.join(staticSource, ".next", "static", "chunks"), {
        recursive: true,
      });
      writeFileSync(path.join(standalone, "server.js"), "// synthetic standalone\n");
      writeFileSync(
        path.join(staticSource, ".next", "static", "chunks", "app.js"),
        "// synthetic chunk\n",
      );
      const productionModules = realpathSync(path.join(root, "node_modules"));
      const options =
        mode === "app-root"
          ? { appRoot: root, staticSourceRoot: staticSource }
          : { includeOperatorCli: root };
      plan = planRuntimeAssembly(standalone, productionModules, options);
      cachedPlans.set(mode, plan);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
  return plan;
}

function runtimeSourceCopies(dockerfile = readFileSync(path.join(root, "Dockerfile"), "utf8")) {
  const runner = dockerfile.split(/^FROM .+ AS runner\s*$/m)[1];
  assert.ok(runner, "the final runtime stage must be inspected");
  const direct = runner.replace(/\\\r?\n\s*/g, " ").split(/\r?\n/).flatMap((line) => {
    if (!/^COPY\s+--from=build\s/.test(line)) return [];
    const args = line.split(/\s+/).slice(1).filter((arg) => !arg.startsWith("--"));
    const target = args.pop();
    return args.map((source) => ({
      source: source.replace(/^\/app\//, ""),
      target: path.posix.normalize(target.endsWith("/") ? path.posix.join(target, path.posix.basename(source)) : target).replace(/^\/app\//, ""),
    }));
  });
  // Staged sources count only when the complete prepared app is copied into
  // /app. A source written elsewhere or an omitted final COPY must fail closed.
  if (!/^COPY --from=runtime-files --chown=nextjs:nodejs \/runtime-output\/app \.\/\s*$/m.test(runner)) return direct;
  const prepared = dockerfile.split(/^FROM .+ AS runtime-files\s*$/m)[1]?.split(/^FROM /m)[0] ?? "";
  if (
    /^RUN (?:--mount=type=bind,from=prod-deps,source=\/app\/node_modules,target=\/runtime-production\/node_modules )?node scripts\/assemble-runtime\.mjs \.next\/standalone \/runtime-production\/node_modules \/runtime-output --app-root \/app\s*$/m.test(
      prepared,
    )
  ) {
    const plan = realRuntimePlan("app-root");
    let hasGeneratedPrismaFiles = false;
    for (const [relative, entry] of plan.app) {
      if (entry.type !== "file" || !relative) continue;
      const posix = relative.split(path.sep).join("/");
      if (posix.startsWith("generated/prisma/")) hasGeneratedPrismaFiles = true;
      direct.push({ source: posix, target: posix });
    }
    if (hasGeneratedPrismaFiles) {
      direct.push({ source: "generated/prisma", target: "generated/prisma" });
    }
  } else if (
    /^RUN node scripts\/assemble-runtime\.mjs \.next\/standalone \/runtime-production\/node_modules \/runtime-output --include-operator-cli \/app\s*$/m.test(
      prepared,
    )
  ) {
    const plan = realRuntimePlan("include-operator-cli");
    for (const [relative, entry] of plan.app) {
      if (entry.type !== "file" || !relative) continue;
      const posix = relative.split(path.sep).join("/");
      direct.push({ source: posix, target: posix });
    }
  }
  for (const line of prepared.split(/\r?\n/)) {
    const copy = /^COPY --from=build \/app\/(\S+) \/runtime-output\/app\/(\S+)\s*$/.exec(line);
    if (copy) direct.push({ source: copy[1], target: copy[2] });
  }
  return direct;
}

function missingRuntimeFiles(graph, copies) {
  return [...graph.files].filter((file) => !copies.some((copy) =>
    (file === copy.source && file === copy.target) ||
    (file.startsWith(`${copy.source}/`) && file === copy.target + file.slice(copy.source.length)),
  ));
}

test("operator CLI source graphs ship completely via assemble-runtime with production dependencies and no application environment", () => {
  const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  const copies = runtimeSourceCopies();
  const plan = realRuntimePlan("app-root");
  assert.equal(
    plan.app.get("entrypoint.sh")?.modeOverride,
    0o755,
    "consolidated runtime plan must stage executable entrypoint.sh",
  );
  for (const command of ["admin:create", "identity:reconcile", "recovery"]) {
    const match = /^tsx (scripts\/[\w-]+\.ts)$/.exec(manifest.scripts[command]);
    assert.ok(match, `Review the runtime launcher for ${command}`);
    const graph = runtimeCliGraph(match[1]);
    assert.deepEqual(missingRuntimeFiles(graph, copies), [], command);
    for (const dependency of graph.packages) {
      assert.ok(Object.hasOwn(manifest.dependencies, dependency), `${command} requires production dependency ${dependency}`);
      assert.ok(
        plan.selectedPackages?.has(dependency),
        `assemble-runtime selectedPackages must retain ${command} dependency ${dependency}`,
      );
    }
    for (const forbidden of ["src/env.js", "src/server/db.ts"])
      assert.ok(!graph.files.has(forbidden), `${command} must keep its database-only environment contract: ${forbidden}`);
  }
  for (const requiredRuntimePkg of [
    "prisma",
    "@prisma/client-runtime-utils",
    "@prisma/adapter-pg",
    "pg",
    "dotenv",
  ]) {
    assert.ok(
      plan.selectedPackages?.has(requiredRuntimePkg),
      `assemble-runtime must retain runtime migration package ${requiredRuntimePkg}`,
    );
  }
  assert.equal(
    plan.selectedPackages?.has("@prisma/client"),
    false,
    "assemble-runtime should omit @prisma/client once generated/prisma uses @prisma/client-runtime-utils directly",
  );
  for (const retainedGenerated of [
    "generated/prisma/index.js",
    "generated/prisma/runtime/client.js",
    "generated/prisma/query_compiler_fast_bg.js",
    "generated/prisma/query_compiler_fast_bg.wasm-base64.js",
    "generated/prisma/package.json",
    "generated/prisma/schema.prisma",
  ]) {
    const key = retainedGenerated.split("/").join(path.sep);
    assert.ok(
      plan.app.has(key),
      `consolidated runtime plan must retain generated Prisma Node file ${retainedGenerated}`,
    );
  }
  for (const prunedGenerated of [
    "generated/prisma/index.d.ts",
    "generated/prisma/query_compiler_fast_bg.wasm",
    "generated/prisma/edge.js",
    "generated/prisma/index-browser.js",
  ]) {
    const key = prunedGenerated.split("/").join(path.sep);
    assert.equal(
      plan.app.has(key),
      false,
      `consolidated runtime plan must prune non-runtime generated Prisma file ${prunedGenerated}`,
    );
  }
});

test("CLI packaging guard catches omitted entry points and transitive identity dependencies", () => {
  const copies = runtimeSourceCopies();
  for (const [entry, omitted] of [
    ["scripts/create-admin.ts", "src/server/person-source-initialization.ts"],
    ["scripts/create-admin.ts", "src/server/history-row-ownership.ts"],
    ["scripts/create-admin.ts", "src/server/auth/username-snapshot.ts"],
    ["scripts/create-admin.ts", "src/server/program/continuation-opening.ts"],
    ["scripts/reconcile-person-sources.ts", "scripts/reconcile-person-sources.ts"],
    ["scripts/reconcile-person-sources.ts", "src/server/person-reconciliation.ts"],
  ]) {
    const graph = runtimeCliGraph(entry);
    assert.ok(graph.files.has(omitted), `${omitted} must be exercised by ${entry}`);
    assert.deepEqual(missingRuntimeFiles(graph, copies.filter((copy) => copy.source !== omitted)), [omitted]);
  }
});

test("prepared operator sources require consolidated staging and final app copy", () => {
  const dockerfile = readFileSync(path.join(root, "Dockerfile"), "utf8");
  const graph = runtimeCliGraph("scripts/create-admin.ts");
  const missing = "src/server/program/continuation-opening.ts";
  for (const changed of [
    dockerfile.replace("--app-root /app", "--app-root /elsewhere"),
    dockerfile.replace(" --app-root /app", ""),
    dockerfile.replace(/^COPY --from=runtime-files --chown=nextjs:nodejs \/runtime-output\/app \.\/\s*$/m, ""),
  ]) assert.ok(missingRuntimeFiles(graph, runtimeSourceCopies(changed)).includes(missing));
});

test("CLI packaging guard catches omitted recovery acceptance descendants", () => {
  const copies = runtimeSourceCopies();
  const graph = runtimeCliGraph("scripts/recovery.ts");
  for (const omitted of [
    "src/server/recovery/operator-cutover.ts",
    "src/server/recovery/operator-delivery-order.ts",
    "src/server/recovery/operator-next.ts",
    "src/server/recovery/operator-provenance.ts",
    "src/lib/record-transfer-archive.ts",
    "src/server/record-transfer-boundary.ts",
    "src/server/record-transfer-session-lock.ts",
    "src/server/school-hours/accounting.ts",
    "src/server/school-hours-input.ts",
    "src/server/school-hours-posting.ts",
    "src/lib/email-locale.ts",
    "src/lib/session-identity.ts",
    "src/lib/tutoring-policy.ts",
    "src/server/program/calendar-policy-history.ts",
    "src/server/session-planning/refresh-boundary.ts",
  ]) {
    assert.ok(graph.files.has(omitted), `${omitted} must be exercised by recovery`);
    assert.deepEqual(missingRuntimeFiles(graph, copies.filter((copy) => copy.source !== omitted)), [omitted]);
  }
});

test("CLI import discovery validates JSON assets and requires their runtime copy", (t) => {
  const fixture = mkdtempSync(path.join(tmpdir(), "shbs-cli-json-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  writeFileSync(path.join(fixture, "entry.ts"), 'import data from "./data.json" with { type: "json" }; export { data };');
  writeFileSync(path.join(fixture, "data.json"), JSON.stringify({ text: 'import "./not-code.ts"', label: "Synthetic 合成" }));
  const graph = runtimeCliGraph("entry.ts", fixture);
  assert.deepEqual([...graph.files], ["package.json", "tsconfig.json", "entry.ts", "data.json"]);
  assert.deepEqual([...graph.packages], ["tsx"]);
  const copies = [...graph.files].map((file) => ({ source: file, target: file }));
  assert.deepEqual(missingRuntimeFiles(graph, copies), []);
  assert.deepEqual(missingRuntimeFiles(graph, copies.filter((copy) => copy.source !== "data.json")), ["data.json"]);
  writeFileSync(path.join(fixture, "data.json"), '{"broken":');
  assert.throws(() => runtimeCliGraph("entry.ts", fixture), SyntaxError);
});

test("runner stage stays consolidated to 3 layers with zero duplicate overlays", () => {
  const dockerfile = readFileSync(path.join(root, "Dockerfile"), "utf8");
  const runner = dockerfile.split(/^FROM .+ AS runner\s*$/m)[1] ?? "";
  const layerCommands = runner
    .replace(/\\\r?\n\s*/g, " ")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^(?:RUN|COPY|ADD)\b/i.test(line));
  assert.equal(
    layerCommands.length,
    3,
    `Expected exactly 3 runner filesystem layers (OS setup, dependencies, consolidated app), got ${layerCommands.length}`,
  );
  assert.match(
    layerCommands[0],
    /^RUN\s+apk\s+upgrade\s+--no-cache\s+&&\s+apk\s+add\s+--no-cache\s+openssl(?:\s|$)/,
    "runner OS setup layer must apply upstream Alpine security upgrades before installing OpenSSL in one layer",
  );
  assert.ok(!runner.includes("/app/src/server/history-row-ownership.ts"));
  assert.doesNotMatch(runner, /^COPY\s+--from=build\b[^\r\n]*\/app\/(?:src|scripts)\//m);
  assert.ok(!runner.includes("chmod +x ./entrypoint.sh"));
  const prepared = dockerfile.split(/^FROM .+ AS runtime-files\s*$/m)[1]?.split(/^FROM /m)[0] ?? "";
  const preparedLayerCommands = prepared
    .replace(/\\\r?\n\s*/g, " ")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^(?:RUN|COPY|ADD)\b/i.test(line));
  assert.equal(
    preparedLayerCommands.length,
    1,
    `Expected exactly 1 runtime-files layer (bind-mounted consolidated assembler), got ${preparedLayerCommands.length}`,
  );
});

test("CLI import discovery includes deferred, side-effect and re-export edges but excludes types", () => {
  assert.deepEqual(runtimeImports(`
    import type { Model } from "./type-only";
    import { type Shape, value } from "./mixed";
    import "./setup";
    export { value as forwarded } from "./forwarded";
    export const load = () => import("./deferred");
    export const result = value;
  `, "fixture.ts").sort(), ["./deferred", "./forwarded", "./mixed", "./setup"]);
});

// Execute the actual shell helper with an isolated .env and command boundary.
// Both engines are stubbed, so even a selection regression cannot contact Docker.
function runDatabase(t, options = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "shbs-database-binding-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, "bin"));
  copyFileSync(
    path.join(root, "start-database.sh"),
    path.join(dir, "start-database.sh"),
  );
  writeFileSync(
    path.join(dir, ".env"),
    options.envContent ??
      'DATABASE_URL="postgresql://postgres:synthetic-test-secret@localhost:55432/shbs_binding_test"\n',
  );
  const engine = `#!/usr/bin/env bash
printf '%s\\t' "$@" >> calls.log
printf '\\n' >> calls.log
if [ "$1" = run ]; then
  printf 'POSTGRES_USER=%s\\nPOSTGRES_PASSWORD=%s\\nPOSTGRES_DB=%s\\n' "\${POSTGRES_USER:-}" "\${POSTGRES_PASSWORD:-}" "\${POSTGRES_DB:-}" > run-env.log
fi
case "$1" in
  info) exit "$STUB_INFO_EXIT" ;;
  ps) printf '%s' "$STUB_EXISTS" ;;
  inspect)
    if [ "$STUB_INSPECT_FAIL" = 1 ]; then exit 1; fi
    case "$3" in
      *PortBindings*) printf '%s' "$STUB_BINDINGS" ;;
      *NetworkMode*) printf '%s' "$STUB_NETWORK" ;;
      *State.Running*) printf '%s' "$STUB_RUNNING" ;;
      *) exit 80 ;;
    esac ;;
  run) echo synthetic-container ;;
  start) exit "$STUB_START_EXIT" ;;
  *) exit 81 ;;
esac
`;
  for (const name of ["docker", "podman", "nc"]) {
    const file = path.join(dir, "bin", name);
    writeFileSync(
      file,
      name === "nc"
        ? '#!/usr/bin/env bash\nexit "${STUB_PORT_BUSY:-1}"\n'
        : engine,
    );
    chmodSync(file, 0o755);
  }
  // Restrict executable lookup to stubs and Bash's tools, excluding host PATH.
  // Override only availability detection to exercise the Podman fallback safely.
  const wrapper = `export PATH="$PWD/bin:/usr/bin:/bin"
command() {
  if [ "$1" = -v ] && [ "$2" = docker ] && [ "$STUB_ENGINE" = podman ]; then return 1; fi
  builtin command "$@"
}
source ./start-database.sh
`;
  const result = spawnSync(bash, ["--noprofile", "--norc", "-c", wrapper], {
    cwd: dir,
    encoding: "utf8",
    timeout: 10_000,
    env: {
      ...process.env,
      DB_BIND_ADDRESS: options.address ?? "",
      STUB_ENGINE: options.engine ?? "docker",
      STUB_EXISTS: options.exists ? "synthetic-container" : "",
      STUB_BINDINGS: options.bindings ?? "127.0.0.1:55432\n",
      STUB_NETWORK: options.network ?? "bridge",
      STUB_RUNNING: options.running ? "true" : "false",
      STUB_INSPECT_FAIL: options.inspectFail ? "1" : "0",
      STUB_START_EXIT: options.startFail ? "1" : "0",
      STUB_INFO_EXIT: options.daemonDown ? "1" : "0",
      STUB_PORT_BUSY: options.portBusy ? "0" : "1",
    },
  });
  assert.ifError(result.error);
  let calls = [];
  try {
    calls = readFileSync(path.join(dir, "calls.log"), "utf8")
      .trim()
      .split("\n")
      .map((line) => line.trimEnd().split("\t"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  let runEnv = {};
  try {
    for (const line of readFileSync(path.join(dir, "run-env.log"), "utf8").split(/\r?\n/)) {
      const idx = line.indexOf("=");
      if (idx > 0) runEnv[line.slice(0, idx)] = line.slice(idx + 1);
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return { ...result, calls, runEnv };
}

for (const engine of ["docker", "podman"]) {
  test(`${engine}: default creation binds loopback and passes credentials via env instead of CLI argv`, (t) => {
    const result = runDatabase(t, { engine });
    assert.equal(result.status, 0, result.stderr);
    const run = result.calls.find((call) => call[0] === "run");
    assert.ok(run);
    assert.equal(run[run.indexOf("-p") + 1], "127.0.0.1:55432:5432");
    assert.ok(run.includes("POSTGRES_PASSWORD"));
    assert.ok(run.includes("POSTGRES_USER"));
    assert.ok(run.includes("POSTGRES_DB"));
    assert.equal(
      run.some((arg) => arg.includes("synthetic-test-secret")),
      false,
      "POSTGRES_PASSWORD value must never appear on container CLI argv",
    );
    assert.equal(result.runEnv.POSTGRES_PASSWORD, "synthetic-test-secret");
    assert.equal(result.runEnv.POSTGRES_USER, "postgres");
    assert.equal(result.runEnv.POSTGRES_DB, "shbs_binding_test");
    assert.equal(run[run.length - 1], "docker.io/postgres:16-alpine");
    assert.ok(!run.some((arg) => /trust|host-network|publish-all/.test(arg)));
  });
}

test("start-database.sh parses .env safely without shell execution and handles query params and special password characters", (t) => {
  const sentinel = path.join(tmpdir(), `shbs-env-exec-${process.pid}-${Date.now()}`);
  t.after(() => rmSync(sentinel, { force: true }));
  const result = runDatabase(t, {
    envContent: [
      `UNRELATED=$(touch "${sentinel}")`,
      `touch "${sentinel}"`,
      `DATABASE_URL="postgresql://shbs_user:p:a@ss#1@localhost:55432/shbs_query_db?schema=public&sslmode=disable"`,
      "",
    ].join("\n"),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.throws(() => readFileSync(sentinel));
  const run = result.calls.find((call) => call[0] === "run");
  assert.ok(run);
  assert.equal(
    run.some((arg) => arg.includes("p:a@ss#1")),
    false,
    "POSTGRES_PASSWORD value must not appear on CLI argv",
  );
  assert.equal(result.runEnv.POSTGRES_USER, "shbs_user");
  assert.equal(result.runEnv.POSTGRES_PASSWORD, "p:a@ss#1");
  assert.equal(result.runEnv.POSTGRES_DB, "shbs_query_db");
  assert.equal(run[run.indexOf("--name") + 1], "shbs_query_db-postgres");
  assert.equal(run[run.indexOf("-p") + 1], "127.0.0.1:55432:5432");
  assert.equal(run[run.length - 1], "docker.io/postgres:16-alpine");
});

for (const address of ["192.0.2.10", "0.0.0.0"]) {
  test(`remote publishing requires explicit ${address} opt-in`, (t) => {
    const result = runDatabase(t, { address });
    assert.equal(result.status, 0, result.stderr);
    const run = result.calls.find((call) => call[0] === "run");
    assert.equal(run[run.indexOf("-p") + 1], `${address}:55432:5432`);
    assert.match(result.stdout, /Warning: PostgreSQL will be published/);
  });
}

for (const address of [
  "localhost",
  "::",
  "127.0.0.1:1234",
  "999.0.0.1",
  "127.00.0.1",
  "127.0.0.1\n0.0.0.0",
]) {
  test(`refuses ambiguous or malformed bind address ${JSON.stringify(address)}`, (t) => {
    const result = runDatabase(t, { address });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /literal IPv4/);
    assert.deepEqual(result.calls, []);
  });
}

for (const bindings of [
  "0.0.0.0:55432\n",
  ":55432\n",
  "[::]:55432\n",
  "127.0.0.1:55432\n0.0.0.0:55432\n",
  "127.0.0.1:5432\n",
  "",
]) {
  for (const running of [false, true]) {
    test(`refuses ${running ? "running" : "stopped"} legacy/mismatched binding ${JSON.stringify(bindings)}`, (t) => {
      const result = runDatabase(t, { exists: true, bindings, running });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /does not match/);
      assert.ok(
        !result.calls.some((call) =>
          ["run", "start", "rm", "stop"].includes(call[0]),
        ),
      );
    });
  }
}

test("refuses host networking and inspection failures without mutating containers", (t) => {
  for (const options of [{ network: "host" }, { inspectFail: true }]) {
    const result = runDatabase(t, { exists: true, ...options });
    assert.equal(result.status, 1);
    assert.ok(
      !result.calls.some((call) =>
        ["run", "start", "rm", "stop"].includes(call[0]),
      ),
    );
  }
});

test("reuses a matching running container even though its port is already in use", (t) => {
  const result = runDatabase(t, {
    exists: true,
    running: true,
    portBusy: true,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /already running/);
  assert.ok(!result.calls.some((call) => ["start", "run"].includes(call[0])));
});

test("starts a matching stopped container and reports startup failures accurately", (t) => {
  for (const startFail of [false, true]) {
    const result = runDatabase(t, { exists: true, startFail });
    assert.equal(result.status, startFail ? 1 : 0, result.stderr);
    assert.ok(result.calls.some((call) => call[0] === "start"));
    assert.ok(!result.calls.some((call) => call[0] === "run"));
    assert.equal(result.stdout.includes("was successfully created"), false);
    assert.equal(result.stdout.includes("started"), !startFail);
  }
});

test("preserves daemon-unavailable and occupied-port safeguards", (t) => {
  for (const options of [{ daemonDown: true }, { portBusy: true }]) {
    const result = runDatabase(t, options);
    assert.equal(result.status, 1);
    assert.ok(!result.calls.some((call) => ["run", "start"].includes(call[0])));
  }
});

test("production Compose publishes only the public web proxy", () => {
  const { services } = yaml.load(
    readFileSync(path.join(root, "docker-compose.yml"), "utf8"),
  );
  assert.equal(services.app.ports, undefined);
  assert.equal(services.db.ports, undefined);
  assert.deepEqual(services.caddy.ports, ["80:80", "443:443", "443:443/udp"]);
  assert.ok(services.app.healthcheck, "app service must declare a healthcheck");
  assert.deepEqual(
    services.app.healthcheck.test,
    [
      "CMD",
      "env",
      "-u",
      "http_proxy",
      "-u",
      "HTTP_PROXY",
      "-u",
      "all_proxy",
      "-u",
      "ALL_PROXY",
      "wget",
      "-q",
      "-T",
      "4",
      "-O",
      "/dev/null",
      "http://127.0.0.1:3000/api/trpc/health",
    ],
    "app healthcheck must use proxy-safe lightweight BusyBox wget against /api/trpc/health",
  );
  assert.equal(services.app.stop_grace_period, "20s");
  assert.equal(services.app.environment?.NEXT_MANUAL_SIG_HANDLE, "1");
  assert.equal(services.app.environment?.KEEP_ALIVE_TIMEOUT, "55000");
  assert.equal(
    services.app.environment?.SHUTDOWN_PRE_DRAIN_MS,
    "${SHUTDOWN_PRE_DRAIN_MS:-5000}",
  );
  assert.equal(
    services.app.environment?.SKIP_MIGRATIONS,
    "${SKIP_MIGRATIONS:-0}",
  );
  assert.ok(
    services.app.healthcheck.test.some((part) => String(part).includes("wget")) &&
      !services.app.healthcheck.test.some((part) => /\bnode\b/.test(String(part))),
    "app healthcheck must use proxy-safe BusyBox wget rather than spawning Node",
  );
  assert.equal(services.caddy.stop_grace_period, "20s");
  assert.ok(services.caddy.healthcheck, "caddy service must declare an admin API healthcheck");
  assert.equal(services.db.mem_reservation, "${DB_MEM_RESERVATION:-256m}");
  const entrypoint = readFileSync(path.join(root, "entrypoint.sh"), "utf8");
  assert.match(entrypoint, /^export NEXT_MANUAL_SIG_HANDLE=/m);
  assert.equal(
    services.caddy.depends_on?.app?.condition,
    "service_healthy",
  );
  for (const service of Object.values(services))
    assert.notEqual(service.network_mode, "host");
});

test("production Compose enforces bounded log rotation and least-privilege service hardening", () => {
  const { services } = yaml.load(
    readFileSync(path.join(root, "docker-compose.yml"), "utf8"),
  );
  for (const name of ["app", "db", "caddy"]) {
    const logging = services[name]?.logging;
    assert.equal(
      logging?.driver,
      "json-file",
      `${name} service must configure json-file logging driver`,
    );
    assert.equal(
      typeof logging?.options?.["max-size"],
      "string",
      `${name} service must set bounded logging max-size`,
    );
    assert.match(
      logging.options["max-size"],
      /^[1-9]\d*[kmg]$/i,
      `${name} service logging max-size must be a positive size`,
    );
    assert.match(
      String(logging?.options?.["max-file"] ?? ""),
      /^[1-9]\d*$/,
      `${name} service must set a positive logging max-file count`,
    );
    assert.ok(
      Array.isArray(services[name]?.security_opt) &&
        services[name].security_opt.includes("no-new-privileges:true"),
      `${name} service must enforce security_opt no-new-privileges:true`,
    );
  }
  assert.deepEqual(
    services.app.cap_drop,
    ["ALL"],
    "app service must drop all Linux capabilities",
  );
  assert.deepEqual(
    services.caddy.cap_drop,
    ["ALL"],
    "caddy service must drop all Linux capabilities",
  );
  assert.deepEqual(
    services.caddy.cap_add,
    ["NET_BIND_SERVICE"],
    "caddy service must retain only NET_BIND_SERVICE to bind ports 80/443",
  );
  assert.deepEqual(
    services.db.cap_drop,
    ["ALL"],
    "db service must drop all Linux capabilities before adding minimal Postgres caps",
  );
  assert.deepEqual(
    services.db.cap_add,
    ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETGID", "SETUID"],
  );
  assert.equal(services.caddy.image, "caddy:2.11.9-alpine");
  for (const name of ["app", "db", "caddy"]) {
    assert.equal(services[name].read_only, true, `${name} must use read_only root filesystem`);
    assert.ok(Array.isArray(services[name].tmpfs) && services[name].tmpfs.length > 0, `${name} must configure bounded tmpfs`);
  }
  assert.equal(services.app.pids_limit, 128);
  assert.equal(services.db.pids_limit, 128);
  assert.equal(services.caddy.pids_limit, 64);
  const composeDoc = yaml.load(
    readFileSync(path.join(root, "docker-compose.yml"), "utf8"),
  );
  assert.equal(composeDoc.networks?.backend?.internal, true);
  assert.deepEqual(services.app.networks, ["edge", "backend"]);
  assert.deepEqual(services.db.networks, ["backend"]);
  assert.deepEqual(services.caddy.networks, ["edge"]);
  assert.equal(
    services.app.environment.DATABASE_URL,
    "postgresql://${POSTGRES_USER:?set POSTGRES_USER}:${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD}@db:5432/${POSTGRES_DB:?set POSTGRES_DB}",
    "single-slot docker-compose.yml must keep POSTGRES_USER so automatic entrypoint.sh migrations retain schema ownership",
  );
  assert.doesNotMatch(
    services.app.environment.DATABASE_URL,
    /POSTGRES_APP_USER/,
    "POSTGRES_APP_USER must apply only to docker-compose.bluegreen.yml (managed by scripts/deploy.sh)",
  );
  assert.match(services.app.environment.AUTH_URL, /\$\{DOMAIN:\?set DOMAIN\}/);
  assert.equal(services.db.environment.POSTGRES_USER, "${POSTGRES_USER:?set POSTGRES_USER}");
  assert.equal(services.db.environment.POSTGRES_PASSWORD, "${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD}");
  assert.equal(services.db.environment.POSTGRES_DB, "${POSTGRES_DB:?set POSTGRES_DB}");
  assert.equal(services.caddy.environment.DOMAIN, "${DOMAIN:?set DOMAIN}");

  const smokeScript = readFileSync(path.join(root, "scripts/smoke-image.sh"), "utf8");
  assert.match(smokeScript, /--read-only\s+--tmpfs\s+\/tmp:rw,noexec,nosuid,size=64m/);
  assert.match(smokeScript, /export OPS_METRICS_TOKEN=/, "smoke-image.sh must provision OPS_METRICS_TOKEN for live Next.js /api/internal/status checks");
  assert.match(smokeScript, /-e OPS_METRICS_TOKEN\b/, "smoke-image.sh must pass OPS_METRICS_TOKEN to the container");
  assert.match(smokeScript, /\/api\/internal\/status/, "smoke-image.sh must run a live /api/internal/status readiness smoke check");
  const statusCurlMatches = smokeScript.match(/curl[^\n]*--max-time 10[^\n]*\/api\/internal\/status/g) ?? [];
  assert.equal(
    statusCurlMatches.length,
    2,
    "smoke-image.sh must bound both /api/internal/status curl probes with --max-time 10",
  );
  assert.match(
    smokeScript,
    /if\s+\[\s+"\$auth_code"\s*=\s*"200"\s*\]/,
    "smoke-image.sh must explicitly assert HTTP 200 on the authenticated /api/internal/status probe",
  );
  const dbCmd = Array.isArray(services.db?.command) ? services.db.command.join(" ") : "";
  assert.match(dbCmd, /max_wal_size=256MB/, "db must bound WAL growth for 40 GiB hosts");
  assert.match(dbCmd, /wal_compression=pglz/, "db must enable WAL compression");
  assert.match(dbCmd, /autovacuum_vacuum_scale_factor=0\.05/, "db must reclaim dead tuples promptly");
  assert.match(dbCmd, /shared_preload_libraries=pg_stat_statements/, "db must enable pg_stat_statements");
  assert.match(dbCmd, /log_min_duration_statement=500/, "db must log slow statements");
  assert.match(dbCmd, /log_lock_waits=on/, "db must log lock waits");
  assert.match(dbCmd, /max_connections=40/, "db must bound max_connections for 2 GiB hosts");
  assert.match(dbCmd, /shared_buffers=128MB/, "db must bound shared_buffers for 2 GiB hosts");
  assert.match(dbCmd, /effective_cache_size=384MB/, "db must set effective_cache_size for 2 GiB hosts");
  assert.match(dbCmd, /work_mem=4MB/, "db must bound per-sort work_mem");
  assert.match(dbCmd, /maintenance_work_mem=64MB/, "db must bound maintenance_work_mem");
  assert.match(dbCmd, /temp_buffers=8MB/, "db must bound temp_buffers");
  assert.match(dbCmd, /wal_buffers=4MB/, "db must bound wal_buffers");
  assert.equal(services.app.mem_limit, "${APP_MEM_LIMIT:-1024m}");
  assert.equal(services.app.environment?.NODE_OPTIONS, "${APP_NODE_OPTIONS:---max-old-space-size=640}");
  assert.equal(services.app.environment?.MALLOC_ARENA_MAX, undefined, "musl Alpine images must not set dead glibc MALLOC_ARENA_MAX");
  assert.equal(services.app.environment?.DATABASE_POOL_MAX, "${DATABASE_POOL_MAX:-15}");
  assert.equal(services.db.mem_limit, "${DB_MEM_LIMIT:-512m}");
  assert.equal(services.db.shm_size, "128m");
  assert.equal(services.caddy.mem_limit, "${CADDY_MEM_LIMIT:-192m}");
  assert.equal(services.caddy.environment?.GOMEMLIMIT, "${CADDY_GOMEMLIMIT:-140MiB}");
  assert.equal(services.caddy.environment?.GOGC, "50");

  const bluegreen = readFileSync(path.join(root, "docker-compose.bluegreen.yml"), "utf8");
  assert.match(bluegreen, /mem_limit:\s*\$\{APP_MEM_LIMIT:-1024m\}/);
  assert.match(bluegreen, /pids_limit:\s*128/);
  assert.match(bluegreen, /read_only:\s*true/);
  assert.match(bluegreen, /NODE_OPTIONS:\s*\$\{APP_NODE_OPTIONS:---max-old-space-size=640\}/);
  assert.doesNotMatch(bluegreen, /MALLOC_ARENA_MAX/, "bluegreen overlay must not set dead glibc MALLOC_ARENA_MAX");
  assert.match(bluegreen, /DATABASE_POOL_MAX:\s*\$\{DATABASE_POOL_MAX:-15\}/);
  assert.match(bluegreen, /KEEP_ALIVE_TIMEOUT:\s*"55000"/);
  assert.match(bluegreen, /SHUTDOWN_PRE_DRAIN_MS:\s*\$\{SHUTDOWN_PRE_DRAIN_MS:-5000\}/);
  assert.match(bluegreen, /oom_score_adj:\s*200/);
  assert.match(
    bluegreen,
    /"env",\s*"-u",\s*"http_proxy",\s*"-u",\s*"HTTP_PROXY",\s*"-u",\s*"all_proxy",\s*"-u",\s*"ALL_PROXY",\s*"wget",\s*"-q",\s*"-T",\s*"4",\s*"-O",\s*"\/dev\/null",\s*"http:\/\/127\.0\.0\.1:3000\/api\/trpc\/health"/,
    "bluegreen slot healthcheck must use proxy-safe lightweight BusyBox wget against /api/trpc/health",
  );
  assert.doesNotMatch(bluegreen, /"node",\s*"-e"/);
  assert.match(bluegreen, /POSTGRES_APP_USER:-\$\{POSTGRES_USER:\?set POSTGRES_USER\}/);

  const entrypoint = readFileSync(path.join(root, "entrypoint.sh"), "utf8");
  assert.match(entrypoint, /^export NODE_OPTIONS="\$\{NODE_OPTIONS---max-old-space-size=640\}"$/m);
  assert.doesNotMatch(entrypoint, /MALLOC_ARENA_MAX/, "entrypoint.sh must not export dead glibc MALLOC_ARENA_MAX");

  const nextConfig = readFileSync(path.join(root, "next.config.js"), "utf8");
  assert.match(nextConfig, /cacheMaxMemorySize:\s*8 \* 1024 \* 1024/);
});

test("entrypoint.sh keeps LF endings, strict shell mode, Prisma migration, and exec server handoff", () => {
  const entrypoint = readFileSync(path.join(root, "entrypoint.sh"), "utf8");
  assert.equal(entrypoint.includes("\r"), false, "entrypoint.sh must use LF line endings");
  assert.match(entrypoint, /^#!\/bin\/sh\n/);
  assert.match(entrypoint, /^set -e$/m);
  assert.match(entrypoint, /SKIP_MIGRATIONS/);
  assert.match(entrypoint, /^\s*node node_modules\/prisma\/build\/index\.js migrate deploy$/m);
  assert.match(entrypoint, /^exec node server\.js\s*$/m);
});

test("proxy policy preserves the single client-IP overwrite and enforces strict CSP and boundary headers", () => {
  // These are config invariants, not a substitute for Caddy adaptation and live responses.
  const caddy = readFileSync(path.join(root, "Caddyfile"), "utf8");
  const caddyBluegreen = readFileSync(
    path.join(root, "Caddyfile.bluegreen"),
    "utf8",
  );
  for (const [filename, source] of [
    ["Caddyfile", caddy],
    ["Caddyfile.bluegreen", caddyBluegreen],
  ]) {
    assert.match(source, /read_header\s+10s/, `${filename} must bound read_header timeout`);
    assert.match(source, /read_body\s+15s/, `${filename} must bound read_body timeout`);
    assert.match(source, /idle\s+2m/, `${filename} must bound idle timeout`);
    assert.match(source, /handle\s+@record_transfer\s*\{[\s\S]*?max_size\s+33554432/, `${filename} must scope 32 MiB ceiling to recordTransfer`);
    assert.match(source, /handle\s+@home_image_upload\s*\{[\s\S]*?max_size\s+2162688/, `${filename} must scope 2 MiB + 64 KiB ceiling to home-images`);
    assert.match(source, /handle\s+@extended_cms_trpc\s*\{[\s\S]*?max_size\s+2097152/, `${filename} must scope 2 MiB ceiling to extended CMS tRPC`);
    assert.match(source, /handle\s*\{\s*request_body\s*\{\s*max_size\s+262144\s*\}/, `${filename} must enforce 256 KiB default request_body cap`);
    assert.match(source, /header_up\s+X-Forwarded-Proto\s+\{scheme\}/, `${filename} must overwrite X-Forwarded-Proto`);
    assert.match(source, /header_up\s+X-Forwarded-Host\s+\{host\}/, `${filename} must overwrite X-Forwarded-Host`);
    assert.match(source, /header_up\s+-Forwarded/, `${filename} must strip Forwarded`);
    assert.match(source, /header_up\s+-X-Nonce/, `${filename} must strip X-Nonce`);
    assert.match(source, /header_up\s+-x-middleware-subrequest/, `${filename} must strip x-middleware-subrequest`);
    assert.match(source, /header_up\s+-x-middleware-override-headers/, `${filename} must strip x-middleware-override-headers`);
  }
  assert.equal(
    caddy.match(/header_up X-Signup-Client-IP \{remote_host\}/g)?.length,
    1,
  );
  assert.doesNotMatch(caddy, /header_up [+-]X-Signup-Client-IP/);
  assert.equal(
    caddy.match(/header_up X-Real-IP \{remote_host\}/g)?.length,
    1,
  );
  assert.doesNotMatch(caddy, /header_up [+-]X-Real-IP/);
  assert.equal(
    caddy.match(/header_up X-Forwarded-For \{remote_host\}/g)?.length,
    1,
  );
  assert.doesNotMatch(caddy, /header_up [+-]X-Forwarded-For/);
  const extractCommentedLogTemplate = (source, filename) => {
    const lines = source.split(/\r?\n/);
    const start = lines.findIndex((line) => /^\t#\s*log\s*\{/.test(line));
    assert.ok(start >= 0, `${filename} must include a commented log template`);
    const extracted = [];
    let depth = 0;
    for (let i = start; i < lines.length; i++) {
      const match = /^\t#\s?(.*)$/.exec(lines[i] ?? "");
      assert.ok(match, `${filename} log template ended unexpectedly at line ${i + 1}`);
      const content = match[1];
      extracted.push(content);
      for (const ch of content) {
        if (ch === "{") depth += 1;
        if (ch === "}") depth -= 1;
      }
      if (depth === 0) break;
    }
    assert.equal(depth, 0, `${filename} log template braces must be balanced`);
    return extracted.join("\n");
  };
  const primaryLogTemplate = extractCommentedLogTemplate(caddy, "Caddyfile");
  const bluegreenLogTemplate = extractCommentedLogTemplate(
    caddyBluegreen,
    "Caddyfile.bluegreen",
  );
  assert.equal(
    bluegreenLogTemplate,
    primaryLogTemplate,
    "Caddyfile.bluegreen access-log redaction template must match Caddyfile",
  );
  // Caddy's `format filter` encoder uses `regexp` (not the HTTP matcher `path_regexp`)
  // and stores `fields` as a map keyed by field name, so applying both `query` and
  // `regexp` to `request>uri` requires nesting `wrap filter` around `wrap json`.
  assert.doesNotMatch(primaryLogTemplate, /\bpath_regexp\b/);
  assert.match(primaryLogTemplate, /format filter\s*\{\s*wrap filter\s*\{\s*wrap json/);
  for (const param of ["token", "callbackUrl", "code", "invitation"]) {
    assert.match(
      primaryLogTemplate,
      new RegExp(`replace\\s+${param}\\s+REDACTED`),
      `Caddy log template must redact query parameter ${param}`,
    );
  }
  assert.match(primaryLogTemplate, /request>headers>Cookie delete/);
  assert.match(primaryLogTemplate, /request>headers>Authorization delete/);
  assert.match(primaryLogTemplate, /request>headers>Referer delete/);
  // Verify no single `fields { ... }` block declares duplicate top-level field keys.
  const fieldsBlocks = [];
  const templateLines = primaryLogTemplate.split("\n");
  for (let i = 0; i < templateLines.length; i++) {
    if (!/^\t*fields\s*\{$/.test(templateLines[i] ?? "")) continue;
    let depth = 1;
    const keys = [];
    for (let j = i + 1; j < templateLines.length && depth > 0; j++) {
      const line = (templateLines[j] ?? "").trim();
      if (depth === 1 && line && !line.startsWith("}")) {
        keys.push(line.split(/\s+/)[0]);
      }
      for (const ch of line) {
        if (ch === "{") depth += 1;
        if (ch === "}") depth -= 1;
      }
    }
    assert.equal(depth, 0, "fields block braces must be balanced");
    fieldsBlocks.push(keys);
  }
  assert.equal(fieldsBlocks.length, 2, "nested filter template must have two fields blocks");
  for (const keys of fieldsBlocks) {
    assert.equal(
      new Set(keys).size,
      keys.length,
      `duplicate field key inside Caddy filter fields block: ${keys.join(", ")}`,
    );
  }
  assert.deepEqual(fieldsBlocks[0], ["request>uri"]);
  assert.deepEqual(fieldsBlocks[1], [
    "request>uri",
    "request>headers>Cookie",
    "request>headers>Authorization",
    "request>headers>Referer",
  ]);
  const regexpMatch = /request>uri\s+regexp\s+"([^"]+)"\s+"([^"]+)"/.exec(
    primaryLogTemplate,
  );
  assert.ok(regexpMatch, "Caddy log template must declare request>uri regexp redaction");
  const [, uriPattern, uriReplacement] = regexpMatch;
  assert.equal(
    /[{}]/.test(uriReplacement),
    false,
    "Caddy regexp replacement must not contain {placeholder} syntax",
  );
  const uriRegex = new RegExp(uriPattern);
  assert.equal(
    "/reports/service-hours/v2.secret-token".replace(uriRegex, uriReplacement),
    "/reports/service-hours/REDACTED",
  );
  assert.equal(
    "/reports/service-hours/v2.secret-token/csv?lang=zh".replace(
      uriRegex,
      uriReplacement,
    ),
    "/reports/service-hours/REDACTED?lang=zh",
  );
  assert.equal(
    "/api/session-calendar/secretCalendarToken43chars".replace(
      uriRegex,
      uriReplacement,
    ),
    "/api/session-calendar/REDACTED",
  );
  assert.equal(
    "/api/session-calendar/secretCalendarToken43chars?token=REDACTED".replace(
      uriRegex,
      uriReplacement,
    ),
    "/api/session-calendar/REDACTED?token=REDACTED",
  );
  assert.equal(
    "/signin?token=REDACTED".replace(uriRegex, uriReplacement),
    "/signin?token=REDACTED",
  );
  assert.match(caddy, /header \{\s+defer/);
  assert.match(caddy, /Strict-Transport-Security "max-age=31536000"/);
  assert.match(caddy, /X-Content-Type-Options "nosniff"/);
  assert.match(caddy, /\?Referrer-Policy "strict-origin-when-cross-origin"/);
  assert.match(caddy, /X-Frame-Options "DENY"/);
  assert.match(
    caddy,
    /\?Permissions-Policy "camera=\(\), microphone=\(\), geolocation=\(\), payment=\(\), usb=\(\), browsing-topics=\(\)"/,
  );
  assert.match(caddy, /\?Cross-Origin-Opener-Policy "same-origin"/);
  assert.match(caddy, /\?Cross-Origin-Resource-Policy "same-origin"/);
  assert.match(caddy, /\?X-Permitted-Cross-Domain-Policies "none"/);
  assert.match(caddy, /\?Origin-Agent-Cluster "\?1"/);
  assert.doesNotMatch(caddy, /Content-Security-Policy-Report-Only/);

  const securityHeadersProbe = readFileSync(
    path.join(root, "scripts", "security-headers-probe.mjs"),
    "utf8",
  );
  const securityHeadersEntrypoint = readFileSync(
    path.join(root, "scripts", "test-security-headers.mjs"),
    "utf8",
  );
  const deploymentGuide = readFileSync(
    path.join(root, "docs", "guides", "deployment.md"),
    "utf8",
  );
  const policySectionMatch =
    /### Browser response policy and rollout\r?\n([\s\S]*?)\r?\n## /.exec(
      deploymentGuide,
    );
  assert.ok(
    policySectionMatch,
    "docs/guides/deployment.md must document the browser response policy section",
  );
  const policySection = policySectionMatch[1];
  const enforcedHeaders = [
    {
      name: "Strict-Transport-Security",
      caddyPattern: /Strict-Transport-Security "([^"]+)"/,
      probePattern: /h\.get\("strict-transport-security"\),\s*"([^"]+)"/,
      docPattern: /\| HTTPS\/HSTS \|[^|\n]*`(max-age=[^`]+)`/,
    },
    {
      name: "X-Content-Type-Options",
      caddyPattern: /X-Content-Type-Options "([^"]+)"/,
      probePattern: /h\.get\("x-content-type-options"\),\s*"([^"]+)"/,
      docPattern: /`X-Content-Type-Options:\s*([^`]+)`/,
    },
    {
      name: "Referrer-Policy",
      caddyPattern: /\?Referrer-Policy "([^"]+)"/,
      probePattern: /const DEFAULT_REFERRER_POLICY = "([^"]+)"/,
      docPattern: /`Referrer-Policy:\s*([^`]+)`/,
    },
    {
      name: "X-Frame-Options",
      caddyPattern: /X-Frame-Options "([^"]+)"/,
      probePattern: /h\.get\("x-frame-options"\),\s*"([^"]+)"/,
      docPattern: /`X-Frame-Options:\s*([^`]+)`/,
    },
    {
      name: "Permissions-Policy",
      caddyPattern: /\?Permissions-Policy "([^"]+)"/,
      probePattern: /h\.get\("permissions-policy"\),\s*"([^"]+)"/,
      docPattern: /`Permissions-Policy:\s*([^`]+)`/,
    },
    {
      name: "Cross-Origin-Opener-Policy",
      caddyPattern: /\?Cross-Origin-Opener-Policy "([^"]+)"/,
      probePattern: /h\.get\("cross-origin-opener-policy"\),\s*"([^"]+)"/,
      docPattern: /`Cross-Origin-Opener-Policy:\s*([^`]+)`/,
    },
    {
      name: "Cross-Origin-Resource-Policy",
      caddyPattern: /\?Cross-Origin-Resource-Policy "([^"]+)"/,
      probePattern: /h\.get\("cross-origin-resource-policy"\),\s*"([^"]+)"/,
      docPattern: /`Cross-Origin-Resource-Policy:\s*([^`]+)`/,
    },
    {
      name: "X-Permitted-Cross-Domain-Policies",
      caddyPattern: /\?X-Permitted-Cross-Domain-Policies "([^"]+)"/,
      probePattern: /h\.get\("x-permitted-cross-domain-policies"\),\s*"([^"]+)"/,
      docPattern: /`X-Permitted-Cross-Domain-Policies:\s*([^`]+)`/,
    },
    {
      name: "Origin-Agent-Cluster",
      caddyPattern: /\?Origin-Agent-Cluster "([^"]+)"/,
      probePattern: /h\.get\("origin-agent-cluster"\),\s*"([^"]+)"/,
      docPattern: /`Origin-Agent-Cluster:\s*([^`]+)`/,
    },
  ];
  for (const { name, caddyPattern, probePattern, docPattern } of enforcedHeaders) {
    const caddyMatch = caddyPattern.exec(caddy);
    assert.ok(caddyMatch, `Caddyfile must declare enforced ${name}`);
    const probeMatch = probePattern.exec(securityHeadersProbe);
    assert.ok(
      probeMatch,
      `scripts/security-headers-probe.mjs must assert ${name}`,
    );
    const docMatch = docPattern.exec(policySection);
    assert.ok(docMatch, `docs/guides/deployment.md must document ${name}`);
    assert.equal(
      probeMatch[1],
      caddyMatch[1],
      `scripts/security-headers-probe.mjs must match Caddyfile for ${name}`,
    );
    assert.equal(
      docMatch[1],
      caddyMatch[1],
      `docs/guides/deployment.md must match Caddyfile for ${name}`,
    );
  }
  const expectedEnforcedFallbackDirectives = [
    "default-src 'self'",
    "script-src 'self' https://o.alicdn.com",
    "style-src 'self' 'unsafe-inline' https://*.alicdn.com",
    "img-src 'self' data: blob: https://*.alicdn.com https://*.aliyuncs.com",
    "font-src 'self' data: https://*.alicdn.com",
    "connect-src 'self' https://*.aliyuncs.com https://*.alicdn.com",
    "frame-src 'self' https://*.aliyuncs.com https://*.alicdn.com",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "upgrade-insecure-requests",
  ];
  const caddyCspMatch = /\?Content-Security-Policy "([^"]+)"/.exec(caddy);
  assert.ok(caddyCspMatch, "Caddyfile must declare enforced ?Content-Security-Policy");
  const caddyBluegreenCspMatch = /\?Content-Security-Policy "([^"]+)"/.exec(
    caddyBluegreen,
  );
  assert.ok(
    caddyBluegreenCspMatch,
    "Caddyfile.bluegreen must declare enforced ?Content-Security-Policy",
  );
  assert.equal(
    caddyBluegreenCspMatch[1],
    caddyCspMatch[1],
    "Caddyfile.bluegreen enforced ?Content-Security-Policy must match Caddyfile",
  );
  const caddyCspDirectives = caddyCspMatch[1]
    .split(";")
    .map((directive) => directive.trim())
    .filter(Boolean);
  assert.deepEqual(
    caddyCspDirectives,
    expectedEnforcedFallbackDirectives,
    "Caddyfile enforced ?Content-Security-Policy must match all 12 expected directives without widening or drift",
  );
  const scriptSrcDirective = caddyCspDirectives.find((d) =>
    d.startsWith("script-src "),
  );
  assert.ok(scriptSrcDirective);
  assert.doesNotMatch(scriptSrcDirective, /'unsafe-inline'|'unsafe-eval'/);

  const probeDirectivesBlock =
    /const EXPECTED_FALLBACK_ENFORCED_CSP_DIRECTIVES = \[([\s\S]*?)\];/.exec(
      securityHeadersProbe,
    );
  assert.ok(
    probeDirectivesBlock,
    "scripts/security-headers-probe.mjs must declare EXPECTED_FALLBACK_ENFORCED_CSP_DIRECTIVES",
  );
  const probeFallbackDirectives = [
    ...probeDirectivesBlock[1].matchAll(/"([^"]+)"/g),
  ].map((match) => match[1]);
  assert.deepEqual(
    probeFallbackDirectives,
    caddyCspDirectives,
    "scripts/security-headers-probe.mjs fallback CSP directives must match Caddyfile",
  );
  assert.match(
    securityHeadersProbe,
    /h\.get\("referrer-policy"\),\s*expectedReferrerPolicyForRoute\(route\)/,
    "scripts/security-headers-probe.mjs must assert Referrer-Policy via expectedReferrerPolicyForRoute(route)",
  );
  assert.match(
    securityHeadersProbe,
    /h\.get\("content-security-policy-report-only"\),\s*null/,
  );
  assert.match(
    securityHeadersEntrypoint,
    /from "\.\/security-headers-probe\.mjs"/,
    "scripts/test-security-headers.mjs must import the shared probe definitions",
  );
  assert.match(
    securityHeadersEntrypoint,
    /assertPublicSecurityHeaders\(route,\s*response,\s*base\)/,
    "scripts/test-security-headers.mjs must validate responses with assertPublicSecurityHeaders",
  );
  assert.doesNotMatch(
    securityHeadersEntrypoint,
    /\bisMain\b|process\.argv\[1\]/,
    "scripts/test-security-headers.mjs must unconditionally validate TEST_BASE_URL and register tests",
  );
  const envWithoutBaseUrl = { ...process.env };
  delete envWithoutBaseUrl.TEST_BASE_URL;
  delete envWithoutBaseUrl.NODE_TEST_CONTEXT;
  const missingUrlRun = spawnSync(
    process.execPath,
    ["--test", path.join(root, "scripts", "test-security-headers.mjs")],
    { encoding: "utf8", env: envWithoutBaseUrl, timeout: 10_000 },
  );
  assert.notEqual(
    missingUrlRun.status,
    0,
    "scripts/test-security-headers.mjs must fail closed when TEST_BASE_URL is unset",
  );
  assert.match(
    `${missingUrlRun.stdout}\n${missingUrlRun.stderr}`,
    /Set TEST_BASE_URL to the HTTPS proxy URL explicitly/,
  );

  // Every `next.config.js` permanent redirect probed by `scripts/test-security-headers.mjs`
  // bypasses `src/proxy.ts` and must be classified bidirectionally as a static-fallback redirect.
  const nextConfigSource = readFileSync(
    path.join(root, "next.config.js"),
    "utf8",
  );
  const nextRedirectsBlock = /redirects\(\)\s*\{[\s\S]*?return\s*\[([\s\S]*?)\];/.exec(
    nextConfigSource,
  );
  assert.ok(nextRedirectsBlock, "next.config.js must declare redirects()");
  const nextRedirectEntries = [
    ...nextRedirectsBlock[1].matchAll(
      /\{\s*source:\s*"([^"]+)",\s*destination:\s*"([^"]+)",\s*permanent:\s*(true|false),?\s*\}/g,
    ),
  ];
  assert.ok(
    nextRedirectEntries.length > 0,
    "next.config.js redirects() must declare redirect entries",
  );
  const nextRedirects = new Map(
    nextRedirectEntries.map((match) => [
      match[1],
      { destination: match[2], permanent: match[3] === "true" },
    ]),
  );
  const probedRouteSet = new Set(securityHeaderProbeRoutes);
  for (const route of securityHeaderProbeRoutes) {
    const redirect = nextRedirects.get(route);
    if (redirect) {
      assert.equal(
        redirect.permanent,
        true,
        `Probed next.config.js redirect ${route} -> ${redirect.destination} must remain permanent (308)`,
      );
      assert.equal(
        NEXT_CONFIG_REDIRECT_ROUTES.get(route),
        redirect.destination,
        `scripts/security-headers-probe.mjs must classify next.config.js redirect ${route} -> ${redirect.destination} as a static-fallback redirect`,
      );
    }
  }
  for (const [route, destination] of NEXT_CONFIG_REDIRECT_ROUTES) {
    assert.ok(
      probedRouteSet.has(route),
      `NEXT_CONFIG_REDIRECT_ROUTES entry ${route} must be in probed routes`,
    );
    const redirect = nextRedirects.get(route);
    assert.ok(
      redirect,
      `NEXT_CONFIG_REDIRECT_ROUTES entry ${route} -> ${destination} must match an active next.config.js redirect`,
    );
    assert.equal(
      redirect.permanent,
      true,
      `NEXT_CONFIG_REDIRECT_ROUTES entry ${route} -> ${destination} must be permanent (308) in next.config.js`,
    );
    assert.equal(
      redirect.destination,
      destination,
      `NEXT_CONFIG_REDIRECT_ROUTES entry ${route} -> ${destination} must match next.config.js destination`,
    );
  }
  const expectedStaticFallbackRoutes = new Set([
    "/icon.png",
    ...NEXT_CONFIG_REDIRECT_ROUTES.keys(),
  ]);
  assert.deepEqual(
    [...STATIC_FALLBACK_ROUTES].sort(),
    [...expectedStaticFallbackRoutes].sort(),
    "STATIC_FALLBACK_ROUTES must match /icon.png plus active probed next.config.js redirects exactly",
  );

  // Keep route-aware Referrer-Policy expectations aligned with src/proxy.ts and next.config.js (#1561).
  const proxySource = readFileSync(path.join(root, "src/proxy.ts"), "utf8");
  const parseRouteSet = (name) => {
    const match = new RegExp(
      `const ${name}(?:\\s*:\\s*[^=]+)?\\s*=\\s*new Set(?:<[^>]+>)?\\(\\[([\\s\\S]*?)\\]\\);`,
    ).exec(proxySource);
    assert.ok(match, `src/proxy.ts must declare ${name}`);
    const uncommented = match[1]
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/[^\r\n]*/g, "");
    return new Set(
      [...uncommented.matchAll(/["']([^"']+)["']/g)].map((entry) => entry[1]),
    );
  };
  const proxyNoReferrer = parseRouteSet("NO_REFERRER_CAPABILITY_ROUTES");
  const proxyStrictOrigin = parseRouteSet("STRICT_ORIGIN_CAPABILITY_ROUTES");
  const fallbackReferrerPolicy = /\?Referrer-Policy "([^"]+)"/.exec(caddy)?.[1];
  assert.equal(DEFAULT_REFERRER_POLICY, fallbackReferrerPolicy);
  assert.deepEqual(
    EXPECTED_FALLBACK_ENFORCED_CSP_DIRECTIVES,
    caddyCspDirectives,
    "Imported EXPECTED_FALLBACK_ENFORCED_CSP_DIRECTIVES must match Caddyfile",
  );
  for (const [overrideRoute, policy] of ROUTE_REFERRER_POLICIES) {
    assert.ok(
      probedRouteSet.has(overrideRoute),
      `ROUTE_REFERRER_POLICIES entry ${overrideRoute} must be in routes`,
    );
    assert.equal(
      expectedStaticFallbackRoutes.has(overrideRoute) ||
        nextRedirects.has(overrideRoute),
      false,
      `Static/redirect route ${overrideRoute} bypasses src/proxy.ts and must not override Referrer-Policy`,
    );
    assert.notEqual(
      policy,
      DEFAULT_REFERRER_POLICY,
      `ROUTE_REFERRER_POLICIES entry ${overrideRoute} must differ from DEFAULT_REFERRER_POLICY`,
    );
  }
  for (const route of securityHeaderProbeRoutes) {
    const expected =
      expectedStaticFallbackRoutes.has(route) || nextRedirects.has(route)
        ? DEFAULT_REFERRER_POLICY
        : proxyNoReferrer.has(route)
          ? "no-referrer"
          : proxyStrictOrigin.has(route)
            ? "strict-origin"
            : DEFAULT_REFERRER_POLICY;
    assert.equal(
      expectedReferrerPolicyForRoute(route),
      expected,
      `Probe Referrer-Policy expectation for ${route} must match src/proxy.ts and next.config.js`,
    );
  }
  assert.equal(expectedReferrerPolicyForRoute("/register-account"), "no-referrer");
  assert.equal(
    expectedReferrerPolicyForRoute("/tutee-signup/account"),
    "no-referrer",
  );
  assert.equal(
    expectedReferrerPolicyForRoute("/register"),
    "strict-origin-when-cross-origin",
  );
  assert.equal(
    NEXT_CONFIG_REDIRECT_ROUTES.get("/register"),
    "/register-account",
  );

  const probeOrigin = new URL("https://school.example/");
  const nonceCsp = EXPECTED_FALLBACK_ENFORCED_CSP_DIRECTIVES.map((directive) =>
    directive.startsWith("script-src ")
      ? "script-src 'self' 'nonce-AAAAAAAAAAAAAAAAAAAAAA==' 'strict-dynamic' https://o.alicdn.com"
      : directive,
  ).join("; ");
  const fallbackCsp = EXPECTED_FALLBACK_ENFORCED_CSP_DIRECTIVES.join("; ");
  const makeResponse = (status, overrides = {}) =>
    new Response(null, {
      status,
      headers: {
        "strict-transport-security": "max-age=31536000",
        "x-content-type-options": "nosniff",
        "referrer-policy": DEFAULT_REFERRER_POLICY,
        "x-frame-options": "DENY",
        "permissions-policy":
          "camera=(), microphone=(), geolocation=(), payment=(), usb=(), browsing-topics=()",
        "cross-origin-opener-policy": "same-origin",
        "cross-origin-resource-policy": "same-origin",
        "x-permitted-cross-domain-policies": "none",
        "origin-agent-cluster": "?1",
        "content-security-policy": nonceCsp,
        ...overrides,
      },
    });
  for (const capabilityRoute of ["/register-account", "/tutee-signup/account"]) {
    assertPublicSecurityHeaders(
      capabilityRoute,
      makeResponse(200, { "referrer-policy": "no-referrer" }),
      probeOrigin,
    );
    assert.throws(
      () =>
        assertPublicSecurityHeaders(
          capabilityRoute,
          makeResponse(200, { "referrer-policy": DEFAULT_REFERRER_POLICY }),
          probeOrigin,
        ),
      /no-referrer/,
    );
  }
  assertPublicSecurityHeaders(
    "/register",
    makeResponse(308, {
      location: "/register-account",
      "content-security-policy": fallbackCsp,
    }),
    probeOrigin,
  );
  assert.throws(
    () =>
      assertPublicSecurityHeaders(
        "/register",
        makeResponse(308, {
          location: "/register-account",
          "content-security-policy": fallbackCsp,
          "referrer-policy": "no-referrer",
        }),
        probeOrigin,
      ),
    /strict-origin-when-cross-origin/,
  );
  assertPublicSecurityHeaders("/", makeResponse(200), probeOrigin);
  assert.throws(
    () =>
      assertPublicSecurityHeaders(
        "/",
        makeResponse(200, { "referrer-policy": "no-referrer" }),
        probeOrigin,
      ),
    /strict-origin-when-cross-origin/,
  );

  const docCspMatch = /\| Content Security Policy \|([^\n]+)\|/.exec(
    policySection,
  );
  assert.ok(
    docCspMatch,
    "docs/guides/deployment.md must document Content Security Policy",
  );
  assert.match(docCspMatch[1], /\*\*Enforced\*\*/);
  assert.match(docCspMatch[1], /per-request/i);
  assert.match(docCspMatch[1], /'strict-dynamic'/);
  assert.match(caddy, /-X-Powered-By/);
  assert.match(caddy, /-Server/);
  assert.equal(caddy.match(/import browser_security_headers/g)?.length, 2);
  assert.match(
    caddy,
    /handle_errors \{\s+import browser_security_headers\s+respond "" \{err.status_code\}/,
  );
  assert.doesNotMatch(
    caddy,
    /(?:header_up|header_down) (?:[+-]?Cookie|[+-]?Set-Cookie)|tls internal/,
  );
  assert.match(
    caddy,
    /handle\s+\/api\/internal\/\*\s*\{[^}]*respond\s+(?:""\s+)?404\b/s,
    "Caddyfile must block /api/internal/* at the public edge with 404",
  );
  assert.match(caddy, /\blb_try_duration\b/);
  assert.match(caddy, /\bhealth_uri\s+\/api\/trpc\/health\b/);
  for (const [label, content] of [
    ["Caddyfile", caddy],
    ["Caddyfile.bluegreen", caddyBluegreen],
  ]) {
    assert.match(content, /\bhealth_interval\s+2s\b/, `${label} must keep 2s active health interval`);
    assert.match(content, /\bhealth_timeout\s+4s\b/, `${label} must use 4s health timeout (> 3s DB timeout)`);
    assert.match(content, /\bhealth_fails\s+2\b/, `${label} must require 2 consecutive health failures`);
    assert.match(content, /\bhealth_passes\s+1\b/, `${label} must recover on 1 passing health probe`);
    assert.doesNotMatch(content, /\bfail_duration\b/, `${label} must not eject the single upstream via passive fail_duration`);
    assert.match(content, /\btransport\s+http\s*\{/, `${label} must configure explicit HTTP transport pool`);
    assert.match(content, /\bkeepalive\s+45s\b/, `${label} keepalive must sit below Next KEEP_ALIVE_TIMEOUT (55s)`);
    assert.match(content, /\bencode\s+@compressible\s+zstd\s+gzip\b/, `${label} must exclude SSE from compression`);
  }
});

test("operator and local shell scripts track 100755 executable bits, LF line endings, and explicit Bash invocations in docs (#1480)", () => {
  const expectedExecutableScripts = [
    "entrypoint.sh",
    "start-database.sh",
    "scripts/setup.sh",
    "scripts/backup.sh",
    "scripts/ops-watchdog.sh",
    "scripts/deploy.sh",
    "scripts/restore-rehearsal.sh",
    "scripts/check-storage-capacity.sh",
    "scripts/collect-network-evidence.sh",
    "scripts/smoke-image.sh",
  ];

  const stageLines = execFileSync(
    "git",
    ["ls-files", "--stage", "--", ...expectedExecutableScripts],
    { cwd: root, encoding: "utf8" },
  )
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);

  const modesByPath = new Map();
  for (const line of stageLines) {
    const match = /^([0-7]{6})\s+[0-9a-f]{40}\s+\d+\t(.+)$/.exec(line);
    assert.ok(match, `Unexpected git ls-files --stage line: ${line}`);
    modesByPath.set(match[2], match[1]);
  }

  for (const scriptPath of expectedExecutableScripts) {
    assert.equal(
      modesByPath.get(scriptPath),
      "100755",
      `${scriptPath} must be tracked as executable (100755) in Git so fresh Unix checkouts can run it directly`,
    );
    const source = readFileSync(path.join(root, scriptPath), "utf8");
    assert.equal(
      source.includes("\r"),
      false,
      `${scriptPath} must use LF line endings for Unix shebang compatibility`,
    );
    assert.match(
      source,
      /^#!\//,
      `${scriptPath} must start with a Unix shebang`,
    );
  }

  const deploymentGuide = readFileSync(
    path.join(root, "docs/guides/deployment.md"),
    "utf8",
  );
  const localDevGuide = readFileSync(
    path.join(root, "docs/contributing/local-development.md"),
    "utf8",
  );
  const backupScript = readFileSync(
    path.join(root, "scripts/backup.sh"),
    "utf8",
  );
  const startDbScript = readFileSync(
    path.join(root, "start-database.sh"),
    "utf8",
  );

  // Docs and cron comments must invoke scripts explicitly via bash / /bin/bash
  // so commands work even if execute bits are absent (e.g. archive extracts or noexec mounts).
  assert.doesNotMatch(
    deploymentGuide,
    /(?:^|[\s`"'(\[])(?:sudo\s+)?\.\/scripts\/[\w.-]+\.sh\b/m,
    "docs/guides/deployment.md must invoke scripts via explicit bash rather than ./scripts/*.sh",
  );
  assert.doesNotMatch(
    deploymentGuide,
    /^\s*#?\s*(?:[\d*,/-]+\s+){5}\/opt\/shbs\/scripts\/[\w.-]+\.sh\b/m,
    "docs/guides/deployment.md cron examples must invoke /bin/bash explicitly before script paths",
  );
  assert.match(
    deploymentGuide,
    /sudo bash scripts\/setup\.sh/,
  );
  assert.match(
    deploymentGuide,
    /^bash scripts\/backup\.sh\b/m,
  );
  assert.match(
    deploymentGuide,
    /0 3 \* \* \*\s+\/bin\/bash \/opt\/shbs\/scripts\/backup\.sh\b/,
  );
  assert.match(
    deploymentGuide,
    /\* \* \* \* \*\s+\/bin\/bash \/opt\/shbs\/scripts\/ops-watchdog\.sh\b/,
  );
  assert.doesNotMatch(
    localDevGuide,
    /`\.\/start-database\.sh`/,
    "docs/contributing/local-development.md must invoke start-database.sh via bash",
  );
  assert.match(
    localDevGuide,
    /`bash start-database\.sh`/,
  );
  assert.match(
    backupScript,
    /0 3 \* \* \*\s+\/bin\/bash \/opt\/shbs\/scripts\/backup\.sh\b/,
  );
  assert.doesNotMatch(
    startDbScript,
    /`\.\/start-database\.sh`/,
  );
  assert.match(
    startDbScript,
    /`bash start-database\.sh`/,
  );
});
