import { describe, expect, it, vi } from "vitest";
import type { db as database } from "~/server/db";
import { resetRateLimitsForTest } from "~/server/rate-limit";
import { resetFullPeriodReportGuardForTest } from "./admin";

vi.mock("~/server/auth", () => ({ auth: async () => null }));
// No live database is instantiated, even if a local .env exists.
vi.mock("~/server/db", () => ({ db: {} }));

import { createCaller } from "~/server/api/root";
import {
  MAX_RETIREMENT_CHAIN_HOPS,
  PERIOD_REPORT_MAX_ROWS,
} from "~/server/period-report-helpers";

type Role = "HEAD" | "ADMIN" | "VIEWER";

const TERM_DATE = new Date("2026-09-01T00:00:00.000Z");

function createFixture(role: Role = "HEAD") {
  const actor = {
    id: "actor-1",
    role,
    name: "Report Reader",
    username: "reportreader",
    tutorId: null,
    tutorAccessRevoked: false,
    crewStatus: null,
    canTranslate: false,
    tuteeMember: false,
    studentId: null,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    emailVerifiedAt: TERM_DATE,
    mustChangePassword: false,
    sessionVersion: 0,
    historyAccessRevision: 1,
    schoolDeparture: null,
  };

  const mock = {
    user: {
      findUnique: vi.fn().mockResolvedValue(actor),
      findMany: vi.fn().mockResolvedValue([]),
    },
    term: {
      findFirst: vi.fn().mockResolvedValue({
        id: "term-q1",
        schoolYear: "26-27",
        quarter: "Q1",
        name: "26-27 Q1",
        active: true,
        createdAt: TERM_DATE,
      }),
      findMany: vi.fn().mockResolvedValue([
        {
          id: "term-q1",
          schoolYear: "26-27",
          quarter: "Q1",
          createdAt: TERM_DATE,
        },
      ]),
    },
    tutor: {
      findMany: vi
        .fn()
        .mockResolvedValue([
          { id: "tutor-1", englishName: "Tutor One", status: "ACTIVE" },
        ]),
    },
    tutee: {
      count: vi.fn().mockResolvedValue(0),
      findMany: vi.fn().mockResolvedValue([]),
    },
    disciplinaryCard: {
      count: vi.fn().mockResolvedValue(0),
      findMany: vi.fn().mockResolvedValue([]),
    },
    tutorMeeting: {
      count: vi.fn().mockResolvedValue(0),
      findMany: vi.fn().mockResolvedValue([]),
    },
    meetingAttendance: {
      groupBy: vi.fn().mockResolvedValue([]),
    },
    serviceHourAdjustment: {
      groupBy: vi.fn().mockResolvedValue([]),
      findMany: vi.fn().mockResolvedValue([]),
    },
    tutorApplication: {
      count: vi.fn().mockResolvedValue(0),
      findMany: vi.fn().mockResolvedValue([]),
    },
    tuteeRemovalRequest: {
      count: vi.fn().mockResolvedValue(0),
      findMany: vi.fn().mockResolvedValue([]),
    },
    tutorStatusRequest: {
      count: vi.fn().mockResolvedValue(0),
      findMany: vi.fn().mockResolvedValue([]),
    },
    patrol: {
      count: vi.fn().mockResolvedValue(0),
      groupBy: vi.fn().mockResolvedValue([]),
    },
    session: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    sessionFlag: {
      count: vi.fn().mockResolvedValue(0),
      findMany: vi.fn().mockResolvedValue([]),
    },
    historicalAcademicRecord: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    $queryRaw: vi.fn().mockResolvedValue([]),
  };

  const caller = createCaller({
    db: mock as unknown as typeof database,
    headers: new Headers(),
    session: {
      user: { id: actor.id, name: actor.name },
      role,
      tutorId: null,
      sessionVersion: 0,
      historyAccessRevision: actor.historyAccessRevision,
      expires: "2099-01-01T00:00:00.000Z",
    },
  });

  return { mock, caller };
}

describe("admin.periodReport query bounds and truncation metadata", () => {
  it("applies default PERIOD_REPORT_MAX_ROWS + 1 take and deterministic orderBy to every detailed and full findMany", async () => {
    const { caller, mock } = createFixture("HEAD");

    const report = await caller.admin.periodReport({
      schoolYear: "26-27",
      quarter: "Q1",
      depth: "full",
    });

    const expectedTake = PERIOD_REPORT_MAX_ROWS + 1;
    expect(mock.session.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        take: expectedTake,
        orderBy: [{ date: "desc" }, { createdAt: "desc" }, { id: "asc" }],
      }),
    );
    expect(mock.disciplinaryCard.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        take: expectedTake,
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      }),
    );
    expect(mock.tutorMeeting.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        take: expectedTake,
        orderBy: [{ date: "desc" }, { id: "asc" }],
      }),
    );
    expect(mock.serviceHourAdjustment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        take: expectedTake,
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      }),
    );
    expect(mock.sessionFlag.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        take: expectedTake,
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      }),
    );
    expect(mock.tutorApplication.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        take: expectedTake,
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      }),
    );
    expect(mock.tutee.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        take: expectedTake,
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      }),
    );
    expect(mock.tuteeRemovalRequest.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        take: expectedTake,
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      }),
    );
    expect(mock.tutorStatusRequest.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        take: expectedTake,
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      }),
    );
    expect(report.truncation).toEqual({
      limit: PERIOD_REPORT_MAX_ROWS,
      truncated: false,
      sections: {
        sessions: false,
        cards: false,
        meetings: false,
        adjustments: false,
        flags: false,
        applications: false,
        signups: false,
        removals: false,
        statusRequests: false,
      },
    });
  });

  it("rejects limit values above PERIOD_REPORT_MAX_ROWS or below 1", async () => {
    const { caller } = createFixture("VIEWER");
    await expect(
      caller.admin.periodReport({
        schoolYear: "26-27",
        depth: "detailed",
        limit: PERIOD_REPORT_MAX_ROWS + 1,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      caller.admin.periodReport({
        schoolYear: "26-27",
        depth: "detailed",
        limit: 0,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("caps detailed and full collections at limit, reports exact truncation flags, and preserves period-wide summary and meetingStats aggregates", async () => {
    const { caller, mock } = createFixture("HEAD");

    // SQL summary aggregates reflect all 3 sessions across the period even when capped to 2.
    mock.$queryRaw
      .mockResolvedValueOnce([{ tutorId: "tutor-1", sessions: 3, earned: 3 }])
      .mockResolvedValueOnce([
        { status: "PRESENT", count: 3, distinctTutees: 2 },
      ]);
    mock.disciplinaryCard.count.mockResolvedValue(3);
    mock.tutorMeeting.count.mockResolvedValue(3);
    mock.tutorApplication.count.mockResolvedValue(3);
    mock.tutee.count.mockResolvedValue(3);
    mock.tuteeRemovalRequest.count.mockResolvedValue(3);
    mock.tutorStatusRequest.count.mockResolvedValue(3);
    mock.sessionFlag.count.mockResolvedValue(3);

    const makeSession = (id: string, day: number) => ({
      id,
      mergeGroupId: null,
      createdAt: new Date(`2026-09-0${day}T10:00:00.000Z`),
      date: new Date(`2026-09-0${day}T00:00:00.000Z`),
      tutorStatus: "PRESENT",
      shCount: 1,
      comments: `Session ${id}`,
      tutor: { englishName: "Tutor One" },
      pairing: { subject: "Math" },
      tutees: [
        {
          tuteeId: "tutee-1",
          status: "PRESENT",
          tutee: { englishName: "Tutee One" },
        },
      ],
    });
    mock.session.findMany.mockResolvedValue([
      makeSession("s-3", 3),
      makeSession("s-2", 2),
      makeSession("s-1", 1),
    ]);
    mock.disciplinaryCard.findMany.mockResolvedValue(
      ["c-3", "c-2", "c-1"].map((id) => ({
        id,
        createdAt: TERM_DATE,
        color: "YELLOW",
        source: "TUTOR",
        reviewStatus: "PENDING",
        reason: `Reason ${id}`,
        tutee: { englishName: "Tutee One" },
        issuedByTutor: { englishName: "Tutor One" },
      })),
    );
    mock.tutorMeeting.findMany.mockResolvedValue([
      {
        id: "m-3",
        title: "Meeting 3",
        date: new Date("2026-09-15T00:00:00.000Z"),
      },
      {
        id: "m-2",
        title: "Meeting 2",
        date: new Date("2026-09-08T00:00:00.000Z"),
      },
      {
        id: "m-1",
        title: "Meeting 1",
        date: new Date("2026-09-01T00:00:00.000Z"),
      },
    ]);
    // Period-wide meetingStats comes from DB-level groupBy (all 3 meetings), while
    // per-meeting counts query only the 2 bounded meetings.
    mock.meetingAttendance.groupBy.mockImplementation(
      ({ by }: { by: string[] }) => {
        if (by.includes("tutorId")) {
          return Promise.resolve([
            { tutorId: "tutor-1", status: "PRESENT", _count: { _all: 3 } },
          ]);
        }
        return Promise.resolve([
          { meetingId: "m-3", status: "PRESENT", _count: { _all: 1 } },
          { meetingId: "m-2", status: "EXCUSED_ABSENT", _count: { _all: 1 } },
        ]);
      },
    );
    mock.serviceHourAdjustment.findMany.mockResolvedValue(
      ["adj-3", "adj-2", "adj-1"].map((id) => ({
        id,
        createdAt: TERM_DATE,
        type: "EXTRA",
        amount: 0.5,
        reason: `Extra ${id}`,
        tutor: { englishName: "Tutor One" },
      })),
    );
    mock.sessionFlag.findMany.mockResolvedValue(
      ["f-3", "f-2", "f-1"].map((id) => ({
        id,
        createdAt: TERM_DATE,
        expected: 2,
        observed: 0,
        state: "PENDING",
        tutor: { englishName: "Tutor One" },
        session: { date: TERM_DATE, pairing: { subject: "Math" } },
      })),
    );
    mock.tutorApplication.findMany.mockResolvedValue(
      ["app-3", "app-2", "app-1"].map((id) => ({
        id,
        createdAt: TERM_DATE,
        name: `Applicant ${id}`,
        status: "PENDING",
        email: `${id}@example.test`,
        preferredContact: null,
      })),
    );
    mock.tutee.findMany.mockResolvedValue(
      ["t-3", "t-2", "t-1"].map((id) => ({
        id,
        createdAt: TERM_DATE,
        englishName: `Tutee ${id}`,
        gradeLevel: "10",
        status: "ACTIVE",
        email: `${id}@example.test`,
        phone: null,
        preferredContact: null,
        firstChoice: { name: "Math" },
        secondChoice: null,
      })),
    );
    mock.tuteeRemovalRequest.findMany.mockResolvedValue(
      ["rem-3", "rem-2", "rem-1"].map((id) => ({
        id,
        createdAt: TERM_DATE,
        kind: "VOLUNTARY",
        state: "PENDING",
        tutee: { englishName: "Tutee One" },
      })),
    );
    mock.tutorStatusRequest.findMany.mockResolvedValue(
      ["sr-3", "sr-2", "sr-1"].map((id) => ({
        id,
        createdAt: TERM_DATE,
        kind: "OPT_OUT",
        state: "PENDING",
        tutor: { englishName: "Tutor One" },
      })),
    );

    const report = await caller.admin.periodReport({
      schoolYear: "26-27",
      quarter: "Q1",
      depth: "full",
      limit: 2,
    });

    // Headline summary and period-wide meetingStats stay exact across all 3 records.
    expect(report.summary.sessions).toBe(3);
    expect(report.summary.counts.cards).toBe(3);
    expect(report.summary.counts.meetings).toBe(3);
    expect(report.summary.counts.signups).toBe(3);
    expect(report.meetingStats).toEqual([
      {
        tutorId: "tutor-1",
        tutor: "Tutor One",
        present: 3,
        excused: 0,
        unexcused: 0,
      },
    ]);

    // Every detailed/full array is capped at limit = 2.
    expect(report.sessions.map((s) => s.id)).toEqual(["s-3", "s-2"]);
    expect(report.cards.map((c) => c.id)).toEqual(["c-3", "c-2"]);
    expect(report.meetings).toEqual([
      {
        id: "m-3",
        title: "Meeting 3",
        date: new Date("2026-09-15T00:00:00.000Z"),
        present: 1,
        excused: 0,
        unexcused: 0,
      },
      {
        id: "m-2",
        title: "Meeting 2",
        date: new Date("2026-09-08T00:00:00.000Z"),
        present: 0,
        excused: 1,
        unexcused: 0,
      },
    ]);
    expect(report.adjustments.map((a) => a.id)).toEqual(["adj-3", "adj-2"]);
    expect(report.flags.map((f) => f.id)).toEqual(["f-3", "f-2"]);
    expect(report.applications.map((a) => a.id)).toEqual(["app-3", "app-2"]);
    expect(report.signups.map((s) => s.id)).toEqual(["t-3", "t-2"]);
    expect(report.removals.map((r) => r.id)).toEqual(["rem-3", "rem-2"]);
    expect(report.statusRequests.map((r) => r.id)).toEqual(["sr-3", "sr-2"]);

    // Historical academic lookup is bounded to only the 2 kept signups.
    expect(mock.historicalAcademicRecord.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: { in: ["legacy-tutee:t-3", "legacy-tutee:t-2"] },
        },
      }),
    );

    expect(report.truncation).toEqual({
      limit: 2,
      truncated: true,
      sections: {
        sessions: true,
        cards: true,
        meetings: true,
        adjustments: true,
        flags: true,
        applications: true,
        signups: true,
        removals: true,
        statusRequests: true,
      },
    });
  });

  it("keeps a combined mergeGroupId session block whole when the row cap lands on its boundary", async () => {
    const { caller, mock } = createFixture("HEAD");
    mock.$queryRaw
      .mockResolvedValueOnce([{ tutorId: "tutor-1", sessions: 1, earned: 1.5 }])
      .mockResolvedValueOnce([
        { status: "PRESENT", count: 2, distinctTutees: 2 },
      ]);

    const primary = {
      id: "sess-a",
      mergeGroupId: "sess-a",
      createdAt: new Date("2026-09-10T10:00:00.000Z"),
      date: new Date("2026-09-10T00:00:00.000Z"),
      tutorStatus: "PRESENT",
      shCount: 1.5,
      comments: "Combined block",
      tutor: { englishName: "Tutor One" },
      pairing: { subject: "Math" },
      tutees: [
        { tuteeId: "t1", status: "PRESENT", tutee: { englishName: "Alice" } },
      ],
    };
    const sibling = {
      id: "sess-b",
      mergeGroupId: "sess-a",
      createdAt: new Date("2026-09-10T10:00:00.000Z"),
      date: new Date("2026-09-10T00:00:00.000Z"),
      tutorStatus: "PRESENT",
      shCount: 0,
      comments: null,
      tutor: { englishName: "Tutor One" },
      pairing: { subject: "Physics" },
      tutees: [
        { tuteeId: "t2", status: "PRESENT", tutee: { englishName: "Bob" } },
      ],
    };

    mock.session.findMany
      .mockResolvedValueOnce([primary, sibling])
      .mockResolvedValueOnce([sibling]);

    const report = await caller.admin.periodReport({
      schoolYear: "26-27",
      quarter: "Q1",
      depth: "detailed",
      limit: 1,
    });

    expect(report.sessions).toHaveLength(1);
    expect(report.sessions[0]).toMatchObject({
      id: "sess-a",
      subject: "Math + Physics",
      shCount: 1.5,
      tutees: [
        { name: "Alice", status: "PRESENT" },
        { name: "Bob", status: "PRESENT" },
      ],
    });
    // Because the single consolidated block accounts for summary.sessions === 1, it is not truncated.
    expect(report.truncation.sections.sessions).toBe(false);
    expect(mock.session.findMany.mock.calls[1]?.[0]).toMatchObject({
      take: 2,
      where: {
        mergeGroupId: { in: ["sess-a"] },
        id: { notIn: ["sess-a"] },
      },
    });
  });

  it("flags sessions truncation when boundary-sibling completion itself hits the rowLimit cap", async () => {
    const { caller, mock } = createFixture("HEAD");
    mock.$queryRaw
      .mockResolvedValueOnce([{ tutorId: "tutor-1", sessions: 1, earned: 1.5 }])
      .mockResolvedValueOnce([
        { status: "PRESENT", count: 3, distinctTutees: 3 },
      ]);

    const makeSibling = (id: string, subject: string, shCount: number) => ({
      id,
      mergeGroupId: "sess-a",
      createdAt: new Date("2026-09-10T10:00:00.000Z"),
      date: new Date("2026-09-10T00:00:00.000Z"),
      tutorStatus: "PRESENT",
      shCount,
      comments: shCount > 0 ? "Combined block" : null,
      tutor: { englishName: "Tutor One" },
      pairing: { subject },
      tutees: [
        {
          tuteeId: `t-${id}`,
          status: "PRESENT",
          tutee: { englishName: `Student ${id}` },
        },
      ],
    });

    const s1 = makeSibling("sess-a", "Math", 1.5);
    const s2 = makeSibling("sess-b", "Physics", 0);
    const s3 = makeSibling("sess-c", "Chemistry", 0);

    // limit = 1 -> queryTake = 2: first query returns [s1, s2], boundary query returns [s2, s3] (overflow > 1).
    mock.session.findMany
      .mockResolvedValueOnce([s1, s2])
      .mockResolvedValueOnce([s2, s3]);

    const report = await caller.admin.periodReport({
      schoolYear: "26-27",
      quarter: "Q1",
      depth: "detailed",
      limit: 1,
    });

    // Even though consolidatedSessions.length === 1 === summary.sessions, s3 was truncated
    // by the boundary sibling cap so truncation.sections.sessions must still report true.
    expect(report.sessions).toHaveLength(1);
    expect(report.truncation.truncated).toBe(true);
    expect(report.truncation.sections.sessions).toBe(true);
  });

  it("completes interleaved boundary-date mergeGroupId blocks using a bounded take and scoped notIn", async () => {
    const { caller, mock } = createFixture("HEAD");
    mock.$queryRaw
      .mockResolvedValueOnce([{ tutorId: "tutor-1", sessions: 4, earned: 4.5 }])
      .mockResolvedValueOnce([
        { status: "PRESENT", count: 4, distinctTutees: 3 },
      ]);

    const newerDay = {
      id: "sess-newer",
      mergeGroupId: "mg-newer",
      createdAt: new Date("2026-09-12T10:00:00.000Z"),
      date: new Date("2026-09-12T00:00:00.000Z"),
      tutorStatus: "PRESENT",
      shCount: 1,
      comments: "Newer day block (already complete)",
      tutor: { englishName: "Tutor One" },
      pairing: { subject: "Chemistry" },
      tutees: [
        { tuteeId: "t0", status: "PRESENT", tutee: { englishName: "Zoe" } },
      ],
    };
    const secondary = {
      id: "mg1-secondary",
      mergeGroupId: "mg1-primary",
      createdAt: new Date("2026-09-10T10:00:02.000Z"),
      date: new Date("2026-09-10T00:00:00.000Z"),
      tutorStatus: "PRESENT",
      shCount: 0,
      comments: null,
      tutor: { englishName: "Tutor One" },
      pairing: { subject: "Physics" },
      tutees: [
        { tuteeId: "t2", status: "PRESENT", tutee: { englishName: "Bob" } },
      ],
    };
    const interleaved = {
      id: "other-session",
      mergeGroupId: null,
      createdAt: new Date("2026-09-10T10:00:01.000Z"),
      date: new Date("2026-09-10T00:00:00.000Z"),
      tutorStatus: "PRESENT",
      shCount: 1,
      comments: "Interleaved standalone session",
      tutor: { englishName: "Tutor One" },
      pairing: { subject: "Biology" },
      tutees: [
        { tuteeId: "t3", status: "PRESENT", tutee: { englishName: "Cara" } },
      ],
    };
    const primary = {
      id: "mg1-primary",
      mergeGroupId: "mg1-primary",
      createdAt: new Date("2026-09-10T10:00:00.000Z"),
      date: new Date("2026-09-10T00:00:00.000Z"),
      tutorStatus: "PRESENT",
      shCount: 1.5,
      comments: "Primary combined row",
      tutor: { englishName: "Tutor One" },
      pairing: { subject: "Math" },
      tutees: [
        { tuteeId: "t1", status: "PRESENT", tutee: { englishName: "Alice" } },
      ],
    };

    // With limit = 3, take = 4 returns [newerDay, secondary, interleaved, primary].
    // The boundary row is `other-session` (mergeGroupId: null), interleaved before `mg1-primary`.
    mock.session.findMany
      .mockResolvedValueOnce([newerDay, secondary, interleaved, primary])
      .mockResolvedValueOnce([primary]);

    const report = await caller.admin.periodReport({
      schoolYear: "26-27",
      quarter: "Q1",
      depth: "detailed",
      limit: 3,
    });

    // Sibling completion must only inspect boundary-date mergeGroupIds (NOT mg-newer),
    // scope notIn to loaded IDs inside those candidate groups (NOT sess-newer or other-session),
    // and enforce an explicit take: rowLimit + 1 sentinel cap.
    expect(mock.session.findMany.mock.calls[1]?.[0]).toMatchObject({
      take: 4,
      orderBy: [{ id: "asc" }],
      where: {
        mergeGroupId: { in: ["mg1-primary"] },
        id: { notIn: ["mg1-secondary"] },
      },
    });

    const combined = report.sessions.find((s) => s.id === "mg1-primary");
    expect(combined).toMatchObject({
      id: "mg1-primary",
      subject: "Math + Physics",
      shCount: 1.5,
      tutees: [
        { name: "Alice", status: "PRESENT" },
        { name: "Bob", status: "PRESENT" },
      ],
    });
    expect(report.truncation.sections.sessions).toBe(true);
  });
});

describe("admin.periodReport crewStats merge-chain folding", () => {
  it("folds multi-hop (2-hop and 3-hop) User.mergedIntoId chains into the surviving canonical user", async () => {
    const { caller, mock } = createFixture("HEAD");

    const usersById = new Map([
      [
        "crew-surv",
        {
          id: "crew-surv",
          name: "Canonical Crew",
          username: "canonical",
          mergedIntoId: null,
          recoveryVoidedAt: null,
        },
      ],
      [
        "crew-hop1",
        {
          id: "crew-hop1",
          name: "Old Login 1",
          username: "old1",
          mergedIntoId: "crew-surv",
          recoveryVoidedAt: null,
        },
      ],
      [
        "crew-hop2",
        {
          id: "crew-hop2",
          name: "Old Login 2",
          username: "old2",
          mergedIntoId: "crew-hop1",
          recoveryVoidedAt: null,
        },
      ],
      [
        "crew-hop3",
        {
          id: "crew-hop3",
          name: "Old Login 3",
          username: "old3",
          mergedIntoId: "crew-hop2",
          recoveryVoidedAt: null,
        },
      ],
      [
        "crew-only-retired-survivor",
        {
          id: "crew-only-retired-survivor",
          name: "Zero-Patrol Survivor",
          username: "survivor2",
          mergedIntoId: null,
          recoveryVoidedAt: null,
        },
      ],
      [
        "crew-only-retired-old",
        {
          id: "crew-only-retired-old",
          name: "Retired Two-Hop Mid",
          username: "retiredmid",
          mergedIntoId: "crew-only-retired-survivor",
          recoveryVoidedAt: null,
        },
      ],
      [
        "crew-only-retired-oldest",
        {
          id: "crew-only-retired-oldest",
          name: "Retired Two-Hop Leaf",
          username: "retiredleaf",
          mergedIntoId: "crew-only-retired-old",
          recoveryVoidedAt: null,
        },
      ],
    ]);

    mock.patrol.count.mockResolvedValue(8);
    mock.patrol.groupBy.mockResolvedValue([
      { crewUserId: "crew-surv", _count: { _all: 1 }, _sum: { hours: 0.5 } },
      { crewUserId: "crew-hop1", _count: { _all: 2 }, _sum: { hours: 1.0 } },
      { crewUserId: "crew-hop3", _count: { _all: 3 }, _sum: { hours: 1.5 } },
      // Survivor itself had 0 patrols in the period; patrols came only from 2-hop retired leaf.
      {
        crewUserId: "crew-only-retired-oldest",
        _count: { _all: 2 },
        _sum: { hours: 1.0 },
      },
    ]);
    mock.user.findMany.mockImplementation(
      ({ where }: { where: { id: { in: string[] } } }) =>
        Promise.resolve(
          where.id.in
            .map((id) => usersById.get(id))
            .filter((row): row is NonNullable<typeof row> => Boolean(row)),
        ),
    );

    const report = await caller.admin.periodReport({
      schoolYear: "26-27",
      quarter: "Q1",
      depth: "detailed",
    });

    expect(report.crewStats).toEqual([
      {
        userId: "crew-surv",
        member: "Canonical Crew",
        patrols: 6,
        hours: 3.0,
      },
      {
        userId: "crew-only-retired-survivor",
        member: "Zero-Patrol Survivor",
        patrols: 2,
        hours: 1.0,
      },
    ]);
    expect(report.summary.counts.patrols).toBe(8);
  });

  it("handles cycles and recoveryVoidedAt accounts safely without infinite loops or misattribution", async () => {
    const { caller, mock } = createFixture("HEAD");

    const usersById = new Map([
      [
        "cyc-a",
        {
          id: "cyc-a",
          name: "Cycle A",
          username: "cyca",
          mergedIntoId: "cyc-b",
          recoveryVoidedAt: null,
        },
      ],
      [
        "cyc-b",
        {
          id: "cyc-b",
          name: "Cycle B",
          username: "cycb",
          mergedIntoId: "cyc-a",
          recoveryVoidedAt: null,
        },
      ],
      [
        "voided-src",
        {
          id: "voided-src",
          name: "Voided Source",
          username: "voidsrc",
          mergedIntoId: "live-target",
          recoveryVoidedAt: TERM_DATE,
        },
      ],
      [
        "live-target",
        {
          id: "live-target",
          name: "Live Target",
          username: "livetarget",
          mergedIntoId: null,
          recoveryVoidedAt: null,
        },
      ],
      [
        "retired-into-voided",
        {
          id: "retired-into-voided",
          name: "Retired Into Voided",
          username: "retvoid",
          mergedIntoId: "voided-target",
          recoveryVoidedAt: null,
        },
      ],
      [
        "voided-target",
        {
          id: "voided-target",
          name: "Voided Target",
          username: "voidtarget",
          mergedIntoId: null,
          recoveryVoidedAt: TERM_DATE,
        },
      ],
    ]);

    mock.patrol.count.mockResolvedValue(4);
    mock.patrol.groupBy.mockResolvedValue([
      { crewUserId: "cyc-a", _count: { _all: 1 }, _sum: { hours: 0.5 } },
      { crewUserId: "voided-src", _count: { _all: 1 }, _sum: { hours: 0.5 } },
      { crewUserId: "live-target", _count: { _all: 1 }, _sum: { hours: 0.5 } },
      {
        crewUserId: "retired-into-voided",
        _count: { _all: 1 },
        _sum: { hours: 0.5 },
      },
    ]);
    mock.user.findMany.mockImplementation(
      ({ where }: { where: { id: { in: string[] } } }) =>
        Promise.resolve(
          where.id.in
            .map((id) => usersById.get(id))
            .filter((row): row is NonNullable<typeof row> => Boolean(row)),
        ),
    );

    const report = await caller.admin.periodReport({
      schoolYear: "26-27",
      quarter: "Q1",
      depth: "detailed",
    });

    // Cycle and voided-lineage patrols remain attributed to their original rows;
    // nothing is dropped and nothing is folded into or out of a voided account.
    expect(report.crewStats).toEqual([
      { userId: "cyc-a", member: "Cycle A", patrols: 1, hours: 0.5 },
      { userId: "live-target", member: "Live Target", patrols: 1, hours: 0.5 },
      {
        userId: "retired-into-voided",
        member: "Retired Into Voided",
        patrols: 1,
        hours: 0.5,
      },
      {
        userId: "voided-src",
        member: "Voided Source",
        patrols: 1,
        hours: 0.5,
      },
    ]);
    expect(mock.user.findMany.mock.calls.length).toBeLessThanOrEqual(
      MAX_RETIREMENT_CHAIN_HOPS + 1,
    );
  });

  it("preserves VIEWER observer projection and PII masking while folding crewStats", async () => {
    const { caller, mock } = createFixture("VIEWER");

    mock.patrol.count.mockResolvedValue(3);
    mock.patrol.groupBy.mockResolvedValue([
      { crewUserId: "old-crew", _count: { _all: 2 }, _sum: { hours: 1.0 } },
      { crewUserId: "live-crew", _count: { _all: 1 }, _sum: { hours: 0.5 } },
    ]);
    mock.user.findMany.mockResolvedValue([
      {
        id: "old-crew",
        name: "Old Crew",
        username: "oldcrew",
        mergedIntoId: "live-crew",
        recoveryVoidedAt: null,
      },
      {
        id: "live-crew",
        name: "Live Crew",
        username: "livecrew",
        mergedIntoId: null,
        recoveryVoidedAt: null,
      },
    ]);
    mock.session.findMany.mockResolvedValue([
      {
        id: "s-1",
        mergeGroupId: null,
        createdAt: TERM_DATE,
        date: TERM_DATE,
        tutorStatus: "PRESENT",
        shCount: 1,
        comments: "PRIVATE_SESSION_NOTE",
        tutor: { englishName: "Tutor One" },
        pairing: { subject: "Math" },
        tutees: [],
      },
    ]);

    const report = await caller.admin.periodReport({
      schoolYear: "26-27",
      quarter: "Q1",
      depth: "detailed",
      maskPii: false,
    });

    expect(report.scope.masked).toBe(true);
    expect(report.sessions[0]?.comments).toBeNull();
    expect(JSON.stringify(report)).not.toContain("PRIVATE_SESSION_NOTE");
    expect(report.crewStats).toEqual([
      { userId: "live-crew", member: "Live Crew", patrols: 3, hours: 1.5 },
    ]);
    // Observer read-model projection must preserve truncation metadata rather than stripping it.
    expect(report.truncation).toEqual({
      limit: PERIOD_REPORT_MAX_ROWS,
      truncated: false,
      sections: {
        sessions: false,
        cards: false,
        meetings: false,
        adjustments: false,
        flags: false,
        applications: false,
        signups: false,
        removals: false,
        statusRequests: false,
      },
    });
  });

  it("preserves phone alongside short preferredContact in unmasked signup reports while masking for observers", async () => {
    const signupRow = {
      id: "t-phone",
      createdAt: TERM_DATE,
      englishName: "Phone Tutee",
      gradeLevel: "10",
      status: "ACTIVE",
      email: "phone@example.test",
      phone: "555-123-4567",
      preferredContact: "text me",
      firstChoice: { name: "Math" },
      secondChoice: null,
    };

    const { caller: staffCaller, mock: staffMock } = createFixture("ADMIN");
    staffMock.tutee.findMany.mockResolvedValue([signupRow]);
    const staffReport = await staffCaller.admin.periodReport({
      schoolYear: "26-27",
      quarter: "Q1",
      depth: "full",
      maskPii: false,
    });
    expect(staffReport.signups[0]?.contact).toBe("text me (555-123-4567)");

    const { caller: observerCaller, mock: observerMock } =
      createFixture("VIEWER");
    observerMock.tutee.findMany.mockResolvedValue([signupRow]);
    const observerReport = await observerCaller.admin.periodReport({
      schoolYear: "26-27",
      quarter: "Q1",
      depth: "full",
      maskPii: false,
    });
    expect(observerReport.signups[0]?.contact).toBeNull();
  });

  it("enforces the 2-slot concurrency guard and 10/15min rate limit on full periodReport while keeping summary reads fast", async () => {
    resetRateLimitsForTest();
    resetFullPeriodReportGuardForTest();
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const gate1 = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const gate2 = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });

    const f1 = createFixture("ADMIN");
    const f2 = createFixture("ADMIN");
    const f3 = createFixture("ADMIN");
    const fSummary = createFixture("ADMIN");
    f1.mock.term.findFirst.mockImplementation(async () => {
      await gate1;
      return {
        id: "term-q1",
        schoolYear: "26-27",
        quarter: "Q1",
        name: "26-27 Q1",
        active: true,
        createdAt: TERM_DATE,
      };
    });
    f2.mock.term.findFirst.mockImplementation(async () => {
      await gate2;
      return {
        id: "term-q1",
        schoolYear: "26-27",
        quarter: "Q1",
        name: "26-27 Q1",
        active: true,
        createdAt: TERM_DATE,
      };
    });

    const p1 = f1.caller.admin.periodReport({
      schoolYear: "26-27",
      quarter: "Q1",
      depth: "full",
    });
    const p2 = f2.caller.admin.periodReport({
      schoolYear: "26-27",
      quarter: "Q1",
      depth: "full",
    });
    // Wait a tick so both enter the full-report guard.
    await new Promise((r) => setTimeout(r, 20));

    // 3rd concurrent full report is rejected with TOO_MANY_REQUESTS.
    await expect(
      f3.caller.admin.periodReport({
        schoolYear: "26-27",
        quarter: "Q1",
        depth: "full",
      }),
    ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });

    // Summary reads are unaffected while full slots are saturated.
    await expect(
      fSummary.caller.admin.periodReport({
        schoolYear: "26-27",
        quarter: "Q1",
        depth: "summary",
      }),
    ).resolves.toBeDefined();

    releaseFirst();
    releaseSecond();
    await Promise.all([p1, p2]);

    // Exhaust the remaining 8 calls in the 10 / 15 min per-user window, then assert the 11th rejects.
    const fRate = createFixture("ADMIN");
    for (let i = 0; i < 8; i++) {
      await fRate.caller.admin.periodReport({
        schoolYear: "26-27",
        quarter: "Q1",
        depth: "full",
      });
    }
    await expect(
      fRate.caller.admin.periodReport({
        schoolYear: "26-27",
        quarter: "Q1",
        depth: "full",
      }),
    ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  });
});
