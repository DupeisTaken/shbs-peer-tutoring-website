import fs from "node:fs";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  APPROVAL_OPERATIONS,
  COORDINATOR_DIRECT_OPERATIONS,
} from "~/lib/approval-policy";
import { appRouter } from "~/server/api/root";
import { requestAuthority } from "~/server/api/routers/approval";
import { adminProcedure } from "~/server/api/trpc";
import { proposalAuthority } from "~/server/approvals";
import { CHECKPOINT_ADAPTERS } from "~/server/recovery/checkpoint";
import {
  CHECKPOINT_ADAPTER_DIRECT_ROLES,
  checkpointAdapterIds,
  checkpointAdapterRequiresHead,
} from "~/server/recovery/checkpoint-contract";
import {
  findMissingRecoveryJournalCoverage,
  RECOVERY_JOURNAL_EXEMPT_TABLES,
  RECOVERY_JOURNAL_SPECIAL_TRIGGER_GROUPS,
} from "~/server/recovery/journal-coverage";
import { RECORD_PRIMARY_KEYS } from "~/server/recovery/record-catalog";
import type { DomainDb, TransactionDb } from "~/server/transactions";

/**
 * Reviewed `adminProcedure` mutations that intentionally deny Coordinators
 * (instead of routing through `APPROVAL_OPERATIONS` or `COORDINATOR_DIRECT_OPERATIONS`).
 * Adding a new coordinator-denied mutation requires deliberate review and an
 * explicit test verifying denial (e.g. `home-mutations.test.ts` for `home.deleteImage`).
 */
const REVIEWED_COORDINATOR_DENIED_ADMIN_MUTATIONS = new Set<string>([
  "home.deleteImage",
]);

describe("Cross-registry structural invariants", () => {
  it("classifies every adminProcedure mutation in appRouter into exactly one policy bucket", () => {
    const adminBoundary = adminProcedure._def.middlewares.at(-1)!;
    const procedures = appRouter._def.procedures as unknown as Record<
      string,
      { _def: { type: string; middlewares: unknown[] } }
    >;

    const adminMutations = Object.entries(procedures)
      .filter(
        ([, procedure]) =>
          procedure._def.type === "mutation" &&
          procedure._def.middlewares.includes(adminBoundary),
      )
      .map(([procPath]) => procPath)
      .sort();

    expect(adminMutations.length).toBeGreaterThan(0);

    const unclassified: string[] = [];
    const ambiguous: string[] = [];

    for (const procPath of adminMutations) {
      const inApproval = Object.hasOwn(APPROVAL_OPERATIONS, procPath);
      const inDirect = COORDINATOR_DIRECT_OPERATIONS.has(procPath);
      const inDenied = REVIEWED_COORDINATOR_DENIED_ADMIN_MUTATIONS.has(procPath);
      const bucketCount = Number(inApproval) + Number(inDirect) + Number(inDenied);
      if (bucketCount === 0) unclassified.push(procPath);
      if (bucketCount > 1) ambiguous.push(procPath);
    }

    expect(unclassified).toEqual([]);
    expect(ambiguous).toEqual([]);

    const adminMutationSet = new Set(adminMutations);
    const staleDirectOps = [...COORDINATOR_DIRECT_OPERATIONS]
      .filter((op) => !adminMutationSet.has(op))
      .sort();
    expect(staleDirectOps).toEqual([]);

    const staleDeniedOps = [...REVIEWED_COORDINATOR_DENIED_ADMIN_MUTATIONS]
      .filter((op) => !adminMutationSet.has(op))
      .sort();
    expect(staleDeniedOps).toEqual([]);
  });

  it("keeps recovery journal exempt tables and special trigger groups consistent with RECORD_PRIMARY_KEYS and parameterized in SQL", async () => {
    const knownModels = new Set(Object.keys(RECORD_PRIMARY_KEYS));
    const allowedNonCatalogExemptTables = new Set([
      "_prisma_migrations",
      "EmailOutbox",
      "SignupMailAttempt",
    ]);
    const exemptSet = new Set<string>();

    for (const table of RECOVERY_JOURNAL_EXEMPT_TABLES) {
      expect(exemptSet.has(table)).toBe(false);
      exemptSet.add(table);
      if (!allowedNonCatalogExemptTables.has(table)) {
        expect(knownModels.has(table)).toBe(true);
      }
    }

    const seenSpecial = new Set<string>();
    const groupArrays: string[][] = [];
    for (const [, tables] of Object.entries(
      RECOVERY_JOURNAL_SPECIAL_TRIGGER_GROUPS,
    )) {
      groupArrays.push([...tables]);
      for (const table of tables) {
        expect(knownModels.has(table)).toBe(true);
        expect(exemptSet.has(table)).toBe(false);
        expect(seenSpecial.has(table)).toBe(false);
        seenSpecial.add(table);
      }
    }

    // Observable behavior: findMissingRecoveryJournalCoverage binds the exact
    // exempt list and all five special trigger groups from the exported registries.
    let capturedValues: unknown[] = [];
    const mockTx = {
      $queryRaw: vi.fn(async (_strings: TemplateStringsArray, ...vals: unknown[]) => {
        capturedValues = vals;
        return [];
      }),
    } as unknown as TransactionDb;
    await findMissingRecoveryJournalCoverage(mockTx);
    expect(capturedValues).toEqual([
      [...RECOVERY_JOURNAL_EXEMPT_TABLES],
      ...groupArrays,
    ]);

    for (const rel of [
      "src/server/recovery/admission.ts",
      "src/server/recovery/checkpoint.ts",
    ]) {
      const source = fs.readFileSync(path.resolve(process.cwd(), rel), "utf8");
      expect(source).toContain("findMissingRecoveryJournalCoverage");
      expect(source).not.toContain("FROM pg_tables p WHERE schemaname='public'");
    }
  });

  it("keeps every checkpoint adapter aligned with RECORD_PRIMARY_KEYS, directRoles, and fail-closed Head-only consumer behavior", async () => {
    const knownModels = new Set(Object.keys(RECORD_PRIMARY_KEYS));

    expect(Object.keys(CHECKPOINT_ADAPTERS).sort()).toEqual(
      [...checkpointAdapterIds].sort(),
    );
    expect(Object.keys(CHECKPOINT_ADAPTER_DIRECT_ROLES).sort()).toEqual(
      [...checkpointAdapterIds].sort(),
    );

    for (const adapterId of checkpointAdapterIds) {
      const adapter = CHECKPOINT_ADAPTERS[adapterId];
      expect(adapter.id).toBe(adapterId);
      expect(knownModels.has(adapter.sourceEntity)).toBe(true);
      expect([...adapter.directRoles]).toEqual([
        ...CHECKPOINT_ADAPTER_DIRECT_ROLES[adapterId],
      ]);
      const expectedRequiresHead = !adapter.directRoles.includes("ADMIN");
      expect(checkpointAdapterRequiresHead(adapterId)).toBe(expectedRequiresHead);
    }

    expect(checkpointAdapterRequiresHead(null)).toBe(true);
    expect(checkpointAdapterRequiresHead(undefined)).toBe(true);
    expect(checkpointAdapterRequiresHead("")).toBe(true);
    expect(checkpointAdapterRequiresHead("PROGRAM_REFRESH")).toBe(true);

    const registeredSet = new Set<string>(checkpointAdapterIds);
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 64 }).filter((s) => !registeredSet.has(s)),
        (unknownAdapter) => {
          expect(checkpointAdapterRequiresHead(unknownAdapter)).toBe(true);
        },
      ),
      { numRuns: 200 },
    );

    // Observable consumer 1: proposalAuthority fails closed to HEAD-only for unknown adapters.
    const unknownAdapterDb = {
      recoveryCheckpoint: {
        findUnique: vi.fn(async () => ({ adapter: "FUTURE_UNKNOWN_ADAPTER" })),
      },
    } as unknown as DomainDb;
    const liveAuth = await proposalAuthority(
      unknownAdapterDb,
      "recovery.restoreCheckpoint",
      { checkpointId: "cp-future-1" },
    );
    expect(liveAuth?.reviewerRoles).toEqual(["HEAD"]);
    expect(liveAuth?.directRoles).toEqual(["HEAD"]);

    // Observable consumer 2: requestAuthority fails closed to HEAD-only for unknown adapters
    // AND for malformed/unparseable pending checkpoint payloads (never honoring stored ADMIN).
    const staleAdminTargets = {
      reviewAuthority: {
        category: "REVERSAL" as const,
        directRoles: ["ADMIN", "HEAD"] as const,
        requesterRoles: ["ADMIN", "HEAD"] as const,
        reviewerRoles: ["ADMIN", "HEAD"] as const,
      },
    };
    const unknownPending = requestAuthority(
      {
        operation: "recovery.restoreCheckpoint",
        payload: { json: { checkpointId: "cp-future-1" } },
        targets: staleAdminTargets,
        state: "PENDING",
      },
      new Map([["cp-future-1", "FUTURE_UNKNOWN_ADAPTER"]]),
    );
    expect(unknownPending?.reviewerRoles).toEqual(["HEAD"]);

    // Malformed superjson meta forces superjson.deserialize to throw.
    const malformedPending = requestAuthority({
      operation: "recovery.restoreCheckpoint",
      payload: { json: { checkpointId: "cp-1" }, meta: { values: { checkpointId: ["invalid-transformer"] } } },
      targets: staleAdminTargets,
      state: "PENDING",
    });
    expect(malformedPending?.reviewerRoles).toEqual(["HEAD"]);
  });
});
