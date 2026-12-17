import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
import { assertIsolatedTestDatabase } from "~/test/database-guard";

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/rate-limit", () => ({ rateLimit: () => ({ ok: true }) }));

import { createCaller } from "./api/root";
import { db } from "./db";
import {
  completeRequiredAccountProfile,
  getProfileCompletionStatus,
} from "./profile-completion";
import { saveWorkloadPreference } from "./tutor-workload";
import type { DomainDb } from "./transactions";
import { resetTestDatabase } from "~/test/db-reset";

const caller = (
  id: string,
  role: Session["role"] = "TUTOR",
  tutorId: string | null = null,
) =>
  createCaller({
    db,
    headers: new Headers(),
    session: { user: { id }, role, tutorId, expires: "2099-01-01" },
  });

describe("profile completion (PostgreSQL integration)", () => {
beforeEach(async () => {
  assertIsolatedTestDatabase(process.env.DATABASE_URL);
  if (new URL(process.env.DATABASE_URL!).pathname !== "/shbs_shipping_test") {
    throw Error("Profile completion tests require isolated shbs_shipping_test");
  }
  await resetTestDatabase(db);
  await db.term.create({
    data: {
      id: "term-current",
      schoolYear: "26-27",
      quarter: "Q1",
      name: "26-27 Q1",
      active: true,
    },
  });
  await db.timeSlot.createMany({
    data: [
      {
        id: "slot-mon-a",
        label: "Mon block A",
        dayOfWeek: 1,
        startMin: 930,
        endMin: 990,
        active: true,
      },
      {
        id: "slot-wed-a",
        label: "Wed block A",
        dayOfWeek: 3,
        startMin: 960,
        endMin: 1020,
        active: true,
      },
      {
        id: "slot-old",
        label: "Retired block",
        dayOfWeek: 5,
        startMin: 900,
        endMin: 960,
        active: false,
      },
    ],
  });
});

afterAll(async () => {
  await db.$disconnect();
});

it("detects every incomplete required field on an active tutor and resolves them atomically", async () => {
  await db.tutor.create({
    data: {
      id: "tutor-incomplete",
      englishName: "Pending Name",
      status: "ACTIVE",
      preferredAssignedBlocks: 1,
      workloadPreferenceVersion: 0,
    },
  });
  await db.user.create({
    data: {
      id: "user-tutor",
      email: "tutor@example.test",
      emailVerifiedAt: new Date(),
      role: "TUTOR",
      tutorId: "tutor-incomplete",
      username: null,
      firstName: null,
      lastName: null,
      name: null,
    },
  });

  const api = caller("user-tutor", "TUTOR", "tutor-incomplete");
  const initial = await api.account.profileCompletion();
  expect(initial).not.toBeNull();
  expect(initial!.complete).toBe(false);
  expect(initial!.missing).toEqual([
    "username",
    "name",
    "academics",
    "availability",
    "preferredSessions",
  ]);
  // Inspection must never auto-allocate a username behind the user's back.
  expect(
    (await db.user.findUniqueOrThrow({ where: { id: "user-tutor" } })).username,
  ).toBeNull();

  await api.account.completeRequiredProfile({
    expectedProfileVersion: initial!.profileVersion,
    expectedWorkloadVersion: initial!.tutor!.workloadPreferenceVersion,
    username: "achen28",
    name: { firstName: "Alice", lastName: "Chen" },
    academics: {
      status: "REPORTED",
      gradeLevel: 11,
      expectedSchoolYear: "26-27",
    },
    availability: { slotIds: ["slot-mon-a", "slot-old"] },
    preferredSessions: 2,
  });

  const after = await api.account.profileCompletion();
  expect(after!.complete).toBe(true);
  expect(after!.missing).toEqual([]);

  const savedUser = await db.user.findUniqueOrThrow({
    where: { id: "user-tutor" },
    include: { academicProfile: true, tutor: { include: { availabilities: true } } },
  });
  expect(savedUser.username).toBe("achen28");
  expect(savedUser.firstName).toBe("Alice");
  expect(savedUser.lastName).toBe("Chen");
  expect(savedUser.academicProfile?.gradeLevel).toBe(11);
  expect(savedUser.academicProfile?.schoolYear).toBe("26-27");
  expect(savedUser.tutor?.username).toBe("achen28");
  expect(savedUser.tutor?.preferredAssignedBlocks).toBe(2);
  expect(savedUser.tutor?.availabilities.map((a) => a.slotId)).toEqual([
    "slot-mon-a",
  ]);
});

it("rolls back the entire completion transaction on username collision or stale profile version", async () => {
  await db.user.create({
    data: {
      id: "existing-owner",
      email: "taken@example.test",
      emailVerifiedAt: new Date(),
      role: "TUTOR",
      username: "takenhandle",
      firstName: "Existing",
      name: "Existing",
    },
  });
  await db.tutor.create({
    data: {
      id: "tutor-rollback",
      englishName: "Alice",
      status: "ACTIVE",
      preferredAssignedBlocks: 1,
      workloadPreferenceVersion: 0,
    },
  });
  await db.user.create({
    data: {
      id: "user-rollback",
      email: "rollback@example.test",
      emailVerifiedAt: new Date(),
      role: "TUTOR",
      tutorId: "tutor-rollback",
      username: null,
      firstName: "Alice",
      name: "Alice",
      academicProfile: {
        create: {
          status: "REPORTED",
          gradeLevel: 11,
          schoolYear: "26-27",
          confirmedAt: new Date(),
          reconfirmRequired: false,
        },
      },
    },
  });

  const api = caller("user-rollback", "TUTOR", "tutor-rollback");
  const status = await api.account.profileCompletion();
  expect(status!.missing).toEqual([
    "username",
    "availability",
    "preferredSessions",
  ]);

  await expect(
    api.account.completeRequiredProfile({
      expectedProfileVersion: status!.profileVersion,
      expectedWorkloadVersion: status!.tutor!.workloadPreferenceVersion,
      username: "TakenHandle",
      availability: { slotIds: ["slot-mon-a"] },
      preferredSessions: 3,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });

  // Nothing was partially saved.
  const unchanged = await db.tutor.findUniqueOrThrow({
    where: { id: "tutor-rollback" },
    include: { availabilities: true },
  });
  expect(unchanged.preferredAssignedBlocks).toBe(1);
  expect(unchanged.workloadPreferenceVersion).toBe(0);
  expect(unchanged.availabilities).toEqual([]);

  await expect(
    api.account.completeRequiredProfile({
      expectedProfileVersion: status!.profileVersion + 99,
      expectedWorkloadVersion: status!.tutor!.workloadPreferenceVersion,
      username: "freshhandle",
      availability: { slotIds: ["slot-mon-a"] },
      preferredSessions: 3,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
});

it("refuses self-service username changes when the account already has a username", async () => {
  await db.user.create({
    data: {
      id: "user-has-handle",
      email: "handle@example.test",
      emailVerifiedAt: new Date(),
      role: "STUDENT",
      username: "existinghandle",
      firstName: "Sam",
      name: "Sam",
    },
  });
  const api = caller("user-has-handle", "STUDENT", null);
  const status = await api.account.profileCompletion();
  expect(status!.missing).toEqual(["academics"]);

  await expect(
    api.account.completeRequiredProfile({
      expectedProfileVersion: status!.profileVersion,
      username: "hijackhandle",
      academics: {
        status: "REPORTED",
        gradeLevel: 10,
        expectedSchoolYear: "26-27",
      },
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
});

it("does not prompt inactive tutors for availability/preferred sessions, and skips departed accounts", async () => {
  await db.tutor.create({
    data: {
      id: "tutor-pending",
      englishName: "Pending Tutor",
      status: "PENDING",
    },
  });
  await db.user.create({
    data: {
      id: "user-pending",
      email: "pending@example.test",
      emailVerifiedAt: new Date(),
      role: "TUTOR",
      tutorId: "tutor-pending",
      username: "pendingtutor",
      firstName: "Pending",
      name: "Pending",
      academicProfile: {
        create: {
          status: "REPORTED",
          gradeLevel: 11,
          schoolYear: "26-27",
          confirmedAt: new Date(),
          reconfirmRequired: false,
        },
      },
    },
  });
  const pendingStatus = await caller(
    "user-pending",
    "TUTOR",
    "tutor-pending",
  ).account.profileCompletion();
  expect(pendingStatus!.complete).toBe(true);
  expect(pendingStatus!.tutor).toBeNull();

  await db.user.create({
    data: {
      id: "user-departed",
      email: "departed@example.test",
      emailVerifiedAt: new Date(),
      role: "STUDENT",
      username: null,
      schoolDeparture: {
        create: {
          reason: "GRADUATED",
          source: "STAFF",
        },
      },
    },
  });
  expect(
    await caller("user-departed", "STUDENT", null).account.profileCompletion(),
  ).toBeNull();
});

it("prompts active tutors with a legacy null preferred session count even when workloadPreferenceVersion > 0", async () => {
  await db.tutor.create({
    data: {
      id: "tutor-legacy-null",
      englishName: "Legacy Tutor",
      username: "legacytutor",
      status: "ACTIVE",
      preferredAssignedBlocks: null,
      workloadPreferenceVersion: 2,
      availabilities: { create: [{ slotId: "slot-mon-a" }] },
    },
  });
  await db.user.create({
    data: {
      id: "user-legacy-null",
      email: "legacy@example.test",
      emailVerifiedAt: new Date(),
      role: "TUTOR",
      tutorId: "tutor-legacy-null",
      username: "legacytutor",
      firstName: "Legacy",
      lastName: "Tutor",
      name: "Legacy Tutor",
      academicProfile: {
        create: {
          status: "REPORTED",
          gradeLevel: 11,
          schoolYear: "26-27",
          confirmedAt: new Date(),
          reconfirmRequired: false,
        },
      },
    },
  });

  const api = caller("user-legacy-null", "TUTOR", "tutor-legacy-null");
  const initial = await api.account.profileCompletion();
  expect(initial!.complete).toBe(false);
  expect(initial!.missing).toEqual(["preferredSessions"]);
  expect(initial!.tutor?.preferredAssignedBlocks).toBeNull();
  expect(initial!.tutor?.workloadPreferenceVersion).toBe(2);

  await api.account.completeRequiredProfile({
    expectedProfileVersion: initial!.profileVersion,
    expectedWorkloadVersion: 2,
    preferredSessions: 0,
  });

  const after = await api.account.profileCompletion();
  expect(after!.complete).toBe(true);
  expect(after!.missing).toEqual([]);
  const saved = await db.tutor.findUniqueOrThrow({
    where: { id: "tutor-legacy-null" },
  });
  expect(saved.preferredAssignedBlocks).toBe(0);
  expect(saved.workloadPreferenceVersion).toBe(3);
});

it("blocks recovery-voided accounts from profile completion reads and writes", async () => {
  await db.user.create({
    data: {
      id: "user-voided",
      email: "voided@example.test",
      emailVerifiedAt: new Date(),
      role: "STUDENT",
      username: null,
      recoveryVoidedAt: new Date("2026-02-01T00:00:00Z"),
    },
  });

  // Direct service guards return null / FORBIDDEN even if a caller bypasses tRPC middleware.
  expect(await getProfileCompletionStatus(db, "user-voided")).toBeNull();
  await expect(
    completeRequiredAccountProfile(db, "user-voided", {
      expectedProfileVersion: 0,
      username: "voideduser",
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });

  // Protected tRPC procedures also reject recovery-voided accounts at session verification.
  const api = caller("user-voided", "STUDENT", null);
  await expect(api.account.profileCompletion()).rejects.toMatchObject({
    code: "UNAUTHORIZED",
  });
  await expect(
    api.account.completeRequiredProfile({
      expectedProfileVersion: 0,
      username: "voideduser",
    }),
  ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

  const unchanged = await db.user.findUniqueOrThrow({
    where: { id: "user-voided" },
  });
  expect(unchanged.username).toBeNull();
});

it("lets unsplit legacyName accounts satisfy another required name field without overwriting legacyName", async () => {
  await db.programSettings.upsert({
    where: { id: "program" },
    create: {
      id: "program",
      nameFields: {
        STUDENT: {
          firstName: "required",
          lastName: "optional",
          preferredName: "optional",
          alternativeNames: "required",
        },
      },
    },
    update: {
      nameFields: {
        STUDENT: {
          firstName: "required",
          lastName: "optional",
          preferredName: "optional",
          alternativeNames: "required",
        },
      },
    },
  });
  await db.user.create({
    data: {
      id: "user-legacy-alt",
      email: "legacy-alt@example.test",
      emailVerifiedAt: new Date(),
      role: "STUDENT",
      username: "legacyalt1",
      name: "Alice Chen",
      legacyName: "Alice Chen",
      firstName: null,
      lastName: null,
      preferredName: null,
      alternativeNames: null,
      academicProfile: {
        create: {
          status: "REPORTED",
          gradeLevel: 10,
          schoolYear: "26-27",
          confirmedAt: new Date(),
          reconfirmRequired: false,
        },
      },
    },
  });

  const api = caller("user-legacy-alt", "STUDENT", null);
  const initial = await api.account.profileCompletion();
  expect(initial).not.toBeNull();
  expect(initial!.missing).toEqual(["name"]);
  expect(initial!.legacyName).toBe("Alice Chen");

  await api.account.completeRequiredProfile({
    expectedProfileVersion: initial!.profileVersion,
    name: {
      firstName: "",
      lastName: "",
      preferredName: null,
      alternativeNames: "陈爱丽",
    },
  });

  const after = await api.account.profileCompletion();
  expect(after!.complete).toBe(true);
  expect(after!.missing).toEqual([]);

  const saved = await db.user.findUniqueOrThrow({
    where: { id: "user-legacy-alt" },
  });
  expect(saved.legacyName).toBe("Alice Chen");
  expect(saved.name).toBe("Alice Chen");
  expect(saved.firstName).toBeNull();
  expect(saved.alternativeNames).toBe("陈爱丽");
});

it.each([
  ["SUSPENDED", "historyOverride"],
  ["VOIDED", "historyOverride"],
  ["SCHOOL_DEPARTURE", "historyOverride"],
  ["SUSPENDED", "combineReceipt"],
  ["VOIDED", "combineReceipt"],
  ["SCHOOL_DEPARTURE", "combineReceipt"],
] as const)(
  "blocks account.completeRequiredProfile from saving preferredSessions when tutor has a %s source account via %s and rolls back sibling fields (#1278)",
  async (restriction, provenance) => {
    const sourceUserId = `source-pc-${restriction.toLowerCase()}-${provenance}`;
    await db.user.create({
      data: {
        id: sourceUserId,
        email: `${sourceUserId}@example.test`,
        emailVerifiedAt: new Date(),
        role: "TUTOR",
        ...(restriction === "SUSPENDED"
          ? { suspendedAt: new Date("2026-02-01T00:00:00Z") }
          : restriction === "VOIDED"
            ? { recoveryVoidedAt: new Date("2026-02-01T00:00:00Z") }
            : {}),
      },
    });
    if (restriction === "SCHOOL_DEPARTURE") {
      await db.schoolDeparture.create({
        data: {
          userId: sourceUserId,
          reason: "TRANSFERRED",
          source: "synthetic-test",
        },
      });
    }

    await db.tutor.create({
      data: {
        id: "tutor-source-blocked",
        englishName: "Source Restricted Tutor",
        status: "ACTIVE",
        preferredAssignedBlocks: null,
        workloadPreferenceVersion: 0,
        availabilities: { create: [{ slotId: "slot-mon-a" }] },
      },
    });
    await db.user.create({
      data: {
        id: "user-source-blocked",
        email: "source-blocked@example.test",
        emailVerifiedAt: new Date(),
        role: "TUTOR",
        tutorId: "tutor-source-blocked",
        username: null,
        firstName: "Blocked",
        lastName: "Tutor",
        name: "Blocked Tutor",
        academicProfile: {
          create: {
            status: "REPORTED",
            gradeLevel: 11,
            schoolYear: "26-27",
            confirmedAt: new Date(),
            reconfirmRequired: false,
          },
        },
      },
    });

    if (provenance === "historyOverride") {
      await db.historyRowOwnership.create({
        data: {
          entity: "Tutor",
          recordId: "tutor-source-blocked",
          readerUserId: "user-source-blocked",
          sourceUserIds: [sourceUserId],
          receiptId: `receipt-${sourceUserId}`,
        },
      });
    } else {
      const person = await db.person.create({ data: {} });
      await db.personCombineReceipt.create({
        data: {
          id: `receipt-${sourceUserId}`,
          actorId: sourceUserId,
          inputHash: "b".repeat(64),
          personId: person.id,
          outcome: "GROUPED",
          retiredUserIds: [sourceUserId],
          ownershipTransfers: [
            {
              entity: "Tutor",
              recordId: "tutor-source-blocked",
              sourceUserId,
              readerUserId: "user-source-blocked",
            },
          ],
        },
      });
    }

    const freshUser = await db.user.findUniqueOrThrow({
      where: { id: "user-source-blocked" },
      select: { historyAccessRevision: true },
    });
    const api = createCaller({
      db,
      headers: new Headers(),
      session: {
        user: { id: "user-source-blocked" },
        role: "TUTOR",
        tutorId: "tutor-source-blocked",
        historyAccessRevision: freshUser.historyAccessRevision,
        expires: "2099-01-01",
      },
    });
    const initial = await api.account.profileCompletion();
    expect(initial?.missing).toEqual(["username", "preferredSessions"]);

    await expect(
      api.account.completeRequiredProfile({
        expectedProfileVersion: initial!.profileVersion,
        expectedWorkloadVersion: 0,
        username: "blockedhandle",
        preferredSessions: 2,
      }),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message:
        "Resolve this participation source's original account suspension or school departure through its owning workflow before activating or assigning it.",
    });

    // Entire transaction rolled back: neither preferredAssignedBlocks nor sibling username changed.
    const unchangedTutor = await db.tutor.findUniqueOrThrow({
      where: { id: "tutor-source-blocked" },
    });
    expect(unchangedTutor.preferredAssignedBlocks).toBeNull();
    expect(unchangedTutor.workloadPreferenceVersion).toBe(0);
    const unchangedUser = await db.user.findUniqueOrThrow({
      where: { id: "user-source-blocked" },
    });
    expect(unchangedUser.username).toBeNull();
  },
);
});

describe("profile completion lock order, post-lock tutorId read, recoveryVoidedAt, and fail-closed post-check", () => {
  type MockUserState = {
    id: string;
    role: string;
    username: string | null;
    name: string | null;
    firstName: string | null;
    lastName: string | null;
    preferredName: string | null;
    legacyName: string | null;
    alternativeNames: string | null;
    profileVersion: number;
    suspendedAt: Date | null;
    mergedIntoId: string | null;
    recoveryVoidedAt: Date | null;
    tutorId: string | null;
    tutorAccessRevoked: boolean;
    schoolDeparture: { reason: string | null; observerRevoked: boolean; tutorDerived: boolean } | null;
    academicProfile: {
      status: string;
      gradeLevel: number | null;
      rawGrade: string | null;
      schoolYear: string | null;
      confirmedAt: Date | null;
      reconfirmRequired: boolean;
    } | null;
    tutor: {
      id: string;
      status: string;
      username: string | null;
      preferredAssignedBlocks: number | null;
      workloadPreferenceVersion: number;
      availabilities: { slotId: string }[];
    } | null;
  };

  function makeMockDb(options: {
    user: MockUserState | null;
    onEvent?: (event: string) => void;
    continuationSurveys?: Record<string, { id: string; email: string }[]>;
    afterWriteNullUser?: boolean;
  }) {
    const events: string[] = [];
    const record = (event: string) => {
      events.push(event);
      options.onEvent?.(event);
    };
    let fullUserReads = 0;
    const findUser = vi.fn(
      async (args: {
        where: { id?: string; tutorId?: string };
        select?: Record<string, unknown>;
      }) => {
        if (args.where.tutorId !== undefined) {
          return options.user?.tutorId === args.where.tutorId
            ? { id: options.user.id }
            : null;
        }
        if (
          args.select &&
          Object.keys(args.select).length === 1 &&
          args.select.tutorId === true
        ) {
          record("read:user:tutorId");
          return options.user ? { tutorId: options.user.tutorId } : null;
        }
        fullUserReads += 1;
        record(`read:user:full:${fullUserReads}`);
        if (options.afterWriteNullUser && fullUserReads >= 2) {
          return null;
        }
        return options.user ? { ...options.user } : null;
      },
    );

    const tx = {
      $executeRaw: vi.fn(
        async (strings: TemplateStringsArray, ...values: unknown[]) => {
          const sql = strings.join("?");
          if (sql.includes("pg_advisory_xact_lock")) {
            record(`advisory:${String(values[0])}`);
          }
          return 1;
        },
      ),
      $queryRaw: vi.fn(
        async (strings: TemplateStringsArray, ...values: unknown[]) => {
          const sql = strings.join("?");
          if (sql.includes('FROM "User"') && sql.includes("FOR UPDATE")) {
            record(`user-row:FOR UPDATE:${String(values[0])}`);
            return [{ id: values[0] }];
          }
          return [];
        },
      ),
      user: {
        findUnique: findUser,
        findFirst: vi.fn(async () => null),
        findMany: vi.fn(async () =>
          options.user
            ? [
                {
                  id: options.user.id,
                  suspendedAt: options.user.suspendedAt,
                  recoveryVoidedAt: options.user.recoveryVoidedAt,
                  schoolDeparture: options.user.schoolDeparture,
                },
              ]
            : [],
        ),
        update: vi.fn(async ({ data }: { data: { username?: string } }) => {
          record("write:user:update");
          if (options.user) {
            if (data.username !== undefined) options.user.username = data.username;
            options.user.profileVersion += 1;
          }
          return {
            id: options.user!.id,
            name: options.user!.name,
            username: options.user!.username,
            tutorId: options.user!.tutorId,
            profileVersion: options.user!.profileVersion,
          };
        }),
      },
      term: {
        findFirst: vi.fn(async () => ({
          id: "term-1",
          schoolYear: "26-27",
        })),
      },
      programSettings: {
        findUnique: vi.fn(async () => null),
      },
      timeSlot: {
        findMany: vi.fn(async () => [
          {
            id: "slot-mon-a",
            label: "Mon block A",
            dayOfWeek: 1,
            startMin: 930,
            endMin: 990,
          },
        ]),
      },
      tutor: {
        findFirst: vi.fn(async () => null),
        update: vi.fn(async () => ({})),
      },
      auditLog: {
        create: vi.fn(async () => ({})),
      },
      schoolDeparture: {
        findUnique: vi.fn(async () => null),
      },
      historyRowOwnership: {
        findUnique: vi.fn<
          () => Promise<{ sourceUserIds: string[]; revision: number } | null>
        >(async () => null),
      },
      tutorProfileOwnership: {
        findUnique: vi.fn(async () => null),
      },
      personCombineReceipt: {
        findMany: vi.fn(async () => []),
      },
      participantConsolidation: {
        findUnique: vi.fn(async () => null),
        findMany: vi.fn(async () => []),
      },
      studentContinuationAssignment: {
        findMany: vi.fn(
          async ({
            where,
            select,
          }: {
            where: { tutorId?: { in?: string[] } };
            select?: { surveyId?: boolean };
          }) => {
            if (!select?.surveyId) return [];
            const tutorIds = where.tutorId?.in ?? [];
            const key = tutorIds[0] ?? "none";
            record(`read:continuation-assignments:${key}`);
            const surveys = options.continuationSurveys?.[key] ?? [];
            return surveys.map((s) => ({ surveyId: s.id }));
          },
        ),
      },
      studentSurvey: {
        findMany: vi.fn(
          async ({ where }: { where: { id?: { in?: string[] } } }) => {
            const wanted = new Set(where.id?.in ?? []);
            const all = Object.values(options.continuationSurveys ?? {}).flat();
            return all.filter((s) => wanted.has(s.id));
          },
        ),
      },
      tutorAvailability: {
        deleteMany: vi.fn(async () => {
          record("write:tutorAvailability:deleteMany");
          if (options.user?.tutor) options.user.tutor.availabilities = [];
          return { count: 0 };
        }),
        createMany: vi.fn(
          async ({ data }: { data: { tutorId: string; slotId: string }[] }) => {
            record("write:tutorAvailability:createMany");
            if (options.user?.tutor) {
              options.user.tutor.availabilities = data.map((d) => ({
                slotId: d.slotId,
              }));
            }
            return { count: data.length };
          },
        ),
      },
    };

    const mockDb = {
      ...tx,
      $transaction: async <T,>(fn: (client: typeof tx) => Promise<T>) => fn(tx),
    };

    return {
      db: mockDb as unknown as DomainDb,
      events,
      findUser,
      tx,
    };
  }

  function baseUser(overrides: Partial<MockUserState> = {}): MockUserState {
    return {
      id: "user-1",
      role: "TUTOR",
      username: "achen28",
      name: "Alice Chen",
      firstName: "Alice",
      lastName: "Chen",
      preferredName: null,
      legacyName: null,
      alternativeNames: null,
      profileVersion: 2,
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      tutorId: "tutor-1",
      tutorAccessRevoked: false,
      schoolDeparture: null,
      academicProfile: {
        status: "REPORTED",
        gradeLevel: 11,
        rawGrade: null,
        schoolYear: "26-27",
        confirmedAt: new Date("2026-09-01T00:00:00Z"),
        reconfirmRequired: false,
      },
      tutor: {
        id: "tutor-1",
        status: "ACTIVE",
        username: "achen28",
        preferredAssignedBlocks: 2,
        workloadPreferenceVersion: 1,
        availabilities: [],
      },
      ...overrides,
    };
  }

  it("selects recoveryVoidedAt and blocks recovery-voided accounts in status and completion", async () => {
    const { db: mockDb, findUser, tx } = makeMockDb({
      user: baseUser({
        username: null,
        recoveryVoidedAt: new Date("2026-03-01T00:00:00Z"),
      }),
    });

    const status = await getProfileCompletionStatus(mockDb, "user-1");
    expect(status).toBeNull();
    const firstCallArgs = findUser.mock.calls[0]?.[0];
    expect(firstCallArgs?.select?.recoveryVoidedAt).toBe(true);

    await expect(
      completeRequiredAccountProfile(mockDb, "user-1", {
        expectedProfileVersion: 2,
        username: "achen28",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(tx.user.update).not.toHaveBeenCalled();
  });

  it("acquires locks in canonical order and reads tutorId only after lockAccountProfile is held", async () => {
    const user = baseUser({ tutorId: "tutor-pre-lock" });
    const { db: mockDb, events } = makeMockDb({
      user,
      continuationSurveys: {
        "tutor-post-lock": [
          { id: "survey-1", email: "student@example.test" },
        ],
      },
      onEvent: (event) => {
        // Simulate a concurrent relink completing just as lockAccountProfile acquires User FOR UPDATE
        if (event === "user-row:FOR UPDATE:user-1") {
          user.tutorId = "tutor-post-lock";
          user.tutor = {
            ...user.tutor!,
            id: "tutor-post-lock",
          };
        }
      },
    });

    await completeRequiredAccountProfile(mockDb, "user-1", {
      expectedProfileVersion: 2,
      availability: { slotIds: ["slot-mon-a"] },
    });

    const idxPeriod = events.indexOf("advisory:program:period");
    const idxNamespace = events.indexOf("advisory:identity:username-namespace");
    const idxAccountLock = events.indexOf("advisory:account-profile:user-1");
    const idxUserRow = events.indexOf("user-row:FOR UPDATE:user-1");
    const idxTutorIdRead = events.indexOf("read:user:tutorId");
    const idxCatalogue = events.indexOf("advisory:course-catalogue");
    const idxPlanning = events.indexOf("advisory:session-planning");
    const idxContAssignments = events.indexOf(
      "read:continuation-assignments:tutor-post-lock",
    );
    const idxContSurveyLock = events.indexOf(
      "advisory:student-survey:student@example.test",
    );

    expect(idxPeriod).toBeGreaterThanOrEqual(0);
    expect(idxNamespace).toBeGreaterThan(idxPeriod);
    expect(idxAccountLock).toBeGreaterThan(idxNamespace);
    expect(idxUserRow).toBeGreaterThan(idxAccountLock);
    expect(idxTutorIdRead).toBeGreaterThan(idxUserRow);
    expect(idxCatalogue).toBeGreaterThan(idxTutorIdRead);
    expect(idxPlanning).toBeGreaterThan(idxCatalogue);
    expect(idxContAssignments).toBeGreaterThan(idxPlanning);
    expect(idxContSurveyLock).toBeGreaterThan(idxContAssignments);
    // Must never lock continuations using the stale pre-lock tutorId
    expect(events).not.toContain("read:continuation-assignments:tutor-pre-lock");
  });

  it("fails closed with FORBIDDEN when post-write getProfileCompletionStatus returns null", async () => {
    const user = baseUser({
      username: null,
      tutor: {
        id: "tutor-1",
        status: "ACTIVE",
        username: null,
        preferredAssignedBlocks: 2,
        workloadPreferenceVersion: 1,
        availabilities: [{ slotId: "slot-mon-a" }],
      },
    });
    const { db: mockDb } = makeMockDb({
      user,
      afterWriteNullUser: true,
    });

    await expect(
      completeRequiredAccountProfile(mockDb, "user-1", {
        expectedProfileVersion: 2,
        username: "achen28",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("normalizes legacyName with unsplitLegacyName so partially structured or empty-string names do not retain legacy exemption", async () => {
    // 1. Truly unsplit legacy record (all structured Latin columns null) preserves legacyName
    const unsplit = makeMockDb({
      user: baseUser({
        firstName: null,
        lastName: null,
        preferredName: null,
        legacyName: "Alice Chen",
        tutor: {
          id: "tutor-1",
          status: "ACTIVE",
          username: "achen28",
          preferredAssignedBlocks: 2,
          workloadPreferenceVersion: 1,
          availabilities: [{ slotId: "slot-mon-a" }],
        },
      }),
    });
    const unsplitStatus = await getProfileCompletionStatus(
      unsplit.db,
      "user-1",
    );
    expect(unsplitStatus).not.toBeNull();
    expect(unsplitStatus!.legacyName).toBe("Alice Chen");
    expect(unsplitStatus!.missing).toEqual([]);

    // 2. Retained legacyName with lastName set (partially structured) returns legacyName: null and flags missing name
    const partialLastName = makeMockDb({
      user: baseUser({
        firstName: null,
        lastName: "Chen",
        preferredName: null,
        legacyName: "Alice Chen",
        tutor: {
          id: "tutor-1",
          status: "ACTIVE",
          username: "achen28",
          preferredAssignedBlocks: 2,
          workloadPreferenceVersion: 1,
          availabilities: [{ slotId: "slot-mon-a" }],
        },
      }),
    });
    const partialStatus = await getProfileCompletionStatus(
      partialLastName.db,
      "user-1",
    );
    expect(partialStatus).not.toBeNull();
    expect(partialStatus!.legacyName).toBeNull();
    expect(partialStatus!.missing).toEqual(["name"]);

    // 3. Retained legacyName with non-null empty string firstName ("") matches configuredProfileNames (not unsplit)
    const emptyStringFirst = makeMockDb({
      user: baseUser({
        firstName: "",
        lastName: null,
        preferredName: null,
        legacyName: "Alice Chen",
        tutor: {
          id: "tutor-1",
          status: "ACTIVE",
          username: "achen28",
          preferredAssignedBlocks: 2,
          workloadPreferenceVersion: 1,
          availabilities: [{ slotId: "slot-mon-a" }],
        },
      }),
    });
    const emptyFirstStatus = await getProfileCompletionStatus(
      emptyStringFirst.db,
      "user-1",
    );
    expect(emptyFirstStatus).not.toBeNull();
    expect(emptyFirstStatus!.legacyName).toBeNull();
    expect(emptyFirstStatus!.missing).toEqual(["name"]);
  });

  it.each(["SUSPENDED", "VOIDED", "SCHOOL_DEPARTURE"] as const)(
    "blocks saveWorkloadPreference and completeRequiredAccountProfile when a tutor source account has %s restriction (#1278)",
    async (restriction) => {
      const user = baseUser({
        tutor: {
          id: "tutor-1",
          status: "ACTIVE",
          username: "achen28",
          preferredAssignedBlocks: null,
          workloadPreferenceVersion: 0,
          availabilities: [{ slotId: "slot-mon-a" }],
        },
      });
      const { db: mockDb, tx } = makeMockDb({ user });
      tx.historyRowOwnership.findUnique.mockResolvedValue({
        sourceUserIds: ["source-restricted"],
        revision: 1,
      });
      tx.user.findMany.mockResolvedValue([
        {
          id: "user-1",
          suspendedAt: null,
          recoveryVoidedAt: null,
          schoolDeparture: null,
        },
        {
          id: "source-restricted",
          suspendedAt: restriction === "SUSPENDED" ? new Date() : null,
          recoveryVoidedAt: restriction === "VOIDED" ? new Date() : null,
          schoolDeparture:
            restriction === "SCHOOL_DEPARTURE"
              ? { reason: "GRADUATED", observerRevoked: false, tutorDerived: false }
              : null,
        },
      ]);

      await expect(
        saveWorkloadPreference(mockDb, "user-1", "tutor-1", {
          preferredMaximum: 2,
          expectedVersion: 0,
        }),
      ).rejects.toMatchObject({
        code: "FORBIDDEN",
        message:
          "Resolve this participation source's original account suspension or school departure through its owning workflow before activating or assigning it.",
      });

      await expect(
        completeRequiredAccountProfile(mockDb, "user-1", {
          expectedProfileVersion: 2,
          expectedWorkloadVersion: 0,
          preferredSessions: 2,
        }),
      ).rejects.toMatchObject({
        code: "FORBIDDEN",
        message:
          "Resolve this participation source's original account suspension or school departure through its owning workflow before activating or assigning it.",
      });

      const tutorUpdates = tx.$executeRaw.mock.calls.filter(([strings]) =>
        strings.join("?").includes('UPDATE "Tutor"'),
      );
      expect(tutorUpdates).toEqual([]);
    },
  );
});
