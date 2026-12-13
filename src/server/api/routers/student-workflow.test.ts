import { describe, expect, it, vi } from "vitest";
import { createCallerFactory } from "~/server/api/trpc";
import { studentWorkflowRouter } from "./student-workflow";

describe("studentWorkflowRouter.editAvailability input contract (#1218)", () => {
  it("rejects calls omitting expectedVersion so callers cannot bypass optimistic concurrency", async () => {
    const db = {
      user: {
        findUnique: vi.fn().mockResolvedValue({
          id: "student-1",
          role: "STUDENT",
          name: "Alex Student",
          username: "alex",
          tutorId: null,
          tutorAccessRevoked: false,
          crewStatus: null,
          canTranslate: false,
          sessionVersion: 0,
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
          historyAccessRevision: 0,
          mustChangePassword: false,
          emailVerifiedAt: new Date("2026-09-01T00:00:00Z"),
          tuteeMember: true,
          schoolDeparture: null,
        }),
      },
      auditLog: {
        create: vi.fn().mockResolvedValue({ id: "audit-1" }),
      },
      $queryRaw: vi.fn().mockResolvedValue([]),
    };
    const caller = createCallerFactory(studentWorkflowRouter)({
      db: db as never,
      headers: new Headers(),
      session: {
        user: { id: "student-1" },
        role: "STUDENT",
        tutorId: null,
        expires: "2099-01-01",
      },
    });

    await expect(
      caller.editAvailability({
        id: "req-1",
        slotIds: ["slot-1"],
      } as never),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});
