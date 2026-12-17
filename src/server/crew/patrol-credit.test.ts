import { expect, it, vi } from "vitest";
import type { TransactionDb } from "~/server/transactions";
import {
  eligiblePatrolCredit,
  evaluateLiveCrewPatrolEligibility,
  isRecentPatrol,
  lockPatrolCreditOwner,
  patrolEvidenceWindows,
} from "./patrol-credit";

const observation = (instant: string) => ({ observedAt: new Date(instant) });
it("normalizes equivalent instants, ignores ordering, and reserves every observed interval", () => {
  expect(patrolEvidenceWindows([
    observation("2026-09-01T16:20:00+08:00"), observation("2026-09-01T08:19:59.999Z"),
    observation("2026-09-01T08:20:00Z"),
  ]).map((date) => date.toISOString())).toEqual(["2026-09-01T08:00:00.000Z", "2026-09-01T08:20:00.000Z"]);
});
it("accepts only recent sweeps for automatic credit; historical/invalid evidence earns none", () => {
  const now = new Date("2026-09-01T08:20:00Z");
  expect(isRecentPatrol([observation("2026-09-01T08:00:00Z"), observation("2026-09-01T08:21:00Z")], now)).toBe(true);
  expect(isRecentPatrol([observation("2026-09-01T07:59:59.999Z"), { observedAt: now }], now)).toBe(false);
  expect(isRecentPatrol([observation("2026-09-01T08:21:00.001Z")], now)).toBe(false);
  expect(isRecentPatrol([], now)).toBe(false);
  expect(isRecentPatrol([observation("invalid")], now)).toBe(false);
});
it("does not let a fixed interval boundary bypass the rolling server-time cooldown", async () => {
  const latest = vi.fn().mockResolvedValue({ creditAwardedAt: new Date("2026-09-01T08:19:59Z") });
  const claim = vi.fn().mockResolvedValue(null);
  const tx = { patrol: { findFirst: latest }, patrolCreditWindow: { findFirst: claim } } as unknown as TransactionDb;
  const now = new Date("2026-09-01T08:20:00Z");
  expect(await eligiblePatrolCredit(tx, ["live", "retired"], [{ observedAt: now }], now)).toBe(false);
  expect(claim).not.toHaveBeenCalled();
  const later = new Date("2026-09-01T08:39:59Z");
  expect(await eligiblePatrolCredit(tx, ["live", "retired"], [{ observedAt: later }], later)).toBe(true);
  expect(latest).toHaveBeenLastCalledWith({
    where: { crewUserId: { in: ["live", "retired"] }, creditAwardedAt: { not: null } },
    orderBy: { creditAwardedAt: "desc" }, select: { creditAwardedAt: true },
  });
  claim.mockResolvedValue({ patrolId: "old" });
  expect(await eligiblePatrolCredit(tx, ["live", "retired"], [{ observedAt: later }], later)).toBe(false);
});

it("rejects hard-deleted authors cleanly in lockPatrolCreditOwner instead of throwing P2025", async () => {
  const tx = {
    $executeRaw: vi.fn().mockResolvedValue(0),
    user: {
      findUnique: vi.fn().mockResolvedValue(null),
      findUniqueOrThrow: vi.fn().mockRejectedValue(new Error("P2025")),
    },
  } as unknown as TransactionDb;
  await expect(lockPatrolCreditOwner(tx, "missing-user", false)).rejects.toMatchObject({
    code: "FORBIDDEN",
    message: "Active crew access required.",
  });
  await expect(lockPatrolCreditOwner(tx, "missing-user", true)).rejects.toMatchObject({
    code: "NOT_FOUND",
    message: "Patrol author account not found.",
  });
});

it("locks retirement chains in sorted ascending order and rejects chain mutations with CONFLICT", async () => {
  const lockedKeys: string[] = [];
  let mutated = false;
  const users = new Map<string, { id: string; mergedIntoId: string | null }>([
    ["u-z", { id: "u-z", mergedIntoId: "u-a" }],
    ["u-a", { id: "u-a", mergedIntoId: null }],
    ["u-b", { id: "u-b", mergedIntoId: null }],
  ]);
  const tx = {
    $executeRaw: vi.fn(async (_strings: TemplateStringsArray, key: string) => {
      lockedKeys.push(key);
      if (key === "account-profile:u-z" && !mutated) {
        mutated = true;
        users.get("u-a")!.mergedIntoId = "u-b";
      }
      return 0;
    }),
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => users.get(where.id) ?? null),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = users.get(where.id);
        if (!row) throw new Error("missing");
        return row;
      }),
    },
  } as unknown as TransactionDb;

  await expect(lockPatrolCreditOwner(tx, "u-z", false)).rejects.toMatchObject({
    code: "CONFLICT",
    message: "Account changed. Reload before submitting.",
  });
  expect(lockedKeys).toEqual(["account-profile:u-a", "account-profile:u-z"]);
});

it("evaluates post-lock live crew patrol eligibility with exact FORBIDDEN reasons", () => {
  const base = {
    role: "CREW",
    crewStatus: "ACTIVE",
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    emailVerifiedAt: new Date("2026-09-01T00:00:00Z"),
    mustChangePassword: false,
    schoolDeparture: null,
  };
  expect(evaluateLiveCrewPatrolEligibility(base, true)).toEqual({ allowed: true });
  expect(evaluateLiveCrewPatrolEligibility(null, true)).toMatchObject({
    allowed: false,
    code: "FORBIDDEN",
    reason: "ACCOUNT_MISSING",
  });
  expect(evaluateLiveCrewPatrolEligibility(base, false)).toMatchObject({
    allowed: false,
    code: "FORBIDDEN",
    reason: "CREW_FEATURE_DISABLED",
  });
  expect(
    evaluateLiveCrewPatrolEligibility({ ...base, crewStatus: "INACTIVE" }, true),
  ).toMatchObject({
    allowed: false,
    code: "FORBIDDEN",
    reason: "CREW_STATUS_NOT_ACTIVE",
  });
  expect(
    evaluateLiveCrewPatrolEligibility(
      { ...base, role: "HEAD", crewStatus: null, schoolDeparture: { reason: "GRADUATED" } },
      true,
    ),
  ).toMatchObject({
    allowed: false,
    code: "FORBIDDEN",
    reason: "SCHOOL_DEPARTURE",
  });
});
