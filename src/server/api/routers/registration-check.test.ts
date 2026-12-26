import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as RegistrationModule from "~/server/auth/registration";
import type { db as DbClient } from "~/server/db";
import {
  rateLimitEntryCountForTest,
  resetRateLimitsForTest,
} from "~/server/rate-limit";

vi.mock("~/server/auth", () => ({ auth: async () => null }));
const mocks = vi.hoisted(() => ({
  resolveUsableCode: vi.fn(),
}));
vi.mock("~/server/auth/registration", async (importOriginal) => {
  const actual = await importOriginal<typeof RegistrationModule>();
  return {
    ...actual,
    resolveUsableCode: mocks.resolveUsableCode,
  };
});

import { registrationRouter } from "./registration";

const originalTrustProxy = process.env.SIGNUP_TRUST_PROXY;

beforeEach(() => {
  vi.clearAllMocks();
  resetRateLimitsForTest();
  mocks.resolveUsableCode.mockResolvedValue({
    ok: true,
    row: {
      id: "reg-1",
      kind: "ADMIN",
      email: "secret@example.test",
      pendingEmail: "pending@example.test",
      emailVerifiedAt: null,
    },
  });
});

afterEach(() => {
  if (originalTrustProxy === undefined) delete process.env.SIGNUP_TRUST_PROXY;
  else process.env.SIGNUP_TRUST_PROXY = originalTrustProxy;
});

it("strips PII and kind from registration.check", async () => {
  const caller = registrationRouter.createCaller({
    db: {} as unknown as typeof DbClient,
    session: null,
    headers: new Headers(),
  });
  const result = await caller.check({ code: "AB234" });
  expect(result).toEqual({ ok: true, emailVerified: false });
  expect(Object.keys(result).sort()).toEqual(["emailVerified", "ok"]);
});

it("ignores spoofed x-forwarded-for/x-real-ip headers and only trusts x-signup-client-ip when SIGNUP_TRUST_PROXY=true", async () => {
  delete process.env.SIGNUP_TRUST_PROXY;
  // 150 calls with distinct spoofed headers all share reg:ip:unknown and trip the 150/IP limit.
  for (let i = 0; i < 150; i++) {
    const code = `A${String(i).padStart(4, "0")}`;
    const caller = registrationRouter.createCaller({
      db: {} as unknown as typeof DbClient,
      session: null,
      headers: new Headers({
        "x-forwarded-for": `198.51.100.${(i % 200) + 1}`,
        "x-real-ip": `198.51.100.${(i % 200) + 50}`,
      }),
    });
    await caller.check({ code });
  }
  await expect(
    registrationRouter
      .createCaller({
        db: {} as unknown as typeof DbClient,
        session: null,
        headers: new Headers({ "x-forwarded-for": "203.0.113.99" }),
      })
      .check({ code: "Z9999" }),
  ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });

  // With SIGNUP_TRUST_PROXY=true, a distinct trusted proxy IP gets its own bucket.
  process.env.SIGNUP_TRUST_PROXY = "true";
  await expect(
    registrationRouter
      .createCaller({
        db: {} as unknown as typeof DbClient,
        session: null,
        headers: new Headers({ "x-signup-client-ip": "192.0.2.42" }),
      })
      .check({ code: "Z9998" }),
  ).resolves.toEqual({ ok: true, emailVerified: false });
});

it("peeks per-code buckets before lookup and never allocates per-code entries for nonexistent codes", async () => {
  mocks.resolveUsableCode.mockResolvedValue({ ok: false, error: "not-found" });
  const caller = registrationRouter.createCaller({
    db: {} as unknown as typeof DbClient,
    session: null,
    headers: new Headers(),
  });
  for (let i = 0; i < 40; i++) {
    const code = `B${String(i).padStart(4, "0")}`;
    await expect(caller.check({ code })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
  }
  // Only reg:ip and reg:global exist — zero reg:code:* buckets allocated for bogus codes.
  expect(rateLimitEntryCountForTest("registration")).toBe(2);
});
