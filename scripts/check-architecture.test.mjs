import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  checkArchitecture,
  checkFileSizeBudget,
  countLines,
  findRuntimeImportCycles,
  parseArchitectureCliArgs,
  tightenSizeBudget,
  validateSizeBudget,
} from "./check-architecture.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const SCRIPT_PATH = path.resolve(import.meta.dirname, "check-architecture.mjs");

/** @param {Record<string, string>} files */
function makeFixture(t, files) {
  const dir = mkdtempSync(path.join(tmpdir(), "shbs-arch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return dir;
}

test("countLines matches newline line counts accurately", () => {
  assert.equal(countLines(""), 0);
  assert.equal(countLines("one\n"), 1);
  assert.equal(countLines("one\ntwo"), 2);
  assert.equal(countLines("one\r\ntwo\r\n"), 2);
});

test("findRuntimeImportCycles catches runtime cycles and ignores declaration-level type-only imports", (t) => {
  const dir = makeFixture(t, {
    "src/a.ts": 'import { b } from "./b"; export const a = () => b();\n',
    "src/b.ts": 'import { a } from "./a"; export const b = () => a();\n',
    "src/c.ts": 'import type { D } from "./d"; export type C = D;\n',
    "src/d.ts": 'import type { C } from "./c"; export type D = C;\n',
    "src/e.ts": 'import { f } from "~/f"; export const e = f;\n',
    "src/f.ts": "export const f = 1;\n",
  });

  const cycles = findRuntimeImportCycles(dir, [
    "src/a.ts",
    "src/b.ts",
    "src/c.ts",
    "src/d.ts",
    "src/e.ts",
    "src/f.ts",
  ]);
  assert.deepEqual(cycles, [["src/a.ts", "src/b.ts"]]);
});

test("findRuntimeImportCycles catches verbatimModuleSyntax value-import cycles and ignores lazy dynamic import()", (t) => {
  const dir = makeFixture(t, {
    "src/x.ts": 'import { type Y } from "./y"; export type X = Y;\n',
    "src/y.ts": 'export { type X } from "./x"; export type Y = string;\n',
    "src/lazy-a.ts":
      'import { lazyB } from "./lazy-b"; export const lazyA = lazyB;\n',
    "src/lazy-b.ts":
      'export async function lazyB() { return import("./lazy-a"); }\n',
  });

  const cycles = findRuntimeImportCycles(dir, [
    "src/x.ts",
    "src/y.ts",
    "src/lazy-a.ts",
    "src/lazy-b.ts",
  ]);
  assert.deepEqual(cycles, [["src/x.ts", "src/y.ts"]]);
});

test("findRuntimeImportCycles handles eager CommonJS require(), class expressions, IIFEs, shadowing, and createRequire", (t) => {
  const dir = makeFixture(t, {
    "scripts/cjs-a.cjs":
      'const b = require("./cjs-b.cjs"); module.exports = { b };\n',
    "scripts/cjs-b.cjs":
      'const a = require("./cjs-a.cjs"); module.exports = { a };\n',
    "scripts/mix-esm.mjs":
      'import { createRequire } from "node:module"; const require = createRequire(import.meta.url); export const x = require("./mix-cjs.cjs");\n',
    "scripts/mix-cjs.cjs":
      'const esm = require("./mix-esm.mjs"); module.exports = { esm };\n',
    "scripts/extends-a.cjs":
      'class A extends require("./extends-b.cjs") {} module.exports = A;\n',
    "scripts/extends-b.cjs":
      'const A = require("./extends-a.cjs"); module.exports = class B {};\n',
    "scripts/computed-a.cjs":
      'class A { [require("./computed-b.cjs").k]() {} } module.exports = { A, k: "m" };\n',
    "scripts/computed-b.cjs":
      'const a = require("./computed-a.cjs"); module.exports = { a, k: "m" };\n',
    "scripts/iife-a.cjs":
      '(function(x = require("./iife-b.cjs")) { return x; })(); module.exports = {};\n',
    "scripts/iife-b.cjs":
      'const a = require("./iife-a.cjs"); module.exports = { a };\n',
    "scripts/gen-param-a.cjs":
      '(function*(x = require("./gen-param-b.cjs")) { return x; })(); module.exports = {};\n',
    "scripts/gen-param-b.cjs":
      'const a = require("./gen-param-a.cjs"); module.exports = { a };\n',
    "scripts/destr-a.cjs":
      '(({ x = require("./destr-b.cjs") }) => x)({}); module.exports = {};\n',
    "scripts/destr-b.cjs":
      'const a = require("./destr-a.cjs"); module.exports = { a };\n',
    "scripts/obj-method-a.cjs":
      'const obj = { [require("./obj-method-b.cjs").k]() {} }; module.exports = obj;\n',
    "scripts/obj-method-b.cjs":
      'const a = require("./obj-method-a.cjs"); module.exports = { a, k: "m" };\n',
    "scripts/uninit-var-a.cjs":
      'var require; const b = require("./uninit-var-b.cjs"); module.exports = { b };\n',
    "scripts/uninit-var-b.cjs":
      'const a = require("./uninit-var-a.cjs"); module.exports = { a };\n',
    "scripts/order-var-a.cjs":
      'const b = require("./order-var-b.cjs"); var require = () => null; module.exports = { b };\n',
    "scripts/order-var-b.cjs":
      'const a = require("./order-var-a.cjs"); module.exports = { a };\n',
    "scripts/new-iife-a.cjs":
      'new (function () { require("./new-iife-b.cjs"); })(); module.exports = {};\n',
    "scripts/new-iife-b.cjs":
      'const a = require("./new-iife-a.cjs"); module.exports = { a };\n',
    "scripts/call-iife-a.cjs":
      '(function () { require("./call-iife-b.cjs"); }).call(null); module.exports = {};\n',
    "scripts/call-iife-b.cjs":
      'const a = require("./call-iife-a.cjs"); module.exports = { a };\n',
    "scripts/forof-def-a.cjs":
      'for (const { x = require("./forof-def-b.cjs") } of [{}]) { void x; } module.exports = {};\n',
    "scripts/forof-def-b.cjs":
      'const a = require("./forof-def-a.cjs"); module.exports = { a };\n',
    "scripts/forin-def-a.cjs":
      'for (const { x = require("./forin-def-b.cjs") } in { k: 1 }) { void x; } module.exports = {};\n',
    "scripts/forin-def-b.cjs":
      'const a = require("./forin-def-a.cjs"); module.exports = { a };\n',
    "scripts/catch-def-a.cjs":
      'try {} catch ({ x = require("./catch-def-b.cjs") }) { void x; } module.exports = {};\n',
    "scripts/catch-def-b.cjs":
      'const a = require("./catch-def-a.cjs"); module.exports = { a };\n',
    // Non-cycles (deferred or shadowed):
    "scripts/deferred-a.cjs":
      'const b = require("./deferred-b.cjs"); module.exports = { b };\n',
    "scripts/deferred-b.cjs":
      'module.exports = { getA: () => require("./deferred-a.cjs") };\n',
    "scripts/inst-field-a.cjs":
      'const b = require("./inst-field-b.cjs"); module.exports = { b };\n',
    "scripts/inst-field-b.cjs":
      'class B { field = require("./inst-field-a.cjs"); } module.exports = B;\n',
    "scripts/gen-a.cjs":
      'const b = require("./gen-b.cjs"); module.exports = { b };\n',
    "scripts/gen-b.cjs":
      '(function*() { require("./gen-a.cjs"); })(); module.exports = {};\n',
    "scripts/shadow-block-a.cjs":
      'const b = require("./shadow-block-b.cjs"); module.exports = { b };\n',
    "scripts/shadow-block-b.cjs":
      '{ const require = () => null; require("./shadow-block-a.cjs"); } module.exports = {};\n',
    "scripts/shadow-switch-a.cjs":
      'const b = require("./shadow-switch-b.cjs"); module.exports = { b };\n',
    "scripts/shadow-switch-b.cjs":
      'switch (1) { case 1: const require = () => null; require("./shadow-switch-a.cjs"); break; } module.exports = {};\n',
    "scripts/shadow-loop-a.cjs":
      'const b = require("./shadow-loop-b.cjs"); module.exports = { b };\n',
    "scripts/shadow-loop-b.cjs":
      'for (const require of [(x) => x]) require("./shadow-loop-a.cjs"); module.exports = {};\n',
    "scripts/shadow-var-loop-a.cjs":
      'const b = require("./shadow-var-loop-b.cjs"); module.exports = { b };\n',
    "scripts/shadow-var-loop-b.cjs":
      'for (var require of [() => null]) require("./shadow-var-loop-a.cjs"); module.exports = {};\n',
    "scripts/shadow-iife-var-a.cjs":
      'const b = require("./shadow-iife-var-b.cjs"); module.exports = { b };\n',
    "scripts/shadow-iife-var-b.cjs":
      '(() => { var require; require?.("./shadow-iife-var-a.cjs"); })(); module.exports = {};\n',
    "scripts/shadow-var-a.cjs":
      'const b = require("./shadow-var-b.cjs"); module.exports = { b };\n',
    "scripts/shadow-var-b.cjs":
      'if (true) { var require = () => null; } require("./shadow-var-a.cjs"); module.exports = {};\n',
  });

  const cycles = findRuntimeImportCycles(dir, [
    "scripts/cjs-a.cjs",
    "scripts/cjs-b.cjs",
    "scripts/mix-esm.mjs",
    "scripts/mix-cjs.cjs",
    "scripts/extends-a.cjs",
    "scripts/extends-b.cjs",
    "scripts/computed-a.cjs",
    "scripts/computed-b.cjs",
    "scripts/iife-a.cjs",
    "scripts/iife-b.cjs",
    "scripts/gen-param-a.cjs",
    "scripts/gen-param-b.cjs",
    "scripts/destr-a.cjs",
    "scripts/destr-b.cjs",
    "scripts/obj-method-a.cjs",
    "scripts/obj-method-b.cjs",
    "scripts/uninit-var-a.cjs",
    "scripts/uninit-var-b.cjs",
    "scripts/order-var-a.cjs",
    "scripts/order-var-b.cjs",
    "scripts/new-iife-a.cjs",
    "scripts/new-iife-b.cjs",
    "scripts/call-iife-a.cjs",
    "scripts/call-iife-b.cjs",
    "scripts/forof-def-a.cjs",
    "scripts/forof-def-b.cjs",
    "scripts/forin-def-a.cjs",
    "scripts/forin-def-b.cjs",
    "scripts/catch-def-a.cjs",
    "scripts/catch-def-b.cjs",
    "scripts/deferred-a.cjs",
    "scripts/deferred-b.cjs",
    "scripts/inst-field-a.cjs",
    "scripts/inst-field-b.cjs",
    "scripts/gen-a.cjs",
    "scripts/gen-b.cjs",
    "scripts/shadow-block-a.cjs",
    "scripts/shadow-block-b.cjs",
    "scripts/shadow-switch-a.cjs",
    "scripts/shadow-switch-b.cjs",
    "scripts/shadow-loop-a.cjs",
    "scripts/shadow-loop-b.cjs",
    "scripts/shadow-var-loop-a.cjs",
    "scripts/shadow-var-loop-b.cjs",
    "scripts/shadow-iife-var-a.cjs",
    "scripts/shadow-iife-var-b.cjs",
    "scripts/shadow-var-a.cjs",
    "scripts/shadow-var-b.cjs",
  ]);
  assert.deepEqual(cycles, [
    ["scripts/call-iife-a.cjs", "scripts/call-iife-b.cjs"],
    ["scripts/catch-def-a.cjs", "scripts/catch-def-b.cjs"],
    ["scripts/cjs-a.cjs", "scripts/cjs-b.cjs"],
    ["scripts/computed-a.cjs", "scripts/computed-b.cjs"],
    ["scripts/destr-a.cjs", "scripts/destr-b.cjs"],
    ["scripts/extends-a.cjs", "scripts/extends-b.cjs"],
    ["scripts/forin-def-a.cjs", "scripts/forin-def-b.cjs"],
    ["scripts/forof-def-a.cjs", "scripts/forof-def-b.cjs"],
    ["scripts/gen-param-a.cjs", "scripts/gen-param-b.cjs"],
    ["scripts/iife-a.cjs", "scripts/iife-b.cjs"],
    ["scripts/mix-cjs.cjs", "scripts/mix-esm.mjs"],
    ["scripts/new-iife-a.cjs", "scripts/new-iife-b.cjs"],
    ["scripts/obj-method-a.cjs", "scripts/obj-method-b.cjs"],
    ["scripts/order-var-a.cjs", "scripts/order-var-b.cjs"],
    ["scripts/uninit-var-a.cjs", "scripts/uninit-var-b.cjs"],
  ]);
});

test("findRuntimeImportCycles resolves directory-only collisions, TS extension precedence, normalized aliases, and .mts/.cts", (t) => {
  const dir = makeFixture(t, {
    // Directory-only import `./dir-b/` collides with sibling `src/dir-b.ts`
    "src/dir-a.ts": 'import { b } from "./dir-b/"; export const a = b;\n',
    "src/dir-b.ts": "export const sibling = true;\n",
    "src/dir-b/index.ts": 'import { a } from "../dir-a"; export const b = a;\n',
    // `.` and `..` directory imports colliding with sibling file
    "src/dot/sub/leaf.ts": 'import { idx } from ".."; export const leaf = idx;\n',
    "src/dot.ts": "export const decoy = true;\n",
    "src/dot/index.ts":
      'import { leaf } from "./sub/leaf"; export const idx = leaf;\n',
    // TS extension precedence when both `.js` and `.ts` exist
    "src/ext-a.ts": 'import { b } from "./ext-b.js"; export const a = b;\n',
    "src/ext-b.js": "export const b = 1;\n",
    "src/ext-b.ts": 'import { a } from "./ext-a.js"; export const b = a;\n',
    // Normalized alias
    "src/alias-a.ts":
      'import { b } from "~/nested/../alias-b"; export const a = b;\n',
    "src/alias-b.ts": 'import { a } from "~/alias-a"; export const b = a;\n',
    // Extensionless `.js` takes precedence over `.mts`
    "src/prec-a.ts": 'import { b } from "./prec-b"; export const a = b;\n',
    "src/prec-b.js": 'import { a } from "./prec-a"; export const b = a;\n',
    "src/prec-b.mts": "export const decoy = true;\n",
    // Extensionless directory index (`index.ts`) takes precedence over decoy `.mts`/`.mjs`/`.cjs`/`.cts`
    "src/idx-a.ts": 'import { b } from "./idx-b"; export const a = b;\n',
    "src/idx-b/index.ts": 'import { a } from "../idx-a"; export const b = a;\n',
    "src/idx-b.mts": "export const decoy = true;\n",
    "src/idx-b.mjs": "export const decoy = true;\n",
    // .mts / .cts
    "src/mod-a.mts": 'import { b } from "./mod-b.mjs"; export const a = b;\n',
    "src/mod-b.mts": 'import { a } from "./mod-a.mjs"; export const b = a;\n',
    "src/cjs-a.cts": 'import b = require("./cjs-b.cjs"); export const a = b;\n',
    "src/cjs-b.cts": 'import a = require("./cjs-a.cjs"); export const b = a;\n',
  });

  const cycles = findRuntimeImportCycles(dir, [
    "src/dir-a.ts",
    "src/dir-b.ts",
    "src/dir-b/index.ts",
    "src/dot/sub/leaf.ts",
    "src/dot.ts",
    "src/dot/index.ts",
    "src/ext-a.ts",
    "src/ext-b.js",
    "src/ext-b.ts",
    "src/alias-a.ts",
    "src/alias-b.ts",
    "src/prec-a.ts",
    "src/prec-b.js",
    "src/prec-b.mts",
    "src/idx-a.ts",
    "src/idx-b/index.ts",
    "src/idx-b.mts",
    "src/idx-b.mjs",
    "src/mod-a.mts",
    "src/mod-b.mts",
    "src/cjs-a.cts",
    "src/cjs-b.cts",
  ]);
  assert.deepEqual(cycles, [
    ["src/alias-a.ts", "src/alias-b.ts"],
    ["src/cjs-a.cts", "src/cjs-b.cts"],
    ["src/dir-a.ts", "src/dir-b/index.ts"],
    ["src/dot/index.ts", "src/dot/sub/leaf.ts"],
    ["src/ext-a.ts", "src/ext-b.ts"],
    ["src/idx-a.ts", "src/idx-b/index.ts"],
    ["src/mod-a.mts", "src/mod-b.mts"],
    ["src/prec-a.ts", "src/prec-b.js"],
  ]);
});

test("validateSizeBudget rejects malformed budgets (including null, Map, __proto__) and tightenSizeBudget leaves invalid budgets untouched", (t) => {
  const invalidBudgets = [
    null,
    new Map(),
    {},
    { maxLines: "1000" },
    { maxLines: 0 },
    { maxLines: 100.5 },
    { maxLines: Number.NaN },
    { maxLines: 1000, declarativeDataFiles: null },
    { maxLines: 1000, declarativeDataFiles: "src/a.ts" },
    { maxLines: 1000, declarativeDataFiles: ["src/a.ts", "src/a.ts"] },
    { maxLines: 1000, declarativeDataFiles: ["src/../a.ts"] },
    { maxLines: 1000, declarativeDataFiles: ["C:/tmp/a.ts"] },
    { maxLines: 1000, legacyCeilings: { "C:/tmp/a.ts": 1200 } },
    { maxLines: 1000, legacyCeilings: null },
    { maxLines: 1000, legacyCeilings: new Map() },
    { maxLines: 1000, legacyCeilings: [] },
    { maxLines: 1000, legacyCeilings: { "src/a.ts": "1200" } },
    { maxLines: 1000, legacyCeilings: { "src/a.ts": 1200.5 } },
    { maxLines: 1000, legacyCeilings: { "src/a.ts": Number.NaN } },
    { maxLines: 1000, legacyCeilings: { "src/a.ts": 1000 } },
    {
      maxLines: 1000,
      declarativeDataFiles: ["src/a.ts"],
      legacyCeilings: { "src/a.ts": 1200 },
    },
  ];
  for (const bad of invalidBudgets) {
    assert.throws(
      () => validateSizeBudget(bad),
      /Invalid architecture size budget/,
    );
  }

  // JSON-parsed `__proto__` own property must be preserved and flagged as stale.
  const protoBudget = JSON.parse(
    '{"maxLines":1000,"declarativeDataFiles":[],"legacyCeilings":{"__proto__":1200}}',
  );
  const protoViolations = checkFileSizeBudget(
    ["src/ok.ts"],
    new Map([["src/ok.ts", 10]]),
    protoBudget,
  );
  assert.deepEqual(
    protoViolations.map((v) => `${v.kind}:${v.file}`),
    ["stale-legacy-entry:__proto__"],
  );

  const badJson = JSON.stringify({
    maxLines: 1000,
    declarativeDataFiles: [],
    legacyCeilings: { "src/a.ts": "not-a-number" },
  });
  const dir = makeFixture(t, {
    "src/a.ts": `${"x\n".repeat(1001)}`,
    "scripts/architecture-size-budget.json": badJson,
  });
  const budgetPath = path.join(dir, "scripts", "architecture-size-budget.json");
  assert.throws(
    () => tightenSizeBudget(dir, budgetPath),
    /Invalid architecture size budget/,
  );
  assert.equal(readFileSync(budgetPath, "utf8"), badJson);
});

test("checkFileSizeBudget enforces new-file limits, legacy ceilings, and stale-entry pruning", () => {
  const files = [
    "src/ok.ts",
    "src/too-big.ts",
    "src/legacy-ok.ts",
    "src/legacy-grew.ts",
    "src/legacy-shrunk.ts",
    "src/catalog.ts",
  ];
  const lineCounts = new Map([
    ["src/ok.ts", 1000],
    ["src/too-big.ts", 1001],
    ["src/legacy-ok.ts", 1200],
    ["src/legacy-grew.ts", 1201],
    ["src/legacy-shrunk.ts", 900],
    ["src/catalog.ts", 5000],
  ]);
  const violations = checkFileSizeBudget(files, lineCounts, {
    maxLines: 1000,
    declarativeDataFiles: ["src/catalog.ts", "src/missing-catalog.ts"],
    legacyCeilings: {
      "src/legacy-ok.ts": 1200,
      "src/legacy-grew.ts": 1200,
      "src/legacy-shrunk.ts": 1200,
      "src/deleted.ts": 1300,
    },
  });

  const summary = violations.map((v) => `${v.kind}:${v.file}`).sort();
  assert.deepEqual(summary, [
    "legacy-growth:src/legacy-grew.ts",
    "over-limit:src/too-big.ts",
    "retired-legacy-entry:src/legacy-shrunk.ts",
    "stale-declarative-entry:src/missing-catalog.ts",
    "stale-legacy-entry:src/deleted.ts",
  ]);
});

test("tightenSizeBudget lowers shrunk ceilings and removes retired entries without raising ceilings", (t) => {
  const dir = makeFixture(t, {
    "src/shrunk.ts": `${"x\n".repeat(1050)}`,
    "src/retired.ts": `${"x\n".repeat(500)}`,
    "src/grew.ts": `${"x\n".repeat(1300)}`,
    "scripts/architecture-size-budget.json": JSON.stringify({
      maxLines: 1000,
      declarativeDataFiles: [],
      legacyCeilings: {
        "src/shrunk.ts": 1200,
        "src/retired.ts": 1100,
        "src/grew.ts": 1200,
        "src/deleted.ts": 1150,
      },
    }),
  });

  const budgetPath = path.join(dir, "scripts", "architecture-size-budget.json");
  const { changed } = tightenSizeBudget(dir, budgetPath);
  assert.equal(changed, true);

  const check = checkArchitecture(dir, { budgetPath });
  assert.equal(check.budget.legacyCeilings["src/shrunk.ts"], 1050);
  assert.equal(check.budget.legacyCeilings["src/grew.ts"], 1200);
  assert.equal(
    Object.hasOwn(check.budget.legacyCeilings, "src/retired.ts"),
    false,
  );
  assert.equal(
    Object.hasOwn(check.budget.legacyCeilings, "src/deleted.ts"),
    false,
  );
  assert.deepEqual(
    check.sizeViolations.map((v) => `${v.kind}:${v.file}`),
    ["legacy-growth:src/grew.ts"],
  );
});

test("CLI rejects unknown arguments before mutating anything", () => {
  assert.deepEqual(parseArchitectureCliArgs([]), { tightenBudget: false });
  assert.deepEqual(parseArchitectureCliArgs(["--tighten-budget"]), {
    tightenBudget: true,
  });
  assert.throws(
    () => parseArchitectureCliArgs(["--tighten-budget", "--dry-run"]),
    /Unknown argument: --dry-run/,
  );

  const run = spawnSync(
    process.execPath,
    [SCRIPT_PATH, "--tighten-budget", "--dry-run"],
    { cwd: REPO_ROOT, encoding: "utf8" },
  );
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /Unknown argument: --dry-run/);
});

test("repository has zero runtime import cycles and satisfies scripts/architecture-size-budget.json", () => {
  const result = checkArchitecture(REPO_ROOT);
  assert.deepEqual(
    result.cycles,
    [],
    "Unexpected runtime import cycles detected",
  );
  assert.deepEqual(
    result.sizeViolations,
    [],
    "File-size budget violations detected:\n" +
      result.sizeViolations.map((v) => `  - ${v.message}`).join("\n"),
  );
  assert.ok(
    result.filesChecked > 1000,
    `Expected >1000 source files, got ${result.filesChecked}`,
  );
});
