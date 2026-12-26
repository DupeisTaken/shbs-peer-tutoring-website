import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  regularRuntimeSource,
  requiredOperatorFiles,
  requiredOperatorGraph,
  runtimeImports,
} from "./runtime-cli-graph.mjs";
import {
  assertMeasuredIdentity,
  auditRuntimeInventoryDelta,
  baselineRevision,
  buildIdentity,
  compareInventories,
  extractBaselineAssembler,
  identityDiagnostics,
  needsStorageComparison,
  pinBase,
  runtimeConfig,
  storageCacheArgs,
  withAppProbe,
  withBaselineAssembler,
  withCommonOperatorPayload,
  withCommonRuntimeOsUpgrades,
  withExportNextStage,
  withSharedNextBuild,
} from "./compare-runtime-images.mjs";

const dockerfile =
  "FROM node:22-alpine AS deps\nFROM deps AS runtime-deps\nFROM node:22-alpine AS build\nRUN npm run build\nFROM node:22-alpine AS runner\n";

const operatorLayout = (copies = "") => `FROM build AS runtime-files
COPY --from=runtime-deps /app/node_modules /runtime-production/node_modules
RUN node scripts/assemble-runtime.mjs .next/standalone /runtime-production/node_modules /runtime-output
${copies}
FROM node:22-alpine AS runner
COPY --from=runtime-files --chown=nextjs:nodejs /runtime-output/app ./
ENV NODE_ENV=production
`;
const sourceCopy = (file) => `COPY --from=build /app/${file} /runtime-output/app/${file}`;
const requiredFiles = new Set(["src/server/program/continuation-opening.ts", "src/server/history-row-ownership.ts", "messages/en.json"]);

test("common operator payload adds exact current files to the historical prepared layer only", () => {
  const oldFile = "src/server/program/continuation-opening.ts";
  const newFile = "src/server/history-row-ownership.ts";
  const baseline = operatorLayout(sourceCopy(oldFile));
  const candidate = operatorLayout([sourceCopy(oldFile), sourceCopy(newFile), sourceCopy("messages/en.json")].join("\n"));
  const result = withCommonOperatorPayload(baseline, candidate, requiredFiles);
  assert.deepEqual(result.addedFiles, ["messages/en.json", newFile]);
  const [prepared, runner] = result.source.split("FROM node:22-alpine AS runner");
  assert.ok(prepared.includes(sourceCopy(newFile)));
  assert.ok(prepared.includes(sourceCopy("messages/en.json")));
  assert.equal(runner, baseline.split("FROM node:22-alpine AS runner")[1]);
  assert.equal(result.source.match(new RegExp(sourceCopy(oldFile), "g")).length, 1);
  assert.deepEqual(withCommonOperatorPayload(result.source, candidate, requiredFiles).addedFiles, []);
});

test("equal and removed operator payloads do not rewrite the baseline or conceal removals", () => {
  const baseline = operatorLayout(sourceCopy("src/server/history-row-ownership.ts"));
  for (const candidate of [baseline, operatorLayout()])
    assert.deepEqual(withCommonOperatorPayload(baseline, candidate, requiredFiles), { source: baseline, addedFiles: [] });
});

test("existing runner files are not duplicated to inflate the historical baseline", () => {
  const file = "src/server/history-row-ownership.ts";
  const candidate = operatorLayout(sourceCopy(file));
  for (const copy of [
    `COPY --from=build --chown=nextjs:nodejs /app/${file} ./${file}`,
    `COPY --from=build --chown=nextjs:nodejs \\\n      /app/${file} ./src/server/`,
    `COPY --from=build --chown=nextjs:nodejs /app/src/server/other.ts \\\n      /app/${file} ./src/server/`,
    "COPY --from=build --chown=nextjs:nodejs /app/src ./src",
    "COPY --from=build --chown=nextjs:nodejs /app/src/server/ ./src/server/",
  ]) {
    const baseline = operatorLayout() + copy + "\n";
    assert.deepEqual(withCommonOperatorPayload(baseline, candidate, requiredFiles), { source: baseline, addedFiles: [] });
  }
});

test("operator payload normalization rejects broad, redirected, duplicate and unshipped copies", () => {
  const exact = sourceCopy("src/server/history-row-ownership.ts");
  for (const invalid of [
    "COPY --from=build /app/src /runtime-output/app/src",
    sourceCopy("src/server/*.ts"),
    sourceCopy("src/../private.ts"),
    exact.replace("/runtime-output/app/src/", "/runtime-output/app/other/"),
    exact.replace("/runtime-output/app/", "/elsewhere/"),
    exact + "\n" + exact,
    "COPY --from=build /app/src/a.ts /app/src/b.ts /runtime-output/app/src/",
  ]) assert.throws(() => withCommonOperatorPayload(operatorLayout(), operatorLayout(invalid), requiredFiles));
  assert.throws(() => withCommonOperatorPayload(operatorLayout(), operatorLayout(exact).replace("COPY --from=runtime-files", "# omitted COPY --from=runtime-files"), requiredFiles));
  assert.throws(() => withCommonOperatorPayload(dockerfile, operatorLayout(exact), requiredFiles));
});

test("unsupported baseline COPY forms cannot manufacture missing operator payload", () => {
  const candidate = operatorLayout(sourceCopy("src/server/history-row-ownership.ts"));
  for (const copy of [
    'COPY --from=build --chown=nextjs:nodejs ["/app/src/server/history-row-ownership.ts", "./src/server/history-row-ownership.ts"]',
    "COPY --from=build --chown=nextjs:nodejs /app/src/server/*.ts ./src/server/",
    "COPY --from=other --chown=nextjs:nodejs /app/src/server/history-row-ownership.ts ./src/server/",
    "COPY --chown=nextjs:nodejs . ./",
    "COPY --from=build --link /app/src/server/history-row-ownership.ts ./src/server/",
    "COPY --from=build --chown=someone:else /app/src/server/history-row-ownership.ts ./src/server/",
    'COPY --from=build "/app/src/server/history-row-ownership.ts" ./src/server/',
    "COPY --from=build /app/src/server/history-row-ownership.ts ./src/server",
  ]) assert.throws(() => withCommonOperatorPayload(operatorLayout() + copy + "\n", candidate, requiredFiles));
});

test("only the required operator import graph authorizes payload additions", () => {
  const candidate = operatorLayout(sourceCopy("src/server/unrelated-private-data.json"));
  assert.throws(() => withCommonOperatorPayload(operatorLayout(), candidate, requiredFiles), /outside the required operator graph/);
  assert.throws(() => withCommonOperatorPayload(operatorLayout(), candidate), /required operator graph/);
});

function sourceFixture(t) {
  const parent = mkdtempSync(path.join(tmpdir(), "shbs-operator-source-"));
  const root = path.join(parent, "repository");
  mkdirSync(root);
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const write = (file, text) => {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
  };
  return { parent, root, write };
}

test("normalization authority follows actual runtime imports, not unrelated candidate declarations", (t) => {
  const { root, write } = sourceFixture(t);
  write("package.json", JSON.stringify({ scripts: { "admin:create": "tsx scripts/cli.ts", "identity:reconcile": "tsx scripts/cli.ts", recovery: "tsx scripts/cli.ts" }, dependencies: { tsx: "1" } }));
  write("tsconfig.json", "{}");
  write("scripts/cli.ts", 'import "~/server/required"; import "../messages/en.json"; import type { Unused } from "./unshipped-type"; export const load = () => import("../src/server/deferred");');
  write("src/server/required.ts", "export const required = true;");
  write("src/server/deferred.ts", "export const deferred = true;");
  write("src/server/unrelated.ts", "export const unrelated = true;");
  write("messages/en.json", "{}");
  const graph = requiredOperatorFiles(root);
  assert.deepEqual([...graph].sort(), ["messages/en.json", "package.json", "scripts/cli.ts", "src/server/deferred.ts", "src/server/required.ts", "tsconfig.json"]);
  const candidate = operatorLayout(sourceCopy("src/server/unrelated.ts"));
  assert.throws(() => withCommonOperatorPayload(operatorLayout(), candidate, graph), /outside the required operator graph/);
  assert.equal(readFileSync(regularRuntimeSource(root, "src/server/required.ts"), "utf8"), "export const required = true;");
  for (const invalid of ["../outside.ts", "/absolute.ts", "src/../outside.ts", "src\\server\\required.ts", "src/server"])
    assert.throws(() => regularRuntimeSource(root, invalid));
});

test("JSON operator dependencies are validated terminal data, not TypeScript programs", () => {
  assert.deepEqual(runtimeImports(JSON.stringify({ message: 'import secrets from "./unrelated"', nested: { value: 1 } }), "messages/en.json"), []);
  assert.throws(() => runtimeImports('{"malformed":', "messages/zh.json"), SyntaxError);
});

test("operator graphs refuse a symlink before a competing extension and before hashing", (t) => {
  const { parent, root, write } = sourceFixture(t);
  write("src/server/ordinary.ts", "export const ordinary = true;");
  const outside = path.join(parent, "outside.ts");
  writeFileSync(outside, "private synthetic sentinel");
  try { symlinkSync(outside, path.join(root, "src/server/linked.ts"), "file"); }
  catch (error) { if (["EPERM", "EACCES"].includes(error.code)) { t.skip("File symlinks unavailable on this host; Linux CI requires this case"); return; } throw error; }
  assert.throws(() => regularRuntimeSource(root, "src/server/linked.ts"), /symbolic links/);
  write("src/server/linked.tsx", "export const competing = true;");
  write("scripts/cli.ts", 'import "../src/server/linked";');
  write("package.json", JSON.stringify({ scripts: { "admin:create": "tsx scripts/cli.ts", "identity:reconcile": "tsx scripts/cli.ts", recovery: "tsx scripts/cli.ts" }, dependencies: { tsx: "1" } }));
  assert.throws(() => requiredOperatorFiles(root), /must not follow or skip symbolic links/);
  assert.equal(readFileSync(outside, "utf8"), "private synthetic sentinel");
});

test("regular operator source validation refuses linked parent directories and linked repository ancestors", (t) => {
  const { parent, root } = sourceFixture(t);
  const outside = path.join(parent, "outside");
  mkdirSync(outside);
  writeFileSync(path.join(outside, "required.ts"), "private synthetic sentinel");
  symlinkSync(outside, path.join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => regularRuntimeSource(root, "linked/required.ts"), /symbolic links/);
  const linkedRoot = path.join(parent, "linked-repository");
  symlinkSync(root, linkedRoot, process.platform === "win32" ? "junction" : "dir");
  mkdirSync(path.join(root, "nested"));
  writeFileSync(path.join(root, "nested/source.ts"), "export {};");
  assert.throws(() => regularRuntimeSource(path.join(linkedRoot, "nested"), "source.ts"), /ancestors/);
});

const configDigest = `sha256:${"a".repeat(64)}`;
const manifestDigest = `sha256:${"b".repeat(64)}`;
const differentDigest = `sha256:${"c".repeat(64)}`;
const layerIds = [`sha256:${"d".repeat(64)}`, `sha256:${"e".repeat(64)}`];
const buildMetadata = {
  "containerimage.config.digest": configDigest,
  "containerimage.digest": manifestDigest,
};
const measuredImage = (id) => ({ Id: id, RootFS: { Layers: [...layerIds] } });
const exportedImage = () => ({
  config_digest: configDigest,
  manifest_digests: [manifestDigest],
  layers: layerIds.map((diff_id) => ({ diff_id })),
});

test("build metadata binds both classic config IDs and containerd manifest IDs", () => {
  for (const id of [configDigest, manifestDigest]) {
    const image = measuredImage(id);
    const identity = buildIdentity(buildMetadata, image);
    const exported = exportedImage();
    delete exported.manifest_digests; // Classic Docker archives have no OCI proof.
    assert.deepEqual(identity, { configDigest, manifestDigest });
    assert.deepEqual(
      assertMeasuredIdentity(image, identity, exported, measuredImage(id)),
      { configDigest, manifestDigest },
    );
  }
});

test("missing, malformed or unrelated build identities fail closed", () => {
  for (const metadata of [
    undefined,
    {},
    { ...buildMetadata, "containerimage.config.digest": null },
    { ...buildMetadata, "containerimage.config.digest": undefined },
    { ...buildMetadata, "containerimage.config.digest": "sha256:short" },
    { ...buildMetadata, "containerimage.digest": undefined },
    { ...buildMetadata, "containerimage.digest": `sha256:${"A".repeat(64)}` },
  ])
    assert.throws(() => buildIdentity(metadata, measuredImage(manifestDigest)));
  assert.throws(
    () => buildIdentity(buildMetadata, measuredImage(differentDigest)),
    /Loaded image identity does not match/,
  );
});

test("containerd --load metadata binds the config through an authenticated manifest", () => {
  const metadata = { "containerimage.digest": manifestDigest };
  const image = measuredImage(manifestDigest);
  const identity = buildIdentity(metadata, image);
  assert.deepEqual(identity, { configDigest: null, manifestDigest });
  assert.deepEqual(
    assertMeasuredIdentity(image, identity, exportedImage(), image),
    { configDigest, manifestDigest },
  );
  assert.throws(
    () => buildIdentity(metadata, measuredImage(configDigest)),
    /Loaded image identity does not match/,
  );
});

test("a deferred config cannot be trusted without the build's exact manifest proof", () => {
  const image = measuredImage(manifestDigest);
  const identity = buildIdentity(
    { "containerimage.digest": manifestDigest }, image,
  );
  for (const proofs of [undefined, [], [differentDigest], manifestDigest]) {
    assert.throws(
      () =>
        assertMeasuredIdentity(
          image, identity, { ...exportedImage(), manifest_digests: proofs }, image,
        ),
      /Exported manifest identity does not match/,
    );
  }
  assert.throws(
    () =>
      assertMeasuredIdentity(
        image, identity, { ...exportedImage(), config_digest: undefined }, image,
      ),
    /Exported config identity does not match/,
  );
});

test("diagnostics expose only selected valid digests or fixed missing/invalid markers", () => {
  const privateValue = "PRIVATE_SENTINEL";
  const metadata = {
    ...buildMetadata,
    "containerimage.config.digest": privateValue,
    "buildx.build.provenance": { secret: privateValue },
  };
  assert.deepEqual(identityDiagnostics(metadata, { Id: privateValue }), {
    configDigest: "invalid",
    manifestDigest,
    imageId: "invalid",
  });
  assert.deepEqual(identityDiagnostics(undefined, undefined), {
    configDigest: "missing",
    manifestDigest: "missing",
    imageId: "missing",
  });
  assert.deepEqual(identityDiagnostics(buildMetadata, measuredImage(manifestDigest)), {
    configDigest, manifestDigest, imageId: manifestDigest,
  });
  assert.throws(
    () => buildIdentity(metadata, measuredImage(manifestDigest)),
    (error) => !String(error).includes(privateValue),
  );
});

test("the archive must match the build config even when layer IDs match", () => {
  const image = measuredImage(manifestDigest);
  const identity = buildIdentity(buildMetadata, image);
  for (const digest of [differentDigest, manifestDigest, undefined]) {
    assert.throws(
      () =>
        assertMeasuredIdentity(
          image,
          identity,
          { ...exportedImage(), config_digest: digest },
          image,
        ),
      /Exported config identity does not match/,
    );
  }
  assert.throws(
    () => assertMeasuredIdentity(image, identity, undefined, image),
    /Exported config identity does not match/,
  );
});

test("retargeted tags are rejected even when exported config and layers match", () => {
  const image = measuredImage(manifestDigest);
  for (const metadata of [
    buildMetadata, { "containerimage.digest": manifestDigest },
  ]) {
    const identity = buildIdentity(metadata, image);
    for (const current of [
      measuredImage(differentDigest),
      measuredImage(configDigest),
      undefined,
    ]) {
      assert.throws(
        () => assertMeasuredIdentity(image, identity, exportedImage(), current),
        /Tag identity changed during measurement/,
      );
    }
  }
});

test("exported layer order, membership and count remain bound to inspection", () => {
  const image = measuredImage(manifestDigest);
  for (const metadata of [
    buildMetadata, { "containerimage.digest": manifestDigest },
  ]) {
    const identity = buildIdentity(metadata, image);
    for (const diffIds of [
      [...layerIds].reverse(),
      [differentDigest, layerIds[1]],
      [layerIds[0]],
      [...layerIds, differentDigest],
    ]) {
      assert.throws(
        () =>
          assertMeasuredIdentity(
            image,
            identity,
            {
              ...exportedImage(),
              layers: diffIds.map((diff_id) => ({ diff_id })),
            },
            image,
          ),
        /Exported layer identities changed/,
      );
    }
  }
});

test("distinct comparison tags may legitimately share the same immutable image", () => {
  // Equal baseline/candidate layouts are valid zero-growth measurements, not
  // evidence of tag corruption. Each role must still pass the full binding.
  for (const role of ["baseline", "candidate"]) {
    const image = measuredImage(manifestDigest);
    assert.doesNotThrow(
      () =>
        assertMeasuredIdentity(
          image,
          buildIdentity(buildMetadata, image),
          exportedImage(),
          image,
        ),
      role,
    );
  }
});

test("manual comparisons use the first parent or an explicit immutable baseline", () => {
  const revision = "b".repeat(40);
  const calls = [];
  const git = (args) => {
    calls.push(args);
    return `${revision}\n`;
  };
  assert.equal(baselineRevision("", git), revision);
  assert.deepEqual(calls, [
    ["rev-parse", "HEAD^"],
    ["cat-file", "-e", `${revision}^{commit}`],
  ]);
  calls.length = 0;
  assert.equal(baselineRevision(revision, git), revision);
  assert.deepEqual(calls, [["cat-file", "-e", `${revision}^{commit}`]]);
  assert.throws(() => baselineRevision("HEAD", git));
  assert.throws(() => baselineRevision("0".repeat(40), git));
  assert.throws(() =>
    baselineRevision(revision, () => {
      throw new Error("missing commit");
    }),
  );
});
test("comparisons share an explicit base and change only an inert post-build app file", () => {
  const digest = `sha256:${"a".repeat(64)}`;
  const pinned = pinBase(dockerfile, digest);
  assert.equal(pinned.match(new RegExp(`node@${digest}`, "g")).length, 3);
  assert.ok(pinned.includes("FROM deps AS runtime-deps"));
  const probe = withAppProbe(pinned);
  assert.ok(probe.includes("RUN npm run build\nRUN printf"));
  assert.ok(probe.includes("/app/.next/standalone/server.js"));
  assert.equal(probe.match(/RUN npm run build/g).length, 1);
});
test("unreviewed base/layout changes fail closed", () => {
  assert.throws(() => pinBase(dockerfile, "node:latest"));
  assert.throws(() =>
    pinBase(
      dockerfile.replace("AS runner", "AS web"),
      `sha256:${"a".repeat(64)}`,
    ),
  );
  assert.throws(() => withAppProbe("RUN npm run build\nRUN npm run build"));
  assert.throws(() => withAppProbe("RUN npm run other-build"));
});
test("runtime inventory comparison detects content, mode, link and missing-file changes", () => {
  const before = [
    { path: "x", type: "file", sha256: "a", mode: 0o755 },
    { path: "link", type: "symlink", target: "x" },
  ];
  assert.deepEqual(compareInventories(before, [...before].reverse()), []);
  for (const changed of [
    { ...before[0], sha256: "b" },
    { ...before[0], mode: 0o644 },
  ])
    assert.deepEqual(compareInventories(before, [changed, before[1]]), ["x"]);
  assert.deepEqual(
    compareInventories(before, [before[0], { ...before[1], target: "other" }]),
    ["link"],
  );
  assert.deepEqual(compareInventories(before, []), ["link", "x"]);
});
test("runtime config comparison excludes labels but retains behavior and architecture", () => {
  const first = {
    Architecture: "amd64",
    Os: "linux",
    Config: {
      User: "nextjs",
      Entrypoint: ["./entrypoint.sh"],
      Labels: { source: "a" },
    },
  };
  assert.deepEqual(
    runtimeConfig(first),
    runtimeConfig({
      ...first,
      Config: { ...first.Config, Labels: { source: "b" } },
    }),
  );
  assert.notDeepEqual(
    runtimeConfig(first),
    runtimeConfig({ ...first, Config: { ...first.Config, User: "root" } }),
  );
  assert.notDeepEqual(
    runtimeConfig(first),
    runtimeConfig({ ...first, Architecture: "arm64" }),
  );
});
test("application-only edits skip duplicate packaging comparison while packaging helpers trigger it", () => {
  assert.equal(
    needsStorageComparison(["src/app/page.tsx", "docs/guides/deployment.md"]),
    false,
  );
  for (const file of [
    "Dockerfile",
    ".dockerignore",
    ".github/workflows/docker-build.yml",
    "scripts/test_image_storage_metrics.py",
    "scripts/assemble-runtime.mjs",
    "scripts/runtime-file-inventory.test.mjs",
    "scripts/image_storage_metrics.py",
  ])
    assert.equal(needsStorageComparison([file]), true, file);
});

test("inventory audit allows only explicitly pruned node_modules and generated/prisma non-runtime artifacts and rejects any runtime dependency or app removals", () => {
  const base = [
    { path: "server.js", type: "file", sha256: "a", mode: 0o644 },
    { path: "entrypoint.sh", type: "file", sha256: "b", mode: 0o755 },
    { path: "generated/prisma/index.js", type: "file", sha256: "g1", mode: 0o644 },
    { path: "generated/prisma/index.d.ts", type: "file", sha256: "g2", mode: 0o644 },
    { path: "generated/prisma/query_compiler_fast_bg.wasm", type: "file", sha256: "g3", mode: 0o644 },
    { path: "generated/prisma/edge.js", type: "file", sha256: "g4", mode: 0o644 },
    { path: "node_modules/pg/lib/index.js", type: "file", sha256: "p", mode: 0o644 },
    { path: "node_modules/@prisma/client-runtime-utils/dist/index.js", type: "file", sha256: "ru", mode: 0o644 },
    { path: "node_modules/@prisma/client/default.js", type: "file", sha256: "pc", mode: 0o644 },
    { path: "node_modules/elkjs/lib/elk.js", type: "file", sha256: "c", mode: 0o644 },
  ];
  const cleanPruned = [base[0], base[1], base[2], base[6], base[7]];
  assert.deepEqual(auditRuntimeInventoryDelta(base, cleanPruned), {
    added: [],
    modified: [],
    removedAllowed: [
      "generated/prisma/edge.js",
      "generated/prisma/index.d.ts",
      "generated/prisma/query_compiler_fast_bg.wasm",
      "node_modules/@prisma/client/default.js",
      "node_modules/elkjs/lib/elk.js",
    ],
    removedUnexpected: [],
  });
  const missingRuntimeDep = [base[0], base[1], base[2]];
  assert.deepEqual(auditRuntimeInventoryDelta(base, missingRuntimeDep).removedUnexpected, [
    "node_modules/@prisma/client-runtime-utils/dist/index.js",
    "node_modules/pg/lib/index.js",
  ]);
  const missingGeneratedRuntime = [base[0], base[1], base[6], base[7]];
  assert.deepEqual(auditRuntimeInventoryDelta(base, missingGeneratedRuntime).removedUnexpected, [
    "generated/prisma/index.js",
  ]);
  const missingApp = [base[0], base[2], base[6], base[7]];
  assert.deepEqual(auditRuntimeInventoryDelta(base, missingApp).removedUnexpected, [
    "entrypoint.sh",
  ]);
  const modifiedApp = [{ ...base[0], sha256: "tampered" }, base[1], base[2], base[6], base[7]];
  assert.deepEqual(auditRuntimeInventoryDelta(base, modifiedApp).modified, [
    "server.js",
  ]);
  const addedFile = [...cleanPruned, { path: "extra.js", type: "file", sha256: "x", mode: 0o644 }];
  assert.deepEqual(auditRuntimeInventoryDelta(base, addedFile).added, ["extra.js"]);
});

test("consolidated --app-root candidate normalizes missing required operator files onto a legacy baseline", () => {
  const legacyBaseline = operatorLayout(sourceCopy("src/server/program/continuation-opening.ts"));
  const consolidatedCandidate = `FROM build AS runtime-files
COPY --from=runtime-deps /app/node_modules /runtime-production/node_modules
RUN node scripts/assemble-runtime.mjs .next/standalone /runtime-production/node_modules /runtime-output --app-root /app
FROM node:22-alpine AS runner
COPY --from=runtime-files --chown=nextjs:nodejs /runtime-output/app ./
ENV NODE_ENV=production
`;
  const normalized = withCommonOperatorPayload(
    legacyBaseline,
    consolidatedCandidate,
    requiredFiles,
  );
  assert.deepEqual(normalized.addedFiles, [
    "messages/en.json",
    "src/server/history-row-ownership.ts",
  ]);
});

const automatedLayout = `FROM node:22-alpine AS base
FROM base AS deps
FROM base AS prod-deps
FROM base AS build
RUN --mount=type=cache,target=/app/.next/cache npm run build
FROM build AS runtime-files
COPY --from=prod-deps /app/node_modules /runtime-production/node_modules
RUN node scripts/assemble-runtime.mjs .next/standalone /runtime-production/node_modules /runtime-output --include-operator-cli /app
FROM node:22-alpine AS runner
COPY --from=runtime-files --chown=nextjs:nodejs /runtime-output/app ./
ENV NODE_ENV=production
`;

test("pinBase supports the 2-root base+runner layout and rejects unexpected Node stages", () => {
  const digest = `sha256:${"a".repeat(64)}`;
  const pinned = pinBase(automatedLayout, digest);
  assert.equal(pinned.match(new RegExp(`node@${digest}`, "g")).length, 2);
  assert.ok(pinned.includes("FROM base AS deps"));
  assert.ok(pinned.includes("FROM base AS prod-deps"));
  assert.ok(pinned.includes("FROM base AS build"));
  assert.throws(() =>
    pinBase(automatedLayout + "\nFROM node:22-alpine AS extra\n", digest),
  );
  assert.throws(() =>
    pinBase(automatedLayout.replace("AS base", "AS shared"), digest),
  );
  assert.throws(() =>
    pinBase("FROM node:22-alpine\nFROM node:22-alpine AS runner\n", digest),
  );
});

test("withAppProbe preserves BuildKit cache mounts and inline NODE_OPTIONS heap on npm run build", () => {
  const probe = withAppProbe(automatedLayout);
  assert.ok(
    probe.includes(
      "RUN --mount=type=cache,target=/app/.next/cache npm run build\nRUN printf",
    ),
  );
  assert.equal(
    probe.match(/RUN --mount=type=cache,target=\/app\/\.next\/cache npm run build/g)
      .length,
    1,
  );
  const heapLayout = automatedLayout.replace(
    "RUN --mount=type=cache,target=/app/.next/cache npm run build",
    "RUN --mount=type=cache,target=/app/.next/cache NODE_OPTIONS=--max-old-space-size=6144 npm run build",
  );
  const heapProbe = withAppProbe(heapLayout);
  assert.ok(
    heapProbe.includes(
      "RUN --mount=type=cache,target=/app/.next/cache NODE_OPTIONS=--max-old-space-size=6144 npm run build\nRUN printf",
    ),
  );
  assert.ok(withExportNextStage(heapLayout).includes("FROM scratch AS export-next"));
  const sharedHeap = withSharedNextBuild(heapLayout);
  assert.ok(!sharedHeap.includes("npm run build"));
  assert.ok(sharedHeap.includes("COPY --from=shared-next /.next /app/.next"));
  assert.ok(withAppProbe(sharedHeap).includes("/app/.next/standalone/server.js"));
  assert.throws(() =>
    withAppProbe(
      "RUN --mount=type=cache,target=/app/.next/cache npm run build\nRUN npm run build",
    ),
  );
});

test("withCommonOperatorPayload normalizes historical baselines against automated --include-operator-cli candidates", () => {
  const required = new Set([
    "generated/prisma",
    "package.json",
    "tsconfig.json",
    "scripts/create-admin.ts",
    "src/server/program/continuation-opening.ts",
    "src/server/observability/logger.ts",
    "messages/en.json",
  ]);
  const baseline =
    operatorLayout(sourceCopy("src/server/program/continuation-opening.ts")) +
    "COPY --from=build --chown=nextjs:nodejs /app/package.json /app/tsconfig.json ./\n" +
    "COPY --from=build --chown=nextjs:nodejs /app/scripts/create-admin.ts ./scripts/create-admin.ts\n";

  const result = withCommonOperatorPayload(baseline, automatedLayout, required);
  assert.deepEqual(result.addedFiles, [
    "messages/en.json",
    "src/server/observability/logger.ts",
  ]);
  assert.ok(!result.source.includes("generated/prisma"));
  assert.deepEqual(
    withCommonOperatorPayload(result.source, automatedLayout, required)
      .addedFiles,
    [],
  );
  // Automated baseline vs automated candidate requires zero normalization.
  assert.deepEqual(
    withCommonOperatorPayload(automatedLayout, automatedLayout, required),
    { source: automatedLayout, addedFiles: [] },
  );
  // Wrong root in --include-operator-cli must not authorize payload additions.
  const wrongRoot = automatedLayout.replace(
    "--include-operator-cli /app",
    "--include-operator-cli /elsewhere",
  );
  assert.deepEqual(
    withCommonOperatorPayload(baseline, wrongRoot, required).addedFiles,
    [],
  );
});

test("current Dockerfile passes pinBase, withAppProbe and automated operator payload checks", () => {
  const currentDockerfile = readFileSync(
    path.resolve(import.meta.dirname, "..", "Dockerfile"),
    "utf8",
  );
  const digest = `sha256:${"b".repeat(64)}`;
  const pinned = pinBase(currentDockerfile, digest);
  assert.equal(pinned.match(new RegExp(`node@${digest}`, "g")).length, 2);
  const probed = withAppProbe(pinned);
  assert.ok(probed.includes("/app/.next/standalone/server.js"));
  const normalized = withCommonOperatorPayload(
    currentDockerfile,
    currentDockerfile,
    requiredOperatorFiles(path.resolve(import.meta.dirname, "..")),
  );
  assert.deepEqual(normalized.addedFiles, []);
  const runtimeOs = withCommonRuntimeOsUpgrades(
    currentDockerfile,
    currentDockerfile,
  );
  assert.equal(runtimeOs.normalizedRuntimeOsUpgrade, false);
  const preUpgradeBaseline = currentDockerfile.replace(
    /RUN apk upgrade --no-cache \\\r?\n\s*&& apk add --no-cache openssl/,
    "RUN apk add --no-cache openssl",
  );
  assert.notEqual(preUpgradeBaseline, currentDockerfile);
  const normalizedOs = withCommonRuntimeOsUpgrades(
    preUpgradeBaseline,
    currentDockerfile,
  );
  assert.equal(normalizedOs.normalizedRuntimeOsUpgrade, true);
  assert.equal(normalizedOs.source, currentDockerfile.replaceAll("\r\n", "\n"));
  assert.deepEqual(
    withCommonRuntimeOsUpgrades(normalizedOs.source, currentDockerfile),
    { source: normalizedOs.source, normalizedRuntimeOsUpgrade: false },
  );
});

test("withCommonRuntimeOsUpgrades normalizes only an exact single-layer runner OS upgrade onto a pre-upgrade baseline", () => {
  const preUpgrade = `FROM node:22-alpine AS base
RUN apk add --no-cache libc6-compat openssl
FROM node:22-alpine AS runner
WORKDIR /app
# RUN apk add --no-cache openssl
RUN apk add --no-cache openssl \\
    && addgroup -S nodejs -g 1001 \\
    && adduser -S nextjs -u 1001 -G nodejs
COPY --from=runtime-files --chown=nextjs:nodejs /runtime-output/app ./
`;
  const upgraded = preUpgrade.replace(
    "RUN apk add --no-cache openssl \\",
    "RUN apk upgrade --no-cache \\\n    && apk add --no-cache openssl \\",
  );
  const result = withCommonRuntimeOsUpgrades(preUpgrade, upgraded);
  assert.equal(result.normalizedRuntimeOsUpgrade, true);
  assert.equal(result.source, upgraded);
  // Base stage and commented lines remain untouched.
  assert.equal(result.source.match(/apk upgrade --no-cache/g)?.length, 1);
  // Idempotent on normalized baseline and no-op when candidate has no upgrade or removes it.
  assert.deepEqual(withCommonRuntimeOsUpgrades(result.source, upgraded), {
    source: result.source,
    normalizedRuntimeOsUpgrade: false,
  });
  assert.deepEqual(withCommonRuntimeOsUpgrades(preUpgrade, preUpgrade), {
    source: preUpgrade,
    normalizedRuntimeOsUpgrade: false,
  });
  assert.deepEqual(withCommonRuntimeOsUpgrades(upgraded, preUpgrade), {
    source: upgraded,
    normalizedRuntimeOsUpgrade: false,
  });
  // Extra packages added by candidate are NOT copied onto baseline so storage gates still catch them.
  const upgradedWithExtraPkg = upgraded.replace(
    "apk add --no-cache openssl",
    "apk add --no-cache openssl curl",
  );
  const partial = withCommonRuntimeOsUpgrades(preUpgrade, upgradedWithExtraPkg);
  assert.equal(partial.normalizedRuntimeOsUpgrade, true);
  assert.equal(partial.source.includes("curl"), false);
  // Trailing `&& \` continuation style is supported cleanly.
  const trailingAndUpgraded = preUpgrade.replace(
    "RUN apk add --no-cache openssl \\",
    "RUN apk upgrade --no-cache && \\\n    apk add --no-cache openssl \\",
  );
  assert.deepEqual(
    withCommonRuntimeOsUpgrades(preUpgrade, trailingAndUpgraded),
    { source: trailingAndUpgraded, normalizedRuntimeOsUpgrade: true },
  );
  // Interleaved # comment mentioning apk upgrade inside a baseline continuation does not poison collapsed parsing.
  const commentedBaseline = preUpgrade.replace(
    "RUN apk add --no-cache openssl \\",
    "RUN apk add --no-cache openssl \\\n    # historical layer before apk upgrade was added",
  );
  const normalizedCommented = withCommonRuntimeOsUpgrades(
    commentedBaseline,
    upgraded,
  );
  assert.equal(normalizedCommented.normalizedRuntimeOsUpgrade, true);
  assert.ok(
    normalizedCommented.source.includes(
      "RUN apk upgrade --no-cache \\\n    && apk add --no-cache openssl \\",
    ),
  );
  // Baseline without a matching `RUN apk add --no-cache openssl` target is a safe no-op.
  const opensslDevBaseline = preUpgrade.replace(
    "RUN apk add --no-cache openssl \\",
    "RUN apk add --no-cache openssl-dev \\",
  );
  assert.deepEqual(
    withCommonRuntimeOsUpgrades(opensslDevBaseline, upgraded),
    { source: opensslDevBaseline, normalizedRuntimeOsUpgrade: false },
  );
  // Separate upgrade layer, extra flags, chained extra commands, continuation tricks, or multiple upgrades do not authorize normalization.
  for (const unauthorized of [
    preUpgrade.replace(
      "RUN apk add --no-cache openssl \\",
      "RUN apk upgrade --no-cache\nRUN apk add --no-cache openssl \\",
    ),
    preUpgrade.replace(
      "RUN apk add --no-cache openssl \\",
      "RUN apk upgrade --no-cache --available \\\n    && apk add --no-cache openssl \\",
    ),
    preUpgrade.replace(
      "RUN apk add --no-cache openssl \\",
      "RUN apk upgrade --no-cache && echo extra \\\n    && apk add --no-cache openssl \\",
    ),
    preUpgrade.replace(
      "RUN apk add --no-cache openssl \\",
      "RUN --mount=type=cache,target=/var/cache/apk apk upgrade --no-cache && apk add --no-cache openssl \\",
    ),
    preUpgrade.replace(
      "RUN apk add --no-cache openssl \\",
      "RUN apk upgrade --no-cache && apk add --no-cache openssl-dev \\",
    ),
    preUpgrade.replace(
      "RUN apk add --no-cache openssl \\",
      "run apk upgrade --no-cache && apk add --no-cache openssl \\",
    ),
    upgraded + "RUN apk upgrade --no-cache\n",
    upgraded + "run apk upgrade --no-cache\n",
    upgraded.replace(
      "adduser -S nextjs -u 1001 -G nodejs",
      "adduser -S nextjs -u 1001 -G nodejs && apk upgrade --no-cache",
    ),
    upgraded.replace(
      "adduser -S nextjs -u 1001 -G nodejs",
      "adduser -S nextjs -u 1001 -G nodejs \\   \n    && apk upgrade --no-cache",
    ),
    upgraded.replace(
      "adduser -S nextjs -u 1001 -G nodejs",
      "adduser -S nextjs -u 1001 -G nodejs \\\n\n    && apk upgrade --no-cache",
    ),
    upgraded.replace(
      "adduser -S nextjs -u 1001 -G nodejs",
      "adduser -S nextjs -u 1001 -G nodejs && apk up\\\ngrade --no-cache",
    ),
    preUpgrade.replace(
      "RUN apk add --no-cache libc6-compat openssl",
      "RUN apk upgrade --no-cache && apk add --no-cache libc6-compat openssl",
    ),
  ]) {
    assert.deepEqual(
      withCommonRuntimeOsUpgrades(preUpgrade, unauthorized),
      { source: preUpgrade, normalizedRuntimeOsUpgrade: false },
      unauthorized,
    );
  }
  // Baseline that already has an apk upgrade hidden behind continuation whitespace or blank line is not re-upgraded.
  for (const alreadyUpgradedBaseline of [
    preUpgrade.replace(
      "adduser -S nextjs -u 1001 -G nodejs",
      "adduser -S nextjs -u 1001 -G nodejs \\  \n    && apk upgrade --no-cache",
    ),
    preUpgrade.replace(
      "adduser -S nextjs -u 1001 -G nodejs",
      "adduser -S nextjs -u 1001 -G nodejs \\\n   \n    && apk upgrade --no-cache",
    ),
  ]) {
    assert.deepEqual(
      withCommonRuntimeOsUpgrades(alreadyUpgradedBaseline, upgraded),
      { source: alreadyUpgradedBaseline, normalizedRuntimeOsUpgrade: false },
    );
  }
  // Missing runner stage or ambiguous duplicate baseline OS setup fails closed.
  assert.throws(() =>
    withCommonRuntimeOsUpgrades("FROM node:22-alpine AS base\n", upgraded),
  );
  assert.throws(() =>
    withCommonRuntimeOsUpgrades(
      preUpgrade + "RUN apk add --no-cache openssl\n",
      upgraded,
    ),
    /Ambiguous baseline runner OS package setup/,
  );
});

test("withExportNextStage and withSharedNextBuild share one Next build across refactored build stages", () => {
  const exported = withExportNextStage(automatedLayout);
  assert.ok(exported.includes("FROM scratch AS export-next"));
  assert.ok(
    exported.includes("COPY --from=build /app/.next/standalone /.next/standalone"),
  );
  assert.ok(
    exported.includes("COPY --from=build /app/.next/static /.next/static"),
  );

  const shared = withSharedNextBuild(dockerfile);
  assert.ok(!shared.includes("RUN npm run build"));
  assert.ok(shared.includes("COPY --from=shared-next /.next /app/.next"));

  const probedShared = withAppProbe(shared);
  assert.ok(
    probedShared.includes(
      "COPY --from=shared-next /.next /app/.next\nRUN printf",
    ),
  );
  assert.throws(() => withSharedNextBuild("RUN npm run other-build"));
  assert.throws(() => withExportNextStage("RUN npm run other-build"));
});

test("mounted read-only bind-mount candidate normalizes legacy baselines and rejects invalid mounts", () => {
  const legacyBaseline = operatorLayout(
    sourceCopy("src/server/program/continuation-opening.ts"),
  );
  const mountedCandidate = `FROM build AS runtime-files
RUN --mount=type=bind,from=prod-deps,source=/app/node_modules,target=/runtime-production/node_modules node scripts/assemble-runtime.mjs .next/standalone /runtime-production/node_modules /runtime-output --app-root /app
FROM node:22-alpine AS runner
COPY --from=runtime-files --chown=nextjs:nodejs /runtime-output/app ./
ENV NODE_ENV=production
`;
  const normalized = withCommonOperatorPayload(
    legacyBaseline,
    mountedCandidate,
    requiredFiles,
  );
  assert.deepEqual(normalized.addedFiles, [
    "messages/en.json",
    "src/server/history-row-ownership.ts",
  ]);
  // Legacy consolidated baseline vs mounted candidate requires zero normalization.
  const legacyConsolidated = `FROM build AS runtime-files
COPY --from=prod-deps /app/node_modules /runtime-production/node_modules
RUN node scripts/assemble-runtime.mjs .next/standalone /runtime-production/node_modules /runtime-output --app-root /app
FROM node:22-alpine AS runner
COPY --from=runtime-files --chown=nextjs:nodejs /runtime-output/app ./
ENV NODE_ENV=production
`;
  assert.deepEqual(
    withCommonOperatorPayload(
      legacyConsolidated,
      mountedCandidate,
      requiredFiles,
    ).addedFiles,
    [],
  );
  // Reject writable mounts, wrong mount types, wrong stages, and alternate targets.
  for (const invalidMount of [
    mountedCandidate.replace(
      "target=/runtime-production/node_modules",
      "target=/runtime-production/node_modules,rw",
    ),
    mountedCandidate.replace(
      "target=/runtime-production/node_modules",
      "target=/runtime-production/node_modules,readwrite",
    ),
    mountedCandidate.replace(
      "target=/runtime-production/node_modules",
      "target=/runtime-production/node_modules,readonly=false",
    ),
    mountedCandidate.replace("from=prod-deps", "from=deps"),
    mountedCandidate.replace("type=bind", "type=cache"),
    mountedCandidate.replace(
      "source=/app/node_modules",
      "source=/app/other_modules",
    ),
    mountedCandidate.replace(
      "target=/runtime-production/node_modules",
      "target=/other/node_modules",
    ),
    mountedCandidate.replace("--app-root /app", "--app-root /elsewhere"),
  ]) {
    assert.throws(
      () => withCommonOperatorPayload(legacyBaseline, invalidMount, requiredFiles),
      /exact read-only prod-deps mount/,
      invalidMount,
    );
  }
});

test("multiline read-only bind-mount RUN instructions are recognized and invalid multiline mounts are rejected", () => {
  const legacyBaseline = operatorLayout(
    sourceCopy("src/server/program/continuation-opening.ts"),
  );
  const multilineValid = `FROM build AS runtime-files
RUN \\
  # Read-only bind mount avoids duplicating node_modules into runtime-files
  --mount=type=bind,from=prod-deps,source=/app/node_modules,target=/runtime-production/node_modules \\
  node scripts/assemble-runtime.mjs \\
    .next/standalone \\
    /runtime-production/node_modules \\
    /runtime-output \\
    --app-root /app
FROM node:22-alpine AS runner
COPY --from=runtime-files --chown=nextjs:nodejs /runtime-output/app ./
ENV NODE_ENV=production
`;
  const normalized = withCommonOperatorPayload(
    legacyBaseline,
    multilineValid,
    requiredFiles,
  );
  assert.deepEqual(normalized.addedFiles, [
    "messages/en.json",
    "src/server/history-row-ownership.ts",
  ]);
  assert.deepEqual(
    withCommonOperatorPayload(normalized.source, multilineValid, requiredFiles)
      .addedFiles,
    [],
  );

  for (const invalidMultiline of [
    multilineValid.replace(
      "target=/runtime-production/node_modules",
      "target=/runtime-production/node_modules,rw",
    ),
    multilineValid.replace(
      "target=/runtime-production/node_modules \\",
      "target=/runtime-production/node_modules\\\n,rw \\",
    ),
    multilineValid.replace("from=prod-deps", "from=deps"),
    multilineValid.replace(
      "target=/runtime-production/node_modules",
      "target=/other/node_modules",
    ),
    multilineValid.replace("--app-root /app", "--app-root /elsewhere"),
  ]) {
    assert.throws(
      () =>
        withCommonOperatorPayload(legacyBaseline, invalidMultiline, requiredFiles),
      /exact read-only prod-deps mount/,
      invalidMultiline,
    );
  }
});

test("withBaselineAssembler and extractBaselineAssembler inject historical assembler scripts into baseline runtime-files", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "shbs-baseline-assembler-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const revision = "c".repeat(40);
  const extracted = extractBaselineAssembler(revision, dir, (args) => {
    if (args[0] === "ls-tree") {
      return "scripts/assemble-runtime.mjs\nscripts/runtime-cli-graph.mjs\n";
    }
    if (args[0] === "show" && args[1] === `${revision}:scripts/assemble-runtime.mjs`) {
      return "// historical assemble-runtime\n";
    }
    if (args[0] === "show" && args[1] === `${revision}:scripts/runtime-cli-graph.mjs`) {
      return "// historical runtime-cli-graph\n";
    }
    throw new Error(`Unexpected git call: ${args.join(" ")}`);
  });
  assert.equal(extracted.dir, path.join(dir, "baseline-assembler"));
  assert.deepEqual(
    extracted.files.map((entry) => entry.path),
    ["scripts/assemble-runtime.mjs", "scripts/runtime-cli-graph.mjs"],
  );
  assert.equal(
    readFileSync(path.join(extracted.dir, "scripts/assemble-runtime.mjs"), "utf8"),
    "// historical assemble-runtime\n",
  );
  const injected = withBaselineAssembler(
    automatedLayout,
    extracted.files.map((entry) => entry.path),
  );
  assert.match(
    injected,
    /FROM build AS runtime-files\n# Controlled comparison: execute the baseline revision's own runtime assembler\.\nCOPY --from=baseline-assembler \/scripts\/assemble-runtime\.mjs \/app\/scripts\/assemble-runtime\.mjs\nCOPY --from=baseline-assembler \/scripts\/runtime-cli-graph\.mjs \/app\/scripts\/runtime-cli-graph\.mjs\n/,
  );
  assert.equal(withBaselineAssembler(automatedLayout, []), automatedLayout);
  assert.throws(
    () => withBaselineAssembler(automatedLayout, ["scripts/other.mjs"]),
    /Unsupported baseline assembler override/,
  );
  // Older revision predating runtime-cli-graph.mjs materializes only assemble-runtime.mjs.
  const legacyDir = path.join(dir, "legacy");
  mkdirSync(legacyDir);
  const onlyAssembler = extractBaselineAssembler(revision, legacyDir, (args) =>
    args[0] === "ls-tree" ? "scripts/assemble-runtime.mjs\n" : "// legacy\n",
  );
  assert.deepEqual(
    onlyAssembler.files.map((entry) => entry.path),
    ["scripts/assemble-runtime.mjs"],
  );
  // Git retrieval errors propagate instead of silently falling back to candidate scripts.
  assert.throws(
    () =>
      extractBaselineAssembler(revision, path.join(dir, "git-err"), (args) => {
        if (args[0] === "ls-tree") return "scripts/assemble-runtime.mjs\n";
        throw new Error("git show timeout");
      }),
    /git show timeout/,
  );
  // Revisions without historical assembler scripts return null/empty cleanly.
  assert.deepEqual(
    extractBaselineAssembler(revision, dir, () => ""),
    { dir: null, files: [] },
  );
});

test("storageCacheArgs accepts only validated lowercase ghcr.io buildcache refs or empty", () => {
  assert.deepEqual(storageCacheArgs(undefined), []);
  assert.deepEqual(storageCacheArgs(""), []);
  assert.deepEqual(storageCacheArgs("   "), []);
  assert.deepEqual(
    storageCacheArgs("ghcr.io/dupeistaken/shbs-peer-tutoring-website:buildcache"),
    [
      "--cache-from",
      "type=registry,ref=ghcr.io/dupeistaken/shbs-peer-tutoring-website:buildcache",
    ],
  );
  for (const invalid of [
    "ghcr.io/DupeisTaken/shbs-peer-tutoring-website:buildcache",
    "ghcr.io/org/repo:latest",
    "ghcr.io/org/repo:buildcache,mode=max",
    "docker.io/org/repo:buildcache",
    "type=gha",
    "ghcr.io/org/a..b:buildcache",
  ]) {
    assert.throws(
      () => storageCacheArgs(invalid),
      /Invalid STORAGE_CACHE_REF/,
      invalid,
    );
  }
});

test("runtimeImports preserves verbatimModuleSyntax semantics across type-only, mixed, side-effect, re-export, dynamic import and require", () => {
  const result = runtimeImports(
    `
    import type { PureType } from "./elided-import";
    import type DefaultType from "./elided-default";
    import type * as NamespaceType from "./elided-ns";
    import { type RetainedTypeOnlySpecifier } from "./retained-inline-type";
    import { type MixedType, runtimeVal } from "./mixed-import";
    import "./side-effect";
    export type { PureExport } from "./elided-export";
    export type * from "./elided-export-star";
    export { type RetainedExportType } from "./retained-inline-export-type";
    export { runtimeVal as forwarded } from "./re-export";
    export * from "./re-export-star";
    declare module "./ambient-module" {
      export const x: number;
    }
    type LazyType = typeof import("./type-position-import");
    export const dyn = () => import("./dynamic-import");
    export const dynTpl = () => import(\`./dynamic-template\`);
    export const req = () => require("./cjs-require");
    export const objReq = (o: { require: (s: string) => unknown }) => o.require("./not-global-require");
    export { runtimeVal };
    `,
    "fixture.ts",
  );
  assert.deepEqual(result.sort(), [
    "./cjs-require",
    "./dynamic-import",
    "./dynamic-template",
    "./mixed-import",
    "./re-export",
    "./re-export-star",
    "./retained-inline-export-type",
    "./retained-inline-type",
    "./side-effect",
  ]);
});

test("runtimeImports captures heritage extends and wrapped literal specifiers without leaking type-only edges", () => {
  const result = runtimeImports(
    `
    class SyncSub extends require("./base-req").Base {}
    async function makeAsyncSub() {
      class AsyncSub extends (await import("./base-dyn")).Base {}
      return AsyncSub;
    }
    const AnonSub = class extends require("./base-expr").Base<typeof import("./elided-heritage-type-arg")> {};
    interface I extends Foo<typeof import("./elided-interface-extends")> {
      x: typeof import("./elided-interface-prop");
    }
    declare class DeclaredSub extends require("./elided-declare-base").Base {}
    class ImplOnly implements Bar<typeof import("./elided-implements-arg")> {}
    export const partAsConst = () => import("./part-as-const" as const);
    export const partSatisfies = () => import("./part-satisfies" satisfies string);
    export const partSatisfiesTypeImport = () =>
      import("./part-satisfies-safe" satisfies typeof import("./elided-satisfies-rhs"));
    export const reqNonNull = () => require("./thing-non-null"!);
    export const reqCalleeNonNull = () => require!("./callee-non-null");
    export const reqCalleeAs = () => (require as NodeRequire)("./callee-as");
    export const reqCalleeSatisfies = () => (require satisfies typeof require)("./callee-satisfies");
    export const reqCalleeAngle = () => (<NodeRequire>require)("./callee-angle");
    export const reqCalleeNested = () => (((require! as NodeRequire))("./callee-nested" as const));
    export const objReqWrapped = (o: { require: (s: string) => unknown }) => (o.require as NodeRequire)("./not-global-require-wrapped");
    export const parenWrapped = () => import((("./paren-const" as const)));
    export const angleAssert = () => import(<const>"./angle-assert");
    export { SyncSub, makeAsyncSub, AnonSub, ImplOnly };
    `,
    "heritage-and-wrapped.ts",
  );
  assert.deepEqual(result.sort(), [
    "./angle-assert",
    "./base-dyn",
    "./base-expr",
    "./base-req",
    "./callee-angle",
    "./callee-as",
    "./callee-nested",
    "./callee-non-null",
    "./callee-satisfies",
    "./paren-const",
    "./part-as-const",
    "./part-satisfies",
    "./part-satisfies-safe",
    "./thing-non-null",
  ]);
});

test("runtimeImports matches ts.transpileModule output across the real operator graph", () => {
  const repoRoot = path.resolve(import.meta.dirname, "..");
  const graph = requiredOperatorGraph(repoRoot);
  assert.ok(graph.files.size > 0);
  assert.ok(graph.packages.has("tsx"));
  const require = createRequire(import.meta.url);
  const ts = require("typescript");
  for (const file of graph.files) {
    if (file.startsWith("generated/") || file.endsWith(".json")) continue;
    const source = readFileSync(regularRuntimeSource(repoRoot, file), "utf8");
    const direct = runtimeImports(source, file).sort();
    const { outputText } = ts.transpileModule(source, {
      fileName: file,
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        verbatimModuleSyntax: true,
        jsx: ts.JsxEmit.Preserve,
      },
    });
    const transpiled = runtimeImports(outputText, file.replace(/\.tsx?$/, ".mjs")).sort();
    assert.deepEqual(
      direct,
      transpiled,
      `AST runtimeImports must match ts.transpileModule for ${file}`,
    );
  }
});
