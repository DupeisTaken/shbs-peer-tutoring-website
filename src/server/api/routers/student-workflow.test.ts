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

describe("studentWorkflowRouter.tutorRoster contact details", () => {
  it("passes tutee phone, preferred contact, email, and missing-phone status for active tutees while redacting inactive ones", async () => {
    const slot = {
      id: "slot-1",
      label: "Mon A",
      dayOfWeek: 1,
      startMin: 930,
      endMin: 990,
      active: true,
      createdAt: new Date(0),
    };
    const db = {
      user: {
        findUnique: vi.fn().mockResolvedValue({
          id: "tutor-user-1",
          role: "TUTOR",
          name: "Tutor One",
          username: "tutor1",
          tutorId: "tutor-1",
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
          tuteeMember: false,
          schoolDeparture: null,
        }),
      },
      studentSurvey: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      tutor: {
        findUnique: vi.fn().mockResolvedValue({ status: "ACTIVE" }),
      },
      pairing: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      pairingExecutionSuccessor: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      participantExecutionSuccessor: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      pairingTutee: {
        findMany: vi.fn().mockResolvedValue([
          {
            pairingId: "pairing-1",
            tuteeId: "tutee-active",
            pairing: { termId: "term-1" },
            tutee: {
              id: "tutee-active",
              status: "ACTIVE",
              email: "signup@example.test",
              phone: "555-234-5678",
              preferredContact: "text me after 4pm",
              user: { email: "account@example.test" },
              availabilities: [{ slot }],
            },
          },
          {
            pairingId: "pairing-2",
            tuteeId: "tutee-missing-phone",
            pairing: { termId: "term-1" },
            tutee: {
              id: "tutee-missing-phone",
              status: "ACTIVE",
              email: "nophone@example.test",
              phone: null,
              preferredContact: "text me",
              user: null,
              availabilities: [{ slot }],
            },
          },
          {
            pairingId: "pairing-3",
            tuteeId: "tutee-inactive",
            pairing: { termId: "term-1" },
            tutee: {
              id: "tutee-inactive",
              status: "INACTIVE",
              email: "removed@example.test",
              phone: "555-000-1111",
              preferredContact: "call me",
              user: { email: "removed-account@example.test" },
              availabilities: [{ slot }],
            },
          },
        ]),
      },
      studentRequestReview: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      studentRequestExecutionAssignment: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      participantTransition: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      programSettings: {
        findUnique: vi.fn().mockResolvedValue({
          id: "default",
          signupFields: null,
          secondaryEmailBindingEnabled: false,
        }),
      },
      $queryRaw: vi.fn().mockResolvedValue([]),
    };
    const caller = createCallerFactory(studentWorkflowRouter)({
      db: db as never,
      headers: new Headers(),
      session: {
        user: { id: "tutor-user-1" },
        role: "TUTOR",
        tutorId: "tutor-1",
        expires: "2099-01-01",
      },
    });

    const rows = await caller.tutorRoster();
    expect(rows).toEqual([
      expect.objectContaining({
        tuteeId: "tutee-active",
        email: "account@example.test",
        phone: "555-234-5678",
        contact: "text me after 4pm",
        contactMissingPhone: false,
        slots: [slot],
      }),
      expect.objectContaining({
        tuteeId: "tutee-missing-phone",
        email: "nophone@example.test",
        phone: null,
        contact: "text me",
        contactMissingPhone: true,
        slots: [slot],
      }),
      expect.objectContaining({
        tuteeId: "tutee-inactive",
        email: null,
        phone: null,
        contact: null,
        contactMissingPhone: false,
        slots: [],
      }),
    ]);

    // Inactive tutors must also have tutee contact details and slots redacted.
    db.tutor.findUnique.mockResolvedValueOnce({ status: "OPTED_OUT" });
    const inactiveTutorRows = await caller.tutorRoster();
    expect(inactiveTutorRows[0]).toEqual(
      expect.objectContaining({
        tuteeId: "tutee-active",
        email: null,
        phone: null,
        contact: null,
        contactMissingPhone: false,
        slots: [],
      }),
    );
  });
});
