/**
 * Hardened dependency installer for CI workflows.
 *
 * Installs the exact lockfile graph with lifecycle scripts disabled
 * (`npm ci --ignore-scripts`), then runs only the audited binary/codegen hooks
 * required by this repository (`@prisma/engines`, `esbuild`, and `prisma generate`).
 */
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function runStep(command, args, label) {
  const isWinCmd = process.platform === "win32" && /\.cmd$/i.test(command);
  const bin = isWinCmd ? (process.env.ComSpec || "cmd.exe") : command;
  const binArgs = isWinCmd ? ["/d", "/s", "/c", command, ...args] : args;
  console.log(`[install-deps] ${label}`);
  execFileSync(bin, binArgs, {
    cwd: root,
    stdio: "inherit",
  });
}

const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
const extraArgs = process.argv.slice(2);

runStep(npmBin, ["ci", "--ignore-scripts", ...extraArgs], "npm ci --ignore-scripts");
runStep(
  process.execPath,
  ["node_modules/@prisma/engines/scripts/postinstall.js"],
  "node node_modules/@prisma/engines/scripts/postinstall.js",
);
runStep(
  process.execPath,
  ["node_modules/esbuild/install.js"],
  "node node_modules/esbuild/install.js",
);
runStep(
  process.execPath,
  ["node_modules/prisma/build/index.js", "generate"],
  "prisma generate",
);
