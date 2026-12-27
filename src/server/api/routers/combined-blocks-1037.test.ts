import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
import type { db as database } from "~/server/db";

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/db", () => ({ db: {} }));

const { notifyAdminsMock } = vi.hoisted(() => ({
  notifyAdminsMock: vi.fn(async () => undefined),
}));

vi.mock("~/server/notifications/create", () => ({
  notifyAdmins: notifyAdminsMock,
  notifyUsers: vi.fn(async () => undefined),
}));

import { createCaller } from "~/server/api/root";

function makeProtectedUser(role: string, userId = "user-1") {
  return {
    id: userId,
    role,
    tutorId: null,
    tuteeId: role === "STUDENT" ? "tutee-1" : null,
    canTranslate: false,
    crewStatus: null,
    tuteeMember: role === "STUDENT",
    studentId: role === "STUDENT" ? "tutee-1" : null,
    suspendedAt: null,
    name: "Test User",
    username: "testuser",
    mergedIntoId: null,
    recoveryVoidedAt: null,
    schoolDepartedAt: null,
    departureObserver: false,
    historyAccessRevision: 0,
  };
}

function makeSession(role: string, userId = "user-1"): Session {
  return {
    user: { id: userId, name: "Test User", email: "test@example.edu" },
    role,
    tutorId: null,
    tuteeId: "tutee-1",
    expires: "2099-01-01T00:00:00.000Z",
  } as unknown as Session;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("admin.tuteeStats combined mergeGroupId deduplication (#1037)", () => {
  it("deduplicates combined blocks on the SQL path using DISTINCT ON (COALESCE(mergeGroupId, id), tuteeId)", async () => {
    const queryRaw = vi.fn(async (parts: TemplateStringsArray) => {
      const sql = parts.join("?");
      expect(sql).toContain('DISTINCT ON (COALESCE(s."mergeGroupId", s.id), st."tuteeId")');
      expect(sql).toContain('(s."mergeGroupId" IS NULL OR s."mergeGroupId" = s.id) DESC');
      return [
        { tuteeId: "tutee-1", status: "PRESENT", count: 1 },
        { tuteeId: "tutee-2", status: "EXCUSED_ABSENT", count: 1 },
      ];
    });
    const db = {
      user: { findUnique: vi.fn(async () => makeProtectedUser("ADMIN")) },
      $queryRaw: queryRaw,
      disciplinaryCard: { groupBy: vi.fn(async () => []) },
      tutee: { findMany: vi.fn(async () => []) },
    } as unknown as typeof database;

    const caller = createCaller({
      db,
      session: makeSession("ADMIN"),
      headers: new Headers(),
    });
    const result = await caller.admin.tuteeStats();

    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(result["tutee-1"]).toMatchObject({
      sessions: 1,
      present: 1,
      excused: 0,
      unexcused: 0,
    });
    expect(result["tutee-2"]).toMatchObject({
      sessions: 1,
      present: 0,
      excused: 1,
      unexcused: 0,
    });
  });

  it("deduplicates multi-subject combined blocks on the JS fallback path with primary-status precedence", async () => {
    const db = {
      user: { findUnique: vi.fn(async () => makeProtectedUser("ADMIN")) },
      sessionTutee: {
        findMany: vi.fn(async () => [
          // Sibling row listed first with conflicting status — primary must win
          {
            tuteeId: "tutee-1",
            status: "UNEXCUSED_ABSENT",
            session: { id: "s-sib", mergeGroupId: "s-primary" },
          },
          {
            tuteeId: "tutee-1",
            status: "PRESENT",
            session: { id: "s-primary", mergeGroupId: "s-primary" },
          },
          // Distinct tutee on sibling row only — still counted once
          {
            tuteeId: "tutee-2",
            status: "EXCUSED_ABSENT",
            session: { id: "s-sib", mergeGroupId: "s-primary" },
          },
          // Standalone session
          {
            tuteeId: "tutee-1",
            status: "UNEXCUSED_ABSENT",
            session: { id: "s-solo", mergeGroupId: null },
          },
        ]),
      },
      disciplinaryCard: { groupBy: vi.fn(async () => []) },
      tutee: { findMany: vi.fn(async () => []) },
    } as unknown as typeof database;

    const caller = createCaller({
      db,
      session: makeSession("ADMIN"),
      headers: new Headers(),
    });
    const result = await caller.admin.tuteeStats();

    expect(result["tutee-1"]).toMatchObject({
      sessions: 2,
      present: 1,
      excused: 0,
      unexcused: 1,
    });
    expect(result["tutee-2"]).toMatchObject({
      sessions: 1,
      present: 0,
      excused: 1,
      unexcused: 0,
    });
  });
});

describe("student.me, student.feedback & fetchFeedbackPage combined blocks (#1037)", () => {
  function makeStudentTx(overrides: Record<string, unknown> = {}) {
    const userRow = {
      id: "user-1",
      name: "Emma Student",
      email: "emma@example.edu",
      tuteeId: "tutee-1",
      studentId: "tutee-1",
      mergedIntoId: null,
      recoveryVoidedAt: null,
      historyAccessRevision: 0,
      tutee: {
        id: "tutee-1",
        englishName: "Emma Student",
        pairings: [],
      },
      mergedFrom: [],
      retainedParticipants: [],
      studentProfile: null,
    };
    return {
      user: {
        findUnique: vi.fn(async () => userRow),
        findUniqueOrThrow: vi.fn(async () => userRow),
      },
      retiredHistoryOwnership: {
        findMany: vi.fn(async () => []),
      },
      studentProfileOwnership: {
        findMany: vi.fn(async () => [{ tuteeId: "tutee-1" }]),
      },
      tutee: {
        findUnique: vi.fn(async () => ({
          id: "tutee-1",
          englishName: "Emma Student",
          status: "ACTIVE",
          pairings: [],
        })),
        findMany: vi.fn(async () => [
          { id: "tutee-1", englishName: "Emma Student", status: "ACTIVE" },
        ]),
      },
      pairing: { findMany: vi.fn(async () => []) },
      pairingTransfer: { findMany: vi.fn(async () => []) },
      sessionTutee: { findMany: vi.fn(async () => []) },
      disciplinaryCard: { findMany: vi.fn(async () => []) },
      studentAppeal: { findMany: vi.fn(async () => []) },
      studentFeedback: {
        findMany: vi.fn(async () => []),
        findUnique: vi.fn(async () => null),
        upsert: vi.fn(async () => ({ id: "fb-1" })),
        deleteMany: vi.fn(async () => ({ count: 0 })),
      },
      programSettings: {
        findUnique: vi.fn(async () => ({ id: "program", timeZone: "Asia/Shanghai" })),
      },
      schoolCalendarDay: { findMany: vi.fn(async () => []) },
      ...overrides,
    };
  }

  it("paginates 21 distinct blocks (40+ raw rows) cleanly on the JS fallback path and attaches legacy sibling feedback", async () => {
    const rawRows: {
      tuteeId: string;
      status: string;
      session: {
        id: string;
        mergeGroupId: string | null;
        date: Date;
        pairing: { subject: string };
      };
    }[] = [];
    for (let i = 0; i < 21; i++) {
      const date = new Date(Date.UTC(2026, 9, 25 - i));
      const blockId = `blk-${String(i).padStart(2, "0")}`;
      rawRows.push({
        tuteeId: "tutee-1",
        status: "PRESENT",
        session: {
          id: blockId,
          mergeGroupId: i < 20 ? blockId : null,
          date,
          pairing: { subject: "Math" },
        },
      });
      if (i < 20) {
        rawRows.push({
          tuteeId: "tutee-1",
          status: "PRESENT",
          session: {
            id: `${blockId}-sib`,
            mergeGroupId: blockId,
            date,
            pairing: { subject: "Physics" },
          },
        });
      }
    }

    const legacySiblingFeedback = {
      id: "fb-legacy",
      studentId: "tutee-1",
      sessionId: "blk-00-sib",
      rating: 5,
      body: "Great combined session",
      createdAt: new Date("2026-10-26T00:00:00Z"),
      updatedAt: new Date("2026-10-26T00:00:00Z"),
    };

    const tx = makeStudentTx({
      sessionTutee: { findMany: vi.fn(async () => rawRows) },
      studentFeedback: {
        findMany: vi.fn(async () => [legacySiblingFeedback]),
      },
    });
    const db = {
      user: { findUnique: vi.fn(async () => makeProtectedUser("STUDENT")) },
      auditLog: { create: vi.fn(async () => ({})) },
      $transaction: vi.fn(async (work: (c: unknown) => Promise<unknown>) =>
        work(tx),
      ),
    } as unknown as typeof database;

    const caller = createCaller({
      db,
      session: makeSession("STUDENT"),
      headers: new Headers(),
    });

    const page0 = await caller.student.me({ page: 0 });
    expect(page0.sessions).toHaveLength(20);
    expect(page0.sessionsMore).toBe(true);
    expect(page0.sessions[0]).toMatchObject({
      status: "PRESENT",
      session: {
        id: "blk-00",
        pairing: { subject: "Math + Physics" },
      },
      feedback: legacySiblingFeedback,
    });

    const page1 = await caller.student.me({ page: 1 });
    expect(page1.sessions).toHaveLength(1);
    expect(page1.sessionsMore).toBe(false);
    expect(page1.sessions[0]!.session.id).toBe("blk-20");
  });

  it("paginates distinct blocks on the SQL path and preserves sibling-only tutee session.id", async () => {
    const queryRaw = vi.fn(async () => [{ blockKey: "blk-1" }]);
    const tx = makeStudentTx({
      $queryRaw: queryRaw,
      sessionTutee: {
        findMany: vi.fn(async () => [
          // Tutee only appears on sibling session of blk-1
          {
            tuteeId: "tutee-1",
            status: "PRESENT",
            session: {
              id: "blk-1-sib",
              mergeGroupId: "blk-1",
              date: new Date("2026-10-20T00:00:00Z"),
              pairing: { subject: "Chemistry" },
            },
          },
        ]),
      },
    });
    const db = {
      user: { findUnique: vi.fn(async () => makeProtectedUser("STUDENT")) },
      auditLog: { create: vi.fn(async () => ({})) },
      $transaction: vi.fn(async (work: (c: unknown) => Promise<unknown>) =>
        work(tx),
      ),
    } as unknown as typeof database;

    const caller = createCaller({
      db,
      session: makeSession("STUDENT"),
      headers: new Headers(),
    });

    const res = await caller.student.me({ page: 0 });
    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(res.sessions).toHaveLength(1);
    expect(res.sessionsMore).toBe(false);
    expect(res.sessions[0]!.session).toMatchObject({
      id: "blk-1-sib",
      pairing: { subject: "Chemistry" },
    });
  });

  it("canonicalizes student.feedback against a sibling sessionId, deletes legacy sibling feedback, and notifies with combined subjects", async () => {
    const lockKeys: string[] = [];
    const deleteMany = vi.fn(async () => ({ count: 1 }));
    const upsert = vi.fn(async (args: unknown) => ({ id: "fb-canonical", args }));

    const tx = {
      $queryRaw: vi.fn(async () => [{ id: "user-1" }]),
      $executeRaw: vi.fn(async (_parts: TemplateStringsArray, key?: string) => {
        if (key) lockKeys.push(key);
        return 1;
      }),
      auditLog: { create: vi.fn(async () => ({})) },
      programFeature: { findMany: vi.fn(async () => []) },
      user: {
        findUnique: vi.fn(async () => ({
          id: "user-1",
          tuteeId: "tutee-1",
          studentId: "tutee-1",
          tuteeMember: true,
          tutorId: null,
          suspendedAt: null,
          schoolDepartedAt: null,
          schoolDeparture: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
          historyAccessRevision: 0,
          mergedFrom: [],
          retainedParticipants: [],
        })),
        findUniqueOrThrow: vi.fn(async () => ({
          id: "user-1",
          mergedIntoId: null,
        })),
      },
      retiredHistoryOwnership: {
        findMany: vi.fn(async () => []),
      },
      studentProfileOwnership: {
        findMany: vi.fn(async () => [{ tuteeId: "tutee-1" }]),
      },
      policyDocument: {
        findFirst: vi.fn(async () => null),
        findMany: vi.fn(async () => [
          { locale: "en", title: "Tutee Policy", body: "Published", version: "1" },
        ]),
      },
      policyAcceptance: {
        findFirst: vi.fn(async () => ({ id: "pa-1" })),
      },
      sessionTutee: {
        findFirst: vi.fn(async () => ({
          tuteeId: "tutee-1",
          tutee: { englishName: "Emma Student" },
          session: {
            id: "blk-1-sib",
            mergeGroupId: "blk-1",
            date: new Date("2026-10-20T00:00:00Z"),
            pairing: { subject: "Physics" },
            tutor: { englishName: "Alice Tutor" },
          },
        })),
        findMany: vi.fn(async () => [
          {
            tuteeId: "tutee-1",
            tutee: { englishName: "Emma Student" },
            session: {
              id: "blk-1-sib",
              mergeGroupId: "blk-1",
              date: new Date("2026-10-20T00:00:00Z"),
              pairing: { subject: "Physics" },
              tutor: { englishName: "Alice Tutor" },
            },
          },
          {
            tuteeId: "tutee-1",
            tutee: { englishName: "Emma Student" },
            session: {
              id: "blk-1",
              mergeGroupId: "blk-1",
              date: new Date("2026-10-20T00:00:00Z"),
              pairing: { subject: "Math" },
              tutor: { englishName: "Alice Tutor" },
            },
          },
        ]),
      },
      studentFeedback: {
        findMany: vi.fn(async () => [
          {
            id: "fb-old-sib",
            studentId: "tutee-1",
            sessionId: "blk-1-sib",
            rating: 4,
            body: "Old note",
            updatedAt: new Date("2026-10-20T01:00:00Z"),
          },
        ]),
        upsert,
        deleteMany,
      },
    };
    const db = {
      user: { findUnique: vi.fn(async () => makeProtectedUser("STUDENT")) },
      auditLog: { create: vi.fn(async () => ({})) },
      $transaction: vi.fn(async (work: (c: unknown) => Promise<unknown>) =>
        work(tx),
      ),
    } as unknown as typeof database;

    const caller = createCaller({
      db,
      session: makeSession("STUDENT"),
      headers: new Headers(),
    });

    await caller.student.feedback({
      sessionId: "blk-1-sib",
      rating: 5,
      body: "Updated feedback",
    });

    expect(lockKeys).toContain("student-feedback:tutee-1:blk-1");
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          studentId_sessionId: {
            studentId: "tutee-1",
            sessionId: "blk-1",
          },
        },
      }),
    );
    expect(deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ["fb-old-sib"] } },
    });
    expect(notifyAdminsMock).toHaveBeenCalledTimes(1);
    const notifyPayload = (notifyAdminsMock.mock.calls[0] as unknown[] | undefined)?.[0] as
      | { context?: { inAppDetail?: { en?: string; zh?: string } } }
      | undefined;
    expect(notifyPayload?.context?.inAppDetail?.en).toContain("Math + Physics");
    expect(notifyPayload?.context?.inAppDetail?.zh).toContain("Math + Physics");
  });

  it("displays combined subjects in student.feedbackListPage for merged-block feedback", async () => {
    const tx = {
      studentSettings: {
        findUnique: vi.fn(async () => ({ shareFeedbackWithTutors: true })),
      },
      studentFeedback: {
        findMany: vi.fn(async () => [
          {
            id: "fb-1",
            studentId: "tutee-1",
            sessionId: "blk-1",
            rating: 5,
            body: "Awesome",
            createdAt: new Date("2026-10-20T00:00:00Z"),
            updatedAt: new Date("2026-10-20T00:00:00Z"),
          },
        ]),
      },
      tutee: {
        findMany: vi.fn(async () => [
          { id: "tutee-1", englishName: "Emma Student" },
        ]),
      },
      session: {
        findMany: vi.fn(async () => [
          {
            id: "blk-1",
            mergeGroupId: "blk-1",
            pairing: { subject: "Math" },
          },
        ]),
      },
      sessionTutee: {
        findMany: vi.fn(async () => [
          {
            tuteeId: "tutee-1",
            session: {
              id: "blk-1",
              mergeGroupId: "blk-1",
              pairing: { subject: "Math" },
            },
          },
          {
            tuteeId: "tutee-1",
            session: {
              id: "blk-1-sib",
              mergeGroupId: "blk-1",
              pairing: { subject: "Physics" },
            },
          },
        ]),
      },
    };
    const db = {
      user: { findUnique: vi.fn(async () => makeProtectedUser("ADMIN")) },
      auditLog: { create: vi.fn(async () => ({})) },
      $transaction: vi.fn(async (work: (c: unknown) => Promise<unknown>) =>
        work(tx),
      ),
    } as unknown as typeof database;

    const caller = createCaller({
      db,
      session: makeSession("ADMIN"),
      headers: new Headers(),
    });

    const page = await caller.student.feedbackListPage({ page: 0 });
    expect(page.rows).toHaveLength(1);
    expect(page.rows[0]!.subject).toBe("Math + Physics");
  });

  it("migrates legacy sibling feedback on unchanged retry without re-notifying admins, and scopes fetchFeedbackPage subjects per tutee", async () => {
    const deleteMany = vi.fn(async () => ({ count: 1 }));
    const upsert = vi.fn(async () => ({ id: "fb-canonical" }));
    const tx = {
      $queryRaw: vi.fn(async () => [{ id: "user-1" }]),
      $executeRaw: vi.fn(async () => 1),
      auditLog: { create: vi.fn(async () => ({})) },
      programFeature: { findMany: vi.fn(async () => []) },
      user: {
        findUnique: vi.fn(async () => ({
          id: "user-1",
          tuteeId: "tutee-1",
          studentId: "tutee-1",
          tuteeMember: true,
          tutorId: null,
          suspendedAt: null,
          schoolDepartedAt: null,
          schoolDeparture: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
          historyAccessRevision: 0,
          mergedFrom: [],
          retainedParticipants: [],
        })),
        findUniqueOrThrow: vi.fn(async () => ({
          id: "user-1",
          mergedIntoId: null,
        })),
      },
      retiredHistoryOwnership: {
        findMany: vi.fn(async () => []),
      },
      studentProfileOwnership: {
        findMany: vi.fn(async () => [{ tuteeId: "tutee-1" }]),
      },
      policyDocument: {
        findFirst: vi.fn(async () => null),
        findMany: vi.fn(async () => [
          { locale: "en", title: "Tutee Policy", body: "Published", version: "1" },
        ]),
      },
      policyAcceptance: {
        findFirst: vi.fn(async () => ({ id: "pa-1" })),
      },
      sessionTutee: {
        findFirst: vi.fn(async () => ({
          tuteeId: "tutee-1",
          tutee: { englishName: "Emma Student" },
          session: {
            id: "blk-1-sib",
            mergeGroupId: "blk-1",
            date: new Date("2026-10-20T00:00:00Z"),
            pairing: { subject: "Physics" },
            tutor: { englishName: "Alice Tutor" },
          },
        })),
        findMany: vi.fn(async () => [
          {
            tuteeId: "tutee-1",
            tutee: { englishName: "Emma Student" },
            session: {
              id: "blk-1",
              mergeGroupId: "blk-1",
              date: new Date("2026-10-20T00:00:00Z"),
              pairing: { subject: "Math" },
              tutor: { englishName: "Alice Tutor" },
            },
          },
          {
            tuteeId: "tutee-1",
            tutee: { englishName: "Emma Student" },
            session: {
              id: "blk-1-sib",
              mergeGroupId: "blk-1",
              date: new Date("2026-10-20T00:00:00Z"),
              pairing: { subject: "Physics" },
              tutor: { englishName: "Alice Tutor" },
            },
          },
        ]),
      },
      studentFeedback: {
        findMany: vi.fn(async () => [
          {
            id: "fb-legacy-sib",
            studentId: "tutee-1",
            sessionId: "blk-1-sib",
            rating: 5,
            body: "Same text",
            updatedAt: new Date("2026-10-20T01:00:00Z"),
          },
        ]),
        upsert,
        deleteMany,
      },
    };
    const db = {
      user: { findUnique: vi.fn(async () => makeProtectedUser("STUDENT")) },
      auditLog: { create: vi.fn(async () => ({})) },
      $transaction: vi.fn(async (work: (c: unknown) => Promise<unknown>) =>
        work(tx),
      ),
    } as unknown as typeof database;

    const studentCaller = createCaller({
      db,
      session: makeSession("STUDENT"),
      headers: new Headers(),
    });
    await studentCaller.student.feedback({
      sessionId: "blk-1-sib",
      rating: 5,
      body: "Same text",
    });
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ["fb-legacy-sib"] } },
    });
    expect(notifyAdminsMock).not.toHaveBeenCalled();

    // Two tutees in one merged block with different subject subsets
    const listTx = {
      studentSettings: {
        findUnique: vi.fn(async () => ({ shareFeedbackWithTutors: true })),
      },
      studentFeedback: {
        findMany: vi.fn(async () => [
          {
            id: "fb-t1",
            studentId: "tutee-1",
            sessionId: "blk-1-sib",
            rating: 5,
            body: "Great",
            createdAt: new Date("2026-10-20T00:00:00Z"),
            updatedAt: new Date("2026-10-20T00:00:00Z"),
          },
          {
            id: "fb-t2",
            studentId: "tutee-2",
            sessionId: "blk-1",
            rating: 4,
            body: "Good",
            createdAt: new Date("2026-10-20T00:00:00Z"),
            updatedAt: new Date("2026-10-20T00:00:00Z"),
          },
        ]),
      },
      tutee: {
        findMany: vi.fn(async () => [
          { id: "tutee-1", englishName: "Emma Student" },
          { id: "tutee-2", englishName: "Frank Student" },
        ]),
      },
      session: {
        findMany: vi.fn(async () => [
          { id: "blk-1", mergeGroupId: "blk-1", pairing: { subject: "Math" } },
          {
            id: "blk-1-sib",
            mergeGroupId: "blk-1",
            pairing: { subject: "Physics" },
          },
        ]),
      },
      sessionTutee: {
        findMany: vi.fn(async () => [
          {
            tuteeId: "tutee-1",
            session: {
              id: "blk-1",
              mergeGroupId: "blk-1",
              pairing: { subject: "Math" },
            },
          },
          {
            tuteeId: "tutee-1",
            session: {
              id: "blk-1-sib",
              mergeGroupId: "blk-1",
              pairing: { subject: "Physics" },
            },
          },
          {
            tuteeId: "tutee-2",
            session: {
              id: "blk-1",
              mergeGroupId: "blk-1",
              pairing: { subject: "Math" },
            },
          },
        ]),
      },
    };
    const listDb = {
      user: { findUnique: vi.fn(async () => makeProtectedUser("ADMIN")) },
      auditLog: { create: vi.fn(async () => ({})) },
      $transaction: vi.fn(async (work: (c: unknown) => Promise<unknown>) =>
        work(listTx),
      ),
    } as unknown as typeof database;
    const adminCaller = createCaller({
      db: listDb,
      session: makeSession("ADMIN"),
      headers: new Headers(),
    });
    const page = await adminCaller.student.feedbackListPage({ page: 0 });
    expect(page.rows.map((r) => [r.studentName, r.subject])).toEqual([
      ["Emma Student", "Math + Physics"],
      ["Frank Student", "Math"],
    ]);
  });
});
