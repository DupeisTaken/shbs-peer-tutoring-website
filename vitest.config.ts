import { defineConfig } from "vitest/config";
import { CiShardSequencer } from "./scripts/ci-shard-sequencer";
import {
  buildVitestProjects,
  resolveNonDbTestWorkers,
} from "./scripts/vitest-projects";

export default defineConfig({
  // Keep runner caches local when sibling worktrees share read-only dependencies.
  cacheDir: ".validation/vite",
  resolve: {
    tsconfigPaths: true,
  },
  test: {
    // Root maxWorkers acts as the upper bound for all projects (CLI --maxWorkers=1
    // clamps both zero-DB and integration-db projects cleanly).
    maxWorkers: resolveNonDbTestWorkers(),
    // The sequencer balances DB and non-DB phases independently across --shard runs.
    sequence: { sequencer: CiShardSequencer },
    // Explicit disjoint projects separate parallel zero-DB suites (unit-node,
    // unit-fork, ui-jsdom) from isolated PostgreSQL suites (integration-db).
    projects: buildVitestProjects(import.meta.dirname),
  },
});
