import { describe, expect, it } from "vitest";
import {
  findDatabaseErrorCode,
  isDeadlockError,
  isLockNotAvailableError,
  isSerializationError,
  isUniqueConstraintError,
  walkErrorChain,
} from "./pg-errors";

describe("pg-errors", () => {
  it("detects unique constraint codes (Prisma P2002 and PG 23505) across nested wrappers", () => {
    expect(isUniqueConstraintError({ code: "P2002" })).toBe(true);
    expect(isUniqueConstraintError({ code: "23505" })).toBe(true);
    expect(isUniqueConstraintError({ originalCode: "23505" })).toBe(true);
    expect(
      isUniqueConstraintError({
        code: "P2010",
        driverAdapterError: { cause: { originalCode: "23505" } },
      }),
    ).toBe(true);
    expect(
      isUniqueConstraintError({ meta: { cause: { code: "P2002" } } }),
    ).toBe(true);
    // Prisma Pxxxx codes do not match originalCode.
    expect(isUniqueConstraintError({ originalCode: "P2002" })).toBe(false);
    expect(isUniqueConstraintError({ code: "23503" })).toBe(false);
    expect(isUniqueConstraintError(null)).toBe(false);
  });

  it("distinguishes serialization (P2034/40001), deadlock (40P01), and lock-not-available (55P03)", () => {
    expect(isSerializationError({ code: "P2034" })).toBe(true);
    expect(isSerializationError({ code: "40001" })).toBe(true);
    expect(isSerializationError({ cause: { originalCode: "40001" } })).toBe(
      true,
    );
    expect(isSerializationError({ code: "40P01" })).toBe(false);

    expect(isDeadlockError({ code: "40P01" })).toBe(true);
    expect(isDeadlockError({ driverAdapterError: { originalCode: "40P01" } })).toBe(
      true,
    );
    expect(isDeadlockError({ code: "40001" })).toBe(false);

    expect(isLockNotAvailableError({ code: "55P03" })).toBe(true);
    expect(isLockNotAvailableError({ meta: { originalCode: "55P03" } })).toBe(
      true,
    );
    expect(isLockNotAvailableError({ code: "40P01" })).toBe(false);
  });

  it("handles cyclic error graphs and enforces maxDepth without throwing", () => {
    const cyclic: Record<string, unknown> = { code: "P2010" };
    cyclic.cause = cyclic;
    expect(findDatabaseErrorCode(cyclic, ["40P01"])).toBeNull();
    expect(findDatabaseErrorCode(cyclic)).toBe("P2010");

    // Deep chain exceeding maxDepth=2
    const deep = {
      cause: { cause: { cause: { code: "40P01" } } },
    };
    expect(findDatabaseErrorCode(deep, ["40P01"], { maxDepth: 2 })).toBeNull();
    expect(findDatabaseErrorCode(deep, ["40P01"], { maxDepth: 3 })).toBe(
      "40P01",
    );

    const visited: object[] = [];
    expect(
      walkErrorChain(cyclic, (node) => {
        visited.push(node);
        return false;
      }),
    ).toBe(false);
    expect(visited).toHaveLength(1);
  });
});
