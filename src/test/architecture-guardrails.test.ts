import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { getCachedModuleGraph } from "./module-graph";

const REPO_ROOT = path.resolve(
  fileURLToPath(new URL("../..", import.meta.url)),
);
const SRC_ROOT = path.join(REPO_ROOT, "src");
const SESSION_PLANNING_ROOT = path.join(SRC_ROOT, "server", "session-planning");
const SESSION_PLANNING_INDEX = "src/server/session-planning/index.ts";

/**
 * Known temporary client-boundary leaks that are tracked for removal.
 * Currently empty; any newly introduced client-boundary leak must be fixed rather than allowlisted.
 */
const KNOWN_TEMPORARY_LEAKS = new Set<string>([]);

/**
 * Dev-only `/ui-gallery` route (gated out in production by `src/app/ui-gallery/page.tsx`)
 * intentionally imports EN/ZH message catalogs directly to render synthetic component previews.
 */
const DEV_ONLY_GALLERY_MESSAGE_IMPORTS = new Set<string>([
  "src/app/ui-gallery/gallery.tsx -> messages/en.json",
  "src/app/ui-gallery/gallery.tsx -> messages/zh.json",
  "src/app/ui-gallery/recipes.tsx -> messages/en.json",
  "src/app/ui-gallery/recipes.tsx -> messages/zh.json",
]);

/**
 * Existing internal `session-planning/* -> ./index` runtime back-imports.
 * Currently empty; no sibling under `src/server/session-planning/` may import `./index`.
 */
const KNOWN_SESSION_PLANNING_INDEX_BACK_IMPORTS = new Set<string>([]);

type RuntimeCliGraphFn = (
  root: string,
  entry: string,
) => { files: Set<string>; packages: Set<string> };

const ARCHITECTURE_GRAPH_OPTIONS = {
  includeImportEquals: true,
  includeRequire: true,
  rootRelativePrefixes: ["src/", "messages/"] as const,
  includeJsAndJsonExtensions: true,
};

function toRepoRelative(absPath: string): string {
  return path.relative(REPO_ROOT, absPath).replaceAll("\\", "/");
}

function isTestFile(repoRelPath: string): boolean {
  return (
    /\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs)$/.test(repoRelPath) ||
    repoRelPath.startsWith("src/test/")
  );
}

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(fullPath, out);
    } else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name)) {
      const rel = toRepoRelative(fullPath);
      if (!isTestFile(rel)) out.push(rel);
    }
  }
  return out;
}

function isForbiddenClientTarget(repoRelPath: string): boolean {
  return (
    repoRelPath.startsWith("src/server/") ||
    repoRelPath.startsWith("src/lib/help/") ||
    (repoRelPath.startsWith("messages/") && repoRelPath.endsWith(".json")) ||
    repoRelPath === "src/env.js" ||
    repoRelPath === "src/lib/account-error-catalog.ts" ||
    repoRelPath === "src/server/i18n/account-error-catalog.ts" ||
    repoRelPath === "src/lib/about-content.ts" ||
    repoRelPath === "src/lib/privacy-policy.ts"
  );
}

describe("architecture guardrails", () => {
  it("prevents 'use client' modules from transitively importing server-only or heavy server catalogs", () => {
    const graph = getCachedModuleGraph(REPO_ROOT, ARCHITECTURE_GRAPH_OPTIONS);
    const nonTestSrcFiles = walkSourceFiles(SRC_ROOT).sort();
    const clientEntries = nonTestSrcFiles.filter((file) => {
      const source = readFileSync(path.join(REPO_ROOT, file), "utf8");
      if (!source.includes("use client")) return false;
      return graph.getModule(file).directive === "use client";
    });
    expect(clientEntries.length).toBeGreaterThan(0);

    const observedLeaks = new Map<string, string[]>();

    for (const entry of clientEntries) {
      const visited = new Set<string>([entry]);
      const queue: Array<{ file: string; chain: string[] }> = [
        { file: entry, chain: [entry] },
      ];

      for (const current of queue) {
        for (const target of graph.getModule(current.file).runtimeTargets) {
          if (visited.has(target)) continue;
          visited.add(target);

          // `"use server"` modules form a valid Server Action boundary from client components.
          if (graph.getModule(target).directive === "use server") continue;

          const nextChain = [...current.chain, target];
          if (isForbiddenClientTarget(target)) {
            observedLeaks.set(`${entry} -> ${target}`, nextChain);
            continue;
          }
          queue.push({ file: target, chain: nextChain });
        }
      }
    }

    const allowedLeaks = new Set<string>([
      ...KNOWN_TEMPORARY_LEAKS,
      ...DEV_ONLY_GALLERY_MESSAGE_IMPORTS,
    ]);

    const unexpectedLeaks = [...observedLeaks.entries()]
      .filter(([key]) => !allowedLeaks.has(key))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, chain]) => `${key} (via ${chain.join(" -> ")})`);

    const staleAllowlistEntries = [...allowedLeaks]
      .filter((key) => !observedLeaks.has(key))
      .sort();

    expect(
      unexpectedLeaks,
      "Unexpected client-boundary runtime imports",
    ).toEqual([]);
    expect(
      staleAllowlistEntries,
      "Stale entries in KNOWN_TEMPORARY_LEAKS / DEV_ONLY_GALLERY_MESSAGE_IMPORTS should be removed",
    ).toEqual([]);
  }, 30_000);

  it("keeps operator CLI runtime closures isolated from src/env.js and src/server/db.ts", async () => {
    // Load via file URL so `tsc --noEmit` (which enables checkJs and omits `**/*.mjs`)
    // does not pull the untyped Node-only script into the TypeScript program.
    const runtimeCliGraphUrl = pathToFileURL(
      path.join(REPO_ROOT, "scripts", "runtime-cli-graph.mjs"),
    ).href;
    const { runtimeCliGraph } = (await import(runtimeCliGraphUrl)) as {
      runtimeCliGraph: RuntimeCliGraphFn;
    };

    const operatorEntries = [
      "scripts/create-admin.ts",
      "scripts/reconcile-person-sources.ts",
      "scripts/recovery.ts",
    ] as const;

    for (const entry of operatorEntries) {
      const graph = runtimeCliGraph(REPO_ROOT, entry);
      expect(graph.files.has(entry), `${entry} in graph`).toBe(true);
      expect(
        graph.files.has("src/env.js"),
        `${entry} must not reach src/env.js`,
      ).toBe(false);
      expect(
        graph.files.has("src/server/db.ts"),
        `${entry} must not reach src/server/db.ts`,
      ).toBe(false);
    }
  }, 30_000);

  it("prevents internal src/server/session-planning/* modules from importing ./index", () => {
    const graph = getCachedModuleGraph(REPO_ROOT, ARCHITECTURE_GRAPH_OPTIONS);
    const sessionPlanningFiles = walkSourceFiles(SESSION_PLANNING_ROOT)
      .filter((file) => file !== SESSION_PLANNING_INDEX)
      .sort();
    expect(sessionPlanningFiles.length).toBeGreaterThan(0);

    const observedBackImports = sessionPlanningFiles.filter((file) =>
      graph.getModule(file).runtimeTargets.includes(SESSION_PLANNING_INDEX),
    );

    const unexpectedBackImports = observedBackImports.filter(
      (file) => !KNOWN_SESSION_PLANNING_INDEX_BACK_IMPORTS.has(file),
    );
    const staleBackImportAllowlist = [
      ...KNOWN_SESSION_PLANNING_INDEX_BACK_IMPORTS,
    ]
      .filter((file) => !observedBackImports.includes(file))
      .sort();

    expect(
      unexpectedBackImports,
      "Unexpected runtime back-imports of src/server/session-planning/index.ts",
    ).toEqual([]);
    expect(
      staleBackImportAllowlist,
      "Stale entries in KNOWN_SESSION_PLANNING_INDEX_BACK_IMPORTS should be removed",
    ).toEqual([]);
  }, 30_000);
});
