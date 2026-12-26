import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  commonAncestor,
  evaluateWorkspaceRoot,
  isFilesystemRoot,
  isPathContained,
  runWorktreeDoctor,
} from "./bootstrap-worktree.mjs";

test("platform-aware commonAncestor, containment, and workspace-root validation", () => {
  // POSIX root-only common ancestor and case sensitivity
  assert.equal(commonAncestor("/srv/a", "/opt/b", { isWindows: false }), "/");
  assert.equal(isFilesystemRoot("/", { isWindows: false }), true);
  assert.equal(commonAncestor("/Work/a", "/work/b", { isWindows: false }), "/");
  assert.equal(
    isPathContained("/Work", "/work/app", { isWindows: false }),
    false,
  );
  assert.equal(
    isPathContained("/work", "/work/app", { isWindows: false }),
    true,
  );

  // Unset SHBS_WORKSPACE_ROOT with shared sibling node_modules must fail (default root excludes target).
  const unsetShared = evaluateWorkspaceRoot({
    configuredRoot: "",
    checkoutRoot: "/work/a",
    dependencyTarget: "/work/b/node_modules",
    isWindows: false,
  });
  assert.equal(unsetShared.ok, false);
  assert.equal(unsetShared.recommended, "/work");
  assert.match(unsetShared.issue ?? "", /SHBS_WORKSPACE_ROOT is unset/i);

  // Explicitly configured invalid SHBS_WORKSPACE_ROOT on checkout-local node_modules must also fail.
  const localFsRoot = evaluateWorkspaceRoot({
    configuredRoot: "E:\\",
    checkoutRoot: "E:\\worktrees\\a",
    dependencyTarget: null,
    isWindows: true,
  });
  assert.equal(localFsRoot.ok, false);
  assert.match(localFsRoot.issue ?? "", /filesystem root/i);

  const localUnrelated = evaluateWorkspaceRoot({
    configuredRoot: "E:\\other",
    checkoutRoot: "E:\\worktrees\\a",
    dependencyTarget: null,
    isWindows: true,
  });
  assert.equal(localUnrelated.ok, false);
  assert.match(localUnrelated.issue ?? "", /does not contain/i);

  // Windows cross-drive, case-insensitivity, relative root, and non-containing root
  assert.equal(
    commonAncestor("C:\\repo\\a", "E:\\repo\\b", { isWindows: true }),
    null,
  );
  assert.equal(
    commonAncestor("E:\\Worktrees\\a", "e:\\worktrees\\b", { isWindows: true }),
    "E:\\Worktrees",
  );
  const crossDrive = evaluateWorkspaceRoot({
    checkoutRoot: "C:\\work\\a",
    dependencyTarget: "E:\\work\\b\\node_modules",
    isWindows: true,
  });
  assert.equal(crossDrive.ok, false);
  assert.match(crossDrive.issue ?? "", /different drives/i);

  const relativeConfigured = evaluateWorkspaceRoot({
    configuredRoot: "../worktrees",
    checkoutRoot: "E:\\worktrees\\a",
    dependencyTarget: "E:\\worktrees\\b\\node_modules",
    isWindows: true,
  });
  assert.equal(relativeConfigured.ok, false);
  assert.match(relativeConfigured.issue ?? "", /absolute path/i);

  const unrelatedConfigured = evaluateWorkspaceRoot({
    configuredRoot: "E:\\other-dir",
    checkoutRoot: "E:\\worktrees\\a",
    dependencyTarget: "E:\\worktrees\\b\\node_modules",
    isWindows: true,
  });
  assert.equal(unrelatedConfigured.ok, false);
  assert.match(unrelatedConfigured.issue ?? "", /does not contain/i);

  const validConfigured = evaluateWorkspaceRoot({
    configuredRoot: "E:\\worktrees",
    checkoutRoot: "E:\\worktrees\\a",
    dependencyTarget: "E:\\worktrees\\b\\node_modules",
    isWindows: true,
  });
  assert.equal(validConfigured.ok, true);
  assert.equal(validConfigured.issue, null);
});

test("worktree doctor blocks --setup on lockfile mismatch and classifies dangling junctions", (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "shbs-wt-doctor-"));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));

  const dirLinkType = process.platform === "win32" ? "junction" : "dir";
  const checkout = path.join(parent, "wt-a");
  const sibling = path.join(parent, "wt-b");
  fs.mkdirSync(checkout, { recursive: true });
  fs.mkdirSync(path.join(sibling, "node_modules"), { recursive: true });

  fs.writeFileSync(path.join(checkout, "package-lock.json"), '{"v":1}\n');
  fs.writeFileSync(path.join(sibling, "package-lock.json"), '{"v":2}\n');
  fs.symlinkSync(
    path.join(sibling, "node_modules"),
    path.join(checkout, "node_modules"),
    dirLinkType,
  );

  let invokedGenerate = false;
  const mismatchResult = runWorktreeDoctor({
    root: checkout,
    setupMode: true,
    configuredWorkspaceRoot: parent,
    runGenerate: () => {
      invokedGenerate = true;
      return 0;
    },
  });
  assert.equal(mismatchResult.ok, false);
  assert.equal(invokedGenerate, false);
  assert.ok(
    mismatchResult.issues.some((msg) => /lockfile mismatch/i.test(msg)),
  );

  // Remove target to create a dangling junction and verify classification.
  fs.rmSync(path.join(sibling, "node_modules"), {
    recursive: true,
    force: true,
  });
  const danglingResult = runWorktreeDoctor({
    root: checkout,
    setupMode: true,
    configuredWorkspaceRoot: parent,
    runGenerate: () => {
      invokedGenerate = true;
      return 0;
    },
  });
  assert.equal(danglingResult.ok, false);
  assert.equal(invokedGenerate, false);
  assert.ok(danglingResult.issues.some((msg) => /dangling/i.test(msg)));
});
