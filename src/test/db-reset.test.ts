import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  resetPublicTablesCacheForTest,
  resetTestDatabase,
} from "./db-reset";

const originalDatabaseUrl = process.env.DATABASE_URL;

beforeEach(() => {
  resetPublicTablesCacheForTest();
  process.env.DATABASE_URL =
    "postgresql://postgres:postgres@localhost:5432/shbs_shipping_test";
});

afterEach(() => {
  resetPublicTablesCacheForTest();
  if (originalDatabaseUrl === undefined) {
    delete process.env.DATABASE_URL;
  } else {
    process.env.DATABASE_URL = originalDatabaseUrl;
  }
});

it("refuses to run against a non-*_test database before issuing any SQL", async () => {
  process.env.DATABASE_URL =
    "postgresql://postgres:postgres@localhost:5432/shbs_production";
  const client = {
    $queryRaw: vi.fn(),
    $executeRawUnsafe: vi.fn(),
  };

  await expect(resetTestDatabase(client)).rejects.toThrow();
  expect(client.$queryRaw).not.toHaveBeenCalled();
  expect(client.$executeRawUnsafe).not.toHaveBeenCalled();
});

it("caches public table discovery once and truncates only dirty tables in one PL/pgSQL block", async () => {
  const client = {
    $queryRaw: vi.fn().mockResolvedValue([
      { tablename: "ProgramCalendarDay" },
      { tablename: "ProgramCalendarPolicyRevision" },
      { tablename: "User" },
    ]),
    $executeRawUnsafe: vi.fn().mockResolvedValue(0),
  };

  await resetTestDatabase(client);
  await resetTestDatabase(client);

  expect(client.$queryRaw).toHaveBeenCalledTimes(1);
  expect(client.$executeRawUnsafe).toHaveBeenCalledTimes(2);

  const sql = client.$executeRawUnsafe.mock.calls[0]?.[0] as string;
  expect(sql).toContain("'ProgramCalendarDay'");
  expect(sql).toContain("'ProgramCalendarPolicyRevision'");
  expect(sql).toContain("'User'");
  expect(sql).toContain("SELECT EXISTS (SELECT 1 FROM public.%I)");
  expect(sql).toContain("TRUNCATE TABLE");
  expect(sql).toContain("has_calendar_day AND NOT has_policy_rev");
  expect(sql).toContain('public."ProgramCalendarPolicyRevision"');
});

it("recovers the cache if initial table discovery fails", async () => {
  const client = {
    $queryRaw: vi
      .fn()
      .mockRejectedValueOnce(new Error("transient connect failure"))
      .mockResolvedValueOnce([{ tablename: "User" }]),
    $executeRawUnsafe: vi.fn().mockResolvedValue(0),
  };

  await expect(resetTestDatabase(client)).rejects.toThrow(
    "transient connect failure",
  );
  await resetTestDatabase(client);

  expect(client.$queryRaw).toHaveBeenCalledTimes(2);
  expect(client.$executeRawUnsafe).toHaveBeenCalledTimes(1);
});
