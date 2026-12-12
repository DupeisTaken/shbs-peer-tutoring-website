import { describe, expect, it, vi } from "vitest";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { createCallerFactory, createTRPCRouter } from "../trpc";
import { personalScheduleRouter } from "./personal-schedule";
import type { db as DbType } from "~/server/db";

const createCaller = createCallerFactory(
  createTRPCRouter({ personalSchedule: personalScheduleRouter }),
);

describe("personalSchedule panelReady SQL eligibility guard (#1064)", () => {
  it("enforces tutorAccessRevoked, mergedIntoId, recoveryVoidedAt, and active SchoolDeparture in the panelReady CTE", async () => {
    let capturedSql = "";
    const mockDb = {
      tutor: {
        findUnique: vi.fn().mockResolvedValue({
          id: "mine",
          status: "ACTIVE",
        }),
      },
      user: {
        findUnique: vi.fn().mockResolvedValue({
          id: "owner",
          role: "ADMIN",
          tutorId: "mine",
          tutorAccessRevoked: false,
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
          historyAccessRevision: 0,
          emailVerifiedAt: new Date("2026-10-01T00:00:00Z"),
          mustChangePassword: false,
          schoolDeparture: null,
        }),
      },
      programSettings: {
        findUnique: vi.fn().mockResolvedValue({ timeZone: "Asia/Shanghai" }),
      },
      programFeature: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      interviewAssignment: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      $queryRaw: vi.fn().mockImplementation((query: unknown) => {
        if (Array.isArray(query)) {
          capturedSql = query.map(String).join("?");
        } else if (
          query &&
          typeof query === "object" &&
          "strings" in query &&
          Array.isArray(query.strings)
        ) {
          capturedSql = query.strings.map(String).join("?");
        }
        return Promise.resolve([]);
      }),
    };

    const caller = createCaller({
      db: mockDb as unknown as typeof DbType,
      headers: new Headers(),
      session: {
        user: { id: "owner" },
        role: "ADMIN",
        tutorId: "mine",
        expires: "2099-01-01",
      },
    }).personalSchedule;

    await caller.interviews({ includeSummary: true });

    expect(mockDb.$queryRaw).toHaveBeenCalledOnce();
    const panelReadyBlock = capturedSql.slice(
      capturedSql.indexOf("AND NOT EXISTS ("),
      capturedSql.indexOf('AS "panelReady"'),
    );
    expect(panelReadyBlock).toContain(
      'LEFT JOIN "SchoolDeparture" sd ON sd."userId" = u.id',
    );
    expect(panelReadyBlock).toContain("t.status <> 'ACTIVE'");
    expect(panelReadyBlock).toContain("u.id IS NULL");
    expect(panelReadyBlock).toContain('u."suspendedAt" IS NOT NULL');
    expect(panelReadyBlock).toContain('u."tutorAccessRevoked"');
    expect(panelReadyBlock).toContain('u."mergedIntoId" IS NOT NULL');
    expect(panelReadyBlock).toContain('u."recoveryVoidedAt" IS NOT NULL');
    expect(panelReadyBlock).toContain("sd.reason IS NOT NULL");
  });
});
