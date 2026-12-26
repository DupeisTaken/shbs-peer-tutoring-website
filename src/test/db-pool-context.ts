import { inject } from "vitest";

export interface TestDbPoolAssignment {
  readonly templatePathname: string;
  readonly runId: string;
  readonly workers: number;
  readonly workerUrls: Readonly<Record<string, string>>;
  readonly workerNames: Readonly<Record<string, string>>;
  readonly leasePort?: number;
  readonly leaseToken?: string;
}

export type TestDbPoolContext =
  | { readonly mode: "serial" }
  | ({ readonly mode: "pooled" } & TestDbPoolAssignment);

export type ProvidedTestDbPoolResult =
  | TestDbPoolContext
  | "missing"
  | "outside-vitest";

declare module "vitest" {
  export interface ProvidedContext {
    shbsTestDbPool?: TestDbPoolContext;
  }
}

/**
 * Reads the explicit per-run database isolation context provided by
 * `integration-db`'s `globalSetup` through Vitest's parent-to-worker channel.
 *
 * Strictly distinguishes:
 * - `{ mode: "serial" }` / `{ mode: "pooled", ... }`: explicitly authorized by `globalSetup`
 * - `"missing"`: running inside Vitest without an authorized context (e.g. a
 *   failed `globalSetup` followed by a watch rerun, or an injection error) — MUST fail closed!
 * - `"outside-vitest"`: evaluated outside any Vitest worker process.
 */
export function readProvidedTestDbPool(): ProvidedTestDbPoolResult {
  if (!process.env.VITEST) return "outside-vitest";
  try {
    const value = inject("shbsTestDbPool");
    if (value === undefined) return "missing";
    if (value.mode === "serial" || value.mode === "pooled") {
      return value;
    }
    return "missing";
  } catch {
    return "missing";
  }
}
