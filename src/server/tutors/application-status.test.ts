import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainDb } from "~/server/transactions";
import {
  reconcileApplication,
  reconcileApplicationPrelocked,
} from "./application-status";

const mocks = vi.hoisted(() => ({
  events: [] as string[],
  lockUsernameNamespace: vi.fn(async () => {
    mocks.events.push("username-namespace");
  }),
  lockAccountProfiles: vi.fn(async () => {
    mocks.events.push("account-profiles");
  }),
  lockSessionPlanning: vi.fn(async () => {
    mocks.events.push("session-planning");
  }),
  lockApplicationReview: vi.fn(async () => {
    mocks.events.push("application-review");
  }),
  invalidateSessionPlansForPairings: vi.fn(async () => undefined),
  resolvePromotionProfileLockIds: vi.fn(async () => []),
}));

vi.mock("~/server/auth/username", () => ({
  lockUsernameNamespace: mocks.lockUsernameNamespace,
}));
vi.mock("~/server/account-profile-lock", () => ({
  lockAccountProfiles: mocks.lockAccountProfiles,
}));
vi.mock("./promote", () => ({
  promoteApplicantToTutorPrelocked: vi.fn(async () => undefined),
  resolvePromotionProfileLockIds: mocks.resolvePromotionProfileLockIds,
}));
vi.mock("~/server/request-invalidity", () => ({
  lockApplicationReview: mocks.lockApplicationReview,
  assertRequestProcessable: vi.fn(() => undefined),
}));
vi.mock("~/server/imported-records", () => ({
  assertMutableProgramRecords: vi.fn(async () => undefined),
}));
vi.mock("~/server/session-planning", () => ({
  lockSessionPlanning: mocks.lockSessionPlanning,
  invalidateSessionPlansForPairings: mocks.invalidateSessionPlansForPairings,
}));
vi.mock("~/server/transactions", () => ({
  inTransaction: async <T>(db: unknown, fn: (tx: unknown) => Promise<T>) =>
    fn(db),
  lockEntity: vi.fn(async (_tx: unknown, key: string) => {
    mocks.events.push(`entity:${key}`);
  }),
}));

describe("reconcileApplicationPrelocked reversal invariants (#1036)", () => {
  beforeEach(() => {
    mocks.events.length = 0;
    mocks.invalidateSessionPlansForPairings.mockClear();
    mocks.lockSessionPlanning.mockClear();
    mocks.lockApplicationReview.mockClear();
  });
  it("releases disbanded pairing reservations and applies the canonical surviving-active-pairing predicate", async () => {
    const pairingTuteeDeleteMany = vi.fn(async () => ({ count: 2 }));
    const pairingUpdateMany = vi.fn(async () => ({ count: 1 }));
    const pairingGroupDeleteMany = vi.fn(async () => ({ count: 0 }));
    const tuteeUpdateMany = vi.fn(async () => ({ count: 1 }));
    const tx = {
      tutorApplication: {
        findUniqueOrThrow: vi.fn(async () => ({
          id: "app-1",
          type: "INITIAL",
          status: "REJECTED",
          email: "tutor@example.test",
          promotedTutorId: "tutor-1",
          invalidatedAt: null,
        })),
        count: vi.fn(async () => 0),
      },
      registrationCode: {
        findMany: vi.fn(async () => [{ tutorId: "tutor-1" }]),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      importedRecordProvenance: {
        findMany: vi.fn(async () => []),
      },
      tutor: {
        update: vi.fn(async () => ({ id: "tutor-1", status: "ARCHIVED" })),
      },
      pairingTutee: {
        findMany: vi.fn(
          async (args?: {
            where?: { pairing?: { id?: { notIn?: string[] } } };
          }) => {
            const excluded = new Set(args?.where?.pairing?.id?.notIn ?? []);
            return [
              { pairingId: "pairing-1", tuteeId: "tutee-1" },
              { pairingId: "pairing-1", tuteeId: "tutee-2" },
              { pairingId: "superseded-pairing", tuteeId: "tutee-superseded" },
            ].filter((row) => !excluded.has(row.pairingId));
          },
        ),
        deleteMany: pairingTuteeDeleteMany,
      },
      pairingExecutionSuccessor: {
        findMany: vi.fn(async () => [{ sourcePairingId: "superseded-pairing" }]),
      },
      pairing: {
        findMany: vi.fn(async () => [
          {
            id: "pairing-1",
            groupId: null,
            scheduleConfirmed: true,
            roomId: "room-1",
            roomNeedsAssignment: false,
            roomShortageKey: null,
            tutees: [],
          },
        ]),
        updateMany: pairingUpdateMany,
      },
      pairingGroup: {
        deleteMany: pairingGroupDeleteMany,
      },
      tutee: {
        updateMany: tuteeUpdateMany,
      },
    } as unknown as DomainDb;

    await reconcileApplicationPrelocked(tx, "app-1", []);

    // Superseded transferred pairings must be excluded from active-term detachment (#1325).
    expect(pairingTuteeDeleteMany).toHaveBeenCalledWith({
      where: { pairingId: { in: ["pairing-1"] } },
    });

    // Disbanded pairing reservations must be released and future session plans invalidated (#1384).
    expect(pairingUpdateMany).toHaveBeenCalledWith({
      where: { id: { in: ["pairing-1"] } },
      data: {
        groupId: null,
        scheduleConfirmed: false,
        roomId: null,
        roomNeedsAssignment: false,
        roomShortageKey: null,
        roomVersion: { increment: 1 },
      },
    });
    expect(mocks.invalidateSessionPlansForPairings).toHaveBeenCalledWith(
      tx,
      ["pairing-1"],
      expect.any(Date),
      { prelockedUsers: true },
    );

    // Survivor predicate must exclude superseded pairings, VIEWER users, and departed tutors.
    expect(tuteeUpdateMany).toHaveBeenCalledWith({
      where: {
        id: { in: ["tutee-1", "tutee-2"] },
        status: "ACTIVE",
        pairings: {
          none: {
            pairing: {
              id: { notIn: ["superseded-pairing"] },
              term: { active: true },
              tutor: {
                status: "ACTIVE",
                OR: [
                  { user: null },
                  {
                    user: {
                      role: { not: "VIEWER" },
                      tutorAccessRevoked: false,
                      suspendedAt: null,
                      mergedIntoId: null,
                      recoveryVoidedAt: null,
                      OR: [
                        { schoolDeparture: { is: null } },
                        { schoolDeparture: { is: { reason: null } } },
                      ],
                    },
                  },
                ],
              },
            },
          },
        },
      },
      data: { status: "PENDING" },
    });
  });

  it("short-circuits reservation release and tutee requeue when the tutor has no non-superseded active-term links (#1325)", async () => {
    const pairingUpdateMany = vi.fn();
    const tuteeUpdateMany = vi.fn();
    const deleteMany = vi.fn();
    const tx = {
      tutorApplication: {
        findUniqueOrThrow: vi.fn(async () => ({
          id: "app-2",
          type: "INITIAL",
          status: "REJECTED",
          email: "tutor@example.test",
          promotedTutorId: "tutor-2",
          invalidatedAt: null,
        })),
        count: vi.fn(async () => 0),
      },
      registrationCode: {
        findMany: vi.fn(async () => []),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      importedRecordProvenance: { findMany: vi.fn(async () => []) },
      tutor: { update: vi.fn(async () => ({ id: "tutor-2" })) },
      pairingExecutionSuccessor: {
        findMany: vi.fn(async () => [{ sourcePairingId: "superseded-only" }]),
      },
      pairingTutee: {
        findMany: vi.fn(
          async (args?: {
            where?: { pairing?: { id?: { notIn?: string[] } } };
          }) => {
            const excluded = new Set(args?.where?.pairing?.id?.notIn ?? []);
            return [{ pairingId: "superseded-only", tuteeId: "tutee-old" }].filter(
              (row) => !excluded.has(row.pairingId),
            );
          },
        ),
        deleteMany,
      },
      pairing: { updateMany: pairingUpdateMany },
      tutee: { updateMany: tuteeUpdateMany },
    } as unknown as DomainDb;

    await reconcileApplicationPrelocked(tx, "app-2", []);

    expect(deleteMany).not.toHaveBeenCalled();
    expect(pairingUpdateMany).not.toHaveBeenCalled();
    expect(tuteeUpdateMany).not.toHaveBeenCalled();
    expect(mocks.invalidateSessionPlansForPairings).not.toHaveBeenCalled();
  });

  it("excludes invalidated ACCEPTED initial applications when deciding whether to archive the tutor (#1286)", async () => {
    const countMock = vi.fn(async () => 0);
    const tutorUpdate = vi.fn(async () => ({ id: "tutor-3", status: "ARCHIVED" }));
    const tx = {
      tutorApplication: {
        findUniqueOrThrow: vi.fn(async () => ({
          id: "app-3",
          type: "INITIAL",
          status: "REJECTED",
          email: "  tutor@example.test  ",
          promotedTutorId: "tutor-3",
          invalidatedAt: null,
        })),
        count: countMock,
      },
      registrationCode: {
        findMany: vi.fn(async () => []),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      importedRecordProvenance: {
        findMany: vi.fn(async () => [{ recordId: "imported-app" }]),
      },
      tutor: { update: tutorUpdate },
      pairingExecutionSuccessor: { findMany: vi.fn(async () => []) },
      pairingTutee: {
        findMany: vi.fn(async () => []),
        deleteMany: vi.fn(async () => ({ count: 0 })),
      },
      pairing: { updateMany: vi.fn() },
      tutee: { updateMany: vi.fn() },
    } as unknown as DomainDb;

    await reconcileApplicationPrelocked(tx, "app-3", []);

    expect(countMock).toHaveBeenCalledWith({
      where: {
        email: { equals: "tutor@example.test", mode: "insensitive" },
        type: "INITIAL",
        status: "ACCEPTED",
        invalidatedAt: null,
        id: {
          not: "app-3",
          notIn: ["imported-app"],
        },
      },
    });
    expect(tutorUpdate).toHaveBeenCalledWith({
      where: { id: "tutor-3" },
      data: { status: "ARCHIVED" },
    });

    // When a valid (non-invalidated) independent ACCEPTED application exists, do not archive.
    tutorUpdate.mockClear();
    countMock.mockResolvedValueOnce(1);
    await reconcileApplicationPrelocked(tx, "app-3", []);
    expect(tutorUpdate).not.toHaveBeenCalled();
  });

  it("reconcileApplication acquires lockSessionPlanning strictly before lockApplicationReview (#1384)", async () => {
    const tx = {
      tutorApplication: {
        findUniqueOrThrow: vi.fn(async () => ({
          id: "app-lock",
          type: "ADDITIONAL_SUBJECT",
          status: "PENDING",
          email: "tutor@example.test",
          promotedTutorId: null,
          invalidatedAt: null,
        })),
      },
    } as unknown as DomainDb;

    await reconcileApplication(tx, "app-lock");

    expect(mocks.events.indexOf("account-profiles")).toBeLessThan(
      mocks.events.indexOf("session-planning"),
    );
    expect(mocks.events.indexOf("session-planning")).toBeLessThan(
      mocks.events.indexOf("application-review"),
    );
    expect(mocks.events.indexOf("application-review")).toBeLessThan(
      mocks.events.indexOf("entity:application:app-lock"),
    );
  });
});
