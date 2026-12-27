import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { DomainDb } from "./transactions";

const helpers = vi.hoisted(() => ({
  ownedStudentIds: vi.fn<() => Promise<string[]>>(),
  publishedPolicy: vi.fn<
    (db: unknown, slug: string) => Promise<{ slug: string; revision: string } | null>
  >(),
  findAccountPolicy: vi.fn<
    (
      db: unknown,
      userId: string,
      slug: string,
      revision?: string,
    ) => Promise<{ id: string } | null>
  >(),
  supersededPairingIds: vi.fn<() => Promise<string[]>>(),
  readCurrentSessionReminderCohort: vi.fn<() => Promise<unknown>>(),
  accountHistoryIds: vi.fn<(db: unknown, userId: string) => Promise<string[]>>(),
  accountHistoryIdsBatch: vi.fn<
    (db: unknown, userIds: readonly string[]) => Promise<Map<string, string[]>>
  >(),
  accountHistoryReaderIdsBatch: vi.fn<
    (
      db: unknown,
      sourceUserIds: readonly string[],
    ) => Promise<Map<string, string | null>>
  >(),
}));

vi.mock("./student-ownership", () => ({
  ownedStudentIds: () => helpers.ownedStudentIds(),
}));

vi.mock("./policy-acceptance", () => ({
  publishedPolicy: (db: unknown, slug: string) =>
    helpers.publishedPolicy(db, slug),
  findAccountPolicy: (
    db: unknown,
    userId: string,
    slug: string,
    revision?: string,
  ) => helpers.findAccountPolicy(db, userId, slug, revision),
  hasAccountPolicy: (
    db: unknown,
    userId: string,
    slug: string,
    revision?: string,
  ) => helpers.findAccountPolicy(db, userId, slug, revision),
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

vi.mock("./account-history", () => ({
  accountHistoryIds: (db: unknown, userId: string) =>
    helpers.accountHistoryIds(db, userId),
  accountHistoryIdsBatch: (db: unknown, userIds: readonly string[]) =>
    helpers.accountHistoryIdsBatch(db, userIds),
  accountHistoryReaderIdsBatch: (
    db: unknown,
    sourceUserIds: readonly string[],
  ) => helpers.accountHistoryReaderIdsBatch(db, sourceUserIds),
}));

import {
  availableMessageRecipientWhere,
  canSendDirectMessage,
  canUseActiveTuteeMessaging,
  effectiveMessagePermission,
  eligibleMessageRecipients,
  eligibleSessionMessageRecipients,
  historicalSessionMessagePeerIds,
} from "./messaging-permissions";

type MockUser = {
  id: string;
  role: string;
  suspendedAt: Date | null;
  mergedIntoId: string | null;
  recoveryVoidedAt: Date | null;
  tutorId: string | null;
  studentId?: string | null;
  tutorAccessRevoked: boolean;
  tuteeMember: boolean;
  schoolDeparture: {
    reason: string | null;
    observerRevoked: boolean;
    tutorDerived: boolean;
  } | null;
  tutor?: { status: string } | null;
};

type HistoricalCohortFixture = {
  id: string;
  planId: string;
  plan: {
    tutorId: string;
    participants: { id: string; tuteeId: string }[];
  };
  sessions: {
    tutorId: string;
    tutees: { tuteeId: string }[];
  }[];
};

type DbFixtureOptions = {
  user?: MockUser | null;
  users?: { id: string; tutorId?: string | null; studentId?: string | null }[];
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
  studentOwners?: { userId: string; tuteeId?: string }[];
  tutorOwners?: { userId: string; tutorId?: string }[];
  sessionPlanCohort?: HistoricalCohortFixture | null;
  sessionPlanExecution?: {
    tutorId?: string;
    assignments: { sourcePairingId: string; targetPairingId: string }[];
  } | null;
  sessionParticipantExecutions?: { participantId?: string; tuteeId: string }[];
};

function makeUser(overrides: Partial<MockUser> = {}): MockUser {
  return {
    id: "user-1",
    role: "STUDENT",
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    tutorId: null,
    studentId: null,
    tutorAccessRevoked: false,
    tuteeMember: true,
    schoolDeparture: null,
    tutor: null,
    ...overrides,
  };
}

function makeDb(options: DbFixtureOptions = {}) {
  const user = options.user === undefined ? makeUser() : options.user;
  const users = options.users ?? [];
  const studentOwners = options.studentOwners ?? [];
  const tutorOwners = options.tutorOwners ?? [];
  const pairingFindMany = vi.fn(async () => options.pairings ?? []);
  const tutorOwnershipFindMany = vi.fn(
    async (args?: {
      where?: {
        userId?: { in?: string[] };
        tutorId?: { in?: string[] };
      };
    }) => {
      const userIds = args?.where?.userId?.in;
      const tutorIds = args?.where?.tutorId?.in;
      return tutorOwners.filter((row) => {
        if (userIds && !userIds.includes(row.userId)) return false;
        if (tutorIds && row.tutorId && !tutorIds.includes(row.tutorId))
          return false;
        return true;
      });
    },
  );
  const studentOwnershipFindMany = vi.fn(
    async (args?: {
      where?: {
        userId?: { in?: string[] };
        tuteeId?: { in?: string[] };
      };
    }) => {
      const userIds = args?.where?.userId?.in;
      const tuteeIds = args?.where?.tuteeId?.in;
      return studentOwners.filter((row) => {
        if (userIds && !userIds.includes(row.userId)) return false;
        if (tuteeIds && row.tuteeId && !tuteeIds.includes(row.tuteeId))
          return false;
        return true;
      });
    },
  );
  const userFindMany = vi.fn(
    async (args?: {
      where?: {
        id?: { in?: string[] };
        studentId?: { in?: string[] };
        tutorId?: { in?: string[] };
      };
    }) => {
      const idIn = args?.where?.id?.in;
      const studentIn = args?.where?.studentId?.in;
      const tutorIn = args?.where?.tutorId?.in;
      return users.filter((row) => {
        if (idIn && !idIn.includes(row.id)) return false;
        if (studentIn && (!row.studentId || !studentIn.includes(row.studentId)))
          return false;
        if (tutorIn && (!row.tutorId || !tutorIn.includes(row.tutorId)))
          return false;
        return true;
      });
    },
  );

  const db = {
    user: {
      findUnique: vi.fn(async () => user),
      findMany: userFindMany,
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
      findMany: pairingFindMany,
    },
    messageTutorAssignment: {
      findMany: vi.fn(async () => options.pastTutors ?? []),
    },
    studentProfileOwnership: {
      findMany: studentOwnershipFindMany,
    },
    tutorProfileOwnership: {
      findMany: tutorOwnershipFindMany,
    },
    sessionPlanCohort: {
      findUnique: vi.fn(async () => options.sessionPlanCohort ?? null),
    },
    sessionPlanExecution: {
      findUnique: vi.fn(async () => options.sessionPlanExecution ?? null),
    },
    sessionParticipantExecution: {
      findMany: vi.fn(async () => options.sessionParticipantExecutions ?? []),
    },
  } as unknown as DomainDb;

  return {
    db,
    spies: {
      pairingFindMany,
      tutorOwnershipFindMany,
      studentOwnershipFindMany,
      userFindMany,
    },
  };
}

beforeEach(() => {
  helpers.ownedStudentIds.mockReset();
  helpers.ownedStudentIds.mockResolvedValue(["tutee-1"]);
  helpers.publishedPolicy.mockReset();
  helpers.publishedPolicy.mockResolvedValue({
    slug: "tutee-policy",
    revision: "rev-current",
  });
  helpers.findAccountPolicy.mockReset();
  helpers.findAccountPolicy.mockResolvedValue(null);
  helpers.supersededPairingIds.mockReset();
  helpers.supersededPairingIds.mockResolvedValue([]);
  helpers.readCurrentSessionReminderCohort.mockReset();
  helpers.readCurrentSessionReminderCohort.mockResolvedValue(null);
  helpers.accountHistoryIds.mockReset();
  helpers.accountHistoryIds.mockImplementation(async (_db, id) => [id]);
  helpers.accountHistoryIdsBatch.mockReset();
  helpers.accountHistoryIdsBatch.mockImplementation(async (_db, ids) => {
    const map = new Map<string, string[]>();
    for (const id of ids) map.set(id, [id]);
    return map;
  });
  helpers.accountHistoryReaderIdsBatch.mockReset();
  helpers.accountHistoryReaderIdsBatch.mockImplementation(async (_db, ids) => {
    const map = new Map<string, string | null>();
    for (const id of ids) map.set(id, id);
    return map;
  });
});

describe("effectiveMessagePermission", () => {
  it("throws NOT_FOUND when the user does not exist", async () => {
    const { db } = makeDb({ user: null });
    await expect(effectiveMessagePermission(db, "missing")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("applies USER > ROLE > DEFAULT precedence and filters unknown stored groups", async () => {
    const studentDefault = await effectiveMessagePermission(
      makeDb({ user: makeUser({ role: "STUDENT" }) }).db,
      "user-1",
    );
    expect(studentDefault.source).toBe("DEFAULT");
    expect(studentDefault.groups).toEqual(["MANAGEMENT"]);
    expect(studentDefault.restricted).toBe(false);

    const adminDefault = await effectiveMessagePermission(
      makeDb({ user: makeUser({ role: "ADMIN" }) }).db,
      "user-1",
    );
    expect(adminDefault.source).toBe("DEFAULT");
    expect(adminDefault.groups).toEqual(["ALL_USERS"]);

    const roleResult = await effectiveMessagePermission(
      makeDb({
        roleOverride: { groups: ["MANAGEMENT", "CURRENT_TUTORS", "BOGUS_GROUP"] },
      }).db,
      "user-1",
    );
    expect(roleResult.source).toBe("ROLE");
    expect(roleResult.groups).toEqual(["MANAGEMENT", "CURRENT_TUTORS"]);

    const userResult = await effectiveMessagePermission(
      makeDb({
        userOverride: { groups: ["PAST_TUTORS", "UNKNOWN"] },
        roleOverride: { groups: ["ALL_USERS"] },
        senderRestriction: { restricted: true },
      }).db,
      "user-1",
    );
    expect(userResult.source).toBe("USER");
    expect(userResult.groups).toEqual(["PAST_TUTORS"]);
    expect(userResult.restricted).toBe(true);
  });
});

describe("eligibleMessageRecipients", () => {
  it("denies restricted, suspended, merged, recovery-voided, and departed senders", async () => {
    for (const opts of [
      { senderRestriction: { restricted: true } },
      { user: makeUser({ suspendedAt: new Date() }) },
      { user: makeUser({ mergedIntoId: "other" }) },
      { user: makeUser({ recoveryVoidedAt: new Date() }) },
      {
        user: makeUser({
          role: "STUDENT",
          schoolDeparture: {
            reason: "GRADUATED",
            observerRevoked: false,
            tutorDerived: false,
          },
        }),
        roleOverride: {
          groups: ["MANAGEMENT", "CURRENT_TUTORS", "PAST_TUTORS", "SAME_GROUP"],
        },
      },
      {
        user: makeUser({
          role: "TUTOR",
          tutorId: "tutor-self",
          schoolDeparture: {
            reason: "TRANSFERRED",
            observerRevoked: false,
            tutorDerived: true,
          },
        }),
        userOverride: { groups: ["ALL_USERS"] },
      },
    ]) {
      await expect(
        eligibleMessageRecipients(makeDb(opts).db, "user-1"),
      ).resolves.toEqual({ id: { in: [] } });
    }
  });

  it("allows a sender with a cleared schoolDeparture record (reason: null)", async () => {
    const { db } = makeDb({
      user: makeUser({
        role: "STUDENT",
        schoolDeparture: {
          reason: null,
          observerRevoked: false,
          tutorDerived: false,
        },
      }),
    });
    await expect(eligibleMessageRecipients(db, "user-1")).resolves.toEqual({
      AND: [
        availableMessageRecipientWhere("user-1", []),
        { OR: [{ role: { in: ["HEAD", "ADMIN", "COORDINATOR"] } }] },
      ],
    });
  });

  it("treats an explicit empty user override as a full denial", async () => {
    const { db } = makeDb({ userOverride: { groups: [] } });
    await expect(eligibleMessageRecipients(db, "user-1")).resolves.toEqual({
      id: { in: [] },
    });
  });

  it("returns the base available filter for ALL_USERS excluding self, restricted, VIEWER, and departed users", async () => {
    const { db } = makeDb({
      user: makeUser({ role: "ADMIN" }),
      restrictedUsers: [{ userId: "blocked-1" }],
    });
    await expect(eligibleMessageRecipients(db, "user-1")).resolves.toEqual({
      mergedIntoId: null,
      recoveryVoidedAt: null,
      suspendedAt: null,
      role: { not: "VIEWER" },
      id: { not: "user-1", notIn: ["blocked-1"] },
      NOT: { schoolDeparture: { is: { reason: { not: null } } } },
    });
  });

  it("allows VIEWER senders to message MANAGEMENT while blocking them from CURRENT_TUTORS and SAME_GROUP", async () => {
    const { db } = makeDb({
      user: makeUser({ role: "VIEWER", tuteeMember: false }),
      userOverride: {
        groups: ["MANAGEMENT", "CURRENT_TUTORS", "SAME_GROUP"],
      },
      pairings: [
        {
          id: "p-1",
          tutorId: "tutor-current",
          tutees: [{ tuteeId: "tutee-1" }, { tuteeId: "tutee-peer" }],
        },
      ],
    });

    await expect(eligibleMessageRecipients(db, "user-1")).resolves.toEqual({
      AND: [
        availableMessageRecipientWhere("user-1", []),
        { OR: [{ role: { in: ["HEAD", "ADMIN", "COORDINATOR"] } }] },
      ],
    });
  });

  it("builds union clauses with active roster filters and retained TutorProfileOwnership for PAST_TUTORS", async () => {
    const { db, spies } = makeDb({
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
      pastTutors: [{ tutorId: "tutor-past" }, { tutorId: "tutor-revoked-retained" }],
      tutorOwners: [
        { userId: "retained-tutor-owner-1", tutorId: "tutor-revoked-retained" },
        { userId: "retained-tutor-owner-1", tutorId: "tutor-past" },
      ],
      studentOwners: [{ userId: "peer-owner-1", tuteeId: "tutee-peer" }],
      restrictedUsers: [{ userId: "muted-1" }],
    });

    const where = await eligibleMessageRecipients(db, "user-1");

    // Verify active tutor & non-INACTIVE tutee roster filters on both pairing filter and peer select.
    expect(spies.pairingFindMany).toHaveBeenCalledWith({
      where: {
        id: { notIn: [] },
        term: { active: true },
        tutor: { status: "ACTIVE" },
        tutees: {
          some: {
            tuteeId: { in: ["tutee-1"] },
            tutee: { status: { not: "INACTIVE" } },
          },
        },
      },
      select: {
        id: true,
        tutorId: true,
        tutees: {
          where: { tutee: { status: { not: "INACTIVE" } } },
          select: { tuteeId: true },
        },
      },
    });
    expect(spies.tutorOwnershipFindMany).toHaveBeenCalledWith({
      where: { tutorId: { in: ["tutor-past", "tutor-revoked-retained"] } },
      select: { userId: true },
    });

    expect(where).toEqual({
      AND: [
        availableMessageRecipientWhere("user-1", ["muted-1"]),
        {
          OR: [
            { role: { in: ["HEAD", "ADMIN", "COORDINATOR"] } },
            { tutorId: { in: ["tutor-current"] }, tutorAccessRevoked: false },
            {
              OR: [
                {
                  tutorId: { in: ["tutor-past", "tutor-revoked-retained"] },
                  tutorAccessRevoked: false,
                },
                { id: { in: ["retained-tutor-owner-1"] } },
              ],
            },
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

  it("blocks CURRENT_TUTORS and SAME_GROUP for dual tutor-tutee when tutee-policy is unpublished or stale, while keeping PAST_TUTORS", async () => {
    // Case 1: tutee-policy unpublished (fails closed without calling findAccountPolicy).
    helpers.publishedPolicy.mockResolvedValueOnce(null);
    const { db: dbUnpublished } = makeDb({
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
      tutorOwners: [{ userId: "old-tutor-retained", tutorId: "tutor-old" }],
    });

    const unpublishedWhere = await eligibleMessageRecipients(
      dbUnpublished,
      "user-1",
    );
    expect(helpers.findAccountPolicy).not.toHaveBeenCalled();
    expect(unpublishedWhere).toEqual({
      AND: [
        availableMessageRecipientWhere("user-1", []),
        {
          OR: [
            {
              OR: [
                { tutorId: { in: ["tutor-old"] }, tutorAccessRevoked: false },
                { id: { in: ["old-tutor-retained"] } },
              ],
            },
          ],
        },
      ],
    });

    // Case 2: tutee-policy published at rev-2, user only accepted stale rev-1.
    helpers.publishedPolicy.mockResolvedValueOnce({
      slug: "tutee-policy",
      revision: "rev-2",
    });
    helpers.findAccountPolicy.mockImplementationOnce(
      async (_db, _uid, _slug, revision) =>
        revision === "rev-1" ? { id: "stale-acceptance" } : null,
    );
    const { db: dbStale } = makeDb({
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

    const staleWhere = await eligibleMessageRecipients(dbStale, "user-1");
    expect(helpers.findAccountPolicy).toHaveBeenCalledWith(
      dbStale,
      "user-1",
      "tutee-policy",
      "rev-2",
    );
    expect(staleWhere).toEqual({
      AND: [
        availableMessageRecipientWhere("user-1", []),
        {
          OR: [
            {
              OR: [
                { tutorId: { in: ["tutor-old"] }, tutorAccessRevoked: false },
                { id: { in: [] } },
              ],
            },
          ],
        },
      ],
    });
  });

  it("allows CURRENT_TUTORS and SAME_GROUP for dual tutor-tutee who accepted the current tutee-policy revision", async () => {
    helpers.publishedPolicy.mockResolvedValueOnce({
      slug: "tutee-policy",
      revision: "rev-2",
    });
    helpers.findAccountPolicy.mockImplementationOnce(
      async (_db, _uid, _slug, revision) =>
        revision === "rev-2" ? { id: "current-acceptance" } : null,
    );
    const { db } = makeDb({
      user: makeUser({ role: "TUTOR", tutorId: "tutor-self" }),
      userOverride: { groups: ["CURRENT_TUTORS", "SAME_GROUP"] },
      pairings: [
        {
          id: "p-1",
          tutorId: "tutor-current",
          tutees: [{ tuteeId: "tutee-1" }, { tuteeId: "tutee-peer" }],
        },
      ],
      studentOwners: [{ userId: "peer-user", tuteeId: "tutee-peer" }],
    });

    const where = await eligibleMessageRecipients(db, "user-1");
    expect(helpers.findAccountPolicy).toHaveBeenCalledWith(
      db,
      "user-1",
      "tutee-policy",
      "rev-2",
    );
    expect(where).toEqual({
      AND: [
        availableMessageRecipientWhere("user-1", []),
        {
          OR: [
            { tutorId: { in: ["tutor-current"] }, tutorAccessRevoked: false },
            {
              OR: [
                { studentId: { in: ["tutee-1", "tutee-peer"] } },
                { id: { in: ["peer-user"] } },
              ],
            },
          ],
        },
      ],
    });
  });

  it("never permits departed accounts to bypass active tutee participation policy", () => {
    expect(
      canUseActiveTuteeMessaging({
        role: "STUDENT",
        departed: true,
        hasTutorLink: false,
        tuteeMember: true,
        hasCurrentTuteePolicy: true,
      }),
    ).toBe(false);
    expect(
      canUseActiveTuteeMessaging({
        role: "TUTOR",
        departed: true,
        hasTutorLink: true,
        tuteeMember: true,
        hasCurrentTuteePolicy: true,
      }),
    ).toBe(false);
    expect(
      canUseActiveTuteeMessaging({
        role: "TUTOR",
        departed: false,
        hasTutorLink: true,
        tuteeMember: false,
        hasCurrentTuteePolicy: true,
      }),
    ).toBe(false);
    expect(
      canUseActiveTuteeMessaging({
        role: "STUDENT",
        departed: false,
        hasTutorLink: false,
        tuteeMember: false,
        hasCurrentTuteePolicy: true,
      }),
    ).toBe(false);
    expect(
      canUseActiveTuteeMessaging({
        role: "STUDENT",
        departed: false,
        hasTutorLink: false,
        tuteeMember: true,
        hasCurrentTuteePolicy: false,
      }),
    ).toBe(true);
    expect(
      canSendDirectMessage({
        restricted: false,
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
        departed: true,
      }),
    ).toBe(false);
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
        makeDb({ user: makeUser({ role: "VIEWER" }) }).db,
        "user-1",
        "cohort-1",
      ),
    ).resolves.toEqual({ id: { in: [] } });

    await expect(
      eligibleSessionMessageRecipients(
        makeDb({ senderRestriction: { restricted: true } }).db,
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
        }).db,
        "user-1",
        "cohort-1",
      ),
    ).resolves.toEqual({ id: { in: [] } });
  });

  it("grants the active cohort tutor access only to active scheduled live tutees", async () => {
    helpers.readCurrentSessionReminderCohort.mockResolvedValue(sampleCohort());
    const { db } = makeDb({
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
      studentOwners: [{ userId: "student-owner-1", tuteeId: "tutee-1" }],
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
        availableMessageRecipientWhere("user-1", ["muted-user"]),
      ],
    });
  });

  it("grants a scheduled tutee access to the cohort tutor and intersects explicit overrides", async () => {
    helpers.readCurrentSessionReminderCohort.mockResolvedValue(sampleCohort());
    helpers.ownedStudentIds.mockResolvedValue(["tutee-1"]);
    const { db } = makeDb({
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
        availableMessageRecipientWhere("user-1", []),
        availableMessageRecipientWhere("user-1", []),
      ],
    });
  });

  it("denies a dual tutor-tutee with a stale or missing tutee-policy revision, and allows current revision", async () => {
    helpers.readCurrentSessionReminderCohort.mockResolvedValue(sampleCohort());
    helpers.ownedStudentIds.mockResolvedValue(["tutee-1"]);
    helpers.publishedPolicy.mockResolvedValue({
      slug: "tutee-policy",
      revision: "rev-current",
    });
    helpers.findAccountPolicy.mockImplementation(
      async (_db, _uid, _slug, revision) =>
        revision === "rev-old" ? { id: "stale-pa" } : null,
    );
    const { db: staleDb } = makeDb({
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
      eligibleSessionMessageRecipients(staleDb, "user-1", "cohort-1"),
    ).resolves.toEqual({ id: { in: [] } });
    expect(helpers.findAccountPolicy).toHaveBeenCalledWith(
      staleDb,
      "user-1",
      "tutee-policy",
      "rev-current",
    );

    helpers.findAccountPolicy.mockImplementation(
      async (_db, _uid, _slug, revision) =>
        revision === "rev-current" ? { id: "current-pa" } : null,
    );
    const { db: currentDb } = makeDb({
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
      eligibleSessionMessageRecipients(currentDb, "user-1", "cohort-1"),
    ).resolves.toEqual({
      AND: [
        { tutorId: "tutor-1", tutorAccessRevoked: false },
        availableMessageRecipientWhere("user-1", []),
      ],
    });
  });
});

describe("historicalSessionMessagePeerIds", () => {
  const baseCohort: HistoricalCohortFixture = {
    id: "cohort-1",
    planId: "plan-1",
    plan: {
      tutorId: "tutor-1",
      participants: [
        { id: "part-1", tuteeId: "tutee-1" },
        { id: "part-2", tuteeId: "tutee-2" },
      ],
    },
    sessions: [],
  };

  it("fails closed when the caller has no ownIds, cohort is missing, or caller is not a cohort member", async () => {
    const { db: missingDb } = makeDb({ sessionPlanCohort: null });
    expect(
      await historicalSessionMessagePeerIds(missingDb, "outsider", "cohort-1", [
        "outsider",
      ]),
    ).toEqual([]);

    const { db: outsiderDb } = makeDb({
      sessionPlanCohort: baseCohort,
      users: [
        { id: "outsider", tutorId: "tutor-other", studentId: "tutee-other" },
        { id: "tutor-user", tutorId: "tutor-1" },
        { id: "tutee-user-1", studentId: "tutee-1" },
      ],
    });
    expect(
      await historicalSessionMessagePeerIds(outsiderDb, "outsider", "cohort-1", [
        "outsider",
      ]),
    ).toEqual([]);

    expect(
      await historicalSessionMessagePeerIds(outsiderDb, "retired", "cohort-1", []),
    ).toEqual([]);
  });

  it("returns cohort tutees (including retained ownership, executions, recorded sessions, and merged histories) for the cohort tutor", async () => {
    helpers.accountHistoryReaderIdsBatch.mockResolvedValue(
      new Map([
        ["tutee-user-1", "tutee-user-1"],
        ["tutee-owner-2", "tutee-owner-2"],
        ["tutee-quarantined", null],
        ["tutee-session-user", "tutee-session-user"],
      ]),
    );
    helpers.accountHistoryIdsBatch.mockResolvedValue(
      new Map([
        ["tutee-user-1", ["tutee-user-1", "tutee-1-predecessor"]],
        ["tutee-owner-2", ["tutee-owner-2"]],
        ["tutee-quarantined", []],
        ["tutee-session-user", ["tutee-session-user"]],
      ]),
    );

    const { db } = makeDb({
      sessionPlanCohort: {
        ...baseCohort,
        sessions: [
          {
            tutorId: "tutor-recorded",
            tutees: [{ tuteeId: "tutee-recorded" }],
          },
        ],
      },
      sessionPlanExecution: { tutorId: "tutor-exec", assignments: [] },
      sessionParticipantExecutions: [{ tuteeId: "tutee-exec" }],
      users: [
        { id: "tutor-user", tutorId: null },
        { id: "tutor-user-old", tutorId: "tutor-1" },
        { id: "tutee-user-1", studentId: "tutee-1" },
        { id: "tutee-quarantined", studentId: "tutee-exec" },
        { id: "tutee-session-user", studentId: "tutee-recorded" },
      ],
      studentOwners: [{ userId: "tutee-owner-2", tuteeId: "tutee-2" }],
    });

    const peers = await historicalSessionMessagePeerIds(
      db,
      "tutor-user",
      "cohort-1",
      ["tutor-user", "tutor-user-old"],
    );
    expect(peers).toEqual([
      "tutee-1-predecessor",
      "tutee-owner-2",
      "tutee-quarantined",
      "tutee-session-user",
      "tutee-user-1",
    ]);
  });

  it("returns only cohort tutor peers (never sibling tutees) for a cohort tutee and resolves retired tutor readers", async () => {
    helpers.accountHistoryReaderIdsBatch.mockResolvedValue(
      new Map([
        ["tutor-old", "tutor-live"],
        ["tutor-retained-owner", "tutor-retained-owner"],
      ]),
    );
    helpers.accountHistoryIdsBatch.mockResolvedValue(
      new Map([
        ["tutor-old", []],
        ["tutor-live", ["tutor-live", "tutor-old"]],
        ["tutor-retained-owner", ["tutor-retained-owner"]],
      ]),
    );

    const { db } = makeDb({
      sessionPlanCohort: baseCohort,
      sessionPlanExecution: { tutorId: "tutor-transferred", assignments: [] },
      users: [
        { id: "tutee-user-1", studentId: "tutee-1" },
        { id: "tutee-user-2", studentId: "tutee-2" },
        { id: "tutor-old", tutorId: "tutor-1" },
      ],
      tutorOwners: [
        { userId: "tutor-retained-owner", tutorId: "tutor-transferred" },
      ],
    });

    const peers = await historicalSessionMessagePeerIds(
      db,
      "tutee-user-1",
      "cohort-1",
      ["tutee-user-1"],
    );
    expect(peers).toEqual(["tutor-live", "tutor-old", "tutor-retained-owner"]);
    expect(peers).not.toContain("tutee-user-2");
    expect(peers).not.toContain("tutee-user-1");
  });
});
