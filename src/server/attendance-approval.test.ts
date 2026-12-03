import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TransactionDb } from "~/server/transactions";

const events: string[] = [];

vi.mock("~/server/attendance-schedule", () => ({
  lockAttendanceSchedule: vi.fn(async (_tx: unknown, write?: boolean) => {
    events.push(`lockAttendanceSchedule:${Boolean(write)}`);
  }),
}));

vi.mock("~/server/auth/username", () => ({
  lockUsernameNamespace: vi.fn(async () => {
    events.push("lockUsernameNamespace");
  }),
}));

vi.mock("~/server/crew/patrol-credit", () => ({
  lockPatrolCreditOwner: vi.fn(
    async (_tx: unknown, authorId: string, historical?: boolean) => {
      events.push(`lockPatrolCreditOwner:${authorId}:${Boolean(historical)}`);
      return [authorId];
    },
  ),
}));

vi.mock("~/server/qualifications", () => ({
  lockCatalogue: vi.fn(async () => {
    events.push("lockCatalogue");
  }),
}));

vi.mock("~/server/session-planning", () => ({
  lockSessionPlanning: vi.fn(async () => {
    events.push("lockSessionPlanning");
  }),
}));

vi.mock("~/server/transactions", () => ({
  lockEntity: vi.fn(async (_tx: unknown, key: string) => {
    events.push(`lockEntity:${key}`);
  }),
}));

import {
  lockAttendanceApproval,
  lockAttendanceApprovalTarget,
} from "./attendance-approval";

function createMockTx(overrides: Record<string, unknown> = {}): TransactionDb {
  return {
    $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join("?").trim();
      events.push(`queryRaw:${sql}:${values.map(String).join(",")}`);
      return [];
    }),
    session: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        events.push(`session.findUnique:${where.id}`);
        return null;
      }),
    },
    patrol: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        events.push(`patrol.findUnique:${where.id}`);
        return null;
      }),
    },
    ...overrides,
  } as unknown as TransactionDb;
}

describe("attendance approval lock ordering", () => {
  beforeEach(() => {
    events.length = 0;
    vi.clearAllMocks();
  });

  it("acquires username namespace before User FOR SHARE for corrections.correctPatrol", async () => {
    const tx = createMockTx();
    await lockAttendanceApproval(tx, "corrections.correctPatrol", [
      "user-b",
      "user-a",
      "user-b",
    ]);

    expect(events).toEqual([
      "lockAttendanceSchedule:false",
      "lockEntity:program:period",
      "lockUsernameNamespace",
      'queryRaw:SELECT id FROM "User" WHERE id = ? FOR SHARE:user-a',
      'queryRaw:SELECT id FROM "User" WHERE id = ? FOR SHARE:user-b',
    ]);
  });

  it("acquires username namespace and User FOR SHARE before catalogue/planning for admin.updateTimeSlot and corrections.correctAttendance", async () => {
    const tx = createMockTx();
    await lockAttendanceApproval(tx, "admin.updateTimeSlot", ["user-1"]);
    expect(events).toEqual([
      "lockAttendanceSchedule:true",
      "lockEntity:program:period",
      "lockUsernameNamespace",
      'queryRaw:SELECT id FROM "User" WHERE id = ? FOR SHARE:user-1',
      "lockCatalogue",
      "lockSessionPlanning",
    ]);

    events.length = 0;
    await lockAttendanceApproval(tx, "corrections.correctAttendance", [
      "user-b",
      "user-a",
      "user-b",
    ]);
    expect(events).toEqual([
      "lockAttendanceSchedule:false",
      "lockEntity:program:period",
      "lockUsernameNamespace",
      'queryRaw:SELECT id FROM "User" WHERE id = ? FOR SHARE:user-a',
      'queryRaw:SELECT id FROM "User" WHERE id = ? FOR SHARE:user-b',
    ]);
  });

  it("pre-locks patrol credit owner before User FOR SHARE when value is provided for corrections.correctPatrol", async () => {
    const tx = createMockTx({
      patrol: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
          events.push(`patrol.findUnique:${where.id}`);
          return { crewUserId: "crew-owner-1" };
        }),
      },
    });
    await lockAttendanceApproval(
      tx,
      "corrections.correctPatrol",
      ["user-b", "user-a"],
      { value: { id: "patrol-99" }, deferDomainLocks: true },
    );
    expect(events).toEqual([
      "lockAttendanceSchedule:false",
      "lockEntity:program:period",
      "lockUsernameNamespace",
      "patrol.findUnique:patrol-99",
      "lockPatrolCreditOwner:crew-owner-1:true",
      'queryRaw:SELECT id FROM "User" WHERE id = ? FOR SHARE:user-a',
      'queryRaw:SELECT id FROM "User" WHERE id = ? FOR SHARE:user-b',
    ]);
  });

  it("locks patrol credit owner before patrol entity during corrections.correctPatrol target locking", async () => {
    const tx = createMockTx({
      patrol: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
          events.push(`patrol.findUnique:${where.id}`);
          return { crewUserId: "crew-owner-1" };
        }),
      },
    });

    await lockAttendanceApprovalTarget(tx, "corrections.correctPatrol", {
      id: "patrol-42",
    });

    expect(events).toEqual([
      "patrol.findUnique:patrol-42",
      "lockPatrolCreditOwner:crew-owner-1:true",
      "lockEntity:patrol:patrol-42",
    ]);
  });

  it("still locks the patrol entity cleanly when the patrol record is missing", async () => {
    const tx = createMockTx();
    await lockAttendanceApprovalTarget(tx, "corrections.correctPatrol", {
      id: "patrol-missing",
    });

    expect(events).toEqual([
      "patrol.findUnique:patrol-missing",
      "lockEntity:patrol:patrol-missing",
    ]);
  });
});
