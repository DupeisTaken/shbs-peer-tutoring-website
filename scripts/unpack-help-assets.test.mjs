import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import {
  ARCHIVE_NAME,
  CHECKSUM_NAME,
  isAllowedHelpTarEntry,
  unpackHelpAssets,
  unpackHelpAssetsWithFallback,
  validateRepositoryName,
  validateTarListing,
} from "./unpack-help-assets.mjs";

const scriptPath = path.resolve(import.meta.dirname, "unpack-help-assets.mjs");

test("validateTarListing rejects space-in-path tar allowlist bypasses, leading/trailing spaces, tabs, and control characters", () => {
  // Primary regression for #1157: space-delimited path ending with an allowed suffix
  assert.throws(
    () =>
      validateTarListing(
        [
          "-rw-r--r-- runner/runner 120 2026-11-23 00:00 scripts/arbitrary.mjs docs/guides/help/captures.json",
          "-rw-r--r-- runner/runner 120 2026-11-23 00:00 docs/guides/help/captures.json",
        ].join("\n"),
      ),
    /Disallowed path/,
  );

  // BSD tar format with space-in-path bypass
  assert.throws(
    () =>
      validateTarListing(
        [
          "-rw-r--r--  0 runner runner    120 Nov 23 00:00 scripts/arbitrary.mjs docs/guides/help/captures.json",
          "-rw-r--r--  0 runner runner    120 Nov 23 00:00 docs/guides/help/captures.json",
        ].join("\n"),
      ),
    /Disallowed path/,
  );

  // Leading space before an allowed filename (two spaces after timestamp)
  assert.throws(
    () =>
      validateTarListing(
        "-rw-r--r-- runner/runner 120 2026-11-23 00:00  docs/guides/help/captures.json",
      ),
    /Disallowed path/,
  );

  // Trailing space after an allowed filename
  assert.throws(
    () =>
      validateTarListing(
        "-rw-r--r-- runner/runner 120 2026-11-23 00:00 docs/guides/help/captures.json ",
      ),
    /Disallowed path/,
  );

  // Tabs, CR, ESC, and DEL control characters
  for (const badChar of ["\t", "\r", "\x1b", "\x7f", "\x01"]) {
    assert.throws(
      () =>
        validateTarListing(
          `-rw-r--r-- runner/runner 120 2026-11-23 00:00 docs/guides/help/captures.json${badChar}`,
        ),
      /Disallowed/,
    );
    assert.equal(isAllowedHelpTarEntry(`docs/guides/help/captures.json${badChar}`), false);
  }

  // POSIX tar emits LF-terminated lines, so a filename ending in \r appears as ...\r\n
  // and must be rejected when stripCrLf is false (default on POSIX/Linux CI).
  assert.throws(
    () =>
      validateTarListing(
        "-rw-r--r-- runner/runner 120 2026-11-23 00:00 docs/guides/help/captures.json\r\n",
        "docs/guides/help/captures.json\r\n",
        { stripCrLf: false },
      ),
    /Disallowed control character/,
  );

  // Embedded blank line (e.g., from newline in entry name)
  assert.throws(
    () =>
      validateTarListing(
        [
          "-rw-r--r-- runner/runner 120 2026-11-23 00:00 docs/guides/help/captures.json",
          "",
          "-rw-r--r-- runner/runner 400 2026-11-23 00:00 docs/guides/help/assets/sample-1.en.jpg",
        ].join("\n"),
      ),
    /Disallowed control character or blank line/,
  );
});

test("validateTarListing rejects symlinks, hardlinks, devices, traversal, type mismatches, and plain-listing mismatches", () => {
  for (const badTypeLine of [
    "lrwxrwxrwx runner/runner 0 2026-11-23 00:00 docs/guides/help/captures.json -> /etc/passwd",
    "hrw-r--r-- runner/runner 0 2026-11-23 00:00 docs/guides/help/captures.json link to /etc/passwd",
    "crw-r--r-- root/root 1,3 2026-11-23 00:00 docs/guides/help/captures.json",
    "brw-r--r-- root/root 8,0 2026-11-23 00:00 docs/guides/help/captures.json",
    "prw-r--r-- runner/runner 0 2026-11-23 00:00 docs/guides/help/captures.json",
  ]) {
    assert.throws(() => validateTarListing(badTypeLine), /Disallowed tar entry type/);
  }

  for (const badPathLine of [
    "-rw-r--r-- runner/runner 12 2026-11-23 00:00 ../captures.json",
    "-rw-r--r-- runner/runner 12 2026-11-23 00:00 /docs/guides/help/captures.json",
    "-rw-r--r-- runner/runner 12 2026-11-23 00:00 docs\\guides\\help\\captures.json",
    "-rw-r--r-- runner/runner 12 2026-11-23 00:00 docs/guides/help/assets",
    "drwxr-xr-x runner/runner 0 2026-11-23 00:00 docs/guides/help/captures.json",
  ]) {
    assert.throws(() => validateTarListing(badPathLine), /Disallowed path/);
  }

  // Valid BSD and GNU listings with matching plain `tar -tzf` cross-check
  const gnuVerbose = [
    "drwxr-xr-x runner/runner 0 2026-11-23 00:00 docs/guides/help/assets/",
    "-rw-r--r-- runner/runner 120 2026-11-23 00:00 docs/guides/help/captures.json",
    "-rw-r--r-- runner/runner 400 2026-11-23 00:00 docs/guides/help/assets/sample-1.en.jpg",
  ].join("\n");
  const plain = [
    "docs/guides/help/assets/",
    "docs/guides/help/captures.json",
    "docs/guides/help/assets/sample-1.en.jpg",
  ].join("\n");
  assert.deepEqual(validateTarListing(gnuVerbose, plain), [
    "docs/guides/help/captures.json",
    "docs/guides/help/assets/sample-1.en.jpg",
  ]);

  // Mismatched plain listing count or entry name must fail closed
  assert.throws(
    () => validateTarListing(gnuVerbose, "docs/guides/help/captures.json\n"),
    /entry count mismatch/,
  );
  assert.throws(
    () =>
      validateTarListing(
        gnuVerbose,
        [
          "docs/guides/help/assets/",
          "scripts/evil.mjs docs/guides/help/captures.json",
          "docs/guides/help/assets/sample-1.en.jpg",
        ].join("\n"),
      ),
    /Disallowed or mismatched tar entry/,
  );
});

function buildUstarTarGz(entries) {
  const chunks = [];
  for (const { name, content } of entries) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    const header = Buffer.alloc(512, 0);
    header.write(name, 0, 100, "utf8");
    header.write("0000644\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, "0")}\0`, 136, 12, "ascii");
    header.fill(0x20, 148, 156);
    header.write("0", 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    header.write("runner", 265, 32, "ascii");
    header.write("runner", 297, 32, "ascii");
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i];
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    chunks.push(header);
    if (data.length > 0) {
      chunks.push(data);
      const rem = data.length % 512;
      if (rem !== 0) chunks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(chunks));
}

test("unpackHelpAssetsWithFallback rejects a real tar archive with space-in-path entry before extraction and unpacks a valid archive", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "shbs-unpack-tar-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const jpgSha = createHash("sha256").update(jpgBytes).digest("hex");
  const capturesJson = JSON.stringify({
    screenshots: [{ file: "sample-1.en.jpg", sha256: jpgSha }],
  });

  // 1) Malicious tar containing a space-in-path filename ending with an allowed path
  const evilBytes = buildUstarTarGz([
    {
      name: "scripts/evil.mjs docs/guides/help/captures.json",
      content: "console.log('pwned');\n",
    },
    { name: "docs/guides/help/captures.json", content: capturesJson },
    { name: "docs/guides/help/assets/sample-1.en.jpg", content: jpgBytes },
  ]);
  const evilSha = createHash("sha256").update(evilBytes).digest("hex");

  const evilExtractRoot = path.join(dir, "evil-extract");
  mkdirSync(evilExtractRoot, { recursive: true });

  await assert.rejects(
    () =>
      unpackHelpAssetsWithFallback({
        env: { GITHUB_REPOSITORY: "Example/School" },
        rootDir: evilExtractRoot,
        exec: (cmd, args, opts) => {
          if (cmd === "gh") {
            const err = new Error("gh unavailable");
            err.code = "ENOENT";
            throw err;
          }
          return execFileSync(cmd, args, { encoding: "utf8", ...opts });
        },
        fetchImpl: async (url) => {
          if (url.endsWith(`/${CHECKSUM_NAME}`)) {
            return { ok: true, status: 200, text: async () => `${evilSha}  ${ARCHIVE_NAME}\n` };
          }
          if (url.endsWith(`/${ARCHIVE_NAME}`)) {
            return { ok: true, status: 200, arrayBuffer: async () => evilBytes };
          }
          return { ok: false, status: 404 };
        },
      }),
    /Disallowed/,
  );
  // Nothing may be extracted to disk when validation fails.
  assert.equal(existsSync(path.join(evilExtractRoot, "scripts")), false);
  assert.equal(existsSync(path.join(evilExtractRoot, "docs")), false);

  // 2) Valid tar archive passes both `tar -tvzf` and `tar -tzf` and verifies captures.json
  const goodSrc = path.join(dir, "good-src");
  mkdirSync(path.join(goodSrc, "docs/guides/help/assets"), { recursive: true });
  writeFileSync(path.join(goodSrc, "docs/guides/help/captures.json"), capturesJson);
  writeFileSync(path.join(goodSrc, "docs/guides/help/assets/sample-1.en.jpg"), jpgBytes);

  const goodArchive = path.join(dir, "good.tar.gz");
  execFileSync("tar", [
    "-czf",
    goodArchive,
    "-C",
    goodSrc,
    "docs/guides/help/captures.json",
    "docs/guides/help/assets",
  ]);
  const goodBytes = readFileSync(goodArchive);
  const goodSha = createHash("sha256").update(goodBytes).digest("hex");

  const goodExtractRoot = path.join(dir, "good-extract");
  mkdirSync(goodExtractRoot, { recursive: true });

  const tarCalls = [];
  const result = await unpackHelpAssetsWithFallback({
    env: { GITHUB_REPOSITORY: "Example/School" },
    rootDir: goodExtractRoot,
    exec: (cmd, args, opts) => {
      if (cmd === "gh") {
        const err = new Error("gh unavailable");
        err.code = "ENOENT";
        throw err;
      }
      if (cmd === "tar") tarCalls.push({ args, lcAll: opts?.env?.LC_ALL });
      return execFileSync(cmd, args, { encoding: "utf8", ...opts });
    },
    fetchImpl: async (url) => {
      if (url.endsWith(`/${CHECKSUM_NAME}`)) {
        return { ok: true, status: 200, text: async () => `${goodSha}  ${ARCHIVE_NAME}\n` };
      }
      if (url.endsWith(`/${ARCHIVE_NAME}`)) {
        return { ok: true, status: 200, arrayBuffer: async () => goodBytes };
      }
      return { ok: false, status: 404 };
    },
  });
  assert.deepEqual(result, { status: "unpacked", count: 1, sha: goodSha });
  assert.equal(tarCalls.length, 3);
  for (const call of tarCalls) {
    assert.equal(call.lcAll, "C", `tar ${call.args[0]} must force LC_ALL=C`);
  }
});

test("validateRepositoryName and unpack entrypoints reject malformed or traversal repo identifiers before gh or HTTPS calls", async () => {
  for (const valid of [
    "DupeisTaken/shbs-peer-tutoring-website",
    "Example/School",
    "org_1/repo.name-2",
  ]) {
    assert.equal(validateRepositoryName(valid), valid);
  }

  const invalidRepos = [
    "",
    "single-segment",
    "owner/repo/extra",
    "../repo",
    "owner/..",
    "./repo",
    "owner/.",
    "owner/repo?foo=bar",
    "owner/repo#frag",
    "https://evil.invalid/a/b",
    "owner/repo with space",
    "owner/repo\nX-Injected: 1",
    "-evil/repo",
  ];

  for (const bad of invalidRepos) {
    assert.throws(() => validateRepositoryName(bad), /Invalid GitHub repository identifier/, bad);

    if (bad.trim()) {
      let called = false;
      assert.throws(
        () =>
          unpackHelpAssets({
            env: { GITHUB_REPOSITORY: bad },
            exec: () => {
              called = true;
              return "";
            },
          }),
        /Invalid GitHub repository identifier/,
        bad,
      );
      assert.equal(called, false, `exec should not run for invalid repo: ${bad}`);

      await assert.rejects(
        () =>
          unpackHelpAssetsWithFallback({
            env: { GITHUB_REPOSITORY: bad },
            exec: () => {
              called = true;
              return "";
            },
            fetchImpl: async () => {
              called = true;
              return { ok: false, status: 404 };
            },
          }),
        /Invalid GitHub repository identifier/,
        bad,
      );
      assert.equal(called, false, `exec/fetch should not run for invalid repo: ${bad}`);
    }
  }

  // CLI --repo= rejects invalid or empty values with non-zero exit
  for (const arg of ["--repo=", "--repo=../evil", "--repo=owner/repo?x=1"]) {
    const res = spawnSync(process.execPath, [scriptPath, arg], { encoding: "utf8" });
    assert.notEqual(res.status, 0, `Expected CLI failure for ${arg}`);
    assert.match(res.stderr, /Invalid GitHub repository identifier/);
  }
});

test("HELP_ASSETS_VERIFY_ATTESTATION distinguishes absent optional release from unverified existing artifact", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "shbs-unpack-attest-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1) Absent optional release still returns missing-release even when attestation verification is enabled.
  const absent = unpackHelpAssets({
    env: {
      GITHUB_REPOSITORY: "Example/School",
      HELP_ASSETS_VERIFY_ATTESTATION: "1",
    },
    exec: () => {
      const err = new Error("release not found");
      err.stderr = "release not found";
      throw err;
    },
  });
  assert.deepEqual(absent, { status: "missing-release", count: 0 });

  // Build a real valid archive for existing-release tests.
  const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const jpgSha = createHash("sha256").update(jpgBytes).digest("hex");
  const capturesJson = JSON.stringify({
    screenshots: [{ file: "sample-1.en.jpg", sha256: jpgSha }],
  });
  const srcDir = path.join(dir, "src");
  mkdirSync(path.join(srcDir, "docs/guides/help/assets"), { recursive: true });
  writeFileSync(path.join(srcDir, "docs/guides/help/captures.json"), capturesJson);
  writeFileSync(path.join(srcDir, "docs/guides/help/assets/sample-1.en.jpg"), jpgBytes);
  const archiveFile = path.join(dir, ARCHIVE_NAME);
  execFileSync("tar", [
    "-czf",
    archiveFile,
    "-C",
    srcDir,
    "docs/guides/help/captures.json",
    "docs/guides/help/assets",
  ]);
  const archiveBytes = readFileSync(archiveFile);
  const archiveSha = createHash("sha256").update(archiveBytes).digest("hex");

  // 2) Existing release with failing attestation fails closed BEFORE extraction.
  const blockedRoot = path.join(dir, "blocked");
  mkdirSync(blockedRoot, { recursive: true });
  assert.throws(
    () =>
      unpackHelpAssets({
        env: {
          GITHUB_REPOSITORY: "Example/School",
          HELP_ASSETS_VERIFY_ATTESTATION: "1",
        },
        rootDir: blockedRoot,
        exec: (cmd, args, opts) => {
          if (cmd === "gh" && args[0] === "release" && args[1] === "view") return "{}";
          if (cmd === "gh" && args[0] === "release" && args[1] === "download") {
            const outDir = args[args.indexOf("--dir") + 1];
            writeFileSync(path.join(outDir, ARCHIVE_NAME), archiveBytes);
            writeFileSync(path.join(outDir, CHECKSUM_NAME), `${archiveSha}  ${ARCHIVE_NAME}\n`);
            return "";
          }
          if (cmd === "gh" && args[0] === "attestation" && args[1] === "verify") {
            const err = new Error("no attestations found");
            err.stderr = "no attestations found";
            throw err;
          }
          return execFileSync(cmd, args, { encoding: "utf8", ...opts });
        },
      }),
    /attestation verification failed/,
  );
  assert.equal(existsSync(path.join(blockedRoot, "docs")), false);

  // 3) Existing release with valid attestation succeeds and checks exact signer-workflow.
  const okRoot = path.join(dir, "ok");
  mkdirSync(okRoot, { recursive: true });
  let attestArgs = null;
  const ok = unpackHelpAssets({
    env: {
      GITHUB_REPOSITORY: "Example/School",
      HELP_ASSETS_VERIFY_ATTESTATION: "1",
    },
    rootDir: okRoot,
    exec: (cmd, args, opts) => {
      if (cmd === "gh" && args[0] === "release" && args[1] === "view") return "{}";
      if (cmd === "gh" && args[0] === "release" && args[1] === "download") {
        const outDir = args[args.indexOf("--dir") + 1];
        writeFileSync(path.join(outDir, ARCHIVE_NAME), archiveBytes);
        writeFileSync(path.join(outDir, CHECKSUM_NAME), `${archiveSha}  ${ARCHIVE_NAME}\n`);
        return "";
      }
      if (cmd === "gh" && args[0] === "attestation" && args[1] === "verify") {
        attestArgs = args;
        return "Verified";
      }
      return execFileSync(cmd, args, { encoding: "utf8", ...opts });
    },
  });
  assert.deepEqual(ok, {
    status: "unpacked",
    count: 1,
    sha: archiveSha,
    attestationVerified: true,
  });
  assert.ok(attestArgs);
  assert.equal(attestArgs[attestArgs.indexOf("--repo") + 1], "Example/School");
  assert.equal(
    attestArgs[attestArgs.indexOf("--signer-workflow") + 1],
    "Example/School/.github/workflows/help-assets.yml",
  );
});
