import { describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
import type { Prisma } from "../../../../generated/prisma";
import type { db as database } from "~/server/db";

vi.mock("~/server/auth", () => ({ auth: async () => null }));
// No live database is instantiated, even if an operator has a local .env file.
vi.mock("~/server/db", () => ({ db: {} }));
import { appRouter, createCaller } from "~/server/api/root";
import {
  activePairingRosterWhere,
  releaseDisbandedPairingReservations,
} from "~/server/participant-execution";
import { readPairingGroups } from "~/server/pairing-groups";
import type { TransactionDb } from "~/server/transactions";
import {
  createCallerFactory,
  createTRPCRouter,
  viewerProcedure,
} from "~/server/api/trpc";
import {
  managementReadModels,
  projectManagementRead,
} from "~/server/management-read-models";
import {
  applicationRow,
  auditRow,
  date,
  PRIVATE,
  sessionRow,
} from "~/test/management-read-fixtures";

type Access = "VIEWER" | "observer" | "ADMIN" | "COORDINATOR" | "HEAD";
it("redacts omitted and present private fields without rejecting sparse source rows", () => {
  const source = [
    {
      id: "sparse",
      title: "Policy",
      body: "Published",
      updatedBy: { name: "Staff" },
    },
    {
      id: "private",
      title: "Policy",
      body: "Published",
      updatedBy: { name: "Staff", email: PRIVATE, secret: PRIVATE },
    },
  ];
  expect(projectManagementRead("admin.policies", source)).toMatchObject([
    { id: "sparse", updatedBy: { name: "Staff", email: null } },
    { id: "private", updatedBy: { name: "Staff", email: null } },
  ]);
  expect(
    JSON.stringify(projectManagementRead("admin.policies", source)),
  ).not.toContain(PRIVATE);
  expect(source[0]!.updatedBy).not.toHaveProperty("email");
});

function fixture(access: Access = "VIEWER") {
  const role = access === "observer" ? "TUTOR" : access;
  const actor = {
    id: "reader",
    historyAccessRevision: 7,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    role,
    name: "Reader",
    username: "reader",
    tutorId: null,
    suspendedAt: null,
    schoolDeparture:
      access === "observer"
        ? { reason: "GRADUATED", observerRevoked: false, tutorDerived: false }
        : null,
  };
  const empty = () => ({
    findMany: vi.fn().mockResolvedValue([]),
    count: vi.fn().mockResolvedValue(0),
    groupBy: vi.fn().mockResolvedValue([]),
  });
  const mock = {
    user: {
      ...empty(),
      findUnique: vi.fn(() => Promise.resolve({
        ...actor,
        schoolDeparture: actor.schoolDeparture ? { ...actor.schoolDeparture } : null,
      })),
      findUniqueOrThrow: vi
        .fn()
        .mockResolvedValue({ suspendedAt: date, suspendedReason: PRIVATE }),
    },
    accountAppeal: {
      findFirst: vi
        .fn()
        .mockResolvedValue({ message: PRIVATE, state: "PENDING" }),
    },
    term: {
      ...empty(),
      findFirst: vi.fn().mockResolvedValue({
        id: "term",
        schoolYear: "26-27",
        quarter: "Q1",
        active: true,
        name: "26-27 Q1",
        createdAt: date,
      }),
    },
    tutor: empty(),
    tutee: empty(),
    studentSurvey: empty(),
    studentRequestReview: empty(),
    tuteeRequestInvalidity: empty(),
    legacySignupDecline: empty(),
    historicalAcademicRecord: empty(),
    subject: empty(),
    subjectLevel: empty(),
    courseGroup: empty(),
    room: empty(),
    timeSlot: empty(),
    qualificationGrant: empty(),
    pairing: empty(),
    pairingExecutionSuccessor: empty(),
    session: {
      ...empty(),
      findMany: vi.fn().mockResolvedValue([sessionRow]),
      findUnique: vi.fn().mockResolvedValue(sessionRow),
      findUniqueOrThrow: vi.fn().mockResolvedValue(sessionRow),
    },
    sessionTutee: empty(),
    disciplinaryCard: empty(),
    tutorApplication: {
      ...empty(),
      findMany: vi
        .fn()
        .mockImplementation((arg?: { select?: { _count?: unknown } }) =>
          Promise.resolve(
            arg?.select?._count
              ? [
                  {
                    id: applicationRow.id,
                    name: applicationRow.name,
                    status: applicationRow.status,
                    _count: {
                      interviewers: applicationRow.interviewers.length,
                      votes: applicationRow.votes.length,
                    },
                  },
                ]
              : [applicationRow],
          ),
        ),
    },
    auditLog: { ...empty(), findMany: vi.fn().mockResolvedValue([auditRow]), create: vi.fn().mockResolvedValue({}) },
    tutorMeeting: empty(),
    serviceHourAdjustment: empty(),
    tutorStatusRequest: empty(),
    tuteeRemovalRequest: empty(),
    studentProfileOwnership: empty(),
    crewApplication: empty(),
    crewStatusRequest: empty(),
    registrationCode: empty(),
    patrol: {
      ...empty(),
      aggregate: vi
        .fn()
        .mockResolvedValue({ _sum: { hours: 0 }, _count: { _all: 0 } }),
    },
    sessionFlag: empty(),
    policyDocument: empty(),
    policyArchive: {
      ...empty(),
      findUnique: vi.fn().mockResolvedValue(null),
    },
    announcement: empty(),
    programFeature: { ...empty(), findUnique: vi.fn().mockResolvedValue(null) },
    // Private application summaries now evaluate current name readiness. The
    // observer projection still exits before reading that policy or identity.
    programSettings: { findUnique: vi.fn().mockResolvedValue(null) },
    $executeRaw: vi.fn().mockResolvedValue(0),
    $transaction: vi
      .fn()
      .mockImplementation(async (fn: (tx: unknown) => unknown) => fn(mock)),
  };
  const context = {
    db: mock as unknown as typeof database,
    headers: new Headers(),
    session: {
      user: { id: "reader", name: "Reader" },
      role,
      tutorId: null,
      historyAccessRevision: actor.historyAccessRevision,
      expires: "2099-01-01",
    } as Session,
  };
  return { mock, actor, context, caller: createCaller(context) };
}

describe.each<Access>(["VIEWER", "observer"])(
  "%s management response boundary",
  (access) => {
    it("preserves public room intent and shortages while withholding allocation internals", async () => {
      const { caller, mock } = fixture(access);
      mock.pairing.findMany.mockResolvedValue(
        ["AUTO", "FIXED", "NONE", "LEGACY"].map((roomMode) => ({
          id: `room-summary-${roomMode}`,
          subject: "Mathematics",
          scheduleConfirmed: true,
          roomMode,
          roomNeedsAssignment: roomMode === "AUTO",
          roomVersion: 42,
          roomShortageKey: PRIVATE,
          tutor: { id: "tutor", englishName: "Tutor One" },
          room: roomMode === "FIXED" ? { id: "room", name: "Room One" } : null,
          term: { id: "term", name: "Current period" },
          timeSlot: null,
          tutees: [],
        })),
      );
      const rows = await caller.admin.pairings();
      expect(rows.map((row) => ({ mode: row.roomMode, needsRoom: row.roomNeedsAssignment }))).toEqual([
        { mode: "AUTO", needsRoom: true },
        { mode: "FIXED", needsRoom: false },
        { mode: "NONE", needsRoom: false },
        { mode: "LEGACY", needsRoom: false },
      ]);
      for (const row of rows) {
        expect(row).not.toHaveProperty("roomVersion");
        expect(row).not.toHaveProperty("roomShortageKey");
      }
      expect(JSON.stringify(rows)).not.toContain(PRIVATE);
    });

    it("withholds attendance narratives and application evidence through real RPC handlers", async () => {
      const { caller } = fixture(access);
      const sessions = await caller.admin.sessions();
      const attendance = await caller.corrections.attendance({ id: "session" });
      const applications = await caller.admin.tutorApplications();
      expect(
        JSON.stringify({ sessions, attendance, applications }),
      ).not.toContain(PRIVATE);
      expect(sessions[0]).toMatchObject({
        id: "session",
        date,
        shCount: 1,
        comments: null,
        tutorAbsentReason: null,
        tutor: { englishName: "Tutor One" },
        tutees: [
          {
            status: "EXCUSED_ABSENT",
            absenceReason: null,
            tutee: { englishName: "Tutee One" },
          },
        ],
      });
      expect(applications[0]).toMatchObject({
        name: "Applicant One",
        status: "ACCEPTED",
        decisionComment: null,
        votes: [{ accept: true, comment: null }],
        subjectIntents: [
          {
            subject: { name: "Math" },
            grade: null,
            apScore: null,
            selfStudyNote: null,
          },
        ],
      });
      // Account-setup identity links stay outside observer response models.
      expect(applications[0]).not.toHaveProperty("setupTutorId");
      expect(applications[0]).not.toHaveProperty("promotedTutorId");
    });

    it("withholds historical appeal text and searches only visible audit metadata", async () => {
      const { caller, mock } = fixture(access);
      const log = await caller.admin.auditLog({
        search: PRIVATE,
        cursor: "prior",
      });
      expect(JSON.stringify(log)).not.toContain(PRIVATE);
      expect(log[0]).toMatchObject({
        userName: "Staff One",
        entity: "StudentAppeal",
        action: "Management decision",
        details: null,
        undoData: null,
      });
      expect(mock.auditLog.findMany.mock.calls[0]?.[0]).toMatchObject({
        take: 100,
        cursor: { id: "prior" },
        skip: 1,
        where: {
          OR: [
            { userName: { contains: PRIVATE, mode: "insensitive" } },
            { entity: { contains: PRIVATE, mode: "insensitive" } },
            { operation: { contains: PRIVATE, mode: "insensitive" } },
          ],
        },
      });
      const where = mock.auditLog.findMany.mock.calls[0]?.[0] as {
        where: object;
      };
      expect(where.where).not.toHaveProperty("action");
    });

    it("covers nested pairing identities, meeting excuses, patrol notes and unknown fields", async () => {
      const { caller, mock } = fixture(access);
      const person = {
        englishName: "Named participant",
        notes: PRIVATE,
        email: PRIVATE,
        signatureName: PRIVATE,
        futureField: PRIVATE,
      };
      mock.pairing.findMany.mockResolvedValue([
        {
          id: "pairing",
          tutor: person,
          room: null,
          term: { name: "Q1" },
          timeSlot: null,
          tutees: [{ tutee: person }],
        },
      ]);
      mock.tutorMeeting.findMany.mockResolvedValue([
        {
          title: "Orientation",
          attendances: [
            { status: "EXCUSED_ABSENT", reason: PRIVATE, tutor: person },
          ],
        },
      ]);
      mock.patrol.findMany.mockResolvedValue([
        {
          hours: 0.5,
          note: PRIVATE,
          submissionKey: PRIVATE,
          // New internal credit metadata stays outside #246's explicit Viewer projection.
          creditAwardedAt: date,
          creditWindows: [{ windowStart: date, patrolId: PRIVATE }],
          crewUser: { name: "Crew One" },
          observations: [
            {
              headcount: "TWO",
              room: { name: "Library", futureField: PRIVATE },
            },
          ],
        },
      ]);
      const result = {
        pairings: await caller.admin.pairings(),
        meetings: await caller.admin.meetings(),
        patrols: await caller.corrections.patrols(),
      };
      expect(JSON.stringify(result)).not.toContain(PRIVATE);
      expect(result.pairings[0]?.tutees[0]?.tutee.englishName).toBe(
        "Named participant",
      );
      expect(result.patrols[0]).toMatchObject({
        hours: 0.5,
        observations: [{ headcount: "TWO", room: { name: "Library" } }],
      });
      expect(result.patrols[0]).not.toHaveProperty("creditAwardedAt");
      expect(result.patrols[0]).not.toHaveProperty("creditWindows");
    });

    it("does not reuse private code labels as public names", async () => {
      const { caller, mock } = fixture(access);
      mock.registrationCode.findMany.mockResolvedValue([
        {
          id: "code",
          code: PRIVATE,
          label: PRIVATE,
          email: PRIVATE,
          crewApplicationId: "missing-application",
          expiresAt: new Date("2099-01-01"),
        },
      ]);
      expect(await caller.admin.crewIssuedCodes()).toEqual([
        {
          id: "code",
          code: null,
          name: "—",
          expiresAt: new Date("2099-01-01"),
        },
      ]);
      expect(
        JSON.stringify(await caller.admin.registrationCodes()),
      ).not.toContain(PRIVATE);
      mock.crewApplication.findMany.mockResolvedValue([
        { id: "missing-application", name: "Named applicant" },
      ]);
      expect(await caller.admin.crewIssuedCodes()).toMatchObject([
        { name: "Named applicant", code: null },
      ]);
    });

    it("annotates interview codes with source and unavailability while redacting private fields for masked viewers", async () => {
      const { caller, mock } = fixture(access);
      mock.registrationCode.findMany.mockResolvedValue([
        {
          id: "code-active",
          code: PRIVATE,
          kind: "TUTOR",
          email: PRIVATE,
          label: PRIVATE,
          issuedById: "chair-1",
          issuedByName: "Alex Chair",
          tutorId: "tutor-1",
          applicationId: "app-1",
          crewApplicationId: null,
          attempts: 0,
          expiresAt: new Date("2099-01-01"),
          usedAt: null,
          createdAt: date,
          tutor: { englishName: "Tutor One" },
        },
        {
          id: "code-invalid",
          code: PRIVATE,
          kind: "TUTOR",
          email: PRIVATE,
          label: PRIVATE,
          issuedById: null,
          issuedByName: "Accepted application",
          tutorId: "tutor-2",
          applicationId: "app-2",
          crewApplicationId: null,
          attempts: 0,
          expiresAt: new Date("2099-01-01"),
          usedAt: null,
          createdAt: date,
          tutor: { englishName: "Tutor Two" },
        },
        {
          id: "code-burned",
          code: PRIVATE,
          kind: "TUTOR",
          email: PRIVATE,
          label: PRIVATE,
          issuedById: null,
          issuedByName: "Accepted application",
          tutorId: "tutor-3",
          applicationId: "app-1",
          crewApplicationId: null,
          attempts: 10,
          expiresAt: new Date("2099-01-01"),
          usedAt: null,
          createdAt: date,
          tutor: { englishName: "Tutor Three" },
        },
      ]);
      mock.tutorApplication.findMany.mockResolvedValue([
        {
          id: "app-1",
          status: "ACCEPTED",
          invalidatedAt: null,
          interviewCompletedAt: date,
          decidedByTutorId: "chair-tutor",
          _count: { interviewers: 3 },
        },
        {
          id: "app-2",
          status: "ACCEPTED",
          invalidatedAt: date,
          interviewCompletedAt: null,
          decidedByTutorId: null,
          _count: { interviewers: 0 },
        },
      ]);
      const result = await caller.admin.registrationCodes();
      expect(JSON.stringify(result)).not.toContain(PRIVATE);
      expect(result).toMatchObject([
        {
          id: "code-active",
          source: "interview",
          status: "active",
          statusReason: null,
          applicationId: null,
          email: null,
          label: null,
          code: null,
          issuedByEmail: null,
        },
        {
          id: "code-invalid",
          source: "application",
          status: "unavailable",
          statusReason: "applicationInvalid",
          applicationId: null,
        },
        {
          id: "code-burned",
          source: "interview",
          status: "unavailable",
          statusReason: "attemptsExhausted",
          applicationId: null,
        },
      ]);
    });

    it("keeps roster names, structured academics and totals without raw grade or nested account evidence", async () => {
      const { caller, mock } = fixture(access);
      const account = {
        id: "owner",
        name: "Owner One",
        email: PRIVATE,
        passwordHash: PRIVATE,
        academicProfile: {
          status: "UNKNOWN",
          gradeLevel: null,
          rawGrade: PRIVATE,
          schoolYear: null,
          confirmedAt: null,
          reconfirmRequired: true,
        },
      };
      const student = {
        id: "tutee",
        englishName: "Tutee One",
        status: "ACTIVE",
        notes: PRIVATE,
        signatureName: PRIVATE,
        email: PRIVATE,
        phone: PRIVATE,
        gradeLevel: PRIVATE,
        createdAt: date,
        user: account,
        firstChoice: { name: "Math" },
        availabilities: [
          {
            slotId: "slot",
            slot: {
              id: "slot",
              label: "Monday",
              startMin: 900,
              endMin: 960,
              secret: PRIVATE,
            },
          },
        ],
      };
      mock.tutee.findMany.mockResolvedValue([student]);
      // Historical raw text can contain private evidence, just like account raw grades.
      mock.historicalAcademicRecord.findMany.mockResolvedValue([
        { tuteeId: "tutee", rawGrade: PRIVATE, schoolYear: "23-24", academicallyGraduated: false, corrections: [{ rawGrade: PRIVATE, schoolYear: "24-25" }] },
      ]);
      mock.tutor.findMany.mockResolvedValue([
        {
          id: "tutor",
          englishName: "Tutor One",
          gradeLevel: 11,
          status: "ACTIVE",
          user: account,
        },
      ]);
      mock.session.findMany.mockResolvedValue([
        { ...sessionRow, shCount: 1.5 },
      ]);
      mock.sessionTutee.findMany.mockResolvedValue([
        {
          tuteeId: "tutee",
          status: "PRESENT",
          session: { id: sessionRow.id, mergeGroupId: null },
        },
      ]);
      mock.sessionTutee.groupBy.mockResolvedValue([
        { tuteeId: "tutee", status: "PRESENT", _count: { _all: 1 } },
      ]);
      const rows = await caller.admin.tutees();
      expect(rows[0]).toMatchObject({
        englishName: "Tutee One",
        gradeLevel: null,
        enrollmentCorrection: { rawGrade: null, schoolYear: "24-25" },
        enrollmentOriginal: { rawGrade: null, schoolYear: "23-24", academicallyGraduated: false },
        owner: { name: "Owner One", email: null },
        availabilities: [{ slot: { label: "Monday" } }],
      });
      expect(await caller.admin.tuteeStats()).toMatchObject({
        tutee: { sessions: 1, present: 1 },
      });
      expect(await caller.admin.periodSummary()).toMatchObject({
        rows: [{ englishName: "Tutor One", earned: 1.5 }],
        totals: { total: 1.5 },
      });
      const report = await caller.admin.periodReport({
        depth: "full",
        month: "2026-10",
        maskPii: false,
      });
      expect(report.signups[0]).toMatchObject({
        name: "Tutee One",
        grade: null,
        contact: null,
      });
      expect(
        JSON.stringify([rows, report, await caller.admin.tutors()]),
      ).not.toContain(PRIVATE);
      mock.tutee.findMany.mockResolvedValue([
        { ...student, gradeLevel: "Grade 11" },
      ]);
      expect((await caller.admin.tutees())[0]?.gradeLevel).toBe("Grade 11");
    });

    it("preserves own-account private records under their existing ownership scope", async () => {
      const { caller, mock } = fixture(access);
      expect(await caller.account.suspension()).toMatchObject({
        reason: PRIVATE,
        appeal: { message: PRIVATE },
      });
      expect(mock.accountAppeal.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { userId: "reader" } }),
      );
    });

    it("runs every registered management query, including all report depths", async () => {
      const { caller } = fixture(access);
      const namespaces = caller as unknown as Record<
        string,
        Record<string, (input?: unknown) => Promise<unknown>>
      >;
      for (const path of Object.keys(managementReadModels)) {
        const [namespace, name] = path.split(".") as [string, string];
        const input =
          path === "corrections.attendance"
            ? { id: "session" }
            : path === "admin.policyArchiveBody"
              ? { id: "archive-1" }
              : path === "admin.periodReport"
                ? { depth: "full", month: "2026-10", maskPii: false }
                : undefined;
        const result = await namespaces[namespace]![name]!(input);
        expect(JSON.stringify(result), path).not.toContain(PRIVATE);
      }
      for (const depth of ["summary", "detailed"] as const)
        expect(
          JSON.stringify(
            await caller.admin.periodReport({
              depth,
              month: "2026-10",
              maskPii: false,
            }),
          ),
        ).not.toContain(PRIVATE);
      const options = await caller.admin.auditFilterOptions();
      expect(options.users[0]).toMatchObject({
        id: "staff",
        label: "Staff One",
        former: true,
      });
    });
  },
);

it.each<Access>(["HEAD", "ADMIN", "COORDINATOR"])(
  "preserves authorized %s narratives, contacts and audit search",
  async (access) => {
    const { caller, mock } = fixture(access);
    expect(await caller.admin.sessions()).toEqual([sessionRow]);
    expect(await caller.corrections.attendance({ id: "session" })).toEqual([
      sessionRow,
    ]);
    expect(await caller.admin.tutorApplications()).toEqual([
      {
        ...applicationRow,
        isInvalid: true,
        canDelete: false,
        setupTutorId: null,
        identityNeedsReview: false,
      },
    ]);
    expect(await caller.admin.auditLog({ search: PRIVATE })).toEqual([
      auditRow,
    ]);
    expect(mock.auditLog.findMany.mock.calls[0]?.[0]).toMatchObject({
      where: {
        action: { contains: PRIVATE, mode: "insensitive" },
      },
    });
  },
);

it("paginates admin.auditLogPage with take+1 exact-boundary detection and redacts viewer fields", async () => {
  const { caller: adminCaller, mock: adminMock } = fixture("ADMIN");
  const exactPage = Array.from({ length: 100 }, (_, i) => ({
    ...auditRow,
    id: `audit-${i}`,
  }));
  adminMock.auditLog.findMany.mockResolvedValueOnce(exactPage);
  const exactResult = await adminCaller.admin.auditLogPage({
    cursor: "prev-cursor",
  });
  expect(adminMock.auditLog.findMany).toHaveBeenLastCalledWith(
    expect.objectContaining({
      take: 101,
      skip: 1,
      cursor: { id: "prev-cursor" },
    }),
  );
  expect(exactResult.entries).toHaveLength(100);
  expect(exactResult.hasMore).toBe(false);

  const overflowPage = Array.from({ length: 101 }, (_, i) => ({
    ...auditRow,
    id: `overflow-${i}`,
  }));
  adminMock.auditLog.findMany.mockResolvedValueOnce(overflowPage);
  const overflowResult = await adminCaller.admin.auditLogPage({});
  expect(overflowResult.entries).toHaveLength(100);
  expect(overflowResult.entries[99]?.id).toBe("overflow-99");
  expect(overflowResult.hasMore).toBe(true);

  const { caller: viewerCaller, mock: viewerMock } = fixture("VIEWER");
  viewerMock.auditLog.findMany.mockResolvedValueOnce([auditRow]);
  const viewerResult = await viewerCaller.admin.auditLogPage({
    search: PRIVATE,
  });
  expect(viewerResult.hasMore).toBe(false);
  expect(viewerResult.entries).toHaveLength(1);
  expect(JSON.stringify(viewerResult)).not.toContain(PRIVATE);
});

it("reloads roles and denies revoked, suspended, merged and non-observer accounts", async () => {
  const { actor, caller } = fixture("observer");
  actor.schoolDeparture!.observerRevoked = true;
  await expect(caller.admin.sessions()).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  const suspended = fixture();
  Object.assign(suspended.actor, { suspendedAt: date });
  await expect(suspended.caller.admin.sessions()).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  Object.assign(suspended.actor, {
    suspendedAt: null,
    mergedIntoId: "survivor",
  });
  await expect(suspended.caller.admin.sessions()).rejects.toMatchObject({
    code: "UNAUTHORIZED",
  });
  const demoted = fixture("ADMIN");
  Object.assign(demoted.actor, { role: "VIEWER" });
  expect(JSON.stringify(await demoted.caller.admin.sessions())).not.toContain(
    PRIVATE,
  );
  Object.assign(demoted.actor, { role: "TUTOR" });
  await expect(demoted.caller.admin.sessions()).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
});

it("requires a projection for every actual viewer procedure, including future additions", () => {
  const boundary = viewerProcedure._def.middlewares.at(-1)!;
  // Runtime inventory also catches procedures introduced outside the admin router.
  const procedures = appRouter._def.procedures as unknown as Record<
    string,
    { _def: { middlewares: unknown[] } }
  >;
  const paths = Object.entries(procedures)
    .filter(([, procedure]) => procedure._def.middlewares.includes(boundary))
    .map(([path]) => path)
    .sort();
  expect(paths).toEqual(Object.keys(managementReadModels).sort());
});

it("fails closed for unregistered queries and accidental viewer mutations", async () => {
  const testRouter = createTRPCRouter({
    future: viewerProcedure.query(() => ({ secret: PRIVATE })),
    write: viewerProcedure.mutation(() => ({ secret: PRIVATE })),
  });
  const { context, mock } = fixture();
  const caller = createCallerFactory(testRouter)(context);
  await expect(caller.future()).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(caller.write()).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(mock.auditLog.create.mock.calls).toMatchObject([[{
    data: { kind: "ATTEMPT", details: { outcome: "DENIED", applied: false } },
  }]]);
  expect(() => projectManagementRead("__proto__", {})).toThrow();
});

it("rejects object/array payloads in scalar fields without disclosing validation data", () => {
  for (const name of [{ private: PRIVATE }, [PRIVATE]]) {
    expect(() => projectManagementRead("admin.crewRoster", [{ name }])).toThrow(
      "Management summary unavailable.",
    );
  }
});

it.each(["PENDING", "DISMISSED", "WARNED", "PENALIZED", "ESCALATED"])(
  "retains the %s flag summary state while redacting private decision fields",
  (state) => {
    const projected = projectManagementRead("admin.sessionFlags", [
      {
        id: "flag",
        state,
        tutor: "Tutor One",
        subject: "Math",
        expected: 2,
        observed: 1,
        date,
        startMin: 900,
        endMin: 960,
        createdAt: date,
        room: "Library",
        decisionNote: PRIVATE,
        resolvedByName: PRIVATE,
        resolvedById: PRIVATE,
        futurePrivateEvidence: { note: PRIVATE },
      },
    ]);
    expect(projected).toEqual([
      {
        id: "flag",
        state,
        tutor: "Tutor One",
        subject: "Math",
        expected: 2,
        observed: 1,
        date,
        startMin: 900,
        endMin: 960,
        createdAt: date,
        room: "Library",
        decisionNote: null,
        resolvedByName: null,
      },
    ]);
    expect(JSON.stringify(projected)).not.toContain(PRIVATE);
  },
);

it("preserves explicit Viewer oversight of published policies and announcements", () => {
  const publicPost = {
    id: "public",
    title: "Program news",
    body: "Public program content",
    audienceRestricted: false,
    createdBy: { name: "Staff" },
    recipientTutorIds: [],
    _count: { acks: 0 },
  };
  const result = projectManagementRead("admin.announcements", [
    publicPost,
    {
      ...publicPost,
      id: "targeted",
      audienceRestricted: true,
      title: "Selected tutors",
      body: "Published management announcement",
      recipientTutorIds: ["tutor"],
    },
  ]);
  expect(result).toMatchObject([
    { title: "Program news", body: "Public program content" },
    {
      title: "Selected tutors",
      body: "Published management announcement",
      recipientTutorIds: ["tutor"],
    },
  ]);
  expect(JSON.stringify(result)).not.toContain(PRIVATE);
  expect(
    projectManagementRead("admin.policies", [
      {
        title: "Tutor policy",
        body: "Published policy",
        updatedBy: { name: "Staff", email: PRIVATE },
      },
    ]),
  ).toMatchObject([
    { body: "Published policy", updatedBy: { name: "Staff", email: null } },
  ]);
});
it("projects current crew name sources and handles without changing legacy labels or exposing private fields", () => {
  const source = {
    id: "crew",
    name: "  ",
    canonicalName: "  ",
    username: "crew.handle",
    tutor: null,
    crewOnly: true,
    status: "ACTIVE",
    patrols: 0,
    hours: 0,
    passwordHash: PRIVATE,
  };
  expect(projectManagementRead("admin.crewRoster", [source])).toEqual([
    {
      id: "crew",
      name: "  ",
      canonicalName: "  ",
      username: "crew.handle",
      tutor: null,
      crewOnly: true,
      status: "ACTIVE",
      patrols: 0,
      hours: 0,
    },
  ]);
  expect(
    projectManagementRead("admin.crewRequests", [
      {
        id: "request",
        kind: "OPT_OUT",
        member: "—",
        canonicalName: null,
        username: null,
        reason: PRIVATE,
        privateEvidence: PRIVATE,
      },
    ]),
  ).toEqual([
    {
      id: "request",
      kind: "OPT_OUT",
      member: "—",
      canonicalName: null,
      username: null,
      reason: null,
    },
  ]);
  expect(source.name).toBe("  ");
});

type MockRosterPairing = {
  id: string;
  termActive: boolean;
  groupId: string | null;
  tutees: { status: "ACTIVE" | "PENDING" | "INACTIVE" }[];
};

function matchesPairingWhere(
  row: MockRosterPairing,
  allRows: readonly MockRosterPairing[],
  where: Prisma.PairingWhereInput,
): boolean {
  if (where.id && typeof where.id === "object" && "notIn" in where.id) {
    const excluded = Array.isArray(where.id.notIn) ? where.id.notIn : [];
    if (excluded.includes(row.id)) return false;
  }
  if (where.term && typeof where.term === "object" && "active" in where.term) {
    if (where.term.active !== row.termActive) return false;
  }
  if (where.tutees?.some?.tutee?.status) {
    const statusFilter = where.tutees.some.tutee.status;
    if (
      typeof statusFilter === "object" &&
      "not" in statusFilter &&
      !row.tutees.some((student) => student.status !== statusFilter.not)
    ) {
      return false;
    }
  }
  if (where.group?.pairings?.some) {
    if (!row.groupId) return false;
    const siblingFilter = where.group.pairings.some;
    const siblings = allRows.filter((other) => other.groupId === row.groupId);
    if (
      !siblings.some((sibling) =>
        matchesPairingWhere(sibling, allRows, siblingFilter),
      )
    ) {
      return false;
    }
  }
  if (where.OR) {
    const clauses = Array.isArray(where.OR) ? where.OR : [where.OR];
    if (!clauses.some((clause) => matchesPairingWhere(row, allRows, clause))) {
      return false;
    }
  }
  if (where.AND) {
    const clauses = Array.isArray(where.AND) ? where.AND : [where.AND];
    if (!clauses.every((clause) => matchesPairingWhere(row, allRows, clause))) {
      return false;
    }
  }
  return true;
}

describe("activePairingRosterWhere", () => {
  it("hides disbanded standalone and completely empty groups while retaining active and repairable groups", () => {
    const rows: MockRosterPairing[] = [
      { id: "active", termActive: true, groupId: null, tutees: [{ status: "ACTIVE" }] },
      { id: "pending", termActive: true, groupId: null, tutees: [{ status: "PENDING" }] },
      { id: "disbanded", termActive: true, groupId: null, tutees: [] },
      { id: "inactive-only", termActive: true, groupId: null, tutees: [{ status: "INACTIVE" }] },
      { id: "repair-populated", termActive: true, groupId: "g-repair", tutees: [{ status: "ACTIVE" }] },
      { id: "repair-empty", termActive: true, groupId: "g-repair", tutees: [] },
      { id: "group-empty-a", termActive: true, groupId: "g-disbanded", tutees: [] },
      { id: "group-empty-b", termActive: true, groupId: "g-disbanded", tutees: [{ status: "INACTIVE" }] },
      { id: "superseded-populated", termActive: true, groupId: "g-superseded", tutees: [{ status: "ACTIVE" }] },
      { id: "superseded-empty-sibling", termActive: true, groupId: "g-superseded", tutees: [] },
      { id: "past-populated", termActive: false, groupId: "g-cross-term", tutees: [{ status: "ACTIVE" }] },
      { id: "current-empty-cross-term", termActive: true, groupId: "g-cross-term", tutees: [] },
    ];
    const superseded = ["superseded-populated"];
    const where: Prisma.PairingWhereInput = {
      id: { notIn: superseded },
      term: { active: true },
      ...activePairingRosterWhere(superseded),
    };

    const visible = rows
      .filter((row) => matchesPairingWhere(row, rows, where))
      .map((row) => row.id);

    expect(visible).toEqual([
      "active",
      "pending",
      "repair-populated",
      "repair-empty",
    ]);
  });
});

describe("active pairings queries apply activePairingRosterWhere", () => {
  function mockRosterDb(superseded: string[] = ["old-pairing"]) {
    const findMany = vi.fn().mockResolvedValue([]);
    const db = {
      user: {
        findUnique: vi.fn().mockResolvedValue({
          id: "u1",
          role: "ADMIN",
          name: "Staff",
          username: "staff",
          tutorId: "t1",
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
          tutorAccessRevoked: false,
          historyAccessRevision: 0,
          schoolDeparture: null,
        }),
      },
      term: {
        findFirst: vi.fn().mockResolvedValue({ id: "term-1" }),
      },
      tutor: {
        findUnique: vi.fn().mockResolvedValue({ status: "ACTIVE" }),
      },
      pairingExecutionSuccessor: {
        findMany: vi
          .fn()
          .mockResolvedValue(
            superseded.map((sourcePairingId) => ({ sourcePairingId })),
          ),
      },
      pairing: { findMany },
      room: { findMany: vi.fn().mockResolvedValue([]) },
      timeSlot: { findMany: vi.fn().mockResolvedValue([]) },
      roomUnavailability: { findMany: vi.fn().mockResolvedValue([]) },
    };
    return { db: db as unknown as typeof database, findMany };
  }

  it("filters disbanded pairings out of admin.pairings, tutor.myPairings, tutor.schedule, and readPairingGroups", async () => {
    const superseded = ["old-pairing"];
    const expectedRoster = activePairingRosterWhere(superseded);

    const adminFixture = mockRosterDb(superseded);
    const adminCaller = createCaller({
      db: adminFixture.db,
      headers: new Headers(),
      session: {
        user: { id: "u1", name: "Staff", email: "staff@example.test" },
        role: "ADMIN",
        tutorId: "t1",
        expires: "2099-01-01T00:00:00Z",
      },
    });
    await adminCaller.admin.pairings();
    expect(adminFixture.findMany.mock.calls.at(-1)?.[0]).toMatchObject({
      where: {
        id: { notIn: superseded },
        term: { active: true },
        ...expectedRoster,
      },
    });

    const tutorFixture = mockRosterDb(superseded);
    const tutorCaller = createCaller({
      db: tutorFixture.db,
      headers: new Headers(),
      session: {
        user: { id: "u1", name: "Staff", email: "staff@example.test" },
        role: "TUTOR",
        tutorId: "t1",
        expires: "2099-01-01T00:00:00Z",
      },
    });
    await tutorCaller.tutor.myPairings();
    expect(tutorFixture.findMany.mock.calls.at(-1)?.[0]).toMatchObject({
      where: {
        id: { notIn: superseded },
        tutorId: "t1",
        term: { active: true },
        ...expectedRoster,
      },
    });

    await tutorCaller.tutor.schedule();
    expect(tutorFixture.findMany.mock.calls.at(-1)?.[0]).toMatchObject({
      where: {
        id: { notIn: superseded },
        term: { active: true },
        scheduleConfirmed: true,
        ...expectedRoster,
      },
    });

    const groupFixture = mockRosterDb(superseded);
    await readPairingGroups(groupFixture.db, "t1");
    expect(groupFixture.findMany.mock.calls.at(-1)?.[0]).toMatchObject({
      where: {
        AND: [{ id: { notIn: superseded } }],
        tutorId: "t1",
        termId: "term-1",
        ...expectedRoster,
      },
    });
  });
});

describe("releaseDisbandedPairingReservations", () => {
  it("releases empty standalone pairings and completely empty groups while keeping partially-empty groups intact", async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 3 });
    const deleteMany = vi.fn().mockResolvedValue({ count: 1 });
    const findMany = vi
      .fn()
      .mockResolvedValueOnce([
        {
          id: "p-still-active",
          groupId: null,
          scheduleConfirmed: true,
          roomId: "r1",
          roomNeedsAssignment: false,
          roomShortageKey: null,
          tutees: [{ tuteeId: "s1" }],
        },
        {
          id: "p-standalone-empty",
          groupId: null,
          scheduleConfirmed: true,
          roomId: "r2",
          roomNeedsAssignment: false,
          roomShortageKey: null,
          tutees: [],
        },
        {
          id: "p-partial-empty",
          groupId: "g-partial",
          scheduleConfirmed: true,
          roomId: "r3",
          roomNeedsAssignment: false,
          roomShortageKey: null,
          tutees: [],
        },
        {
          id: "p-group-empty-a",
          groupId: "g-empty",
          scheduleConfirmed: true,
          roomId: "r4",
          roomNeedsAssignment: false,
          roomShortageKey: null,
          tutees: [],
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "p-partial-empty",
          groupId: "g-partial",
          scheduleConfirmed: true,
          roomId: "r3",
          roomNeedsAssignment: false,
          roomShortageKey: null,
          tutees: [],
        },
        {
          id: "p-partial-populated",
          groupId: "g-partial",
          scheduleConfirmed: true,
          roomId: "r3",
          roomNeedsAssignment: false,
          roomShortageKey: null,
          tutees: [{ tuteeId: "s2" }],
        },
        {
          id: "p-group-empty-a",
          groupId: "g-empty",
          scheduleConfirmed: true,
          roomId: "r4",
          roomNeedsAssignment: false,
          roomShortageKey: null,
          tutees: [],
        },
        {
          id: "p-group-empty-b",
          groupId: "g-empty",
          scheduleConfirmed: true,
          roomId: "r4",
          roomNeedsAssignment: false,
          roomShortageKey: null,
          tutees: [],
        },
      ]);
    const tx = {
      pairingExecutionSuccessor: { findMany: vi.fn().mockResolvedValue([]) },
      pairing: { findMany, updateMany },
      pairingGroup: { deleteMany },
    } as unknown as TransactionDb;

    const released = await releaseDisbandedPairingReservations(tx, [
      "p-still-active",
      "p-standalone-empty",
      "p-partial-empty",
      "p-group-empty-a",
    ]);

    expect(released).toEqual([
      "p-group-empty-a",
      "p-group-empty-b",
      "p-standalone-empty",
    ]);
    expect(updateMany.mock.calls.at(-1)?.[0]).toEqual({
      where: {
        id: {
          in: ["p-group-empty-a", "p-group-empty-b", "p-standalone-empty"],
        },
      },
      data: {
        groupId: null,
        scheduleConfirmed: false,
        roomId: null,
        roomNeedsAssignment: false,
        roomShortageKey: null,
        roomVersion: { increment: 1 },
      },
    });
    expect(deleteMany.mock.calls.at(-1)?.[0]).toEqual({
      where: { id: { in: ["g-empty"] }, pairings: { none: {} } },
    });
  });

  it("projects admin.dashboardSummary without inactiveTutees and strips private fields for observers", () => {
    const projected = projectManagementRead("admin.dashboardSummary", {
      pairingsCount: 6,
      activeTutees: 12,
      pendingTutees: 4,
      inactiveTutees: 150,
      recentSessions: [
        {
          id: "sess-1",
          date,
          tutorStatus: "PRESENT",
          shCount: 1,
          tutor: { englishName: "Alex", email: PRIVATE },
          pairing: { subject: "Math" },
          tutees: [
            {
              tuteeId: "tutee-1",
              tutee: { englishName: "Emma", email: PRIVATE },
            },
          ],
        },
      ],
    }) as Record<string, unknown>;

    expect(projected).toEqual({
      pairingsCount: 6,
      activeTutees: 12,
      pendingTutees: 4,
      recentSessions: [
        {
          id: "sess-1",
          date,
          tutorStatus: "PRESENT",
          shCount: 1,
          tutor: { englishName: "Alex", email: null },
          pairing: { subject: "Math" },
          tutees: [
            {
              tuteeId: "tutee-1",
              tutee: { englishName: "Emma", email: null },
            },
          ],
        },
      ],
    });
    expect("inactiveTutees" in projected).toBe(false);
    expect(JSON.stringify(projected)).not.toContain(PRIVATE);
  });
});
