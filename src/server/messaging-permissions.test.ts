import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { DomainDb } from "./transactions";

const helpers = vi.hoisted(() => ({
  ownedStudentIds: vi.fn<() => Promise<string[]>>(),
  findAccountPolicy: vi.fn<() => Promise<{ id: string } | null>>(),
  supersededPairingIds: vi.fn<() => Promise<string[]>>(),
  readCurrentSessionReminderCohort: vi.fn<() => Promise<unknown>>(),
}));

vi.mock("./student-ownership", () => ({
  ownedStudentIds: () => helpers.ownedStudentIds(),
}));

vi.mock("./policy-acceptance", () => ({
  findAccountPolicy: () => helpers.findAccountPolicy(),
}));

vi.mock("./participant-execution", () => ({
  executionAssignments: z.array(
    z.object({ sourcePairingId: z.string(), targetPairingId: z.string() }),
  ),
  supersededPairingIds: () => helpers.supersededPairingIds(),
}));

vi.mock("./session-planning", () => ({
  readCurrentSessionReminderCohort: () =>
    helpers.readCurrentSessionReminderCohort(),
}));

import {
  effectiveMessagePermission,
  eligibleMessageRecipients,
  eligibleSessionMessageRecipients,
} from "./messaging-permissions";

type MockUser = {
  id: string;
  role: string;
  suspendedAt: Date | null;
  mergedIntoId: string | null;
  recoveryVoidedAt: Date | null;
  tutorId: string | null;
  tutorAccessRevoked: boolean;
  tuteeMember: boolean;
  schoolDeparture: {
    reason: string | null;
    observerRevoked: boolean;
    tutorDerived: boolean;
  } | null;
  tutor?: { status: string } | null;
};

type DbFixtureOptions = {
  user?: MockUser | null;
  userOverride?: { groups: string[] } | null;
  roleOverride?: { groups: string[] } | null;
  senderRestriction?: { restricted: boolean } | null;
  restrictedUsers?: { userId: string }[];
  pairings?: {
    id: string;
    tutorId: string;
    tutees: { tuteeId: string }[];
  }[];
  pastTutors?: { tutorId: string }[];
  studentOwners?: { userId: string }[];
  sessionPlanExecution?: {
    assignments: { sourcePairingId: string; targetPairingId: string }[];
  } | null;
};

function makeUser(overrides: Partial<MockUser> = {}): MockUser {
  return {
    id: "user-1",
    role: "STUDENT",
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    tutorId: null,
    tutorAccessRevoked: false,
    tuteeMember: true,
    schoolDeparture: null,
    tutor: null,
    ...overrides,
  };
}

function makeDb(options: DbFixtureOptions = {}): DomainDb {
  const user = options.user === undefined ? makeUser() : options.user;
  return {
    user: {
      findUnique: vi.fn(async () => user),
    },
    messagePermission: {
      findUnique: vi.fn(async ({ where }: { where: { scope: string } }) => {
        if (where.scope.startsWith("USER:")) return options.userOverride ?? null;
        if (where.scope.startsWith("ROLE:")) return options.roleOverride ?? null;
        return null;
      }),
    },
    messageRestriction: {
      findUnique: vi.fn(async () => options.senderRestriction ?? null),
      findMany: vi.fn(async () => options.restrictedUsers ?? []),
    },
    pairing: {
      findMany: vi.fn(async () => options.pairings ?? []),
    },
    messageTutorAssignment: {
      findMany: vi.fn(async () => options.pastTutors ?? []),
    },
    studentProfileOwnership: {
      findMany: vi.fn(async () => options.studentOwners ?? []),
    },
    sessionPlanExecution: {
      findUnique: vi.fn(async () => options.sessionPlanExecution ?? null),
    },
  } as unknown as DomainDb;
}

beforeEach(() => {
  helpers.ownedStudentIds.mockReset();
  helpers.ownedStudentIds.mockResolvedValue(["tutee-1"]);
  helpers.findAccountPolicy.mockReset();
  helpers.findAccountPolicy.mockResolvedValue(null);
  helpers.supersededPairingIds.mockReset();
  helpers.supersededPairingIds.mockResolvedValue([]);
  helpers.readCurrentSessionReminderCohort.mockReset();
  helpers.readCurrentSessionReminderCohort.mockResolvedValue(null);
});

describe("effectiveMessagePermission", () => {
  it("throws NOT_FOUND when the user does not exist", async () => {
    const db = makeDb({ user: null });
    await expect(effectiveMessagePermission(db, "missing")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("applies USER > ROLE > DEFAULT precedence and filters unknown stored groups", async () => {
    const studentDefault = await effectiveMessagePermission(
      makeDb({ user: makeUser({ role: "STUDENT" }) }),
      "user-1",
    );
    expect(studentDefault.source).toBe("DEFAULT");
    expect(studentDefault.groups).toEqual(["MANAGEMENT"]);
    expect(studentDefault.restricted).toBe(false);

    const adminDefault = await effectiveMessagePermission(
      makeDb({ user: makeUser({ role: "ADMIN" }) }),
      "user-1",
    );
    expect(adminDefault.source).toBe("DEFAULT");
    expect(adminDefault.groups).toEqual(["ALL_USERS"]);

    const roleResult = await effectiveMessagePermission(
      makeDb({
        roleOverride: { groups: ["MANAGEMENT", "CURRENT_TUTORS", "BOGUS_GROUP"] },
      }),
      "user-1",
    );
    expect(roleResult.source).toBe("ROLE");
    expect(roleResult.groups).toEqual(["MANAGEMENT", "CURRENT_TUTORS"]);

    const userResult = await effectiveMessagePermission(
      makeDb({
        userOverride: { groups: ["PAST_TUTORS", "UNKNOWN"] },
        roleOverride: { groups: ["ALL_USERS"] },
        senderRestriction: { restricted: true },
      }),
      "user-1",
    );
    expect(userResult.source).toBe("USER");
    expect(userResult.groups).toEqual(["PAST_TUTORS"]);
    expect(userResult.restricted).toBe(true);
  });
});

describe("eligibleMessageRecipients", () => {
  it("denies restricted, suspended, merged, or recovery-voided senders", async () => {
    for (const opts of [
      { senderRestriction: { restricted: true } },
      { user: makeUser({ suspendedAt: new Date() }) },
      { user: makeUser({ mergedIntoId: "other" }) },
      { user: makeUser({ recoveryVoidedAt: new Date() }) },
    ]) {
      await expect(
        eligibleMessageRecipients(makeDb(opts), "user-1"),
      ).resolves.toEqual({ id: { in: [] } });
    }
  });

  it("treats an explicit empty user override as a full denial", async () => {
    const db = makeDb({ userOverride: { groups: [] } });
    await expect(eligibleMessageRecipients(db, "user-1")).resolves.toEqual({
      id: { in: [] },
    });
  });

  it("returns the base available filter for ALL_USERS excluding self and restricted users", async () => {
    const db = makeDb({
      user: makeUser({ role: "ADMIN" }),
      restrictedUsers: [{ userId: "blocked-1" }],
    });
    await expect(eligibleMessageRecipients(db, "user-1")).resolves.toEqual({
      mergedIntoId: null,
      recoveryVoidedAt: null,
      id: { not: "user-1", notIn: ["blocked-1"] },
      suspendedAt: null,
    });
  });

  it("builds union clauses for MANAGEMENT, CURRENT_TUTORS, PAST_TUTORS, and SAME_GROUP", async () => {
    const db = makeDb({
      roleOverride: {
        groups: ["MANAGEMENT", "CURRENT_TUTORS", "PAST_TUTORS", "SAME_GROUP"],
      },
      pairings: [
        {
          id: "p-1",
          tutorId: "tutor-current",
          tutees: [{ tuteeId: "tutee-1" }, { tuteeId: "tutee-peer" }],
        },
      ],
      pastTutors: [{ tutorId: "tutor-past" }],
      studentOwners: [{ userId: "peer-owner-1" }],
      restrictedUsers: [{ userId: "muted-1" }],
    });

    const where = await eligibleMessageRecipients(db, "user-1");
    expect(where).toEqual({
      AND: [
        {
          mergedIntoId: null,
          recoveryVoidedAt: null,
          id: { not: "user-1", notIn: ["muted-1"] },
          suspendedAt: null,
        },
        {
          OR: [
            { role: { in: ["HEAD", "ADMIN", "COORDINATOR"] } },
            { tutorId: { in: ["tutor-current"] }, tutorAccessRevoked: false },
            { tutorId: { in: ["tutor-past"] }, tutorAccessRevoked: false },
            {
              OR: [
                { studentId: { in: ["tutee-1", "tutee-peer"] } },
                { id: { in: ["peer-owner-1"] } },
              ],
            },
          ],
        },
      ],
    });
  });

  it("blocks CURRENT_TUTORS and SAME_GROUP for dual tutor-tutee without tutee-policy while keeping PAST_TUTORS", async () => {
    helpers.findAccountPolicy.mockResolvedValue(null);
    const db = makeDb({
      user: makeUser({ role: "TUTOR", tutorId: "tutor-self" }),
      userOverride: {
        groups: ["CURRENT_TUTORS", "SAME_GROUP", "PAST_TUTORS"],
      },
      pairings: [
        {
          id: "p-1",
          tutorId: "tutor-current",
          tutees: [{ tuteeId: "tutee-1" }],
        },
      ],
      pastTutors: [{ tutorId: "tutor-old" }],
    });

    const where = await eligibleMessageRecipients(db, "user-1");
    expect(where).toEqual({
      AND: [
        {
          mergedIntoId: null,
          recoveryVoidedAt: null,
          id: { not: "user-1", notIn: [] },
          suspendedAt: null,
        },
        {
          OR: [{ tutorId: { in: ["tutor-old"] }, tutorAccessRevoked: false }],
        },
      ],
    });
  });
});

describe("eligibleSessionMessageRecipients", () => {
  function sampleCohort() {
    return {
      planId: "plan-1",
      plan: {
        tutorId: "tutor-1",
        termId: "term-1",
        assignments: [{ pairingId: "p-1" }],
        participants: [
          {
            cohortId: "cohort-1",
            status: "SCHEDULED",
            tuteeId: "tutee-1",
            tutee: { status: "ACTIVE" },
          },
          {
            cohortId: "cohort-1",
            status: "CANCELLED",
            tuteeId: "tutee-2",
            tutee: { status: "ACTIVE" },
          },
          {
            cohortId: "cohort-1",
            status: "SCHEDULED",
            tuteeId: "tutee-3",
            tutee: { status: "INACTIVE" },
          },
        ],
      },
    };
  }

  it("denies viewers, departed/restricted accounts, and missing cohorts", async () => {
    helpers.readCurrentSessionReminderCohort.mockResolvedValue(sampleCohort());
    await expect(
      eligibleSessionMessageRecipients(
        makeDb({ user: makeUser({ role: "VIEWER" }) }),
        "user-1",
        "cohort-1",
      ),
    ).resolves.toEqual({ id: { in: [] } });

    await expect(
      eligibleSessionMessageRecipients(
        makeDb({ senderRestriction: { restricted: true } }),
        "user-1",
        "cohort-1",
      ),
    ).resolves.toEqual({ id: { in: [] } });

    helpers.readCurrentSessionReminderCohort.mockResolvedValue(null);
    await expect(
      eligibleSessionMessageRecipients(
        makeDb({
          user: makeUser({
            role: "TUTOR",
            tutorId: "tutor-1",
            tutor: { status: "ACTIVE" },
          }),
        }),
        "user-1",
        "cohort-1",
      ),
    ).resolves.toEqual({ id: { in: [] } });
  });

  it("grants the active cohort tutor access only to active scheduled live tutees", async () => {
    helpers.readCurrentSessionReminderCohort.mockResolvedValue(sampleCohort());
    const db = makeDb({
      user: makeUser({
        role: "TUTOR",
        tutorId: "tutor-1",
        tuteeMember: false,
        tutor: { status: "ACTIVE" },
      }),
      pairings: [
        {
          id: "p-1",
          tutorId: "tutor-1",
          tutees: [{ tuteeId: "tutee-1" }, { tuteeId: "tutee-2" }],
        },
      ],
      studentOwners: [{ userId: "student-owner-1" }],
      restrictedUsers: [{ userId: "muted-user" }],
    });

    const where = await eligibleSessionMessageRecipients(
      db,
      "user-1",
      "cohort-1",
    );
    expect(where).toEqual({
      AND: [
        {
          OR: [
            { studentId: { in: ["tutee-1"] } },
            { id: { in: ["student-owner-1"] } },
          ],
        },
        {
          mergedIntoId: null,
          recoveryVoidedAt: null,
          suspendedAt: null,
          role: { not: "VIEWER" },
          id: { not: "user-1", notIn: ["muted-user"] },
          OR: [
            { schoolDeparture: { is: null } },
            { schoolDeparture: { is: { reason: null } } },
          ],
        },
      ],
    });
  });

  it("grants a scheduled tutee access to the cohort tutor and intersects explicit overrides", async () => {
    helpers.readCurrentSessionReminderCohort.mockResolvedValue(sampleCohort());
    helpers.ownedStudentIds.mockResolvedValue(["tutee-1"]);
    const db = makeDb({
      user: makeUser({ role: "STUDENT", tuteeMember: true }),
      userOverride: { groups: ["ALL_USERS"] },
      sessionPlanExecution: {
        assignments: [{ sourcePairingId: "p-1", targetPairingId: "p-target" }],
      },
      pairings: [
        {
          id: "p-target",
          tutorId: "tutor-1",
          tutees: [{ tuteeId: "tutee-1" }],
        },
      ],
    });

    const where = await eligibleSessionMessageRecipients(
      db,
      "user-1",
      "cohort-1",
    );
    expect(where).toEqual({
      AND: [
        { tutorId: "tutor-1", tutorAccessRevoked: false },
        {
          mergedIntoId: null,
          recoveryVoidedAt: null,
          suspendedAt: null,
          role: { not: "VIEWER" },
          id: { not: "user-1", notIn: [] },
          OR: [
            { schoolDeparture: { is: null } },
            { schoolDeparture: { is: { reason: null } } },
          ],
        },
        {
          mergedIntoId: null,
          recoveryVoidedAt: null,
          id: { not: "user-1", notIn: [] },
          suspendedAt: null,
        },
      ],
    });
  });

  it("denies a dual tutor-tutee who has not accepted the tutee policy", async () => {
    helpers.readCurrentSessionReminderCohort.mockResolvedValue(sampleCohort());
    helpers.ownedStudentIds.mockResolvedValue(["tutee-1"]);
    helpers.findAccountPolicy.mockResolvedValue(null);
    const db = makeDb({
      user: makeUser({
        role: "TUTOR",
        tutorId: "other-tutor",
        tuteeMember: true,
        tutor: { status: "ACTIVE" },
      }),
      pairings: [
        {
          id: "p-1",
          tutorId: "tutor-1",
          tutees: [{ tuteeId: "tutee-1" }],
        },
      ],
    });

    await expect(
      eligibleSessionMessageRecipients(db, "user-1", "cohort-1"),
    ).resolves.toEqual({ id: { in: [] } });
  });
});
