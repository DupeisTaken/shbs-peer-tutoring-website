import { describe, expect, it, vi } from "vitest";
import {
  ACCOUNT_REQUIREMENTS_CATEGORY,
  ACCOUNT_REQUIREMENTS_EVENT,
} from "~/lib/account-requirements-reminder";
import {
  accountRequirementsReminderKey,
  admitAccountRequirementsDelivery,
  queueAccountRequirementsReminders,
} from "./account-requirements-reminders";

// Monday 2026-12-14 12:05 Asia/Shanghai = 04:05 UTC
const MONDAY_NOON = new Date("2026-12-14T04:05:00.000Z");
// Monday 2026-12-14 11:55 Asia/Shanghai = 03:55 UTC
const BEFORE_NOON = new Date("2026-12-14T03:55:00.000Z");
// Tuesday 2026-12-15 12:05 Asia/Shanghai = 04:05 UTC
const TUESDAY_NOON = new Date("2026-12-15T04:05:00.000Z");

type StubUser = {
  id: string;
  email: string;
  emailLocale?: string;
  emailVerifiedAt?: Date | null;
  mustChangePassword?: boolean;
  role?: string;
  username?: string | null;
  name?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  preferredName?: string | null;
  legacyName?: string | null;
  alternativeNames?: string | null;
  suspendedAt?: Date | null;
  mergedIntoId?: string | null;
  recoveryVoidedAt?: Date | null;
  tuteeMember?: boolean;
  studentId?: string | null;
  tutorId?: string | null;
  tutorAccessRevoked?: boolean;
  crewStatus?: string | null;
  emails?: Array<{ email: string; verifiedAt: Date | null }>;
  schoolDeparture?: {
    reason: string | null;
    observerRevoked: boolean;
    tutorDerived: boolean;
  } | null;
  academicProfile?: {
    status: string;
    gradeLevel: number | null;
    schoolYear: string | null;
    confirmedAt: Date | null;
    reconfirmRequired: boolean;
  } | null;
  tutor?: {
    id: string;
    status: string;
    preferredAssignedBlocks: number | null;
    workloadPreferenceVersion: number;
    availabilities: Array<{ slotId: string }>;
  } | null;
  student?: {
    id: string;
    status: string;
  } | null;
};

function makeUser(overrides: StubUser) {
  return {
    emailLocale: "en",
    emailVerifiedAt: new Date("2026-09-01T00:00:00Z"),
    mustChangePassword: false,
    role: "TUTOR",
    username: "activeuser",
    name: "Alice Chen",
    firstName: "Alice",
    lastName: "Chen",
    preferredName: null,
    legacyName: null,
    alternativeNames: null,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    tuteeMember: false,
    studentId: null,
    tutorId: null,
    tutorAccessRevoked: false,
    crewStatus: null,
    emails: [
      { email: overrides.email, verifiedAt: new Date("2026-09-01T00:00:00Z") },
    ],
    schoolDeparture: null,
    academicProfile: {
      status: "REPORTED",
      gradeLevel: 11,
      schoolYear: "26-27",
      confirmedAt: new Date("2026-09-01T00:00:00Z"),
      reconfirmRequired: false,
    },
    tutor: null,
    student: null,
    ...overrides,
  };
}

function createMockDb(options: {
  emailEnabled?: boolean;
  timeZone?: string;
  crewEnabled?: boolean;
  users?: ReturnType<typeof makeUser>[];
  acceptedByUser?: Record<string, string[]>;
  publishedSlugs?: string[];
  activeTimeSlotCount?: number;
  ownerships?: Array<{ userId: string; tuteeId: string }>;
  tutees?: Array<{ id: string; status: string }>;
  declines?: Array<{ tuteeId: string }>;
  invalidities?: Array<{ tuteeId: string }>;
  surveys?: Array<{
    tuteeId: string;
    state: string;
    confirmedAt: Date | null;
    invalidatedAt: Date | null;
  }>;
}) {
  const created: unknown[] = [];
  const publishedSlugs = new Set(
    options.publishedSlugs ?? ["tutee-policy", "tutor-policy"],
  );
  const acceptedByUser = options.acceptedByUser ?? {};
  const tutees = options.tutees ?? [];
  const ownerships = options.ownerships ?? [];

  const client = {
    programSettings: {
      findUnique: vi.fn(async () => ({
        id: "program",
        emailNotificationsEnabled: options.emailEnabled ?? true,
        timeZone: options.timeZone ?? "Asia/Shanghai",
        nameFields: {},
        nameFieldsVersion: 1,
      })),
    },
    term: {
      findFirst: vi.fn(async () => ({ schoolYear: "26-27" })),
    },
    timeSlot: {
      count: vi.fn(async () => options.activeTimeSlotCount ?? 3),
    },
    programFeature: {
      findMany: vi.fn(async () => [
        { key: "CREW", enabled: options.crewEnabled ?? true },
      ]),
    },
    policyDocument: {
      findMany: vi.fn(async ({ where }: { where: { slug: string } }) =>
        publishedSlugs.has(where.slug)
          ? [
              {
                locale: "en",
                title: `${where.slug} title`,
                body: "# Policy\nBody",
                version: "2026.12.03",
              },
            ]
          : [],
      ),
    },
    policyAcceptance: {
      findFirst: vi.fn(
        async ({
          where,
        }: {
          where: { userId: { in: string[] }; slug: string };
        }) => {
          const matched = where.userId.in.some((id) =>
            (acceptedByUser[id] ?? []).includes(where.slug),
          );
          return matched ? { id: "acc-1" } : null;
        },
      ),
    },
    user: {
      findMany: vi.fn(async () => options.users ?? []),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const found = (options.users ?? []).find((u) => u.id === where.id);
        return found ? { id: found.id, mergedIntoId: found.mergedIntoId } : null;
      }),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const found = (options.users ?? []).find((u) => u.id === where.id);
        if (!found) throw new Error(`User not found: ${where.id}`);
        return { id: found.id, mergedIntoId: found.mergedIntoId };
      }),
    },
    retiredHistoryOwnership: {
      findMany: vi.fn(async () => []),
    },
    tutee: {
      findMany: vi.fn(async () => tutees),
    },
    studentProfileOwnership: {
      findMany: vi.fn(async () => ownerships),
    },
    legacySignupDecline: {
      findMany: vi.fn(async () => options.declines ?? []),
    },
    tuteeRequestInvalidity: {
      findMany: vi.fn(async () => options.invalidities ?? []),
    },
    studentSurvey: {
      findMany: vi.fn(async () => options.surveys ?? []),
    },
    emailDelivery: {
      createMany: vi.fn(async ({ data }: { data: unknown[] }) => {
        created.push(...data);
        return { count: data.length };
      }),
      findMany: vi.fn<
        (args?: unknown) => Promise<Array<{ reminderKey: string; context: unknown }>>
      >(async () => []),
      updateMany: vi.fn<
        (args: {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        }) => Promise<{ count: number }>
      >(async () => ({ count: 0 })),
    },
  };

  return { client, created };
}

describe("queueAccountRequirementsReminders", () => {
  it("does not queue anything outside Monday 12:00–13:00 or when program email is off", async () => {
    const activeIncompleteTutor = makeUser({
      id: "u-tutor",
      email: "tutor@example.test",
      username: null,
      tutorId: "tutor-1",
      tutor: {
        id: "tutor-1",
        status: "ACTIVE",
        preferredAssignedBlocks: null,
        workloadPreferenceVersion: 0,
        availabilities: [],
      },
    });

    const beforeNoon = createMockDb({ users: [activeIncompleteTutor] });
    expect(
      await queueAccountRequirementsReminders(
        beforeNoon.client as never,
        BEFORE_NOON,
      ),
    ).toBe(0);
    expect(beforeNoon.created).toHaveLength(0);

    const tuesday = createMockDb({ users: [activeIncompleteTutor] });
    expect(
      await queueAccountRequirementsReminders(
        tuesday.client as never,
        TUESDAY_NOON,
      ),
    ).toBe(0);
    expect(tuesday.created).toHaveLength(0);

    const emailOff = createMockDb({
      emailEnabled: false,
      users: [activeIncompleteTutor],
    });
    expect(
      await queueAccountRequirementsReminders(
        emailOff.client as never,
        MONDAY_NOON,
      ),
    ).toBe(0);
    expect(emailOff.created).toHaveLength(0);
  });

  it("queues reminders for active tutors, tutees, and crew with missing info or missing policies", async () => {
    const tutorMissingAll = makeUser({
      id: "u-tutor",
      email: "tutor@example.test",
      username: null,
      tutorId: "tutor-1",
      tutor: {
        id: "tutor-1",
        status: "ACTIVE",
        preferredAssignedBlocks: null,
        workloadPreferenceVersion: 0,
        availabilities: [],
      },
    });
    const tuteeMissingPolicyOnly = makeUser({
      id: "u-tutee",
      email: "tutee@example.test",
      role: "STUDENT",
      tuteeMember: true,
      studentId: "stu-1",
      student: { id: "stu-1", status: "ACTIVE" },
    });
    const crewMissingAcademics = makeUser({
      id: "u-crew",
      email: "crew@example.test",
      role: "CREW",
      crewStatus: "ACTIVE",
      academicProfile: null,
    });
    const completeTutor = makeUser({
      id: "u-complete",
      email: "complete@example.test",
      tutorId: "tutor-2",
      tutor: {
        id: "tutor-2",
        status: "ACTIVE",
        preferredAssignedBlocks: 2,
        workloadPreferenceVersion: 1,
        availabilities: [{ slotId: "slot-1" }],
      },
    });

    const { client, created } = createMockDb({
      users: [
        tutorMissingAll,
        tuteeMissingPolicyOnly,
        crewMissingAcademics,
        completeTutor,
      ],
      acceptedByUser: {
        "u-complete": ["tutor-policy"],
      },
    });

    const count = await queueAccountRequirementsReminders(
      client as never,
      MONDAY_NOON,
    );
    expect(count).toBe(3);
    expect(created).toHaveLength(3);

    const byUser = new Map(
      (created as Array<Record<string, unknown>>).map((row) => [
        row.userId as string,
        row,
      ]),
    );

    const tutorRow = byUser.get("u-tutor")!;
    expect(tutorRow.category).toBe(ACCOUNT_REQUIREMENTS_CATEGORY);
    expect(tutorRow.event).toBe(ACCOUNT_REQUIREMENTS_EVENT);
    expect(tutorRow.destination).toBe("/dashboard");
    expect(tutorRow.reminderKey).toBe(
      accountRequirementsReminderKey("2026-12-14", "u-tutor"),
    );
    expect(tutorRow.context).toMatchObject({
      kind: "account_requirements",
      weekDate: "2026-12-14",
      missingFields: ["username", "availability", "preferredSessions"],
      missingPolicies: ["tutor-policy"],
    });

    const tuteeRow = byUser.get("u-tutee")!;
    expect(tuteeRow.destination).toBe("/student");
    expect(tuteeRow.context).toMatchObject({
      missingFields: [],
      missingPolicies: ["tutee-policy"],
    });

    const crewRow = byUser.get("u-crew")!;
    expect(crewRow.destination).toBe("/patrol");
    expect(crewRow.context).toMatchObject({
      missingFields: ["academics"],
      missingPolicies: [],
    });

    expect(byUser.has("u-complete")).toBe(false);
  });

  it("skips inactive, revoked, departed, suspended, viewer, unverified, and declined/invalidated accounts", async () => {
    const users = [
      // PENDING tutor (not ACTIVE)
      makeUser({
        id: "u-pending-tutor",
        email: "pt@example.test",
        username: null,
        tutorId: "t-pending",
        tutor: {
          id: "t-pending",
          status: "PENDING",
          preferredAssignedBlocks: null,
          workloadPreferenceVersion: 0,
          availabilities: [],
        },
      }),
      // Revoked tutor
      makeUser({
        id: "u-revoked-tutor",
        email: "rt@example.test",
        username: null,
        tutorId: "t-revoked",
        tutorAccessRevoked: true,
        tutor: {
          id: "t-revoked",
          status: "ACTIVE",
          preferredAssignedBlocks: null,
          workloadPreferenceVersion: 0,
          availabilities: [],
        },
      }),
      // Opted-out crew
      makeUser({
        id: "u-opted-crew",
        email: "oc@example.test",
        role: "CREW",
        username: null,
        crewStatus: "OPTED_OUT",
      }),
      // Inactive tutee (from previous quarter)
      makeUser({
        id: "u-inactive-tutee",
        email: "it@example.test",
        role: "STUDENT",
        username: null,
        tuteeMember: true,
        studentId: "stu-inactive",
        student: { id: "stu-inactive", status: "INACTIVE" },
      }),
      // Pending tutee flagged invalid
      makeUser({
        id: "u-invalid-tutee",
        email: "inv@example.test",
        role: "STUDENT",
        username: null,
        tuteeMember: true,
        studentId: "stu-invalid",
        student: { id: "stu-invalid", status: "PENDING" },
      }),
      // Pending tutee with declined legacy signup
      makeUser({
        id: "u-declined-tutee",
        email: "dec@example.test",
        role: "STUDENT",
        username: null,
        tuteeMember: true,
        studentId: "stu-declined",
        student: { id: "stu-declined", status: "PENDING" },
      }),
      // Active tutor with unverified primary email
      makeUser({
        id: "u-unverified",
        email: "unv@example.test",
        username: null,
        emails: [{ email: "unv@example.test", verifiedAt: null }],
        tutorId: "t-unv",
        tutor: {
          id: "t-unv",
          status: "ACTIVE",
          preferredAssignedBlocks: null,
          workloadPreferenceVersion: 0,
          availabilities: [],
        },
      }),
      // Active tutor who departed school
      makeUser({
        id: "u-departed",
        email: "dep@example.test",
        username: null,
        schoolDeparture: {
          reason: "GRADUATED",
          observerRevoked: false,
          tutorDerived: true,
        },
        tutorId: "t-dep",
        tutor: {
          id: "t-dep",
          status: "ACTIVE",
          preferredAssignedBlocks: null,
          workloadPreferenceVersion: 0,
          availabilities: [],
        },
      }),
      // Management-only admin without tutor/tutee/crew participation
      makeUser({
        id: "u-admin-only",
        email: "mgr@example.test",
        role: "ADMIN",
        username: null,
      }),
      // Viewer
      makeUser({
        id: "u-viewer",
        email: "view@example.test",
        role: "VIEWER",
        firstName: null,
        lastName: null,
      }),
    ];

    const { client, created } = createMockDb({
      users,
      invalidities: [{ tuteeId: "stu-invalid" }],
      declines: [{ tuteeId: "stu-declined" }],
    });

    const count = await queueAccountRequirementsReminders(
      client as never,
      MONDAY_NOON,
    );
    expect(count).toBe(0);
    expect(created).toHaveLength(0);
  });

  it("excludes crew-only members when the CREW feature module is disabled", async () => {
    const crewOnly = makeUser({
      id: "u-crew",
      email: "crew@example.test",
      role: "CREW",
      crewStatus: "ACTIVE",
      username: null,
    });
    const { client, created } = createMockDb({
      crewEnabled: false,
      users: [crewOnly],
    });

    expect(
      await queueAccountRequirementsReminders(client as never, MONDAY_NOON),
    ).toBe(0);
    expect(created).toHaveLength(0);
  });

  it("handles survey-backed and legacy PENDING tutees accurately", async () => {
    const confirmedOpen = makeUser({
      id: "u-open-survey",
      email: "open@example.test",
      role: "STUDENT",
      username: null,
      tuteeMember: true,
      studentId: "stu-open",
      student: { id: "stu-open", status: "PENDING" },
    });
    const unconfirmedSurvey = makeUser({
      id: "u-unconfirmed",
      email: "unconf@example.test",
      role: "STUDENT",
      username: null,
      tuteeMember: true,
      studentId: "stu-unconf",
      student: { id: "stu-unconf", status: "PENDING" },
    });
    const recalledSurvey = makeUser({
      id: "u-recalled",
      email: "recalled@example.test",
      role: "STUDENT",
      username: null,
      tuteeMember: true,
      studentId: "stu-recalled",
      student: { id: "stu-recalled", status: "PENDING" },
    });
    const legacyPending = makeUser({
      id: "u-legacy-pending",
      email: "legacy@example.test",
      role: "STUDENT",
      username: null,
      tuteeMember: true,
      studentId: "stu-legacy",
      student: { id: "stu-legacy", status: "PENDING" },
    });

    const { client, created } = createMockDb({
      users: [confirmedOpen, unconfirmedSurvey, recalledSurvey, legacyPending],
      surveys: [
        {
          tuteeId: "stu-open",
          state: "OPEN",
          confirmedAt: new Date("2026-12-01T00:00:00Z"),
          invalidatedAt: null,
        },
        {
          tuteeId: "stu-unconf",
          state: "OPEN",
          confirmedAt: null,
          invalidatedAt: null,
        },
        {
          tuteeId: "stu-recalled",
          state: "RECALLED",
          confirmedAt: new Date("2026-12-01T00:00:00Z"),
          invalidatedAt: null,
        },
      ],
    });

    const count = await queueAccountRequirementsReminders(
      client as never,
      MONDAY_NOON,
    );
    expect(count).toBe(2);
    expect(
      (created as Array<{ userId: string }>).map((r) => r.userId).sort(),
    ).toEqual(["u-legacy-pending", "u-open-survey"]);
  });

  it("refreshes stale unleased PENDING snapshots when missing items change mid-window", async () => {
    const crew = makeUser({
      id: "u-crew",
      email: "crew@example.test",
      role: "CREW",
      crewStatus: "ACTIVE",
      username: null,
    });
    const reminderKey = accountRequirementsReminderKey("2026-12-14", "u-crew");
    const { client } = createMockDb({ users: [crew] });
    client.emailDelivery.createMany.mockResolvedValueOnce({ count: 0 });
    client.emailDelivery.findMany.mockResolvedValueOnce([
      {
        reminderKey,
        context: {
          kind: "account_requirements",
          weekDate: "2026-12-14",
          scheduledAt: "2026-12-14T04:00:00.000Z",
          timeZone: "Asia/Shanghai",
          missingFields: ["username", "academics"],
          missingPolicies: [],
          fingerprint: "0".repeat(64),
        },
      },
    ]);

    expect(
      await queueAccountRequirementsReminders(client as never, MONDAY_NOON),
    ).toBe(0);
    expect(client.emailDelivery.updateMany).toHaveBeenCalledTimes(1);
    const refreshCall = client.emailDelivery.updateMany.mock.calls[0]?.[0];
    expect(refreshCall?.where).toEqual({
      reminderKey,
      status: "PENDING",
      leaseUntil: null,
      attemptStartedAt: null,
    });
    expect(refreshCall?.data).toMatchObject({
      recipient: "crew@example.test",
      destination: "/patrol",
    });
  });

  it("defers admission by 30s on lock contention without spending an SMTP attempt", async () => {
    const leaseUntil = new Date("2026-12-14T04:15:00.000Z");
    const updateMany = vi.fn<
      (args: {
        where: Record<string, unknown>;
        data: Record<string, unknown>;
      }) => Promise<{ count: number }>
    >(async () => ({ count: 1 }));
    const executeRaw = vi.fn(async () => 0);
    const queryRaw = vi.fn(async (parts: TemplateStringsArray) => {
      const sql = parts.join("?");
      if (sql.includes("current_setting('lock_timeout')")) {
        return [{ timeout: "0" }];
      }
      if (sql.includes("pg_try_advisory_xact_lock")) {
        return [{ locked: false }];
      }
      return [];
    });
    const tx = {
      $executeRaw: executeRaw,
      $queryRaw: queryRaw,
      emailDelivery: {
        findUnique: vi.fn(async () => ({
          id: "del-busy",
          userId: "u-busy",
          category: ACCOUNT_REQUIREMENTS_CATEGORY,
          status: "PENDING",
          attemptStartedAt: null,
          leaseUntil,
          attemptId: null,
        })),
        updateMany,
      },
    };
    const fakeDb = {
      $transaction: async (fn: (client: typeof tx) => Promise<unknown>) =>
        fn(tx),
    };

    const outcome: { terminal?: boolean; deferred?: boolean } = {};
    const admitted = await admitAccountRequirementsDelivery(
      fakeDb as never,
      "del-busy",
      leaseUntil,
      null,
      outcome,
      MONDAY_NOON,
    );
    expect(admitted).toBeNull();
    expect(outcome.deferred).toBe(true);
    expect(outcome.terminal).toBeUndefined();
    expect(updateMany).toHaveBeenCalledTimes(1);
    const deferCall = updateMany.mock.calls[0]?.[0];
    expect(deferCall?.where).toMatchObject({
      id: "del-busy",
      status: "PENDING",
      attemptStartedAt: null,
    });
    expect(deferCall?.data).toMatchObject({
      leaseUntil: null,
    });
  });
});
