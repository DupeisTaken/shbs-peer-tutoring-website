import { describe, expect, it, vi } from "vitest";
import { requestAccountSummary } from "./request-account-summary";

vi.mock("./transactions", () => ({
  inTransaction: <T>(
    db: unknown,
    fn: (tx: unknown) => Promise<T>,
  ): Promise<T> => fn(db),
}));

describe("requestAccountSummary", () => {
  it("groups attendance sessions into historical pairings and distinguishes returning vs new students", async () => {
    const activeTerm = {
      id: "term-current",
      name: "26-27 Q1",
      schoolYear: "26-27",
      quarter: "Q1",
      startDate: new Date("2026-09-01T00:00:00Z"),
      signupOpensAt: new Date("2026-08-20T00:00:00Z"),
      signupFirstOpenedAt: new Date("2026-08-20T00:00:00Z"),
    };

    const user = {
      id: "user-1",
      createdAt: new Date("2025-10-12T00:00:00Z"),
      name: "Aaron Webb",
      username: "awebb29",
      email: "aaron@example.test",
      emailVerifiedAt: new Date("2025-10-12T00:10:00Z"),
      passwordHash: "hashed",
      mustChangePassword: false,
      role: "STUDENT",
      tuteeMember: true,
      crewStatus: null,
      tutorId: null,
      tutorAccessRevoked: false,
      suspendedAt: null,
      suspendedReason: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      studentId: "tutee-current",
      academicProfile: null,
    };

    const mockDb = {
      term: {
        findFirst: vi.fn().mockResolvedValue(activeTerm),
        findMany: vi.fn().mockResolvedValue([
          { ...activeTerm, active: true },
          {
            id: "term-prev",
            name: "25-26 Q4",
            schoolYear: "25-26",
            quarter: "Q4",
            active: false,
          },
        ]),
      },
      studentSurvey: {
        findUnique: vi.fn().mockResolvedValue({
          id: "survey-1",
          tuteeId: "tutee-current",
          intakeTermId: "term-current",
          confirmedAt: new Date("2026-10-31T18:39:00Z"),
          submittedAt: new Date("2026-10-31T18:39:00Z"),
          state: "OPEN",
        }),
      },
      tutee: {
        findUnique: vi.fn().mockResolvedValue({
          id: "tutee-current",
          user,
        }),
        findMany: vi.fn().mockResolvedValue([
          {
            id: "tutee-current",
            englishName: "Aaron Webb",
            gradeLevel: "9",
            status: "PENDING",
            signupSource: "SELF_SERVICE",
            intakeTermId: "term-current",
            createdAt: new Date("2026-10-31T18:39:00Z"),
            signupSubmittedAt: new Date("2026-10-31T18:39:00Z"),
          },
          {
            id: "tutee-prev",
            englishName: "Aaron Webb",
            gradeLevel: "8",
            status: "INACTIVE",
            signupSource: "SELF_SERVICE",
            intakeTermId: "term-prev",
            createdAt: new Date("2026-03-10T10:00:00Z"),
            signupSubmittedAt: new Date("2026-03-10T10:00:00Z"),
          },
        ]),
      },
      studentProfileOwnership: {
        findUnique: vi.fn().mockResolvedValue({ userId: "user-1" }),
        findMany: vi
          .fn()
          .mockResolvedValue([
            { tuteeId: "tutee-current" },
            { tuteeId: "tutee-prev" },
          ]),
      },
      retiredHistoryOwnership: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      user: {
        findUnique: vi.fn().mockResolvedValue({
          mergedIntoId: null,
          recoveryVoidedAt: null,
        }),
        findMany: vi.fn().mockResolvedValue([]),
      },
      sessionTutee: {
        groupBy: vi.fn().mockResolvedValue([
          { status: "PRESENT", _count: { _all: 2 } },
          { status: "EXCUSED_ABSENT", _count: { _all: 1 } },
        ]),
        findMany: vi.fn().mockResolvedValue([
          {
            status: "PRESENT",
            absenceReason: null,
            session: {
              id: "sess-3",
              date: new Date("2026-05-01T00:00:00Z"),
              schoolYear: "25-26",
              quarter: "Q4",
              startMin: 930,
              endMin: 990,
              tutorStatus: "PRESENT",
              pairingId: "pair-geom",
              pairing: {
                id: "pair-geom",
                subject: "Geometry",
                termId: "term-prev",
                term: {
                  id: "term-prev",
                  name: "25-26 Q4",
                  schoolYear: "25-26",
                  quarter: "Q4",
                  active: false,
                },
              },
              tutor: {
                id: "tutor-1",
                englishName: "Ben Park",
                user: { username: "bpark28" },
              },
            },
          },
          {
            status: "EXCUSED_ABSENT",
            absenceReason: "Doctor appointment",
            session: {
              id: "sess-2",
              date: new Date("2026-04-24T00:00:00Z"),
              schoolYear: "25-26",
              quarter: "Q4",
              startMin: 930,
              endMin: 990,
              tutorStatus: "PRESENT",
              pairingId: "pair-geom",
              pairing: {
                id: "pair-geom",
                subject: "Geometry",
                termId: "term-prev",
                term: {
                  id: "term-prev",
                  name: "25-26 Q4",
                  schoolYear: "25-26",
                  quarter: "Q4",
                  active: false,
                },
              },
              tutor: {
                id: "tutor-1",
                englishName: "Ben Park",
                user: { username: "bpark28" },
              },
            },
          },
          {
            status: "PRESENT",
            absenceReason: null,
            session: {
              id: "sess-1",
              date: new Date("2026-04-17T00:00:00Z"),
              schoolYear: "25-26",
              quarter: "Q4",
              startMin: 930,
              endMin: 990,
              tutorStatus: "PRESENT",
              pairingId: "pair-geom",
              pairing: {
                id: "pair-geom",
                subject: "Geometry",
                termId: "term-prev",
                term: {
                  id: "term-prev",
                  name: "25-26 Q4",
                  schoolYear: "25-26",
                  quarter: "Q4",
                  active: false,
                },
              },
              tutor: {
                id: "tutor-1",
                englishName: "Ben Park",
                user: { username: "bpark28" },
              },
            },
          },
        ]),
      },
      pairingTutee: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      disciplinaryCard: {
        groupBy: vi.fn().mockResolvedValue([]),
        findMany: vi.fn().mockResolvedValue([]),
      },
      tuteeRemovalRequest: {
        findMany: vi.fn().mockResolvedValue([]),
      },
    };

    const result = await requestAccountSummary(mockDb as never, {
      surveyId: "survey-1",
    });

    expect(result.account.status).toBe("registered");
    expect(result.account.username).toBe("awebb29");
    expect(result.standing.isReturning).toBe(true);
    expect(result.standing.totalSessions).toBe(3);
    expect(result.standing.presentCount).toBe(2);
    expect(result.standing.excusedCount).toBe(1);
    expect(result.standing.priorTermCount).toBe(1);
    expect(result.historicalPairings).toHaveLength(1);
    expect(result.historicalPairings[0]).toMatchObject({
      pairingId: "pair-geom",
      subject: "Geometry",
      tutorName: "Ben Park",
      totalSessions: 3,
      presentCount: 2,
      excusedCount: 1,
      unexcusedCount: 0,
      isCurrentTerm: false,
    });
    expect(result.historicalPairings[0]?.sessions).toHaveLength(3);
  });

  it("treats an unconfirmed self-service survey without a tuteeId as unlinked and new", async () => {
    const mockDb = {
      term: {
        findFirst: vi.fn().mockResolvedValue({
          id: "term-current",
          name: "26-27 Q1",
          schoolYear: "26-27",
          quarter: "Q1",
          startDate: new Date("2026-09-01T00:00:00Z"),
          signupOpensAt: new Date("2026-08-20T00:00:00Z"),
          signupFirstOpenedAt: null,
        }),
        findMany: vi.fn().mockResolvedValue([]),
      },
      studentSurvey: {
        findUnique: vi.fn().mockResolvedValue({
          id: "survey-unconfirmed",
          tuteeId: null,
          intakeTermId: "term-current",
          confirmedAt: null,
          submittedAt: new Date("2026-08-22T10:00:00Z"),
          state: "OPEN",
        }),
      },
    };

    const result = await requestAccountSummary(mockDb as never, {
      surveyId: "survey-unconfirmed",
    });

    expect(result.account.status).toBe("unlinked");
    expect(result.account.awaitingConfirmation).toBe(true);
    expect(result.standing.isReturning).toBe(false);
    expect(result.standing.totalSessions).toBe(0);
    expect(result.historicalPairings).toEqual([]);
  });

  it("keeps pre-term recruitment signups classified as new students", async () => {
    const user = {
      id: "user-new",
      createdAt: new Date("2026-08-25T10:00:00Z"), // After signupOpensAt, before startDate
      name: "New Student",
      username: "nstudent30",
      email: "new@example.test",
      emailVerifiedAt: new Date("2026-08-25T10:05:00Z"),
      passwordHash: "hashed",
      mustChangePassword: false,
      role: "STUDENT",
      tuteeMember: true,
      crewStatus: null,
      tutorId: null,
      tutorAccessRevoked: false,
      suspendedAt: null,
      suspendedReason: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      studentId: "tutee-new",
      academicProfile: null,
    };

    const mockDb = {
      term: {
        findFirst: vi.fn().mockResolvedValue({
          id: "term-current",
          name: "26-27 Q1",
          schoolYear: "26-27",
          quarter: "Q1",
          startDate: new Date("2026-09-01T00:00:00Z"),
          signupOpensAt: new Date("2026-08-20T00:00:00Z"),
          signupFirstOpenedAt: new Date("2026-08-20T00:00:00Z"),
        }),
        findMany: vi.fn().mockResolvedValue([
          {
            id: "term-current",
            name: "26-27 Q1",
            schoolYear: "26-27",
            quarter: "Q1",
            active: true,
          },
        ]),
      },
      tutee: {
        findUnique: vi.fn().mockResolvedValue({ id: "tutee-new", user }),
        findMany: vi.fn().mockResolvedValue([
          {
            id: "tutee-new",
            englishName: "New Student",
            gradeLevel: "9",
            status: "PENDING",
            signupSource: "SELF_SERVICE",
            intakeTermId: "term-current",
            createdAt: new Date("2026-08-25T10:00:00Z"),
            signupSubmittedAt: new Date("2026-08-25T10:00:00Z"),
          },
        ]),
      },
      studentProfileOwnership: {
        findUnique: vi.fn().mockResolvedValue({ userId: "user-new" }),
        findMany: vi.fn().mockResolvedValue([{ tuteeId: "tutee-new" }]),
      },
      retiredHistoryOwnership: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      user: {
        findUnique: vi.fn().mockResolvedValue({
          mergedIntoId: null,
          recoveryVoidedAt: null,
        }),
      },
      sessionTutee: {
        groupBy: vi.fn().mockResolvedValue([]),
        findMany: vi.fn().mockResolvedValue([]),
      },
      pairingTutee: { findMany: vi.fn().mockResolvedValue([]) },
      disciplinaryCard: {
        groupBy: vi.fn().mockResolvedValue([]),
        findMany: vi.fn().mockResolvedValue([]),
      },
      tuteeRemovalRequest: { findMany: vi.fn().mockResolvedValue([]) },
    };

    const result = await requestAccountSummary(mockDb as never, {
      tuteeId: "tutee-new",
    });

    expect(result.account.status).toBe("registered");
    expect(result.standing.isReturning).toBe(false);
  });

  it("resolves assigned retired-account ownership and fails closed on quarantined merged accounts", async () => {
    const survivingUser = {
      id: "user-live",
      createdAt: new Date("2025-09-01T00:00:00Z"),
      name: "Surviving Student",
      username: "surviving29",
      email: "surviving@example.test",
      emailVerifiedAt: new Date("2025-09-01T00:05:00Z"),
      passwordHash: "hashed",
      mustChangePassword: false,
      role: "STUDENT",
      tuteeMember: true,
      crewStatus: null,
      tutorId: null,
      tutorAccessRevoked: false,
      suspendedAt: null,
      suspendedReason: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      studentId: "tutee-live",
      academicProfile: null,
    };

    const buildMergedDb = (state: "ASSIGNED" | "QUARANTINED") => ({
      term: {
        findFirst: vi.fn().mockResolvedValue({
          id: "term-current",
          name: "26-27 Q1",
          schoolYear: "26-27",
          quarter: "Q1",
          startDate: new Date("2026-09-01T00:00:00Z"),
          signupOpensAt: null,
          signupFirstOpenedAt: null,
        }),
        findMany: vi.fn().mockResolvedValue([]),
      },
      tutee: {
        findUnique: vi.fn().mockResolvedValue({ id: "tutee-old", user: null }),
        findMany: vi.fn().mockResolvedValue([]),
      },
      studentProfileOwnership: {
        findUnique: vi.fn().mockResolvedValue({ userId: "user-retired" }),
        findMany: vi.fn().mockResolvedValue([{ tuteeId: "tutee-old" }]),
      },
      retiredHistoryOwnership: {
        findUnique: vi
          .fn()
          .mockResolvedValue(
            state === "ASSIGNED"
              ? { state: "ASSIGNED", readerUserId: "user-live" }
              : { state: "QUARANTINED", readerUserId: null },
          ),
        findMany: vi
          .fn()
          .mockResolvedValue(
            state === "ASSIGNED" ? [{ sourceUserId: "user-retired" }] : [],
          ),
      },
      user: {
        findUnique: vi
          .fn()
          .mockImplementation(({ where }: { where: { id: string } }) => {
            if (where.id === "user-retired") {
              return Promise.resolve({
                id: "user-retired",
                mergedIntoId: "user-live",
                recoveryVoidedAt: null,
              });
            }
            if (where.id === "user-live") return Promise.resolve(survivingUser);
            return Promise.resolve(null);
          }),
        findMany: vi
          .fn()
          .mockResolvedValue([{ id: "user-retired", studentId: null }]),
      },
      sessionTutee: {
        groupBy: vi.fn().mockResolvedValue([]),
        findMany: vi.fn().mockResolvedValue([]),
      },
      pairingTutee: { findMany: vi.fn().mockResolvedValue([]) },
      disciplinaryCard: {
        groupBy: vi.fn().mockResolvedValue([]),
        findMany: vi.fn().mockResolvedValue([]),
      },
      tuteeRemovalRequest: { findMany: vi.fn().mockResolvedValue([]) },
    });

    const assigned = await requestAccountSummary(
      buildMergedDb("ASSIGNED") as never,
      { tuteeId: "tutee-old" },
    );
    expect(assigned.account.status).toBe("registered");
    expect(assigned.account.userId).toBe("user-live");

    const quarantined = await requestAccountSummary(
      buildMergedDb("QUARANTINED") as never,
      { tuteeId: "tutee-old" },
    );
    expect(quarantined.account.status).toBe("unlinked");
    expect(quarantined.account.userId).toBeNull();
  });
});
