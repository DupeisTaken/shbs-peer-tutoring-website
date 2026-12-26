import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  REQUIRED_GENERATED_FILES,
  acquireGenerationLock,
  computePrismaGenFingerprint,
  runPrismaGenerateIfNeeded,
} from "./prisma-generate-if-needed.mjs";

function makeFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shbs-prisma-gen-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(dir, "prisma"), { recursive: true });
  fs.mkdirSync(path.join(dir, "src", "server"), { recursive: true });
  fs.mkdirSync(path.join(dir, "node_modules", "prisma", "build"), {
    recursive: true,
  });
  fs.mkdirSync(path.join(dir, "node_modules", "@prisma", "client"), {
    recursive: true,
  });

  fs.writeFileSync(
    path.join(dir, "prisma", "schema.prisma"),
    "model A { id String @id }\n",
  );
  fs.writeFileSync(path.join(dir, "prisma.config.ts"), "export default {};\n");
  fs.writeFileSync(
    path.join(dir, "src", "server", "database-url.ts"),
    "export const x = 1;\n",
  );
  fs.writeFileSync(
    path.join(dir, "node_modules", "prisma", "package.json"),
    JSON.stringify({ version: "7.10.0" }),
  );
  fs.writeFileSync(
    path.join(dir, "node_modules", "prisma", "build", "index.js"),
    "// stub cli\n",
  );
  fs.writeFileSync(
    path.join(dir, "node_modules", "@prisma", "client", "package.json"),
    JSON.stringify({ version: "7.8.0" }),
  );
  return dir;
}

function writeFakeGeneratedArtifacts(root, tag = "v1") {
  const schemaText = fs.readFileSync(
    path.join(root, "prisma", "schema.prisma"),
    "utf8",
  );
  for (const rel of REQUIRED_GENERATED_FILES) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const body = rel.endsWith("schema.prisma")
      ? schemaText
      : rel.endsWith(".json")
        ? JSON.stringify({ name: "prisma-client", tag })
        : `// ${rel} ${tag}\n`;
    fs.writeFileSync(abs, body, "utf8");
  }
}

test("generates once, skips when unchanged, and writes stamp outside generated/", (t) => {
  const root = makeFixture(t);
  let calls = 0;
  const runGenerate = (cwd) => {
    calls += 1;
    writeFakeGeneratedArtifacts(cwd, `run-${calls}`);
    return 0;
  };

  const first = runPrismaGenerateIfNeeded({ root, runGenerate });
  assert.equal(first.status, "generated");
  assert.equal(calls, 1);
  assert.equal(
    fs.existsSync(path.join(root, ".validation", "prisma-gen-stamp.json")),
    true,
  );
  assert.equal(
    fs.existsSync(path.join(root, "generated", "prisma", ".prisma-gen-stamp")),
    false,
  );
  assert.equal(
    fs.existsSync(path.join(root, ".validation", "prisma-gen.lock")),
    false,
  );

  const second = runPrismaGenerateIfNeeded({ root, runGenerate });
  assert.equal(second.status, "skipped");
  assert.equal(calls, 1);

  const forced = runPrismaGenerateIfNeeded({ root, force: true, runGenerate });
  assert.equal(forced.status, "generated");
  assert.equal(calls, 2);
});

test("detects external regeneration, missing runtime client.d.ts, and mid-generation schema drift", (t) => {
  const root = makeFixture(t);
  let calls = 0;
  const runGenerate = (cwd) => {
    calls += 1;
    writeFakeGeneratedArtifacts(cwd, `gen-${calls}`);
    return 0;
  };

  const first = runPrismaGenerateIfNeeded({ root, runGenerate });
  assert.equal(calls, 1);

  // External regeneration leaves input matching A while output represents B.
  writeFakeGeneratedArtifacts(root, "external-schema-b");
  const checkExternal = runPrismaGenerateIfNeeded({ root, checkOnly: true });
  assert.equal(checkExternal.status, "stale");
  assert.equal(checkExternal.reason, "output_changed");

  const regenerated = runPrismaGenerateIfNeeded({ root, runGenerate });
  assert.equal(regenerated.status, "generated");
  assert.equal(calls, 2);

  // Missing runtime/client.d.ts must invalidate freshness.
  fs.unlinkSync(
    path.join(root, "generated", "prisma", "runtime", "client.d.ts"),
  );
  const checkMissingDts = runPrismaGenerateIfNeeded({ root, checkOnly: true });
  assert.equal(checkMissingDts.status, "stale");
  assert.equal(checkMissingDts.reason, "missing_artifacts");

  const rebuilt = runPrismaGenerateIfNeeded({ root, runGenerate });
  assert.equal(rebuilt.status, "generated");
  assert.equal(calls, 3);

  // Mid-generation input mutation triggers retry and refuses to stamp mismatched I/O.
  const schemaPath = path.join(root, "prisma", "schema.prisma");
  const originalSchema = fs.readFileSync(schemaPath, "utf8");
  let driftCalls = 0;
  const driftRes = runPrismaGenerateIfNeeded({
    root,
    force: true,
    runGenerate: (cwd) => {
      driftCalls += 1;
      if (driftCalls === 1) {
        fs.writeFileSync(schemaPath, "model B { id String @id }\n");
      }
      writeFakeGeneratedArtifacts(cwd, `drift-${driftCalls}`);
      return 0;
    },
  });
  assert.equal(driftCalls, 2);
  assert.equal(driftRes.status, "generated");
  assert.equal(driftRes.hash, computePrismaGenFingerprint(root).hash);
  // Restoring original schema A must NOT skip against B's stamped output.
  fs.writeFileSync(schemaPath, originalSchema);
  const afterRestore = runPrismaGenerateIfNeeded({ root, checkOnly: true });
  assert.equal(afterRestore.status, "stale");
  assert.equal(afterRestore.reason, "fingerprint_changed");
  assert.notEqual(computePrismaGenFingerprint(root).hash, driftRes.hash);

  // A failed forced generation must not overwrite the saved stamp or leak lockfile.
  const stampBefore = fs.readFileSync(
    path.join(root, ".validation", "prisma-gen-stamp.json"),
    "utf8",
  );
  const failed = runPrismaGenerateIfNeeded({
    root,
    force: true,
    runGenerate: () => 2,
  });
  assert.equal(failed.status, "failed");
  assert.equal(failed.exitCode, 2);
  assert.equal(
    fs.readFileSync(
      path.join(root, ".validation", "prisma-gen-stamp.json"),
      "utf8",
    ),
    stampBefore,
  );
  assert.equal(
    fs.existsSync(path.join(root, ".validation", "prisma-gen.lock")),
    false,
  );
  assert.notEqual(first.hash, driftRes.hash);
});

test("exhaustively refuses linked generated/prisma, .validation, or linked runtime artifact even when index.js is missing", (t) => {
  const root = makeFixture(t);
  const externalDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "shbs-prisma-ext-"),
  );
  t.after(() => fs.rmSync(externalDir, { recursive: true, force: true }));

  const dirLinkType = process.platform === "win32" ? "junction" : "dir";

  // 1. Linked generated/prisma directory
  fs.mkdirSync(path.join(root, "generated"), { recursive: true });
  fs.symlinkSync(
    externalDir,
    path.join(root, "generated", "prisma"),
    dirLinkType,
  );
  assert.throws(
    () =>
      runPrismaGenerateIfNeeded({
        root,
        runGenerate: () =>
          assert.fail("must not invoke generator through link"),
      }),
    /symlink or junction/i,
  );
  fs.rmSync(path.join(root, "generated", "prisma"), {
    recursive: true,
    force: true,
  });

  // 2. Linked .validation directory
  fs.symlinkSync(externalDir, path.join(root, ".validation"), dirLinkType);
  assert.throws(
    () =>
      runPrismaGenerateIfNeeded({
        root,
        runGenerate: () =>
          assert.fail("must not read/write linked .validation"),
      }),
    /symlink or junction/i,
  );
  fs.rmSync(path.join(root, ".validation"), { recursive: true, force: true });

  // 3. Linked runtime/client.js MUST be rejected BEFORE generation even when index.js is missing.
  writeFakeGeneratedArtifacts(root, "linked-runtime");
  fs.unlinkSync(path.join(root, "generated", "prisma", "index.js"));
  fs.unlinkSync(path.join(root, "generated", "prisma", "runtime", "client.js"));
  const targetFile = path.join(externalDir, "fake-client.js");
  fs.writeFileSync(targetFile, "module.exports = {};\n", "utf8");
  let createdFileSymlink = false;
  try {
    fs.symlinkSync(
      targetFile,
      path.join(root, "generated", "prisma", "runtime", "client.js"),
      "file",
    );
    createdFileSymlink = true;
  } catch (error) {
    if (!(
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "EPERM"
    )) {
      throw error;
    }
  }
  if (createdFileSymlink) {
    assert.throws(
      () =>
        runPrismaGenerateIfNeeded({
          root,
          runGenerate: () =>
            assert.fail(
              "must not invoke generator when runtime/client.js is a symlink",
            ),
        }),
      /symlink/i,
    );
  }
});

test("acquireGenerationLock preserves live old locks, recovers dead/aged-malformed locks, and verifies token on release", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "shbs-prisma-lock-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const lockPath = path.join(root, ".validation", "prisma-gen.lock");
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  // 1. A lock older than 120s owned by a LIVE process must NEVER be stolen.
  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: 424242, token: "live-owner", createdAt: 1 }),
    "utf8",
  );
  const oldTime = new Date(Date.now() - 300_000);
  fs.utimesSync(lockPath, oldTime, oldTime);
  assert.throws(
    () =>
      acquireGenerationLock(lockPath, {
        lockWaitMs: 60,
        malformedLockGraceMs: 10,
        isAlive: (pid) => pid === 424242,
      }),
    /Timed out waiting for Prisma generation lock/i,
  );
  assert.match(fs.readFileSync(lockPath, "utf8"), /live-owner/);

  // 2. Once that owner is dead, the lock is cleanly reclaimed.
  const releaseDead = acquireGenerationLock(lockPath, {
    lockWaitMs: 200,
    malformedLockGraceMs: 10,
    isAlive: () => false,
  });
  // Overwrite lock with another owner's token to confirm release checks ownership.
  fs.writeFileSync(
    lockPath,
    JSON.stringify({
      pid: 999999,
      token: "successor-token",
      createdAt: Date.now(),
    }),
    "utf8",
  );
  releaseDead();
  assert.match(fs.readFileSync(lockPath, "utf8"), /successor-token/);

  // 3. Aged truncated/malformed lock recovers after malformedLockGraceMs.
  fs.writeFileSync(lockPath, "{truncated", "utf8");
  fs.utimesSync(lockPath, oldTime, oldTime);
  const releaseMalformed = acquireGenerationLock(lockPath, {
    lockWaitMs: 200,
    malformedLockGraceMs: 10,
    isAlive: () => true,
  });
  releaseMalformed();
  assert.equal(fs.existsSync(lockPath), false);
});

test("runPrismaGenerateIfNeeded detects A -> B -> A schema revert during generation", (t) => {
  const root = makeFixture(t);
  const schemaPath = path.join(root, "prisma", "schema.prisma");
  const schemaA = fs.readFileSync(schemaPath, "utf8");
  let attempts = 0;

  assert.throws(
    () =>
      runPrismaGenerateIfNeeded({
        root,
        runGenerate: () => {
          attempts += 1;
          // Mutate A -> B, generate artifacts from B, then revert back to A before returning.
          fs.writeFileSync(
            schemaPath,
            `${schemaA}\nmodel B { id Int @id }\n`,
            "utf8",
          );
          writeFakeGeneratedArtifacts(root, `from-schema-b-${attempts}`);
          const bump = new Date(Date.now() + attempts * 1000);
          fs.writeFileSync(schemaPath, schemaA, "utf8");
          fs.utimesSync(schemaPath, bump, bump);
          return 0;
        },
      }),
    /inputs changed during generation/i,
  );
  assert.equal(attempts, 2);
  assert.equal(
    fs.existsSync(path.join(root, ".validation", "prisma-gen-stamp.json")),
    false,
  );
});
