import type { QueryClient } from "@tanstack/react-query";
import { createTRPCReact } from "@trpc/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppRouter } from "~/server/api/root";
import {
  trpcProcedureKey,
  trpcQueryKey,
  trpcRouterPredicate,
} from "./trpc-query-key";
import { createTestQueryClient } from "~/test/query-client";

let activeQueryClient: QueryClient | null = null;

afterEach(() => {
  activeQueryClient?.clear();
  activeQueryClient = null;
});

describe("trpcQueryKey", () => {
  it("builds canonical tRPC v11 query keys from real tRPC proxies for top-level and nested sub-routers", () => {
    const trpc = createTRPCReact<AppRouter>();

    expect(
      trpcQueryKey(trpc.recordInspector.tables, ["recordInspector", "tables"]),
    ).toEqual([["recordInspector", "tables"], { type: "query" }]);

    expect(
      trpcQueryKey(
        trpc.recordInspector.records,
        ["recordInspector", "records"],
        { table: "User", limit: 25 },
      ),
    ).toEqual([
      ["recordInspector", "records"],
      { input: { table: "User", limit: 25 }, type: "query" },
    ]);

    // Simulate a deeply nested sub-router path through the same tRPC proxy.
    const nestedProc = (
      trpc as unknown as {
        admin: { nested: { subProc: unknown } };
      }
    ).admin.nested.subProc;
    expect(
      trpcQueryKey(nestedProc, ["admin", "nested", "subProc"], { id: "row-1" }),
    ).toEqual([
      ["admin", "nested", "subProc"],
      { input: { id: "row-1" }, type: "query" },
    ]);
  });

  it("falls back to canonical tRPC v11 tuple keys for plain-object mocks and undefined procedures", () => {
    const plainMock = { useQuery: vi.fn() };

    expect(
      trpcQueryKey(plainMock, ["recordInspector", "tables"]),
    ).toEqual([["recordInspector", "tables"], { type: "query" }]);

    expect(
      trpcQueryKey(undefined, ["recordInspector", "records"], {
        table: "User",
      }),
    ).toEqual([
      ["recordInspector", "records"],
      { input: { table: "User" }, type: "query" },
    ]);

    expect(
      trpcQueryKey(null, ["admin", "nested", "detail"], 0),
    ).toEqual([["admin", "nested", "detail"], { input: 0, type: "query" }]);

    expect(
      trpcQueryKey(plainMock, ["admin", "nested", "detail"], ""),
    ).toEqual([["admin", "nested", "detail"], { input: "", type: "query" }]);

    expect(
      trpcQueryKey(plainMock, ["admin", "nested", "detail"], false),
    ).toEqual([["admin", "nested", "detail"], { input: false, type: "query" }]);

    expect(
      trpcQueryKey(plainMock, ["admin", "nested", "detail"], null),
    ).toEqual([["admin", "nested", "detail"], { input: null, type: "query" }]);
  });

  it("falls back cleanly when getQueryKey throws or returns an empty or non-array value", async () => {
    const getQueryKeyMock = vi.fn();
    vi.resetModules();
    vi.doMock("@trpc/react-query", () => ({
      getQueryKey: getQueryKeyMock,
    }));
    try {
      const mod = await import("./trpc-query-key");

      getQueryKeyMock.mockImplementationOnce(() => {
        throw new Error("missing _def");
      });
      expect(
        mod.trpcQueryKey({}, ["historicalAcademics", "list"], { page: 0 }),
      ).toEqual([
        ["historicalAcademics", "list"],
        { input: { page: 0 }, type: "query" },
      ]);

      getQueryKeyMock.mockReturnValueOnce([]);
      expect(
        mod.trpcQueryKey({}, ["historicalAcademics", "list"]),
      ).toEqual([["historicalAcademics", "list"], { type: "query" }]);

      getQueryKeyMock.mockReturnValueOnce("not-an-array");
      expect(
        mod.trpcQueryKey({}, ["historicalAcademics", "audit"], {
          recordId: "r1",
        }),
      ).toEqual([
        ["historicalAcademics", "audit"],
        { input: { recordId: "r1" }, type: "query" },
      ]);
    } finally {
      vi.doUnmock("@trpc/react-query");
      vi.resetModules();
    }
  });
});

describe("trpcProcedureKey", () => {
  it("builds procedure prefix keys from real tRPC proxies for top-level and nested sub-routers", () => {
    const trpc = createTRPCReact<AppRouter>();

    expect(
      trpcProcedureKey(trpc.admin.previewDeleteUser, [
        "admin",
        "previewDeleteUser",
      ]),
    ).toEqual([["admin", "previewDeleteUser"]]);

    const nestedProc = (
      trpc as unknown as {
        recovery: { checkpoints: { detail: unknown } };
      }
    ).recovery.checkpoints.detail;
    expect(
      trpcProcedureKey(nestedProc, ["recovery", "checkpoints", "detail"]),
    ).toEqual([["recovery", "checkpoints", "detail"]]);
  });

  it("falls back to [fallbackPath] for plain mocks, null/undefined, throwing, or empty getQueryKey results", async () => {
    expect(
      trpcProcedureKey({ useQuery: vi.fn() }, ["admin", "previewDeleteUser"]),
    ).toEqual([["admin", "previewDeleteUser"]]);
    expect(trpcProcedureKey(undefined, ["recovery", "list"])).toEqual([
      ["recovery", "list"],
    ]);
    expect(trpcProcedureKey(null, ["a", "b", "c"])).toEqual([["a", "b", "c"]]);

    const getQueryKeyMock = vi.fn();
    vi.resetModules();
    vi.doMock("@trpc/react-query", () => ({
      getQueryKey: getQueryKeyMock,
    }));
    try {
      const mod = await import("./trpc-query-key");

      getQueryKeyMock.mockImplementationOnce(() => {
        throw new Error("boom");
      });
      expect(mod.trpcProcedureKey({}, ["personCombine", "preview"])).toEqual([
        ["personCombine", "preview"],
      ]);

      getQueryKeyMock.mockReturnValueOnce([]);
      expect(mod.trpcProcedureKey({}, ["personCombine", "review"])).toEqual([
        ["personCombine", "review"],
      ]);

      getQueryKeyMock.mockReturnValueOnce(null);
      expect(mod.trpcProcedureKey({}, ["personCombine", "receipt"])).toEqual([
        ["personCombine", "receipt"],
      ]);
    } finally {
      vi.doUnmock("@trpc/react-query");
      vi.resetModules();
    }
  });
});

describe("trpcRouterPredicate", () => {
  it("matches tRPC v11 tuple keys and nested sub-routers for the target router only", () => {
    const match = trpcRouterPredicate("recordInspector");

    expect(
      match({ queryKey: [["recordInspector", "tables"], { type: "query" }] }),
    ).toBe(true);
    expect(
      match({
        queryKey: [
          ["recordInspector", "records"],
          { input: { table: "User", limit: 25 }, type: "query" },
        ],
      }),
    ).toBe(true);
    expect(
      match({ queryKey: [["recordInspector", "dependencies"]] }),
    ).toBe(true);
    expect(
      match({
        queryKey: [
          ["recordInspector", "nested", "deepProc"],
          { input: { id: "1" }, type: "query" },
        ],
      }),
    ).toBe(true);

    expect(
      match({ queryKey: [["admin", "accounts"], { type: "query" }] }),
    ).toBe(false);
    expect(
      match({
        queryKey: [["recordInspectorExtra", "tables"], { type: "query" }],
      }),
    ).toBe(false);
    expect(
      match({
        queryKey: [["admin", "recordInspector"], { type: "query" }],
      }),
    ).toBe(false);
  });

  it("rejects empty queryKey, non-array queryKey, and non-array queryKey[0]", () => {
    const match = trpcRouterPredicate("recordInspector");

    expect(match({ queryKey: [] })).toBe(false);
    expect(match({ queryKey: ["recordInspector", "tables"] })).toBe(false);
    expect(match({ queryKey: [null] })).toBe(false);
    expect(match({ queryKey: [undefined] })).toBe(false);
    expect(match({ queryKey: [123] })).toBe(false);
    expect(match({ queryKey: [{ router: "recordInspector" }] })).toBe(false);
    expect(
      match({ queryKey: "recordInspector" as unknown as readonly unknown[] }),
    ).toBe(false);
    expect(
      match({ queryKey: {} as unknown as readonly unknown[] }),
    ).toBe(false);
  });

  it("evicts all top-level and nested queries for the matched router from a real QueryClient without touching other entries", () => {
    activeQueryClient = createTestQueryClient();
    const qc = activeQueryClient;

    qc.setQueryData(
      [["recordInspector", "tables"], { type: "query" }],
      [{ name: "User" }],
    );
    qc.setQueryData(
      [
        ["recordInspector", "records"],
        { input: { table: "User", limit: 25 }, type: "query" },
      ],
      { rows: [{ id: "u1" }] },
    );
    qc.setQueryData(
      [
        ["recordInspector", "sub", "dependencies"],
        { input: { table: "User" }, type: "query" },
      ],
      { changes: [] },
    );
    qc.setQueryData(
      [["historicalAcademics", "list"], { input: { page: 0 }, type: "query" }],
      { records: [{ recordId: "r1" }] },
    );
    qc.setQueryData(["checkpoint-recovery", "private-intent-ledger"], {
      denied: false,
    });

    qc.removeQueries({ predicate: trpcRouterPredicate("recordInspector") });

    expect(
      qc
        .getQueryCache()
        .findAll({ predicate: trpcRouterPredicate("recordInspector") }),
    ).toHaveLength(0);
    expect(
      qc.getQueryData([
        ["historicalAcademics", "list"],
        { input: { page: 0 }, type: "query" },
      ]),
    ).toEqual({ records: [{ recordId: "r1" }] });
    expect(
      qc.getQueryData(["checkpoint-recovery", "private-intent-ledger"]),
    ).toEqual({ denied: false });
  });
});
