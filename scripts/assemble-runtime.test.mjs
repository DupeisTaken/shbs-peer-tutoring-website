import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  assembleRuntime,
  isAllowlistedRemovedRuntimePath,
  isExcludedRuntimePackage,
  isPrunedGeneratedPrismaFile,
  isPrunedRuntimeNodeModuleFile,
} from "./assemble-runtime.mjs";

const script = path.join(import.meta.dirname, "assemble-runtime.mjs");

function fixture(t) {
  const directory = mkdtempSync(path.join(tmpdir(), "shbs-runtime-assembly-"));
  const owned = realpathSync(directory);
  t.after(() => {
    // Delete only this fixture's original directory, never a replaced link or
    // a computed ancestor. No application files or shared caches are touched.
    assert.equal(realpathSync(directory), owned);
    assert.equal(lstatSync(directory).isSymbolicLink(), false);
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(tmpdir()));
    assert.ok(path.basename(directory).startsWith("shbs-runtime-assembly-"));
    rmSync(directory, { recursive: true, force: true });
  });
  const standalone = path.join(directory, "standalone");
  const production = path.join(directory, "production");
  mkdirSync(standalone);
  mkdirSync(production);
  return {
    directory,
    standalone,
    production,
    output: path.join(directory, "runtime output"),
  };
}

function put(root, relative, content) {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
  return target;
}

function link(t, target, destination, type) {
  try {
    symlinkSync(target, destination, type);
    return true;
  } catch (error) {
    if (!["EPERM", "EACCES", "ENOSYS"].includes(error.code)) throw error;
    t.skip(
      "This host cannot create the symlink fixture; Linux CI must cover it.",
    );
    return false;
  }
}

// Include directory entries, modes, times and raw link targets. Never dereference
// a link while comparing inputs or checking dependency stability across releases.
function inventory(root) {
  const result = [];
  function visit(relative) {
    const file = path.join(root, relative);
    const metadata = lstatSync(file);
    const type = metadata.isDirectory()
      ? "directory"
      : metadata.isSymbolicLink()
        ? "symlink"
        : "file";
    result.push({
      relative,
      type,
      mode: metadata.mode & 0o7777,
      mtime: metadata.mtimeMs,
      value:
        type === "symlink"
          ? readlinkSync(file)
          : type === "file"
            ? readFileSync(file, "hex")
            : null,
    });
    if (type === "directory")
      for (const name of readdirSync(file).sort())
        visit(path.join(relative, name));
  }
  visit("");
  return result;
}

test("separates app assets and merges production winners with traced-only dependencies", (t) => {
  const f = fixture(t);
  put(f.standalone, "server.js", "server");
  put(f.standalone, ".next/server/route.js", "route");
  put(f.standalone, "node_modules/shared/index.js", "traced version");
  put(
    f.standalone,
    "node_modules/shared/traced-only.js",
    "required traced file",
  );
  put(f.standalone, "node_modules/only-traced/index.js", "traced package");
  put(f.production, "shared/index.js", "production version");
  put(f.production, "only-production/index.js", "production package");
  const before = [inventory(f.standalone), inventory(f.production)];

  const result = assembleRuntime(f.standalone, f.production, f.output);
  assert.equal(
    readFileSync(path.join(result.appPath, "server.js"), "utf8"),
    "server",
  );
  assert.equal(
    readFileSync(path.join(result.appPath, ".next/server/route.js"), "utf8"),
    "route",
  );
  assert.equal(existsSync(path.join(result.appPath, "node_modules")), false);
  for (const [relative, expected] of [
    ["shared/index.js", "production version"],
    ["shared/traced-only.js", "required traced file"],
    ["only-traced/index.js", "traced package"],
    ["only-production/index.js", "production package"],
  ])
    assert.equal(
      readFileSync(path.join(result.dependenciesPath, relative), "utf8"),
      expected,
    );
  assert.deepEqual([inventory(f.standalone), inventory(f.production)], before);
});

test("supports standalone trees without dependencies and preserves empty directories", (t) => {
  const f = fixture(t);
  mkdirSync(path.join(f.standalone, "empty-assets"));
  mkdirSync(path.join(f.production, "empty-package"));
  const result = assembleRuntime(f.standalone, f.production, f.output);
  assert.deepEqual(readdirSync(path.join(result.appPath, "empty-assets")), []);
  assert.deepEqual(
    readdirSync(path.join(result.dependenciesPath, "empty-package")),
    [],
  );
});

test(
  "preserves executable modes and takes production permissions at collisions",
  { skip: process.platform === "win32" },
  (t) => {
    const f = fixture(t);
    chmodSync(put(f.standalone, "server.js", "server"), 0o750);
    chmodSync(put(f.standalone, "node_modules/pkg/cli.js", "traced"), 0o644);
    chmodSync(put(f.production, "pkg/cli.js", "production"), 0o755);
    chmodSync(path.join(f.production, "pkg"), 0o750);
    const result = assembleRuntime(f.standalone, f.production, f.output);
    assert.equal(
      lstatSync(path.join(result.appPath, "server.js")).mode & 0o777,
      0o750,
    );
    assert.equal(
      lstatSync(path.join(result.dependenciesPath, "pkg/cli.js")).mode & 0o777,
      0o755,
    );
    assert.equal(
      lstatSync(path.join(result.dependenciesPath, "pkg")).mode & 0o777,
      0o750,
    );
  },
);

test("preserves relative, dangling and external link targets without copying their contents", (t) => {
  const f = fixture(t);
  put(f.standalone, "node_modules/pkg/cli.js", "traced cli");
  mkdirSync(path.join(f.standalone, "node_modules/.bin"));
  if (
    !link(
      t,
      "../pkg/cli.js",
      path.join(f.standalone, "node_modules/.bin/cli"),
      "file",
    )
  )
    return;
  if (
    !link(
      t,
      "missing-runtime-target",
      path.join(f.standalone, "dangling"),
      "file",
    )
  )
    return;
  const external = put(
    f.directory,
    "external/private.txt",
    "external sentinel",
  );
  if (
    !link(
      t,
      path.dirname(external),
      path.join(f.standalone, "external-link"),
      "dir",
    )
  )
    return;
  const before = inventory(f.standalone);
  const result = assembleRuntime(f.standalone, f.production, f.output);
  assert.equal(
    readlinkSync(path.join(result.dependenciesPath, ".bin/cli")),
    "../pkg/cli.js",
  );
  assert.equal(
    readlinkSync(path.join(result.appPath, "dangling")),
    "missing-runtime-target",
  );
  assert.equal(
    readlinkSync(path.join(result.appPath, "external-link")),
    path.dirname(external),
  );
  assert.deepEqual(inventory(f.standalone), before);
  assert.equal(
    inventory(result.appPath).some(({ relative }) =>
      relative.endsWith("private.txt"),
    ),
    false,
  );
  assert.equal(readFileSync(external, "utf8"), "external sentinel");
});

test("production links replace traced links while retaining their literal targets", (t) => {
  const f = fixture(t);
  mkdirSync(path.join(f.standalone, "node_modules"));
  if (
    !link(
      t,
      "traced-target",
      path.join(f.standalone, "node_modules/tool"),
      "file",
    )
  )
    return;
  if (!link(t, "production-target", path.join(f.production, "tool"), "file"))
    return;
  const result = assembleRuntime(f.standalone, f.production, f.output);
  assert.equal(
    readlinkSync(path.join(result.dependenciesPath, "tool")),
    "production-target",
  );
});

for (const tracedDirectory of [false, true]) {
  test(`rejects ${tracedDirectory ? "directory/file" : "file/directory"} conflicts before creating output`, (t) => {
    const f = fixture(t);
    if (tracedDirectory) {
      put(f.standalone, "node_modules/conflict/child", "traced");
      put(f.production, "conflict", "production");
    } else {
      put(f.standalone, "node_modules/conflict", "traced");
      put(f.production, "conflict/child", "production");
    }
    const before = [inventory(f.standalone), inventory(f.production)];
    assert.throws(
      () => assembleRuntime(f.standalone, f.production, f.output),
      /Conflicting filesystem types/,
    );
    assert.equal(existsSync(f.output), false);
    assert.deepEqual(
      [inventory(f.standalone), inventory(f.production)],
      before,
    );
  });
}

test("rejects symlink/directory conflicts without writing through the link", (t) => {
  const f = fixture(t);
  mkdirSync(path.join(f.standalone, "node_modules"));
  const external = path.join(f.directory, "external");
  mkdirSync(external);
  if (
    !link(t, external, path.join(f.standalone, "node_modules/conflict"), "dir")
  )
    return;
  put(f.production, "conflict/escaped.txt", "must not escape");
  assert.throws(
    () => assembleRuntime(f.standalone, f.production, f.output),
    /Conflicting filesystem types/,
  );
  assert.equal(existsSync(f.output), false);
  assert.deepEqual(readdirSync(external), []);
});

test("rejects an existing output without changing its files", (t) => {
  const f = fixture(t);
  put(f.output, "keep.txt", "owned by somebody else");
  const before = inventory(f.output);
  assert.throws(
    () => assembleRuntime(f.standalone, f.production, f.output),
    /Output already exists/,
  );
  assert.deepEqual(inventory(f.output), before);
});

test("rejects existing dangling output links", (t) => {
  const f = fixture(t);
  if (!link(t, "missing-output", f.output, "file")) return;
  assert.throws(
    () => assembleRuntime(f.standalone, f.production, f.output),
    /Output already exists/,
  );
  assert.equal(readlinkSync(f.output), "missing-output");
});

test("rejects output ancestors that redirect writes through a link", (t) => {
  const f = fixture(t);
  const external = path.join(f.directory, "external");
  mkdirSync(external);
  const alias = path.join(f.directory, "alias");
  if (!link(t, external, alias, "dir")) return;
  assert.throws(
    () =>
      assembleRuntime(f.standalone, f.production, path.join(alias, "fresh")),
    /Output parent must be a real directory/,
  );
  assert.deepEqual(readdirSync(external), []);
});

for (const target of ["standalone", "production"]) {
  test(`rejects output nested in the ${target} source`, (t) => {
    const f = fixture(t);
    const before = [inventory(f.standalone), inventory(f.production)];
    assert.throws(
      () =>
        assembleRuntime(
          f.standalone,
          f.production,
          path.join(f[target], "output"),
        ),
      /must not overlap/,
    );
    assert.deepEqual(
      [inventory(f.standalone), inventory(f.production)],
      before,
    );
  });
}

test("rejects overlapping source trees", (t) => {
  const f = fixture(t);
  const nested = path.join(f.standalone, "node_modules");
  mkdirSync(nested);
  assert.throws(
    () => assembleRuntime(f.standalone, nested, f.output),
    /must not overlap/,
  );
  assert.equal(existsSync(f.output), false);
});

test("rejects source roots that are files or symbolic links", (t) => {
  const f = fixture(t);
  const file = put(f.directory, "not-a-directory", "input sentinel");
  assert.throws(
    () => assembleRuntime(file, f.production, f.output),
    /Source must be a real directory/,
  );
  assert.equal(readFileSync(file, "utf8"), "input sentinel");
  const alias = path.join(f.directory, "source-alias");
  if (!link(t, f.standalone, alias, "dir")) return;
  assert.throws(
    () => assembleRuntime(alias, f.production, f.output),
    /Source must be a real directory/,
  );
  assert.equal(existsSync(f.output), false);
});

test("does not create missing output parents", (t) => {
  const f = fixture(t);
  const absent = path.join(f.directory, "missing-parent");
  assert.throws(
    () =>
      assembleRuntime(f.standalone, f.production, path.join(absent, "output")),
    { code: "ENOENT" },
  );
  assert.equal(existsSync(absent), false);
});

test("rejects a linked top-level standalone node_modules rather than traversing it", (t) => {
  const f = fixture(t);
  if (!link(t, f.production, path.join(f.standalone, "node_modules"), "dir"))
    return;
  assert.throws(
    () => assembleRuntime(f.standalone, f.production, f.output),
    /node_modules must be a real directory/,
  );
  assert.equal(existsSync(f.output), false);
});

test(
  "rejects unsupported filesystem objects before writing output",
  { skip: process.platform === "win32" },
  async (t) => {
    const f = fixture(t);
    const socket = path.join(f.production, "unsupported.sock");
    const server = createServer();
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socket, resolve);
    });
    try {
      assert.throws(
        () => assembleRuntime(f.standalone, f.production, f.output),
        /Unsupported filesystem object/,
      );
      assert.equal(existsSync(f.output), false);
    } finally {
      // Close only the synthetic socket created by this individual test.
      await new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  },
);

test("app-only edits leave dependency inventory unchanged; dependency edits change it", (t) => {
  const f = fixture(t);
  put(f.standalone, "server.js", "release one");
  put(f.standalone, "node_modules/traced/index.js", "traced dependency");
  put(f.production, "pkg/index.js", "dependency one");
  const first = assembleRuntime(f.standalone, f.production, f.output);
  put(f.standalone, "server.js", "release two");
  const second = assembleRuntime(
    f.standalone,
    f.production,
    path.join(f.directory, "second"),
  );
  assert.notDeepEqual(inventory(first.appPath), inventory(second.appPath));
  assert.deepEqual(
    inventory(first.dependenciesPath),
    inventory(second.dependenciesPath),
  );
  put(f.production, "pkg/index.js", "dependency two");
  const third = assembleRuntime(
    f.standalone,
    f.production,
    path.join(f.directory, "third"),
  );
  assert.notDeepEqual(
    inventory(second.dependenciesPath),
    inventory(third.dependenciesPath),
  );
});

test("CLI assembles paths with spaces and fails clearly for invalid invocations", (t) => {
  const f = fixture(t);
  put(f.standalone, "server.js", "server");
  const run = (...args) => {
    const result = spawnSync(process.execPath, [script, ...args], {
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.ifError(result.error);
    return result;
  };
  assert.equal(run().status, 64);
  const result = run(f.standalone, f.production, f.output);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    readFileSync(path.join(f.output, "app/server.js"), "utf8"),
    "server",
  );
  const repeated = run(f.standalone, f.production, f.output);
  assert.equal(repeated.status, 1);
  assert.match(
    repeated.stderr,
    /Runtime assembly failed: Output already exists/,
  );
  assert.equal(
    run(f.standalone, f.production, path.join(f.directory, "bad-flag"), "--unknown", f.directory).status,
    64,
  );
  assert.equal(
    run(f.standalone, f.production, path.join(f.directory, "missing-val"), "--include-operator-cli").status,
    64,
  );
});

function operatorRepoFixture(t) {
  const f = fixture(t);
  const repo = path.join(f.directory, "repo");
  const standalone = path.join(repo, ".next", "standalone");
  mkdirSync(standalone, { recursive: true });
  put(
    repo,
    "package.json",
    JSON.stringify({
      scripts: {
        "admin:create": "tsx scripts/create-admin.ts",
        "identity:reconcile": "tsx scripts/reconcile-person-sources.ts",
        recovery: "tsx scripts/recovery.ts",
      },
      dependencies: {
        tsx: "1.0.0",
        pg: "1.0.0",
      },
    }),
  );
  put(repo, "tsconfig.json", '{"compilerOptions":{}}');
  put(
    repo,
    "scripts/create-admin.ts",
    'import pg from "pg"; import { shared } from "~/server/shared"; export { pg, shared };',
  );
  put(
    repo,
    "scripts/reconcile-person-sources.ts",
    'import { shared } from "../src/server/shared"; import "../generated/prisma"; export { shared };',
  );
  put(
    repo,
    "scripts/recovery.ts",
    'import messages from "../messages/en.json" with { type: "json" }; export { messages };',
  );
  put(repo, "src/server/shared.ts", "export const shared = 'repo-source';");
  put(repo, "src/server/unrelated.ts", "export const unrelated = true;");
  put(repo, "messages/en.json", '{"ok":true}');
  put(repo, "generated/prisma/index.js", "export const generated = true;");
  put(standalone, "server.js", "standalone-server");
  put(standalone, "package.json", '{"name":"standalone-copy"}');
  put(standalone, "src/server/shared.ts", "export const shared = 'traced-copy';");
  put(standalone, "node_modules/traced/index.js", "traced");
  put(f.production, "pg/index.js", "prod-pg");
  return { ...f, repo, standalone };
}

test("includeOperatorCli materializes operator closure in app without leaking into dependencies or generated/", (t) => {
  const f = operatorRepoFixture(t);
  const result = assembleRuntime(f.standalone, f.production, f.output, {
    includeOperatorCli: f.repo,
  });

  // Standalone files stay intact while overlapping operator files resolve cleanly from repoRoot.
  assert.equal(
    readFileSync(path.join(result.appPath, "server.js"), "utf8"),
    "standalone-server",
  );
  assert.equal(
    readFileSync(path.join(result.appPath, "src/server/shared.ts"), "utf8"),
    "export const shared = 'repo-source';",
  );
  assert.match(
    readFileSync(path.join(result.appPath, "package.json"), "utf8"),
    /"admin:create"/,
  );
  assert.equal(
    readFileSync(path.join(result.appPath, "tsconfig.json"), "utf8"),
    '{"compilerOptions":{}}',
  );
  assert.equal(
    readFileSync(path.join(result.appPath, "messages/en.json"), "utf8"),
    '{"ok":true}',
  );
  for (const expected of [
    "scripts/create-admin.ts",
    "scripts/reconcile-person-sources.ts",
    "scripts/recovery.ts",
  ]) {
    assert.equal(existsSync(path.join(result.appPath, expected)), true, expected);
  }
  // Unrelated files and generated/* (copied whole in runner) must not be materialized.
  assert.equal(
    existsSync(path.join(result.appPath, "src/server/unrelated.ts")),
    false,
  );
  assert.equal(existsSync(path.join(result.appPath, "generated")), false);
  // Zero leakage into dependencies/node_modules or app/node_modules.
  assert.equal(existsSync(path.join(result.appPath, "node_modules")), false);
  assert.equal(existsSync(path.join(result.dependenciesPath, "src")), false);
  assert.equal(existsSync(path.join(result.dependenciesPath, "scripts")), false);
  assert.equal(
    readFileSync(path.join(result.dependenciesPath, "pg/index.js"), "utf8"),
    "prod-pg",
  );
  assert.equal(
    readFileSync(path.join(result.dependenciesPath, "traced/index.js"), "utf8"),
    "traced",
  );
});

test("CLI --include-operator-cli materializes operator closure end-to-end", (t) => {
  const f = operatorRepoFixture(t);
  const res = spawnSync(
    process.execPath,
    [
      script,
      f.standalone,
      f.production,
      f.output,
      "--include-operator-cli",
      f.repo,
    ],
    { encoding: "utf8", timeout: 10_000 },
  );
  assert.ifError(res.error);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(
    readFileSync(path.join(f.output, "app/src/server/shared.ts"), "utf8"),
    "export const shared = 'repo-source';",
  );
  assert.equal(existsSync(path.join(f.output, "app/generated")), false);
  assert.equal(existsSync(path.join(f.output, "dependencies/node_modules/pg/index.js")), true);
});

for (const forbidden of ["src/env.js", "src/server/db.ts"]) {
  test(`includeOperatorCli rejects forbidden ${forbidden} import before creating output`, (t) => {
    const f = operatorRepoFixture(t);
    put(f.repo, forbidden, "export const forbidden = true;");
    const specifier = forbidden.startsWith("src/")
      ? `~/${forbidden.slice(4)}`
      : `../${forbidden}`;
    put(
      f.repo,
      "scripts/create-admin.ts",
      `import "${specifier}"; export const bad = true;`,
    );
    assert.throws(
      () =>
        assembleRuntime(f.standalone, f.production, f.output, {
          includeOperatorCli: f.repo,
        }),
      /database-only environment contract/,
    );
    assert.equal(existsSync(f.output), false);
  });
}

test("includeOperatorCli rejects output overlapping repoRoot and conflicting standalone types", (t) => {
  const f = operatorRepoFixture(t);
  assert.throws(
    () =>
      assembleRuntime(
        f.standalone,
        f.production,
        path.join(f.repo, "nested-output"),
        { includeOperatorCli: f.repo },
      ),
    /must not overlap/,
  );
  assert.equal(existsSync(path.join(f.repo, "nested-output")), false);

  put(f.standalone, "scripts/recovery.ts/conflict.txt", "directory-collision");
  assert.throws(
    () =>
      assembleRuntime(f.standalone, f.production, f.output, {
        includeOperatorCli: f.repo,
      }),
    /Conflicting filesystem types/,
  );
  assert.equal(existsSync(f.output), false);
});

test("consolidated --app-root mode prunes build/studio/non-Postgres bloat and deduplicates overlapping app files", (t) => {
  const f = fixture(t);
  const appRoot = path.join(f.directory, "app-root");
  mkdirSync(appRoot);
  put(f.standalone, "server.js", "server");
  put(f.standalone, "public/fonts/qr.otf", "traced font");
  put(f.standalone, "generated/prisma/query_compiler_fast_bg.wasm", "traced raw wasm bloat");
  put(f.standalone, "generated/prisma/edge.js", "traced edge variant");
  put(f.standalone, "generated/prisma/index.d.ts", "traced decl");
  put(f.standalone, "node_modules/next/dist/server/index.js", "slim next runtime");
  put(f.standalone, "node_modules/geist/dist/fonts/Geist-Regular.ttf", "traced ttf");
  put(f.standalone, "node_modules/pdfkit/js/pdfkit.js", "pdfkit cjs");
  put(f.standalone, "node_modules/pdfkit/js/pdfkit.node.mjs", "pdfkit esm");
  put(f.standalone, "node_modules/pdfkit/js/standard-fonts/Helvetica.afm", "pdfkit std font");
  put(f.standalone, "node_modules/pdfkit/js/pdfkit.browser.js", "pdfkit browser bloat");
  put(f.standalone, "node_modules/pdfkit/js/pdfkit.standalone.js", "pdfkit standalone bloat");
  put(f.standalone, "node_modules/pdfkit/js/pdfkit.old.js", "pdfkit old bloat");
  put(f.standalone, "node_modules/fontkit/dist/main.cjs", "fontkit cjs");
  put(f.standalone, "node_modules/fontkit/dist/module.mjs", "fontkit esm");
  put(f.standalone, "node_modules/fontkit/dist/browser.cjs", "fontkit browser bloat");
  put(f.standalone, "node_modules/fontkit/dist/browser-module.mjs", "fontkit browser esm bloat");

  // Production node_modules includes heavy bloat that must NOT ship.
  put(f.production, "next/package.json", JSON.stringify({ name: "next" }));
  put(f.production, "next/dist/compiled/webpack/bundle.js", "giant webpack bloat");
  put(f.production, "@next/swc-linux-x64-musl/next-swc.node", "giant swc compiler");
  put(f.production, "html-to-image/package.json", JSON.stringify({ name: "html-to-image" }));
  put(f.production, "html-to-image/index.js", "browser only");
  put(f.production, "tsx/package.json", JSON.stringify({ name: "tsx", dependencies: { esbuild: "1" } }));
  put(f.production, "tsx/dist/cli.mjs", "tsx cli");
  put(f.production, "tsx/dist/cli.d.ts", "type defs");
  put(f.production, "esbuild/package.json", JSON.stringify({ name: "esbuild" }));
  put(f.production, "esbuild/lib/main.js", "esbuild main");
  put(f.production, "prisma/package.json", JSON.stringify({ name: "prisma", dependencies: { "@prisma/dev": "1", "@prisma/studio-core": "1", "@prisma/get-platform": "1", effect: "1", mysql2: "1" } }));
  put(f.production, "prisma/build/index.js", "prisma cli");
  put(f.production, "prisma/build/prisma_schema_build_bg.wasm", "required schema build wasm");
  put(f.production, "prisma/build/schema_engine_bg.wasm", "unused schema engine wasm");
  put(f.production, "prisma/build/query_compiler_fast_bg.postgresql.wasm", "unused cli pg fast wasm");
  put(f.production, "prisma/build/query_compiler_small_bg.postgresql.mjs", "unused cli pg small mjs");
  put(f.production, "prisma/build/query_compiler_fast_bg.mysql.wasm", "mysql wasm bloat");
  put(f.production, "prisma/build/studio.js", "studio bloat");
  put(f.production, "@prisma/client/package.json", JSON.stringify({ name: "@prisma/client" }));
  put(f.production, "@prisma/client/default.js", "unused @prisma/client entry");
  put(f.production, "@prisma/client/runtime/query_compiler_fast_bg.postgresql.wasm-base64.mjs", "unused @prisma/client runtime");
  put(f.production, "@prisma/client/runtime/query_compiler_fast_bg.sqlserver.wasm-base64.mjs", "sqlserver bloat");
  put(f.production, "@prisma/client/runtime/client.mjs.map", "sourcemap bloat");
  put(f.production, "@prisma/client-runtime-utils/package.json", JSON.stringify({ name: "@prisma/client-runtime-utils" }));
  put(f.production, "@prisma/client-runtime-utils/dist/index.js", "required runtime utils");
  put(f.production, "@prisma/get-platform/package.json", JSON.stringify({ name: "@prisma/get-platform" }));
  put(f.production, "@prisma/get-platform/dist/index.js", "required get-platform");
  put(f.production, "@prisma/get-platform/dist/test-utils/getTestClient.js", "test-utils bloat");
  put(f.production, "effect/package.json", JSON.stringify({ name: "effect" }));
  put(f.production, "effect/dist/cjs/index.js", "required effect cjs");
  put(f.production, "effect/dist/esm/Effect.js", "unused effect esm");
  put(f.production, "effect/src/Effect.ts", "effect src bloat");
  put(f.production, "@prisma/dev/package.json", JSON.stringify({ name: "@prisma/dev", dependencies: { "@electric-sql/pglite": "1" } }));
  put(f.production, "@prisma/dev/dist/internal/state.cjs", "state helper");
  put(f.production, "@prisma/dev/dist/runtime-assets/pglite.wasm", "pglite bloat");
  put(f.production, "@electric-sql/pglite/package.json", JSON.stringify({ name: "@electric-sql/pglite" }));
  put(f.production, "@electric-sql/pglite/index.js", "pglite bloat");
  put(f.production, "@prisma/studio-core/package.json", JSON.stringify({ name: "@prisma/studio-core", dependencies: { elkjs: "1" } }));
  put(f.production, "@prisma/studio-core/dist/data/bff/index.cjs", "bff helper");
  put(f.production, "@prisma/studio-core/dist/ui/index.cjs", "studio ui bloat");
  put(f.production, "@prisma/studio-core/dist/metafile-cjs.json", "metafile bloat");
  put(f.production, "elkjs/package.json", JSON.stringify({ name: "elkjs" }));
  put(f.production, "elkjs/lib/elk.js", "elk bloat");
  put(f.production, "mysql2/package.json", JSON.stringify({ name: "mysql2" }));
  put(f.production, "mysql2/index.js", "mysql2 bloat");

  // Minimal appRoot with operator CLI graph and static/public/prisma/entrypoint.
  put(
    appRoot,
    "package.json",
    JSON.stringify({
      scripts: {
        "admin:create": "tsx scripts/cli.ts",
        "identity:reconcile": "tsx scripts/cli.ts",
        recovery: "tsx scripts/cli.ts",
      },
      dependencies: { tsx: "1" },
    }),
  );
  put(appRoot, "tsconfig.json", "{}");
  put(appRoot, "prisma.config.ts", "export default {};\n");
  put(appRoot, "entrypoint.sh", "#!/bin/sh\nexec node server.js\n");
  put(appRoot, ".next/static/chunks/main.js", "static chunk");
  put(appRoot, "public/fonts/qr.otf", "canonical font");
  mkdirSync(path.join(appRoot, "public/empty-app-dir"), { recursive: true });
  put(appRoot, "generated/prisma/index.js", "generated client");
  put(appRoot, "generated/prisma/default.js", "node default shim");
  put(appRoot, "generated/prisma/client.js", "node client shim");
  put(appRoot, "generated/prisma/runtime/client.js", "generated runtime client");
  put(appRoot, "generated/prisma/query_compiler_fast_bg.js", "generated query compiler js");
  put(appRoot, "generated/prisma/query_compiler_fast_bg.wasm-base64.js", "generated query compiler base64");
  put(appRoot, "generated/prisma/package.json", JSON.stringify({ name: "prisma-client" }));
  put(appRoot, "generated/prisma/schema.prisma", "datasource db {}\n");
  put(appRoot, "generated/prisma/client.d.ts", "generated decl");
  put(appRoot, "generated/prisma/runtime/client.d.ts", "generated runtime decl");
  put(appRoot, "generated/prisma/query_compiler_fast_bg.wasm", "unused raw wasm");
  put(appRoot, "generated/prisma/index-browser.js", "browser variant");
  put(appRoot, "generated/prisma/wasm-edge-light-loader.mjs", "edge loader");
  put(appRoot, "generated/prisma/wasm-worker-loader.mjs", "worker loader");
  put(appRoot, "generated/prisma/runtime/index-browser.js", "runtime browser variant");
  put(appRoot, "generated/prisma/runtime/wasm-compiler-edge.js", "runtime edge compiler");
  put(appRoot, "prisma/schema.prisma", "datasource db {}\n");
  put(appRoot, "scripts/cli.ts", 'import "../src/server/helper";\n');
  put(appRoot, "src/server/helper.ts", "export const ok = true;\n");

  const result = assembleRuntime(f.standalone, f.production, f.output, { appRoot });

  // Traced slim next/geist/pdfkit/fontkit Node runtimes retained without bloat.
  assert.equal(existsSync(path.join(result.dependenciesPath, "next/dist/server/index.js")), true);
  assert.equal(existsSync(path.join(result.dependenciesPath, "next/dist/compiled/webpack/bundle.js")), false);
  assert.equal(existsSync(path.join(result.dependenciesPath, "geist/dist/fonts/Geist-Regular.ttf")), true);
  assert.equal(existsSync(path.join(result.dependenciesPath, "pdfkit/js/pdfkit.js")), true);
  assert.equal(existsSync(path.join(result.dependenciesPath, "pdfkit/js/pdfkit.node.mjs")), true);
  assert.equal(existsSync(path.join(result.dependenciesPath, "pdfkit/js/standard-fonts/Helvetica.afm")), true);
  assert.equal(existsSync(path.join(result.dependenciesPath, "fontkit/dist/main.cjs")), true);
  assert.equal(existsSync(path.join(result.dependenciesPath, "fontkit/dist/module.mjs")), true);
  // Required Prisma/CLI files retained.
  assert.equal(existsSync(path.join(result.dependenciesPath, "tsx/dist/cli.mjs")), true);
  assert.equal(existsSync(path.join(result.dependenciesPath, "esbuild/lib/main.js")), true);
  assert.equal(existsSync(path.join(result.dependenciesPath, "prisma/build/index.js")), true);
  assert.equal(existsSync(path.join(result.dependenciesPath, "prisma/build/prisma_schema_build_bg.wasm")), true);
  assert.equal(existsSync(path.join(result.dependenciesPath, "@prisma/client-runtime-utils/dist/index.js")), true);
  assert.equal(existsSync(path.join(result.dependenciesPath, "@prisma/get-platform/dist/index.js")), true);
  assert.equal(existsSync(path.join(result.dependenciesPath, "effect/dist/cjs/index.js")), true);
  assert.equal(existsSync(path.join(result.dependenciesPath, "@prisma/dev/dist/internal/state.cjs")), true);
  assert.equal(existsSync(path.join(result.dependenciesPath, "@prisma/studio-core/dist/data/bff/index.cjs")), true);
  // Bloat removed from dependencies.
  for (const pruned of [
    "@next/swc-linux-x64-musl/next-swc.node",
    "html-to-image/index.js",
    "tsx/dist/cli.d.ts",
    "prisma/build/schema_engine_bg.wasm",
    "prisma/build/query_compiler_fast_bg.postgresql.wasm",
    "prisma/build/query_compiler_small_bg.postgresql.mjs",
    "prisma/build/query_compiler_fast_bg.mysql.wasm",
    "prisma/build/studio.js",
    "@prisma/client/default.js",
    "@prisma/client/runtime/query_compiler_fast_bg.postgresql.wasm-base64.mjs",
    "@prisma/client/runtime/query_compiler_fast_bg.sqlserver.wasm-base64.mjs",
    "@prisma/client/runtime/client.mjs.map",
    "@prisma/get-platform/dist/test-utils/getTestClient.js",
    "effect/dist/esm/Effect.js",
    "effect/src/Effect.ts",
    "pdfkit/js/pdfkit.browser.js",
    "pdfkit/js/pdfkit.standalone.js",
    "pdfkit/js/pdfkit.old.js",
    "fontkit/dist/browser.cjs",
    "fontkit/dist/browser-module.mjs",
    "@prisma/dev/dist/runtime-assets/pglite.wasm",
    "@electric-sql/pglite/index.js",
    "@prisma/studio-core/dist/ui/index.cjs",
    "@prisma/studio-core/dist/metafile-cjs.json",
    "elkjs/lib/elk.js",
    "mysql2/index.js",
  ]) {
    assert.equal(existsSync(path.join(result.dependenciesPath, pruned)), false, `Expected ${pruned} to be pruned`);
  }
  // Consolidated app retains Node generated/prisma runtime files and prunes non-runtime variants (including standalone-traced ones).
  assert.equal(readFileSync(path.join(result.appPath, "public/fonts/qr.otf"), "utf8"), "canonical font");
  assert.equal(existsSync(path.join(result.appPath, "public/empty-app-dir")), true);
  assert.equal(existsSync(path.join(result.appPath, ".next/static/chunks/main.js")), true);
  for (const retainedGenerated of [
    "generated/prisma/index.js",
    "generated/prisma/default.js",
    "generated/prisma/client.js",
    "generated/prisma/runtime/client.js",
    "generated/prisma/query_compiler_fast_bg.js",
    "generated/prisma/query_compiler_fast_bg.wasm-base64.js",
    "generated/prisma/package.json",
    "generated/prisma/schema.prisma",
  ]) {
    assert.equal(existsSync(path.join(result.appPath, retainedGenerated)), true, `Expected ${retainedGenerated} to be retained`);
  }
  for (const prunedGenerated of [
    "generated/prisma/index.d.ts",
    "generated/prisma/client.d.ts",
    "generated/prisma/runtime/client.d.ts",
    "generated/prisma/query_compiler_fast_bg.wasm",
    "generated/prisma/edge.js",
    "generated/prisma/index-browser.js",
    "generated/prisma/wasm-edge-light-loader.mjs",
    "generated/prisma/wasm-worker-loader.mjs",
    "generated/prisma/runtime/index-browser.js",
    "generated/prisma/runtime/wasm-compiler-edge.js",
  ]) {
    assert.equal(existsSync(path.join(result.appPath, prunedGenerated)), false, `Expected ${prunedGenerated} to be pruned`);
  }
  assert.equal(existsSync(path.join(result.appPath, "scripts/cli.ts")), true);
  assert.equal(existsSync(path.join(result.appPath, "src/server/helper.ts")), true);
  assert.equal(existsSync(path.join(result.appPath, "entrypoint.sh")), true);
  if (process.platform !== "win32") {
    assert.equal(lstatSync(path.join(result.appPath, "entrypoint.sh")).mode & 0o777, 0o755);
  }

  // Predicate checks: allow only explicitly pruned bloat, never required runtime modules.
  assert.equal(isExcludedRuntimePackage("@next/swc-linux-x64-musl"), true);
  assert.equal(isExcludedRuntimePackage("@prisma/client"), true);
  assert.equal(isExcludedRuntimePackage("@prisma/client-runtime-utils"), false);
  assert.equal(isExcludedRuntimePackage("@prisma/studio-core"), false);
  assert.equal(isPrunedRuntimeNodeModuleFile("effect/src/Effect.ts"), true);
  assert.equal(isPrunedRuntimeNodeModuleFile("effect/dist/esm/Effect.js"), true);
  assert.equal(isPrunedRuntimeNodeModuleFile("effect/dist/cjs/index.js"), false);
  assert.equal(isPrunedRuntimeNodeModuleFile("prisma/build/schema_engine_bg.wasm"), true);
  assert.equal(isPrunedRuntimeNodeModuleFile("prisma/build/query_compiler_fast_bg.postgresql.wasm"), true);
  assert.equal(isPrunedRuntimeNodeModuleFile("prisma/build/prisma_schema_build_bg.wasm"), false);
  assert.equal(isPrunedRuntimeNodeModuleFile("@prisma/get-platform/dist/test-utils/index.js"), true);
  assert.equal(isPrunedRuntimeNodeModuleFile("@prisma/get-platform/dist/index.js"), false);
  assert.equal(isPrunedRuntimeNodeModuleFile("pdfkit/js/pdfkit.browser.js"), true);
  assert.equal(isPrunedRuntimeNodeModuleFile("pdfkit/js/pdfkit.js"), false);
  assert.equal(isPrunedRuntimeNodeModuleFile("pdfkit/js/pdfkit.node.mjs"), false);
  assert.equal(isPrunedRuntimeNodeModuleFile("pdfkit/js/standard-fonts/Helvetica.afm"), false);
  assert.equal(isPrunedRuntimeNodeModuleFile("fontkit/dist/browser.cjs"), true);
  assert.equal(isPrunedRuntimeNodeModuleFile("fontkit/dist/main.cjs"), false);
  assert.equal(isPrunedRuntimeNodeModuleFile("fontkit/dist/module.mjs"), false);
  assert.equal(isPrunedGeneratedPrismaFile("generated/prisma/index.d.ts"), true);
  assert.equal(isPrunedGeneratedPrismaFile("generated/prisma/query_compiler_fast_bg.wasm"), true);
  assert.equal(isPrunedGeneratedPrismaFile("generated/prisma/edge.js"), true);
  assert.equal(isPrunedGeneratedPrismaFile("generated/prisma/index.js"), false);
  assert.equal(isPrunedGeneratedPrismaFile("generated/prisma/runtime/client.js"), false);
  assert.equal(isPrunedGeneratedPrismaFile("generated/prisma/query_compiler_fast_bg.wasm-base64.js"), false);
  assert.equal(isPrunedGeneratedPrismaFile("generated/prisma/schema.prisma"), false);
  assert.equal(isPrunedGeneratedPrismaFile("generated/other.d.ts"), false);
  assert.equal(isAllowlistedRemovedRuntimePath("node_modules/elkjs/lib/elk.js"), true);
  assert.equal(isAllowlistedRemovedRuntimePath("node_modules/@types"), true);
  assert.equal(isAllowlistedRemovedRuntimePath("node_modules/tsx/dist/cli.d.ts"), true);
  assert.equal(
    isAllowlistedRemovedRuntimePath("node_modules/@prisma/client/runtime/query_compiler_fast_bg.mysql.wasm"),
    true,
  );
  assert.equal(isAllowlistedRemovedRuntimePath("node_modules/@prisma/client/default.js"), true);
  assert.equal(isAllowlistedRemovedRuntimePath("node_modules/@prisma/client-runtime-utils/dist/index.js"), false);
  assert.equal(isAllowlistedRemovedRuntimePath("generated/prisma/index.d.ts"), true);
  assert.equal(isAllowlistedRemovedRuntimePath("generated/prisma/query_compiler_fast_bg.wasm"), true);
  assert.equal(isAllowlistedRemovedRuntimePath("generated/prisma/runtime/wasm-compiler-edge.js"), true);
  assert.equal(isAllowlistedRemovedRuntimePath("generated/prisma/index.js"), false);
  assert.equal(isAllowlistedRemovedRuntimePath("generated/prisma/runtime/client.js"), false);
  assert.equal(isAllowlistedRemovedRuntimePath("generated/prisma/query_compiler_fast_bg.wasm-base64.js"), false);
  assert.equal(isAllowlistedRemovedRuntimePath("generated/other.d.ts"), false);
  assert.equal(isAllowlistedRemovedRuntimePath("node_modules/pg/lib/index.js"), false);
  assert.equal(isAllowlistedRemovedRuntimePath("node_modules/prisma/build/prisma_schema_build_bg.wasm"), false);
  assert.equal(isAllowlistedRemovedRuntimePath("node_modules/tsx/dist/cli.mjs"), false);
  assert.equal(isAllowlistedRemovedRuntimePath("node_modules/next/dist/server/index.js"), false);
  assert.equal(isAllowlistedRemovedRuntimePath("node_modules/"), false);
  assert.equal(isAllowlistedRemovedRuntimePath("server.js"), false);
});

test("consolidated --app-root mode normalizes dependency mtimes to epoch across rebuilds without mutating sources", (t) => {
  const buildRun = (label, timestampMs) => {
    const f = fixture(t);
    const appRoot = path.join(f.directory, `app-root-${label}`);
    mkdirSync(appRoot);
    put(f.standalone, "server.js", "server");
    put(f.standalone, "node_modules/next/dist/server/index.js", "slim next runtime");
    put(f.production, "tsx/package.json", JSON.stringify({ name: "tsx" }));
    put(f.production, "tsx/dist/cli.mjs", "tsx cli");
    put(f.production, "pg/package.json", JSON.stringify({ name: "pg" }));
    put(f.production, "pg/lib/nested/client.js", "pg client");
    mkdirSync(path.join(f.production, ".bin"), { recursive: true });
    let hasSymlink = true;
    try {
      symlinkSync(
        "../tsx/dist/cli.mjs",
        path.join(f.production, ".bin", "tsx"),
        "file",
      );
    } catch (error) {
      if (!["EPERM", "EACCES", "ENOSYS"].includes(error.code)) throw error;
      hasSymlink = false;
    }

    put(
      appRoot,
      "package.json",
      JSON.stringify({
        scripts: {
          "admin:create": "tsx scripts/cli.ts",
          "identity:reconcile": "tsx scripts/cli.ts",
          recovery: "tsx scripts/cli.ts",
        },
        dependencies: { tsx: "1", pg: "1" },
      }),
    );
    put(appRoot, "tsconfig.json", "{}");
    put(appRoot, "prisma.config.ts", "export default {};\n");
    put(appRoot, "entrypoint.sh", "#!/bin/sh\nexec node server.js\n");
    put(appRoot, ".next/static/chunks/main.js", "static chunk");
    put(appRoot, "public/icon.png", "icon");
    put(appRoot, "generated/prisma/index.js", "generated client");
    put(appRoot, "prisma/schema.prisma", "datasource db {}\n");
    put(appRoot, "scripts/cli.ts", 'import "pg";\n');

    // Stamp distinct wall-clock timestamps across every source file, symlink, and nested directory.
    const stamp = new Date(timestampMs);
    const stampTree = (rootDir) => {
      const dirs = [];
      const walk = (dir) => {
        dirs.push(dir);
        for (const name of readdirSync(dir)) {
          const full = path.join(dir, name);
          const meta = lstatSync(full);
          if (meta.isDirectory()) {
            walk(full);
          } else if (meta.isSymbolicLink()) {
            lutimesSync(full, stamp, stamp);
          } else {
            utimesSync(full, stamp, stamp);
          }
        }
      };
      walk(rootDir);
      for (const dir of dirs.reverse()) {
        utimesSync(dir, stamp, stamp);
      }
    };
    stampTree(f.standalone);
    stampTree(f.production);

    const standaloneBefore = inventory(f.standalone);
    const productionBefore = inventory(f.production);
    const result = assembleRuntime(f.standalone, f.production, f.output, { appRoot });

    // Source metadata must remain completely untouched (no linkSync or source utimes).
    assert.deepEqual(inventory(f.standalone), standaloneBefore);
    assert.deepEqual(inventory(f.production), productionBefore);
    return { depsInventory: inventory(result.dependenciesPath), hasSymlink };
  };

  const first = buildRun("a", 1_700_000_000_000);
  const second = buildRun("b", 1_750_000_000_000);
  assert.deepEqual(first.depsInventory, second.depsInventory);
  assert.ok(first.depsInventory.length > 0);
  for (const entry of first.depsInventory) {
    assert.equal(
      entry.mtime,
      0,
      `Expected epoch mtime=0 on ${entry.relative || "<root>"} (${entry.type}), got ${entry.mtime}`,
    );
  }
  if (first.hasSymlink) {
    const binLink = first.depsInventory.find(
      (entry) => entry.relative === path.join(".bin", "tsx"),
    );
    assert.equal(binLink?.type, "symlink");
    assert.equal(binLink?.value.replace(/\\/g, "/"), "../tsx/dist/cli.mjs");
    assert.equal(binLink?.mtime, 0);
  }
});
