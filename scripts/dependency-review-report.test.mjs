import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import yaml from "js-yaml";

import {
  ISSUE_LABEL,
  ISSUE_MARKER,
  classifySemverUpdate,
  collectDependencyReport,
  comparePinnedActions,
  evaluateDockerUpdates,
  extractDockerfileBaseImages,
  extractPinnedActions,
  findLatestNodeLts,
  parseNpmAudit,
  parseNpmOutdated,
  planIssueSync,
  renderDependencyReport,
} from "./dependency-review-report.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("classifySemverUpdate distinguishes major, minor, patch, prerelease, and non-upgrades", () => {
  assert.equal(classifySemverUpdate("1.2.3", "2.0.0"), "major");
  assert.equal(classifySemverUpdate("1.2.3", "1.3.0"), "minor");
  assert.equal(classifySemverUpdate("1.2.3", "1.2.4"), "patch");
  assert.equal(classifySemverUpdate("v7.0.1", "v7.2.0"), "minor");
  assert.equal(classifySemverUpdate("5.0.0-beta.32", "5.0.0"), "prerelease");
  assert.equal(classifySemverUpdate("2.0.0", "1.9.9"), "none");
  assert.equal(classifySemverUpdate("1.2.3", "1.2.3"), "none");
});

test("parseNpmOutdated splits minor/patch from major and excludes local file: overrides", () => {
  const packageJson = {
    dependencies: {
      next: "16.4.6",
      "react-markdown": "^9.1.0",
    },
    devDependencies: {
      eslint: "^9.39.4",
      "fast-glob": "file:tools/next-lint-glob",
      typescript: "^6.0.3",
    },
  };
  const outdatedJson = JSON.stringify({
    next: { current: "16.4.6", wanted: "16.4.6", latest: "16.5.1" },
    "react-markdown": { current: "9.1.0", wanted: "9.1.0", latest: "10.1.0" },
    eslint: { current: "9.39.4", wanted: "9.39.4", latest: "10.16.0" },
    "fast-glob": { current: "1.0.0", wanted: "1.0.0", latest: "3.3.3" },
    typescript: { current: "6.0.3", wanted: "6.0.3", latest: "7.0.2" },
    unchanged: { current: "2.0.0", wanted: "2.0.0", latest: "2.0.0" },
  });

  const parsed = parseNpmOutdated(outdatedJson, packageJson);
  assert.deepEqual(parsed.minorAndPatch, [
    {
      name: "next",
      scope: "dependencies",
      current: "16.4.6",
      wanted: "16.4.6",
      latest: "16.5.1",
      changeType: "minor",
    },
  ]);
  assert.deepEqual(
    parsed.major.map((entry) => ({
      name: entry.name,
      scope: entry.scope,
      current: entry.current,
      latest: entry.latest,
    })),
    [
      { name: "eslint", scope: "devDependencies", current: "9.39.4", latest: "10.16.0" },
      { name: "react-markdown", scope: "dependencies", current: "9.1.0", latest: "10.1.0" },
      { name: "typescript", scope: "devDependencies", current: "6.0.3", latest: "7.0.2" },
    ],
  );
});

test("parseNpmAudit orders vulnerabilities by severity and formats fix guidance", () => {
  const auditJson = JSON.stringify({
    vulnerabilities: {
      "low-pkg": {
        severity: "low",
        isDirect: false,
        via: ["parent-pkg"],
        fixAvailable: false,
      },
      "crit-pkg": {
        severity: "critical",
        isDirect: true,
        via: [{ title: "Remote code execution" }],
        fixAvailable: { name: "crit-pkg", version: "2.0.0", isSemVerMajor: true },
      },
      "high-pkg": {
        severity: "high",
        isDirect: true,
        via: [{ title: "Prototype pollution" }],
        fixAvailable: true,
      },
    },
  });

  assert.deepEqual(parseNpmAudit(auditJson), [
    {
      name: "crit-pkg",
      severity: "critical",
      isDirect: true,
      fixAvailable: "crit-pkg@2.0.0 (major)",
      summary: "Remote code execution",
    },
    {
      name: "high-pkg",
      severity: "high",
      isDirect: true,
      fixAvailable: "Available",
      summary: "Prototype pollution",
    },
    {
      name: "low-pkg",
      severity: "low",
      isDirect: false,
      fixAvailable: "No automatic fix",
      summary: "via parent-pkg",
    },
  ]);
});

test("extractDockerfileBaseImages skips internal stages and findLatestNodeLts ignores odd non-LTS Node releases", () => {
  const dockerfile = `
    FROM node:22-alpine AS base
    FROM base AS deps
    FROM base AS build
    FROM node:22-alpine AS runner
  `;
  const images = extractDockerfileBaseImages(dockerfile);
  assert.deepEqual(images, [
    { imageRef: "node:22-alpine", repository: "node", tag: "22-alpine" },
  ]);

  const onlyOddNewer = [
    { version: "v25.4.0", lts: false },
    { version: "v23.9.0", lts: false },
    { version: "v22.14.0", lts: "Jod" },
  ];
  assert.equal(findLatestNodeLts(onlyOddNewer, 22)?.hasLtsMajorUpgrade, false);
  assert.deepEqual(evaluateDockerUpdates(images, onlyOddNewer), []);

  const withNextLts = [
    { version: "v25.4.0", lts: false },
    { version: "v24.3.0", lts: "Krypton" },
    { version: "v22.14.0", lts: "Jod" },
  ];
  assert.deepEqual(evaluateDockerUpdates(images, withNextLts), [
    {
      image: "node",
      currentTag: "22-alpine",
      latestTag: "24-alpine",
      latestVersion: "v24.3.0",
      codename: "Krypton",
      changeType: "major",
    },
  ]);

  // Digest-pinned FROM references and registry host ports must parse cleanly.
  const digestPinned = `
    FROM node:22-alpine@sha256:${"a".repeat(64)} AS base
    FROM base AS deps
    FROM node@sha256:${"b".repeat(64)} AS bare
    FROM registry.example.test:5000/org/app:1.2.3@sha256:${"c".repeat(64)} AS custom
    FROM registry.example.test:5000/org/untagged@sha256:${"d".repeat(64)} AS untagged
  `;
  const parsedPinned = extractDockerfileBaseImages(digestPinned);
  assert.deepEqual(parsedPinned, [
    { imageRef: "node:22-alpine", repository: "node", tag: "22-alpine" },
    { imageRef: "node:latest", repository: "node", tag: "latest" },
    {
      imageRef: "registry.example.test:5000/org/app:1.2.3",
      repository: "registry.example.test:5000/org/app",
      tag: "1.2.3",
    },
    {
      imageRef: "registry.example.test:5000/org/untagged:latest",
      repository: "registry.example.test:5000/org/untagged",
      tag: "latest",
    },
  ]);
  assert.deepEqual(evaluateDockerUpdates(parsedPinned, withNextLts), [
    {
      image: "node",
      currentTag: "22-alpine",
      latestTag: "24-alpine",
      latestVersion: "v24.3.0",
      codename: "Krypton",
      changeType: "major",
    },
  ]);
});

test("extractPinnedActions and comparePinnedActions detect outdated SHA-pinned actions", () => {
  const shaA = "a".repeat(40);
  const shaB = "b".repeat(40);
  const pinned = extractPinnedActions([
    {
      file: ".github/workflows/docker-build.yml",
      content: `
        steps:
          - uses: actions/checkout@${shaA} # v7.0.1
          - uses: actions/setup-node@${shaB} # v7.2.0
          - uses: ./.github/actions/local
      `,
    },
    {
      file: ".github/workflows/other.yml",
      content: `
        steps:
          - uses: actions/checkout@${shaA} # v7.0.1
      `,
    },
  ]);

  assert.deepEqual(pinned, [
    {
      repo: "actions/checkout",
      shas: [shaA],
      tags: ["v7.0.1"],
      files: [".github/workflows/docker-build.yml", ".github/workflows/other.yml"],
    },
    {
      repo: "actions/setup-node",
      shas: [shaB],
      tags: ["v7.2.0"],
      files: [".github/workflows/docker-build.yml"],
    },
  ]);

  assert.deepEqual(
    comparePinnedActions(pinned, {
      "actions/checkout": "v7.1.0",
      "actions/setup-node": "v7.2.0",
    }),
    [
      {
        repo: "actions/checkout",
        currentTag: "v7.0.1",
        latestTag: "v7.1.0",
        changeType: "minor",
        files: [".github/workflows/docker-build.yml", ".github/workflows/other.yml"],
      },
    ],
  );
});

test("renderDependencyReport and planIssueSync render agent-ready markdown and upsert safely", () => {
  const report = renderDependencyReport({
    generatedAt: "2026-12-01T06:00:00.000Z",
    repository: "DupeisTaken/shbs-peer-tutoring-website",
    sha: "1234567890abcdef",
    runUrl: "https://github.com/DupeisTaken/shbs-peer-tutoring-website/actions/runs/42",
    npmOutdated: {
      minorAndPatch: [
        {
          name: "next",
          scope: "dependencies",
          current: "16.4.6",
          wanted: "16.4.6",
          latest: "16.5.1",
          changeType: "minor",
        },
      ],
      major: [],
    },
  });

  assert.equal(report.hasUpdates, true);
  assert.equal(report.label, ISSUE_LABEL);
  assert.ok(report.body.includes(ISSUE_MARKER));
  assert.ok(report.body.includes("`next`"));
  assert.ok(report.body.includes("Agent handoff checklist"));

  const createPlan = planIssueSync({
    openIssues: [
      { number: 99, body: ISSUE_MARKER, pull_request: { url: "https://example.invalid/pr/99" } },
      { number: 100, body: "unrelated issue", labels: [{ name: "bug" }] },
    ],
    title: report.title,
    body: report.body,
  });
  assert.equal(createPlan.action, "create");
  assert.deepEqual(createPlan.labels, [ISSUE_LABEL]);

  const updatePlan = planIssueSync({
    openIssues: [
      { number: 105, body: `${ISSUE_MARKER}\nold body`, labels: [{ name: "dependencies" }] },
    ],
    title: report.title,
    body: report.body,
  });
  assert.equal(updatePlan.action, "update");
  assert.equal(updatePlan.issueNumber, 105);
  assert.deepEqual(updatePlan.labels, ["dependencies", ISSUE_LABEL]);
});

test("collectDependencyReport runs end-to-end with injected command and fetch boundaries", async () => {
  const report = await collectDependencyReport({
    rootDir: root,
    env: {
      GITHUB_REPOSITORY: "DupeisTaken/shbs-peer-tutoring-website",
      GITHUB_SHA: "abcdef1234567890",
      GITHUB_RUN_ID: "999",
    },
    now: new Date("2026-12-01T06:00:00.000Z"),
    runCommand: (_bin, args) => {
      if (args[0] === "outdated") {
        return JSON.stringify({
          next: { current: "16.4.6", wanted: "16.4.6", latest: "16.5.1" },
        });
      }
      if (args[0] === "audit") {
        return JSON.stringify({ vulnerabilities: {} });
      }
      throw new Error(`Unexpected command: ${args.join(" ")}`);
    },
    fetchJson: async (url) => {
      if (url.includes("nodejs.org")) {
        return [{ version: "v25.2.0", lts: false }, { version: "v22.14.0", lts: "Jod" }];
      }
      return { tag_name: "v0.0.1" };
    },
  });

  assert.equal(report.hasUpdates, true);
  assert.deepEqual(report.counts, {
    securityAdvisories: 0,
    npmMinorAndPatch: 1,
    npmMajor: 0,
    dockerBaseImages: 0,
    githubActions: 0,
  });
  assert.deepEqual(report.warnings, []);
});

test("dependency-review-issue.yml report script creates and updates issues while preserving labels", async () => {
  const workflowDoc = yaml.load(
    readFileSync(path.join(root, ".github/workflows/dependency-review-issue.yml"), "utf8"),
  );
  const reportScript = workflowDoc.jobs.report.steps.find((step) =>
    step.uses?.startsWith("actions/github-script@"),
  )?.with?.script;
  assert.ok(reportScript, "report job must run actions/github-script");

  const tempDir = mkdtempSync(path.join(os.tmpdir(), "shbs-dep-review-"));
  try {
    const reportPath = path.join(tempDir, "dependency-report.json");
    const report = renderDependencyReport({
      generatedAt: "2026-12-01T06:00:00.000Z",
      repository: "DupeisTaken/shbs-peer-tutoring-website",
      sha: "abcdef1234567890",
      npmOutdated: {
        minorAndPatch: [
          {
            name: "next",
            scope: "dependencies",
            current: "16.4.6",
            wanted: "16.4.6",
            latest: "16.5.1",
            changeType: "minor",
          },
        ],
        major: [],
      },
    });
    writeFileSync(reportPath, JSON.stringify(report), "utf8");

    const runWorkflowScript = async (openIssues) => {
      const created = [];
      const updated = [];
      const logs = [];
      const asyncWrapper = `(async () => {\n${reportScript}\n})()`;
      await vm.runInNewContext(asyncWrapper, {
        require: (mod) => {
          if (mod === "node:fs") return { readFileSync };
          throw new Error(`Unexpected require: ${mod}`);
        },
        process: { env: { REPORT_PATH: reportPath } },
        context: { repo: { owner: "DupeisTaken", repo: "shbs-peer-tutoring-website" } },
        core: { info: (msg) => logs.push(msg) },
        github: {
          paginate: async () => openIssues,
          rest: {
            issues: {
              listForRepo: () => {},
              create: async (params) => {
                created.push(params);
                return { data: { number: 201 } };
              },
              update: async (params) => {
                updated.push(params);
                return { data: { number: params.issue_number } };
              },
            },
          },
        },
      });
      return { created, updated, logs };
    };

    const first = await runWorkflowScript([
      { number: 10, body: ISSUE_MARKER, pull_request: {} },
    ]);
    assert.equal(first.created.length, 1);
    assert.equal(first.updated.length, 0);
    assert.deepEqual([...first.created[0].labels], [ISSUE_LABEL]);

    const second = await runWorkflowScript([
      {
        number: 201,
        body: `${ISSUE_MARKER}\nstale`,
        labels: [{ name: "priority:low" }],
      },
    ]);
    assert.equal(second.created.length, 0);
    assert.equal(second.updated.length, 1);
    assert.equal(second.updated[0].issue_number, 201);
    assert.deepEqual([...second.updated[0].labels], ["priority:low", ISSUE_LABEL]);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
