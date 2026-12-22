import type { Session } from "next-auth";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  events: [] as string[],
  txCount: 0,
  onLock: null as null | ((lock: string) => void),
  users: new Map<string, Record<string, unknown>>(),
  tutors: new Map<string, Record<string, unknown>>(),
  tutees: new Map<string, Record<string, unknown>>(),
  announcements: new Map<string, Record<string, unknown>>(),
  registrationCodes: new Map<string, Record<string, unknown>>(),
  courseGroups: new Map<string, Record<string, unknown>>(),
  subjectLevels: new Map<string, Record<string, unknown>>(),
  subjects: new Map<string, Record<string, unknown>>(),
  rooms: new Map<string, Record<string, unknown>>(),
  throwOnAuditCreate: false,
  emailSend: vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined),
  writes: {
    courseGroupCreate: vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>(),
    courseGroupUpdate: vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>(),
    subjectLevelCreate: vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>(),
    subjectLevelUpdate: vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>(),
    subjectLevelDelete: vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>(),
    subjectCreate: vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>(),
    subjectUpdate: vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>(),
    subjectUpdateMany: vi.fn<(...args: unknown[]) => Promise<{ count: number }>>(),
    roomUpdate: vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>(),
    announcementCreate: vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>(),
    announcementUpdate: vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>(),
    announcementDelete: vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>(),
    notificationCreateMany: vi.fn<(...args: unknown[]) => Promise<{ count: number }>>(),
    registrationCodeCreate: vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>(),
    registrationCodeDelete: vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>(),
    crewApplicationUpdateMany: vi.fn<(...args: unknown[]) => Promise<{ count: number }>>(),
    tuteeUpdateMany: vi.fn<(...args: unknown[]) => Promise<{ count: number }>>(),
    pairingTuteeDeleteMany: vi.fn<(...args: unknown[]) => Promise<{ count: number }>>(),
    auditLogCreate: vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>(),
    recoveryCheckpointCreate: vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>(),
  },
}));

const mockDb: { current: unknown } = vi.hoisted(() => ({ current: null }));

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/db", () => ({
  get db() {
    return mockDb.current;
  },
}));
vi.mock("~/server/email/sender", () => ({
  emailSender: {
    send: (...args: unknown[]) => state.emailSend(...args),
  },
  isEmailConfigured: () => true,
  isEmailDeliveryAvailable: () => true,
}));

import { adminRouter } from "~/server/api/routers/admin";
import { isPeriodIdentityApprovalOperation } from "~/server/api/routers/approval";
import { createTRPCRouter } from "~/server/api/trpc";
import { applyUndo } from "~/server/audit/log";
import { issueRegistrationCode } from "~/server/auth/registration";
import type { DomainDb } from "~/server/transactions";

const router = createTRPCRouter({ admin: adminRouter });

const ADMIN_ID = "c000000000000000000014371";
const HEAD_ID = "c000000000000000000014372";
const COORD_ID = "c000000000000000000014373";
const TUTOR_ID = "c000000000000000000014374";
const TUTEE_ID = "c000000000000000000014375";
const LEVEL_A_ID = "c000000000000000000014376";
const LEVEL_B_ID = "c000000000000000000014377";
const GROUP_A_ID = "c000000000000000000014378";
const GROUP_B_ID = "c000000000000000000014379";
const SUBJECT_ID = "c000000000000000000014380";
const ROOM_A_ID = "c000000000000000000014381";
const ROOM_B_ID = "c000000000000000000014382";
const ANN_ID = "c000000000000000000014383";
const CODE_ID = "c000000000000000000014384";
const CREW_APP_ID = "c000000000000000000014385";
const PAIRING_ID = "c000000000000000000014386";
const TERM_ID = "c000000000000000000014387";

type RevocationKind =
  | "demoted"
  | "suspended"
  | "merged"
  | "recoveryVoided"
  | "deleted";

const REVOCATIONS: readonly RevocationKind[] = [
  "demoted",
  "suspended",
  "merged",
  "recoveryVoided",
  "deleted",
];

function recordLock(lock: string) {
  state.events.push(lock);
  state.onLock?.(lock);
}

function revokeUser(userId: string, kind: RevocationKind) {
  if (kind === "deleted") {
    state.users.delete(userId);
    return;
  }
  const row = state.users.get(userId);
  if (!row) return;
  if (kind === "demoted") {
    row.role = "COORDINATOR";
  } else if (kind === "suspended") {
    row.suspendedAt = new Date("2026-06-01T00:00:00Z");
  } else if (kind === "merged") {
    row.mergedIntoId = HEAD_ID;
  } else {
    row.recoveryVoidedAt = new Date("2026-06-01T00:00:00Z");
  }
}

function makeDb() {
  const findUser = async ({ where }: { where: { id?: string } }) => {
    const row = where.id ? state.users.get(where.id) : undefined;
    return row ? { ...row } : null;
  };
  const findUserOrThrow = async (args: { where: { id?: string } }) => {
    const row = await findUser(args);
    if (!row) throw new Error(`Missing user ${args.where.id}`);
    return row;
  };

  const tx = {
    $executeRaw: vi.fn(
      async (strings: TemplateStringsArray | object, ...values: unknown[]) => {
        const sql = Array.isArray(strings) ? strings.join("?") : "";
        if (sql.includes("pg_advisory_xact_lock")) {
          recordLock(`advisory:${String(values[0])}`);
        } else if (sql.includes("UsernameNamespaceGuard")) {
          recordLock("fence:UsernameNamespaceGuard");
        }
        return 1;
      },
    ),
    $queryRaw: vi.fn(
      async (strings: TemplateStringsArray | object, ...values: unknown[]) => {
        const sql = Array.isArray(strings) ? strings.join("?") : "";
        if (sql.includes('FROM "User"') && sql.includes("FOR UPDATE")) {
          recordLock(`row:User:FOR UPDATE:${String(values[0])}`);
          return [{ id: values[0] }];
        }
        if (sql.includes('FROM "User"') && sql.includes("FOR SHARE")) {
          recordLock(`row:User:FOR SHARE:${String(values[0])}`);
          return [{ id: values[0] }];
        }
        if (
          sql.includes('FROM "RegistrationCode"') &&
          sql.includes("FOR UPDATE")
        ) {
          recordLock(`row:RegistrationCode:FOR UPDATE:${String(values[0])}`);
          return [{ id: values[0] }];
        }
        if (sql.includes("txid_current")) {
          return [{ transactionId: "42" }];
        }
        return [];
      },
    ),
    user: {
      findUnique: vi.fn(findUser),
      findUniqueOrThrow: vi.fn(findUserOrThrow),
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(
        async (args?: {
          where?: {
            id?: { in?: string[]; not?: string };
            studentId?: string;
            tutorId?: string;
          };
        }) => {
          let rows = [...state.users.values()];
          if (args?.where?.id?.in) {
            const set = new Set(args.where.id.in);
            rows = rows.filter((u) => set.has(String(u.id)));
          }
          if (args?.where?.id?.not) {
            rows = rows.filter((u) => u.id !== args.where?.id?.not);
          }
          if (args?.where?.studentId !== undefined) {
            rows = rows.filter((u) => u.studentId === args.where?.studentId);
          }
          if (args?.where?.tutorId !== undefined) {
            rows = rows.filter((u) => u.tutorId === args.where?.tutorId);
          }
          return rows;
        },
      ),
    },
    programSettings: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
    accountEmail: {
      findFirst: vi.fn(async () => null),
      findUnique: vi.fn(async () => null),
    },
    retiredHistoryOwnership: {
      findMany: vi.fn(async () => []),
    },
    personCombineReceipt: {
      findMany: vi.fn(async () => []),
    },
    person: {
      findUnique: vi.fn(async () => null),
    },
    legacySignupDecline: {
      findUnique: vi.fn(async () => null),
    },
    studentRequestReview: {
      findFirst: vi.fn(async () => null),
    },
    recoveryAction: {
      create: vi.fn(async () => ({ id: "ra-1", kind: "DOMAIN_CHECKPOINT" })),
      findUnique: vi.fn(async () => null),
      update: vi.fn(async () => ({ id: "ra-1" })),
    },
    recoveryTrackedEntity: {
      createMany: vi.fn(async () => ({ count: 0 })),
    },
    recoveryEvent: {
      create: vi.fn(async () => ({ id: "re-1" })),
    },
    term: {
      findFirst: vi.fn(async () => ({
        id: TERM_ID,
        name: "2026-2027 Q1",
        schoolYear: "26-27",
        quarter: "Q1",
        active: true,
      })),
      findUnique: vi.fn(async () => ({ id: TERM_ID, active: true })),
    },
    courseGroup: {
      aggregate: vi.fn(async () => ({ _max: { rank: 1 } })),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = state.courseGroups.get(where.id);
        return row ? { ...row } : null;
      }),
      findMany: vi.fn(async () =>
        [...state.courseGroups.values()].map((g) => ({
          ...g,
          subjects: [...state.subjects.values()].filter(
            (s) => s.groupId === g.id,
          ),
        })),
      ),
      create: state.writes.courseGroupCreate,
      update: state.writes.courseGroupUpdate,
    },
    subjectLevel: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = state.subjectLevels.get(where.id);
        return row ? { ...row } : null;
      }),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = state.subjectLevels.get(where.id);
        if (!row) throw new Error(`Missing level ${where.id}`);
        return { ...row };
      }),
      findMany: vi.fn(async () => [...state.subjectLevels.values()]),
      create: state.writes.subjectLevelCreate,
      update: state.writes.subjectLevelUpdate,
      delete: state.writes.subjectLevelDelete,
    },
    subject: {
      count: vi.fn(
        async (args?: { where?: { levelId?: string; name?: string } }) => {
          const all = [...state.subjects.values()];
          if (args?.where?.levelId) {
            return all.filter((s) => s.levelId === args.where?.levelId).length;
          }
          if (args?.where?.name) {
            return all.filter((s) => s.name === args.where?.name).length;
          }
          return all.length;
        },
      ),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = state.subjects.get(where.id);
        return row ? { ...row } : null;
      }),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = state.subjects.get(where.id);
        if (!row) throw new Error(`Missing subject ${where.id}`);
        return { ...row };
      }),
      findFirstOrThrow: vi.fn(
        async ({ where }: { where: { groupId?: string } }) => {
          const match = [...state.subjects.values()].find(
            (s) => !where.groupId || s.groupId === where.groupId,
          );
          if (!match) throw new Error("Missing subject");
          return { ...match };
        },
      ),
      findMany: vi.fn(
        async (args?: {
          where?: { id?: { in?: string[] }; groupId?: string; levelId?: string };
        }) => {
          let rows = [...state.subjects.values()];
          if (args?.where?.id?.in) {
            const set = new Set(args.where.id.in);
            rows = rows.filter((r) => set.has(String(r.id)));
          }
          if (args?.where?.groupId) {
            rows = rows.filter((r) => r.groupId === args.where?.groupId);
          }
          if (args?.where?.levelId) {
            rows = rows.filter((r) => r.levelId === args.where?.levelId);
          }
          return rows;
        },
      ),
      create: state.writes.subjectCreate,
      update: state.writes.subjectUpdate,
      updateMany: state.writes.subjectUpdateMany,
    },
    qualificationGrant: {
      count: vi.fn(async () => 0),
      findMany: vi.fn(async () => []),
    },
    room: {
      findMany: vi.fn(async () => [...state.rooms.values()]),
      update: state.writes.roomUpdate,
    },
    announcement: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = state.announcements.get(where.id);
        return row ? { ...row } : null;
      }),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = state.announcements.get(where.id);
        if (!row) throw new Error(`Missing announcement ${where.id}`);
        return { ...row };
      }),
      create: state.writes.announcementCreate,
      update: state.writes.announcementUpdate,
      delete: state.writes.announcementDelete,
    },
    notification: {
      createMany: state.writes.notificationCreateMany,
    },
    importedRecordProvenance: {
      findFirst: vi.fn(async () => null),
    },
    tutor: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = state.tutors.get(where.id);
        return row ? { ...row } : null;
      }),
      findMany: vi.fn(async () =>
        [...state.tutors.values()].map((t) => ({
          ...t,
          pairings: [],
        })),
      ),
    },
    tutee: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = state.tutees.get(where.id);
        return row ? { ...row } : null;
      }),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = state.tutees.get(where.id);
        if (!row) throw new Error(`Missing tutee ${where.id}`);
        return { ...row };
      }),
      updateMany: state.writes.tuteeUpdateMany,
    },
    studentSurvey: {
      findUnique: vi.fn(async () => null),
    },
    tuteeRequestInvalidity: {
      findUnique: vi.fn(async () => null),
    },
    studentProfileOwnership: {
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(async () => null),
    },
    tutorProfileOwnership: {
      findMany: vi.fn(async () => []),
    },
    historicalAcademicRecord: {
      findUnique: vi.fn(async () => null),
    },
    pairing: {
      findMany: vi.fn(async () => []),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    pairingTutee: {
      findMany: vi.fn(async () => [{ pairingId: PAIRING_ID }]),
      deleteMany: state.writes.pairingTuteeDeleteMany,
    },
    pairingExecutionSuccessor: {
      findMany: vi.fn(async () => []),
    },
    roomReservation: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    plannedSession: {
      findMany: vi.fn(async () => []),
    },
    recoveryCheckpoint: {
      findUnique: vi.fn(async () => null),
      create: state.writes.recoveryCheckpointCreate,
    },
    registrationCode: {
      findUnique: vi.fn(
        async ({ where }: { where: { id?: string; code?: string } }) => {
          if (where.id) {
            const row = state.registrationCodes.get(where.id);
            return row ? { ...row } : null;
          }
          return null;
        },
      ),
      findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = state.registrationCodes.get(where.id);
        if (!row) {
          const err = new Error(`Missing RegistrationCode ${where.id}`) as Error & {
            code: string;
          };
          err.code = "P2025";
          throw err;
        }
        return { ...row };
      }),
      create: state.writes.registrationCodeCreate,
      delete: state.writes.registrationCodeDelete,
    },
    accountInvitation: {
      findFirst: vi.fn(async () => null),
    },
    crewSignupVerification: {
      findFirst: vi.fn(async () => null),
    },
    crewApplication: {
      updateMany: state.writes.crewApplicationUpdateMany,
    },
    historyRowOwnership: {
      findUnique: vi.fn(async () => null),
    },
    participantConsolidation: {
      findUnique: vi.fn(async () => null),
    },
    auditLog: {
      findFirst: vi.fn(async () => null),
      create: state.writes.auditLogCreate,
    },
  };

  return {
    ...tx,
    $transaction: vi.fn(async (work: (client: typeof tx) => Promise<unknown>) => {
      state.txCount++;
      state.events.push("tx:start");
      const result = await work(tx);
      state.events.push("tx:committed");
      return result;
    }),
  };
}

function seedFixtures() {
  state.users.set(ADMIN_ID, {
    id: ADMIN_ID,
    role: "ADMIN",
    name: "Live Admin Name",
    username: "liveadmin",
    email: "admin@example.test",
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
    mustChangePassword: false,
    historyAccessRevision: 0,
    tutorId: null,
    studentId: null,
    tutorAccessRevoked: false,
    schoolDeparture: null,
    canTranslate: false,
    crewStatus: "NONE",
    tuteeMember: false,
  });
  state.users.set(HEAD_ID, {
    id: HEAD_ID,
    role: "HEAD",
    name: "Live Head Name",
    username: "livehead",
    email: "head@example.test",
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
    mustChangePassword: false,
    historyAccessRevision: 0,
    tutorId: null,
    studentId: null,
    tutorAccessRevoked: false,
    schoolDeparture: null,
    canTranslate: false,
    crewStatus: "NONE",
    tuteeMember: false,
  });
  state.users.set(COORD_ID, {
    id: COORD_ID,
    role: "COORDINATOR",
    name: "Live Coord Name",
    username: "livecoord",
    email: "coord@example.test",
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
    mustChangePassword: false,
    historyAccessRevision: 0,
    tutorId: null,
    studentId: null,
    tutorAccessRevoked: false,
    schoolDeparture: null,
    canTranslate: false,
    crewStatus: "NONE",
    tuteeMember: false,
  });

  state.courseGroups.set(GROUP_A_ID, {
    id: GROUP_A_ID,
    name: "Mathematics",
    rank: 0,
  });
  state.courseGroups.set(GROUP_B_ID, {
    id: GROUP_B_ID,
    name: "Physics",
    rank: 1,
  });
  state.subjectLevels.set(LEVEL_A_ID, {
    id: LEVEL_A_ID,
    name: "Standard",
    prefix: "",
    rank: 0,
    apScored: false,
    active: true,
  });
  state.subjectLevels.set(LEVEL_B_ID, {
    id: LEVEL_B_ID,
    name: "Honors",
    prefix: "Honors",
    rank: 1,
    apScored: false,
    active: true,
  });
  state.subjects.set(SUBJECT_ID, {
    id: SUBJECT_ID,
    name: "Mathematics",
    baseName: "Mathematics",
    groupId: GROUP_A_ID,
    levelId: LEVEL_A_ID,
    active: true,
  });
  state.rooms.set(ROOM_A_ID, {
    id: ROOM_A_ID,
    name: "Room 101",
    programOrder: 0,
    patrolOrder: 0,
  });
  state.rooms.set(ROOM_B_ID, {
    id: ROOM_B_ID,
    name: "Room 102",
    programOrder: 1,
    patrolOrder: 1,
  });
  state.tutors.set(TUTOR_ID, {
    id: TUTOR_ID,
    englishName: "Ada Tutor",
    email: "ada.tutor@example.test",
    gradeLevel: 12,
    status: "ACTIVE",
    user: null,
    retainedOwner: null,
  });
  state.tutees.set(TUTEE_ID, {
    id: TUTEE_ID,
    englishName: "Alan Learner",
    email: "alan@example.test",
    status: "ACTIVE",
    signupSource: "ADMIN_MANUAL",
    intakeTermId: TERM_ID,
    firstChoiceId: SUBJECT_ID,
    secondChoiceId: null,
    updatedAt: new Date("2026-05-01T00:00:00Z"),
  });
  state.announcements.set(ANN_ID, {
    id: ANN_ID,
    title: "Existing Notice",
    body: "Existing Body",
    pinned: false,
    active: true,
    createdById: HEAD_ID,
    createdAt: new Date("2026-05-01T00:00:00Z"),
    audienceRestricted: true,
    recipientTutorIds: [TUTOR_ID],
    acks: [],
  });
}

function lastTxEvents(): string[] {
  const start = state.events.lastIndexOf("tx:start");
  return start >= 0 ? state.events.slice(start) : state.events;
}

function appliedAuditCalls() {
  return state.writes.auditLogCreate.mock.calls.filter((call) => {
    const data = (call[0] as { data?: { kind?: string } } | undefined)?.data;
    return data?.kind !== "ATTEMPT";
  });
}

function callerFor(id: string, sessionName = "Stale Session Name") {
  const user = state.users.get(id)!;
  return router.createCaller({
    db: mockDb.current as never,
    headers: new Headers(),
    session: {
      user: {
        id,
        name: sessionName,
        email: String(user.email),
      },
      role: user.role as Session["role"],
      tutorId: null,
      historyAccessRevision: 0,
      expires: "2099-01-01T00:00:00Z",
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  state.events = [];
  state.txCount = 0;
  state.onLock = null;
  state.throwOnAuditCreate = false;
  state.users.clear();
  state.tutors.clear();
  state.tutees.clear();
  state.announcements.clear();
  state.registrationCodes.clear();
  state.courseGroups.clear();
  state.subjectLevels.clear();
  state.subjects.clear();
  state.rooms.clear();

  state.writes.courseGroupCreate.mockImplementation(async (arg: unknown) => {
    const data = (arg as { data: { name: string; rank: number } }).data;
    const created = { id: "new-group-1", ...data };
    state.courseGroups.set(created.id, created);
    return created;
  });
  state.writes.courseGroupUpdate.mockImplementation(async (arg: unknown) => {
    const { where, data } = arg as {
      where: { id: string };
      data: Record<string, unknown>;
    };
    const next = { ...state.courseGroups.get(where.id), ...data };
    state.courseGroups.set(where.id, next);
    return next;
  });
  state.writes.subjectLevelCreate.mockImplementation(async (arg: unknown) => {
    const data = (arg as { data: Record<string, unknown> }).data;
    return { id: "new-level-1", ...data };
  });
  state.writes.subjectLevelUpdate.mockImplementation(async (arg: unknown) => {
    const { where, data } = arg as {
      where: { id: string };
      data: Record<string, unknown>;
    };
    return { ...state.subjectLevels.get(where.id), ...data };
  });
  state.writes.subjectLevelDelete.mockImplementation(async (arg: unknown) => {
    const { where } = arg as { where: { id: string } };
    return { ...state.subjectLevels.get(where.id) };
  });
  state.writes.subjectCreate.mockImplementation(async (arg: unknown) => {
    const data = (arg as { data: Record<string, unknown> }).data;
    const created = { id: "new-subject-1", ...data };
    state.subjects.set(created.id, created);
    return created;
  });
  state.writes.subjectUpdate.mockImplementation(async (arg: unknown) => {
    const { where, data } = arg as {
      where: { id: string };
      data: Record<string, unknown>;
    };
    const next = { ...state.subjects.get(where.id), ...data };
    state.subjects.set(where.id, next);
    return next;
  });
  state.writes.subjectUpdateMany.mockResolvedValue({ count: 0 });
  state.writes.roomUpdate.mockImplementation(async (arg: unknown) => {
    const { where, data } = arg as {
      where: { id: string };
      data: Record<string, unknown>;
    };
    return { ...state.rooms.get(where.id), ...data };
  });
  state.writes.announcementCreate.mockImplementation(async (arg: unknown) => {
    const data = (arg as { data: Record<string, unknown> }).data;
    return { id: "new-ann-1", ...data };
  });
  state.writes.announcementUpdate.mockImplementation(async (arg: unknown) => {
    const { where, data } = arg as {
      where: { id: string };
      data: Record<string, unknown>;
    };
    return { ...state.announcements.get(where.id), ...data };
  });
  state.writes.announcementDelete.mockImplementation(async (arg: unknown) => {
    const { where } = arg as { where: { id: string } };
    return { ...state.announcements.get(where.id) };
  });
  state.writes.notificationCreateMany.mockResolvedValue({ count: 1 });
  state.writes.registrationCodeCreate.mockImplementation(async (arg: unknown) => {
    const data = (arg as { data: Record<string, unknown> }).data;
    return { id: "new-code-1", ...data };
  });
  state.writes.registrationCodeDelete.mockImplementation(async (arg: unknown) => {
    const { where } = arg as { where: { id: string } };
    return { id: where.id };
  });
  state.writes.crewApplicationUpdateMany.mockResolvedValue({ count: 1 });
  state.writes.tuteeUpdateMany.mockResolvedValue({ count: 1 });
  state.writes.pairingTuteeDeleteMany.mockResolvedValue({ count: 1 });
  state.writes.auditLogCreate.mockImplementation(async (arg: unknown) => {
    if (state.throwOnAuditCreate) {
      throw new Error("Simulated audit failure");
    }
    const data = (arg as { data: Record<string, unknown> }).data;
    return { id: "audit-1", ...data };
  });
  state.writes.recoveryCheckpointCreate.mockResolvedValue({ id: "cp-1" });

  seedFixtures();
  mockDb.current = makeDb();
});

// ============================================================================
// #1437 — 11 catalogue mutations, setPatrolOrder, 3 announcement mutations,
//         and audit/log.ts announcement.restore
// ============================================================================
describe("#1437 catalogue, patrol order, and announcement live-actor guards & lock DAG", () => {
  const catalogueMutations: {
    name: string;
    invoke: () => Promise<unknown>;
  }[] = [
    {
      name: "saveCourseGroup",
      invoke: () =>
        callerFor(ADMIN_ID).admin.saveCourseGroup({
          name: "Chemistry",
          offerings: [{ baseName: "Chemistry", levelId: LEVEL_A_ID }],
        }),
    },
    {
      name: "reorderCatalogue",
      invoke: () =>
        callerFor(ADMIN_ID).admin.reorderCatalogue({
          kind: "groups",
          ids: [GROUP_B_ID, GROUP_A_ID],
          expectedIds: [GROUP_A_ID, GROUP_B_ID],
        }),
    },
    {
      name: "createSubjectLevel",
      invoke: () =>
        callerFor(ADMIN_ID).admin.createSubjectLevel({
          name: "AP",
          prefix: "AP",
          rank: 2,
        }),
    },
    {
      name: "updateSubjectLevel",
      invoke: () =>
        callerFor(ADMIN_ID).admin.updateSubjectLevel({
          id: LEVEL_B_ID,
          name: "Advanced",
        }),
    },
    {
      name: "deleteSubjectLevel",
      invoke: () =>
        callerFor(ADMIN_ID).admin.deleteSubjectLevel({ id: LEVEL_B_ID }),
    },
    {
      name: "createSubject",
      invoke: () =>
        callerFor(ADMIN_ID).admin.createSubject({
          name: "Biology",
          levelId: LEVEL_A_ID,
        }),
    },
    {
      name: "updateSubject",
      invoke: () =>
        callerFor(ADMIN_ID).admin.updateSubject({
          id: SUBJECT_ID,
          name: "Applied Math",
          levelId: LEVEL_A_ID,
          active: true,
        }),
    },
    {
      name: "deleteSubject",
      invoke: () => callerFor(ADMIN_ID).admin.deleteSubject({ id: SUBJECT_ID }),
    },
    {
      name: "batchUpdateSubjects",
      invoke: () =>
        callerFor(ADMIN_ID).admin.batchUpdateSubjects({
          ids: [SUBJECT_ID],
          active: false,
        }),
    },
    {
      name: "importCourseGroups",
      invoke: () =>
        callerFor(ADMIN_ID).admin.importCourseGroups({
          groups: [
            {
              name: "History",
              offerings: [{ baseName: "History", level: "Standard" }],
            },
          ],
        }),
    },
    {
      name: "importSubjects",
      invoke: () =>
        callerFor(ADMIN_ID).admin.importSubjects({
          subjects: [{ name: "Economics", level: "Standard" }],
        }),
    },
  ];

  it.each(catalogueMutations)(
    "enforces canonical username-namespace -> User FOR SHARE -> course-catalogue order for $name",
    async ({ invoke }) => {
      await invoke();
      const txEvents = lastTxEvents();
      const nsIdx = txEvents.indexOf("advisory:identity:username-namespace");
      const actorIdx = txEvents.indexOf(`row:User:FOR SHARE:${ADMIN_ID}`);
      const catIdx = txEvents.indexOf("advisory:course-catalogue");
      expect(nsIdx).toBeGreaterThanOrEqual(0);
      expect(actorIdx).toBeGreaterThan(nsIdx);
      expect(catIdx).toBeGreaterThan(actorIdx);
      expect(
        txEvents.filter((event) => event === "fence:UsernameNamespaceGuard"),
      ).toHaveLength(1);
    },
  );

  it("rejects ADMIN concurrently demoted to COORDINATOR on archived subject restoration with FORBIDDEN before proposalAuthority/course-catalogue", async () => {
    const existing = state.subjects.get(SUBJECT_ID)!;
    state.subjects.set(SUBJECT_ID, { ...existing, active: false });
    state.onLock = (lock) => {
      if (lock === "advisory:identity:username-namespace") {
        revokeUser(ADMIN_ID, "demoted");
      }
    };
    await expect(
      callerFor(ADMIN_ID).admin.updateSubject({
        id: SUBJECT_ID,
        name: "Mathematics",
        levelId: LEVEL_A_ID,
        active: true,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(lastTxEvents()).not.toContain("advisory:course-catalogue");
    expect(state.writes.subjectUpdate).not.toHaveBeenCalled();
  });

  it.each(catalogueMutations)(
    "rejects $name with FORBIDDEN when actor is concurrently demoted to COORDINATOR behind username-namespace (zero writes)",
    async ({ invoke }) => {
      state.onLock = (lock) => {
        if (lock === "advisory:identity:username-namespace") {
          revokeUser(ADMIN_ID, "demoted");
        }
      };
      await expect(invoke()).rejects.toMatchObject({ code: "FORBIDDEN" });
      const txEvents = lastTxEvents();
      const actorIdx = txEvents.lastIndexOf(`row:User:FOR SHARE:${ADMIN_ID}`);
      expect(txEvents).toContain("advisory:identity:username-namespace");
      expect(actorIdx).toBeGreaterThan(0);
      expect(txEvents).not.toContain("advisory:course-catalogue");
      expect(state.writes.courseGroupCreate).not.toHaveBeenCalled();
      expect(state.writes.courseGroupUpdate).not.toHaveBeenCalled();
      expect(state.writes.subjectLevelCreate).not.toHaveBeenCalled();
      expect(state.writes.subjectLevelUpdate).not.toHaveBeenCalled();
      expect(state.writes.subjectLevelDelete).not.toHaveBeenCalled();
      expect(state.writes.subjectCreate).not.toHaveBeenCalled();
      expect(state.writes.subjectUpdate).not.toHaveBeenCalled();
    },
  );

  it.each(REVOCATIONS)(
    "rejects saveCourseGroup with FORBIDDEN on concurrent actor %s",
    async (revocation) => {
      state.onLock = (lock) => {
        if (lock === "advisory:identity:username-namespace") {
          revokeUser(ADMIN_ID, revocation);
        }
      };
      await expect(
        callerFor(ADMIN_ID).admin.saveCourseGroup({
          name: "Chemistry",
          offerings: [{ baseName: "Chemistry", levelId: LEVEL_A_ID }],
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      const txEvents = lastTxEvents();
      const actorIdx = txEvents.lastIndexOf(`row:User:FOR SHARE:${ADMIN_ID}`);
      expect(actorIdx).toBeGreaterThan(0);
      expect(txEvents).not.toContain("advisory:course-catalogue");
      expect(state.writes.courseGroupCreate).not.toHaveBeenCalled();
    },
  );

  it.each(REVOCATIONS)(
    "rejects setPatrolOrder with FORBIDDEN on concurrent actor %s without acquiring program:room-catalog",
    async (revocation) => {
      state.onLock = (lock) => {
        if (lock === "advisory:identity:username-namespace") {
          revokeUser(ADMIN_ID, revocation);
        }
      };
      await expect(
        callerFor(ADMIN_ID).admin.setPatrolOrder({
          roomIds: [ROOM_B_ID, ROOM_A_ID],
          expectedRoomIds: [ROOM_A_ID, ROOM_B_ID],
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(state.events).toContain("advisory:identity:username-namespace");
      expect(state.events).toContain(`row:User:FOR SHARE:${ADMIN_ID}`);
      expect(state.events).not.toContain("advisory:program:room-catalog");
      expect(state.writes.roomUpdate).not.toHaveBeenCalled();
    },
  );

  it("enforces username-namespace -> User FOR SHARE -> program:room-catalog order in setPatrolOrder", async () => {
    await callerFor(ADMIN_ID).admin.setPatrolOrder({
      roomIds: [ROOM_B_ID, ROOM_A_ID],
      expectedRoomIds: [ROOM_A_ID, ROOM_B_ID],
    });
    const nsIdx = state.events.indexOf("advisory:identity:username-namespace");
    const actorIdx = state.events.indexOf(`row:User:FOR SHARE:${ADMIN_ID}`);
    const roomIdx = state.events.indexOf("advisory:program:room-catalog");
    expect(nsIdx).toBeGreaterThanOrEqual(0);
    expect(actorIdx).toBeGreaterThan(nsIdx);
    expect(roomIdx).toBeGreaterThan(actorIdx);
  });

  it.each(REVOCATIONS)(
    "rejects createAnnouncement with FORBIDDEN on concurrent actor %s behind program:period",
    async (revocation) => {
      state.onLock = (lock) => {
        if (lock === "advisory:program:period") {
          revokeUser(ADMIN_ID, revocation);
        }
      };
      await expect(
        callerFor(ADMIN_ID).admin.createAnnouncement({
          title: "Blocked Notice",
          body: "Must not publish",
          audience: { mode: "all" },
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(state.events).toContain("advisory:program:period");
      expect(state.events).toContain("advisory:identity:username-namespace");
      expect(state.events).toContain(`row:User:FOR SHARE:${ADMIN_ID}`);
      expect(state.events).not.toContain("advisory:announcements");
      expect(state.writes.announcementCreate).not.toHaveBeenCalled();
      expect(state.writes.notificationCreateMany).not.toHaveBeenCalled();
    },
  );

  it.each(REVOCATIONS)(
    "rejects updateAnnouncement and deleteAnnouncement with FORBIDDEN on concurrent actor %s (no existence oracle)",
    async (revocation) => {
      state.onLock = (lock) => {
        if (lock === "advisory:identity:username-namespace") {
          revokeUser(ADMIN_ID, revocation);
        }
      };
      await expect(
        callerFor(ADMIN_ID).admin.updateAnnouncement({
          id: "missing-ann-id",
          title: "Mutated",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(state.events).not.toContain("advisory:announcements");
      expect(state.writes.announcementUpdate).not.toHaveBeenCalled();

      // Reset actor and test deleteAnnouncement against a nonexistent ID
      seedFixtures();
      state.events = [];
      state.onLock = (lock) => {
        if (lock === "advisory:identity:username-namespace") {
          revokeUser(ADMIN_ID, revocation);
        }
      };
      await expect(
        callerFor(ADMIN_ID).admin.deleteAnnouncement({ id: "missing-ann-id" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(lastTxEvents()).not.toContain("advisory:announcements");
      expect(state.writes.announcementDelete).not.toHaveBeenCalled();
      expect(appliedAuditCalls()).toHaveLength(0);
    },
  );

  it("unifies canonical lock order & 'announcements' lock key across create/update/deleteAnnouncement, announcement.restore, and approval classification", async () => {
    expect(isPeriodIdentityApprovalOperation("admin.createAnnouncement")).toBe(
      true,
    );

    // 1. createAnnouncement: program:period -> username-namespace -> User FOR SHARE -> announcements
    await callerFor(ADMIN_ID).admin.createAnnouncement({
      title: "Canonical Notice",
      body: "Body",
      audience: { mode: "all" },
    });
    expect(lastTxEvents()).toEqual([
      "tx:start",
      "advisory:program:period",
      "advisory:identity:username-namespace",
      "fence:UsernameNamespaceGuard",
      `row:User:FOR SHARE:${ADMIN_ID}`,
      "advisory:announcements",
      "tx:committed",
    ]);

    // 2. updateAnnouncement: username-namespace -> User FOR SHARE -> announcements
    state.events = [];
    await callerFor(ADMIN_ID).admin.updateAnnouncement({
      id: ANN_ID,
      pinned: true,
    });
    expect(lastTxEvents()).toEqual([
      "tx:start",
      "advisory:identity:username-namespace",
      "fence:UsernameNamespaceGuard",
      `row:User:FOR SHARE:${ADMIN_ID}`,
      "advisory:announcements",
      "tx:committed",
    ]);

    // 3. deleteAnnouncement: username-namespace -> User FOR SHARE -> announcements + live userName/role in audit
    state.events = [];
    await callerFor(ADMIN_ID, "Stale Session Name").admin.deleteAnnouncement({
      id: ANN_ID,
    });
    expect(lastTxEvents()).toEqual([
      "tx:start",
      "advisory:identity:username-namespace",
      "fence:UsernameNamespaceGuard",
      `row:User:FOR SHARE:${ADMIN_ID}`,
      "advisory:announcements",
      "tx:committed",
    ]);
    expect(state.writes.auditLogCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: ADMIN_ID,
          userName: "Live Admin Name",
        }) as unknown,
      }),
    );

    // 4. applyUndo("announcement.restore"): username-namespace -> User FOR SHARE -> announcements
    state.events = [];
    await expect(
      applyUndo(
        {
          kind: "announcement.restore",
          payload: {
            id: ANN_ID,
            title: "Existing Notice",
            body: "Existing Body",
            pinned: false,
            active: true,
            createdById: HEAD_ID,
            audienceRestricted: true,
            recipientTutorIds: [TUTOR_ID],
            acks: [],
          },
        },
        mockDb.current as DomainDb,
        { actorId: ADMIN_ID },
      ),
    ).resolves.toBe(true);
    expect(lastTxEvents()).toEqual([
      "tx:start",
      "advisory:identity:username-namespace",
      "fence:UsernameNamespaceGuard",
      `row:User:FOR SHARE:${ADMIN_ID}`,
      "advisory:announcements",
      "tx:committed",
    ]);
  });
});

// ============================================================================
// #1438 — admin.issueRegistrationCode, admin.revokeRegistrationCode,
//         and src/server/auth/registration.ts:issueRegistrationCode
// ============================================================================
describe("#1438 registration code issuance and revocation live-actor guards & atomicity", () => {
  it.each(["TUTOR", "CREW", "ADMIN", "COORDINATOR"] as const)(
    "blocks admin.revokeRegistrationCode for %s code when actor is concurrently demoted to COORDINATOR (no CrewApplication revert, no existence oracle)",
    async (kind) => {
      state.registrationCodes.set(CODE_ID, {
        id: CODE_ID,
        code: "ABCDE",
        kind,
        issuedById: HEAD_ID,
        usedAt: null,
        crewApplicationId: kind === "CREW" ? CREW_APP_ID : null,
      });
      state.onLock = (lock) => {
        if (lock === "advisory:identity:username-namespace") {
          revokeUser(ADMIN_ID, "demoted");
        }
      };

      await expect(
        callerFor(ADMIN_ID).admin.revokeRegistrationCode({ id: CODE_ID }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      expect(state.events).toContain("advisory:identity:username-namespace");
      expect(state.events).toContain(`row:User:FOR SHARE:${ADMIN_ID}`);
      expect(
        state.events.some((e) => e.startsWith("row:RegistrationCode:")),
      ).toBe(false);
      expect(state.writes.registrationCodeDelete).not.toHaveBeenCalled();
      expect(state.writes.crewApplicationUpdateMany).not.toHaveBeenCalled();
      expect(appliedAuditCalls()).toHaveLength(0);
    },
  );

  it.each(REVOCATIONS)(
    "eliminates NOT_FOUND existence oracle in revokeRegistrationCode when actor is concurrently %s",
    async (revocation) => {
      state.onLock = (lock) => {
        if (lock === "advisory:identity:username-namespace") {
          revokeUser(ADMIN_ID, revocation);
        }
      };
      await expect(
        callerFor(ADMIN_ID).admin.revokeRegistrationCode({
          id: "nonexistent-code-id",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(
        state.events.some((e) => e.startsWith("row:RegistrationCode:")),
      ).toBe(false);
    },
  );

  it("rejects revoked actor with FORBIDDEN before BAD_REQUEST on already-used code in revokeRegistrationCode and management+tutorId in issueRegistrationCode", async () => {
    state.registrationCodes.set(CODE_ID, {
      id: CODE_ID,
      code: "USED1",
      kind: "TUTOR",
      issuedById: HEAD_ID,
      usedAt: new Date("2026-05-02T00:00:00Z"),
      crewApplicationId: null,
    });
    state.onLock = (lock) => {
      if (lock === "advisory:identity:username-namespace") {
        revokeUser(ADMIN_ID, "demoted");
      }
    };
    await expect(
      callerFor(ADMIN_ID).admin.revokeRegistrationCode({ id: CODE_ID }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(
      state.events.some((e) => e.startsWith("row:RegistrationCode:")),
    ).toBe(false);

    // Restore admin and test FORBIDDEN-before-BAD_REQUEST on issueRegistrationCode({ kind: "ADMIN", tutorId })
    seedFixtures();
    state.events = [];
    state.onLock = (lock) => {
      if (lock === "advisory:identity:username-namespace") {
        revokeUser(ADMIN_ID, "suspended");
      }
    };
    await expect(
      callerFor(ADMIN_ID).admin.issueRegistrationCode({
        kind: "ADMIN",
        tutorId: TUTOR_ID,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(state.writes.registrationCodeCreate).not.toHaveBeenCalled();
  });

  it("acquires username-namespace -> User FOR SHARE -> RegistrationCode FOR UPDATE in revokeRegistrationCode and audits live userName/role", async () => {
    state.registrationCodes.set(CODE_ID, {
      id: CODE_ID,
      code: "ABCDE",
      kind: "CREW",
      issuedById: HEAD_ID,
      usedAt: null,
      crewApplicationId: CREW_APP_ID,
    });

    await callerFor(ADMIN_ID, "Stale Session Name").admin.revokeRegistrationCode(
      { id: CODE_ID },
    );

    expect(lastTxEvents()).toEqual([
      "tx:start",
      "advisory:identity:username-namespace",
      "fence:UsernameNamespaceGuard",
      `row:User:FOR SHARE:${ADMIN_ID}`,
      `row:RegistrationCode:FOR UPDATE:${CODE_ID}`,
      "tx:committed",
    ]);
    expect(state.writes.auditLogCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: ADMIN_ID,
          userName: "Live Admin Name",
          details: expect.objectContaining({
            actorRole: "ADMIN",
            kind: "CREW",
          }) as unknown,
        }) as unknown,
      }),
    );
  });

  it.each(["TUTOR", "CREW", "ADMIN", "COORDINATOR"] as const)(
    "blocks admin.issueRegistrationCode for %s when actor is concurrently demoted to COORDINATOR (no tutor oracle, no code/email)",
    async (kind) => {
      state.onLock = (lock) => {
        if (lock === "advisory:identity:username-namespace") {
          revokeUser(ADMIN_ID, "demoted");
        }
      };

      await expect(
        callerFor(ADMIN_ID).admin.issueRegistrationCode({
          kind,
          ...(kind === "TUTOR" ? { tutorId: "nonexistent-tutor-id" } : {}),
          email: "invitee@example.test",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      expect(state.events).toContain("advisory:identity:username-namespace");
      expect(state.events).toContain(`row:User:FOR SHARE:${ADMIN_ID}`);
      expect(state.writes.registrationCodeCreate).not.toHaveBeenCalled();
      expect(appliedAuditCalls()).toHaveLength(0);
      expect(state.emailSend).not.toHaveBeenCalled();
    },
  );

  it("wraps tutor lookup, code creation, and audit in a single transaction with live userName and post-commit SMTP", async () => {
    let emailSawCommittedTx = false;
    state.emailSend.mockImplementationOnce(async () => {
      emailSawCommittedTx = state.events.at(-1) === "tx:committed";
    });

    const result = await callerFor(
      ADMIN_ID,
      "Stale Session Name",
    ).admin.issueRegistrationCode({
      kind: "TUTOR",
      tutorId: TUTOR_ID,
    });

    expect(result.emailed).toBe(true);
    expect(state.txCount).toBe(1);
    expect(emailSawCommittedTx).toBe(true);
    const nsIdx = state.events.indexOf("advisory:identity:username-namespace");
    const actorIdx = state.events.indexOf(`row:User:FOR SHARE:${ADMIN_ID}`);
    expect(nsIdx).toBeGreaterThanOrEqual(0);
    expect(actorIdx).toBeGreaterThan(nsIdx);

    expect(state.writes.registrationCodeCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          tutorId: TUTOR_ID,
          label: "Ada Tutor",
          email: "ada.tutor@example.test",
          issuedById: ADMIN_ID,
          issuedByName: "Live Admin Name",
        }) as unknown,
      }),
    );
    // Both registration.issue and admin.issueRegistrationCode recordAudit entries
    // (plus runAuditedMutation envelope) carry live actor attribution.
    expect(state.writes.auditLogCreate.mock.calls.length).toBeGreaterThanOrEqual(
      2,
    );
    const domainAudits = state.writes.auditLogCreate.mock.calls.filter(
      (call) =>
        (call[0] as { data?: { entity?: string } } | undefined)?.data
          ?.entity === "RegistrationCode",
    );
    expect(domainAudits).toHaveLength(2);
    for (const call of domainAudits) {
      expect(call[0]).toMatchObject({
        data: { userId: ADMIN_ID, userName: "Live Admin Name" },
      });
    }
  });

  it("skips SMTP delivery if the single issueRegistrationCode transaction rolls back on audit failure", async () => {
    state.throwOnAuditCreate = true;
    await expect(
      callerFor(ADMIN_ID).admin.issueRegistrationCode({
        kind: "TUTOR",
        tutorId: TUTOR_ID,
      }),
    ).rejects.toThrow("Simulated audit failure");
    expect(state.txCount).toBe(1);
    expect(state.emailSend).not.toHaveBeenCalled();
  });

  it("enforces live active Admin/Head issuer check in registration.ts:issueRegistrationCode for staff TUTOR/CREW while allowing system issuance", async () => {
    // Coordinator rejected for TUTOR and CREW
    for (const kind of ["TUTOR", "CREW"] as const) {
      state.events = [];
      await expect(
        issueRegistrationCode(
          { kind, issuedById: COORD_ID, email: "x@example.test" },
          mockDb.current as DomainDb,
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(state.events).toContain("advisory:identity:username-namespace");
      expect(state.events).toContain(`row:User:FOR SHARE:${COORD_ID}`);
    }

    // Suspended/merged/recoveryVoided admin rejected for TUTOR
    for (const revocation of ["suspended", "merged", "recoveryVoided"] as const) {
      seedFixtures();
      revokeUser(ADMIN_ID, revocation);
      await expect(
        issueRegistrationCode(
          { kind: "TUTOR", issuedById: ADMIN_ID, email: "x@example.test" },
          mockDb.current as DomainDb,
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    }

    // Automated/system issuance (issuedById omitted or null) remains permitted for TUTOR/CREW
    seedFixtures();
    await expect(
      issueRegistrationCode(
        {
          kind: "TUTOR",
          email: "system@example.test",
          issuedById: null,
          issuedByName: "Accepted application",
        },
        mockDb.current as DomainDb,
      ),
    ).resolves.toMatchObject({ id: "new-code-1" });

    // Management codes NEVER allow omitted/null issuedById
    await expect(
      issueRegistrationCode(
        { kind: "ADMIN", issuedById: null },
        mockDb.current as DomainDb,
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

// ============================================================================
// #1439 — admin.setTuteeStatus rejects concurrently demoted COORDINATOR
// ============================================================================
describe("#1439 admin.setTuteeStatus rejects concurrently demoted COORDINATOR", () => {
  it.each(REVOCATIONS)(
    "blocks setTuteeStatus (ACTIVE -> INACTIVE) with FORBIDDEN when actor is concurrently %s without mutating Tutee.status or detaching pairings",
    async (revocation) => {
      state.onLock = (lock) => {
        if (lock === "advisory:program:period") {
          revokeUser(ADMIN_ID, revocation);
        }
      };

      await expect(
        callerFor(ADMIN_ID).admin.setTuteeStatus({
          id: TUTEE_ID,
          status: "INACTIVE",
          expectedUpdatedAt: new Date("2026-05-01T00:00:00Z"),
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      expect(state.events).toContain("advisory:program:period");
      expect(state.events).toContain("advisory:identity:username-namespace");
      expect(state.events).toContain(`row:User:FOR SHARE:${ADMIN_ID}`);
      expect(state.writes.tuteeUpdateMany).not.toHaveBeenCalled();
      expect(state.writes.pairingTuteeDeleteMany).not.toHaveBeenCalled();
      expect(state.writes.recoveryCheckpointCreate).not.toHaveBeenCalled();
      expect(appliedAuditCalls()).toHaveLength(0);
    },
  );

  it("eliminates NOT_FOUND existence oracle for concurrently demoted COORDINATOR in setTuteeStatus", async () => {
    state.onLock = (lock) => {
      if (lock === "advisory:program:period") {
        revokeUser(ADMIN_ID, "demoted");
      }
    };

    await expect(
      callerFor(ADMIN_ID).admin.setTuteeStatus({
        id: "nonexistent-tutee-id",
        status: "INACTIVE",
        expectedUpdatedAt: new Date("2026-05-01T00:00:00Z"),
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    expect(state.writes.tuteeUpdateMany).not.toHaveBeenCalled();
    expect(state.writes.pairingTuteeDeleteMany).not.toHaveBeenCalled();
  });

  it("enforces defense-in-depth activeManagementActor inside setTuteeStatus callback even for same-status no-op and records live actor userName on status change", async () => {
    // Same-status transition skips recovery checkpoint wrapper and enters callback directly;
    // concurrent demotion on the callback's program:period lock still fails closed with FORBIDDEN.
    let periodLocks = 0;
    state.onLock = (lock) => {
      if (lock === "advisory:program:period") {
        periodLocks++;
        if (periodLocks === 2) {
          revokeUser(ADMIN_ID, "demoted");
        }
      }
    };
    await expect(
      callerFor(ADMIN_ID).admin.setTuteeStatus({
        id: TUTEE_ID,
        status: "ACTIVE",
        expectedUpdatedAt: new Date("2026-05-01T00:00:00Z"),
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(periodLocks).toBe(2);
    expect(state.writes.tuteeUpdateMany).not.toHaveBeenCalled();

    // Positive path: live actor updates status & writes live userName/role in audit
    seedFixtures();
    state.onLock = null;
    state.events = [];
    await expect(
      callerFor(ADMIN_ID, "Stale Session Name").admin.setTuteeStatus({
        id: TUTEE_ID,
        status: "PENDING",
        expectedUpdatedAt: new Date("2026-05-01T00:00:00Z"),
      }),
    ).resolves.toEqual({ ok: true });

    expect(state.writes.tuteeUpdateMany).toHaveBeenCalledOnce();
    expect(state.writes.auditLogCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: ADMIN_ID,
          userName: "Live Admin Name",
        }) as unknown,
      }),
    );
  });
});
