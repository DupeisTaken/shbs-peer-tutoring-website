import { afterAll, expect, it, vi } from "vitest";
import { db } from "./db";
import { withSignupLease } from "./signup-admission";
import { assertIsolatedTestDatabase } from "~/test/database-guard";

afterAll(() => db.$disconnect());
it("admits every available slot during simultaneous allocation and rejects only overflow", async () => {
  assertIsolatedTestDatabase(process.env.DATABASE_URL);
  const lane = "simultaneous-test";
  const slots = 6;
  await db.signupLease.deleteMany({ where: { slot: { startsWith: `${lane}:` } } });
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  let entered = 0;
  // Start all six acquisitions together (leaving pool headroom on the 8-connection test pool).
  const results = Promise.allSettled(Array.from({ length: slots }, () => withSignupLease(db, lane, async () => {
    entered++;
    await pending;
  }, slots)));
  let settled: PromiseSettledResult<void>[] = [];
  try {
    await vi.waitFor(() => expect(entered).toBe(slots), { timeout: 8_000 });
    await expect(withSignupLease(db, lane, async () => undefined, slots)).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  } finally {
    release();
    settled = await results;
  }
  expect(settled.every((result) => result.status === "fulfilled")).toBe(true);
  expect(await db.signupLease.count({ where: { slot: { startsWith: `${lane}:` } } })).toBe(0);
}, 15_000);
