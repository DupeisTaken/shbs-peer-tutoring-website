import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
import type { db as database } from "~/server/db";

vi.mock("~/server/auth", () => ({ auth: async () => null }));
import { createCaller } from "~/server/api/root";
import { applyUndo } from "~/server/audit/log";
import { announcementVisibility } from "~/lib/announcement-recipients";

/** Exercise real tRPC authorization/handlers using an isolated in-memory adapter, no live DB. */
function fixture(
  role: Session["role"] = "ADMIN",
  tutorId: string | null = null,
) {
  const actorRow = {
    id: "actor",
    role,
    tutorId,
    suspendedAt: null,
    name: "Test",
    username: "test",
    mergedIntoId: null,
    recoveryVoidedAt: null,
    historyAccessRevision: 7,
    tutorAccessRevoked: false,
    schoolDeparture: null,
    tutor: tutorId ? { status: "ACTIVE" } : null,
  };
  const mock = {
    $executeRaw: vi.fn().mockResolvedValue(1),
    $queryRaw: vi.fn().mockResolvedValue([{ id: "actor" }]),
    importedRecordProvenance: { findFirst: vi.fn().mockResolvedValue(null) },
    user: {
      findUnique: vi.fn().mockImplementation(() => Promise.resolve({ ...actorRow })),
      findUniqueOrThrow: vi.fn().mockImplementation(() => Promise.resolve({ ...actorRow })),
      findMany: vi.fn().mockResolvedValue([
        {
          id: "student-a",
          role: "TUTOR",
          tutorId: "a",
          tutorAccessRevoked: false,
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
          schoolDeparture: null,
          tutor: { status: "ACTIVE" },
        },
      ]),
    },
    retiredHistoryOwnership: { findMany: vi.fn().mockResolvedValue([]) },
    policyDocument: {
      findMany: vi.fn().mockResolvedValue([
        { locale: "en", title: "Tutor Policy", body: "Terms", version: "1" },
      ]),
    },
    policyAcceptance: { findFirst: vi.fn().mockResolvedValue({ id: "acc-1" }) },
    tutor: {
      findUnique: vi.fn().mockResolvedValue({ status: "ACTIVE" }),
      findMany: vi.fn().mockResolvedValue([
        {
          id: "a",
          englishName: "A",
          gradeLevel: 12,
          status: "ACTIVE",
          pairings: [],
        },
        {
          id: "b",
          englishName: "B",
          gradeLevel: 11,
          status: "ACTIVE",
          pairings: [],
        },
      ]),
    },
    qualificationGrant: { findMany: vi.fn().mockResolvedValue([]) },
    subject: { findMany: vi.fn().mockResolvedValue([]) },
    term: { findFirst: vi.fn().mockResolvedValue({ id: "term" }) },
    announcement: {
      create: vi
        .fn()
        .mockImplementation(async ({ data }: { data: unknown }) => ({
          id: "announcement",
          ...(data as object),
        })),
      findMany: vi.fn().mockResolvedValue([]),
      findFirst: vi.fn().mockResolvedValue(null),
    },
    announcementAck: { upsert: vi.fn().mockResolvedValue({}) },
    auditLog: { create: vi.fn().mockResolvedValue({}) },
    notification: { createMany: vi.fn().mockResolvedValue({ count: 1 }) },
  };
  const db = mock as unknown as typeof database;
  const session: Session = {
    user: { id: "actor", name: "Test" },
    role,
    tutorId,
    historyAccessRevision: 7,
    expires: "2099-01-01",
  };
  return {
    mock,
    db,
    caller: createCaller({ db, session, headers: new Headers() }),
  };
}

beforeEach(() => vi.clearAllMocks());
describe("announcement publication and access", () => {
  it("parses an omitted audience through the established all-tutors defaults", async () => {
    const { caller, mock } = fixture();
    const result = await caller.admin.createAnnouncement({
      title: "Program news",
      body: "Public announcement",
    });
    expect(result).toMatchObject({
      pinned: false,
      audienceRestricted: true,
      recipientTutorIds: ["a", "b"],
    });
    expect(mock.announcement.create).toHaveBeenCalledOnce();
    expect(mock.notification.createMany).toHaveBeenCalledOnce();
  });
  it("persists the server-resolved snapshot and limits notification queries", async () => {
    const { caller, mock } = fixture();
    const result = await caller.admin.createAnnouncement({
      title: "Grade 12",
      body: "Private",
      audience: { mode: "filtered", grades: [12] },
    });
    expect(result).toMatchObject({
      audienceRestricted: true,
      recipientTutorIds: ["a"],
    });
    expect(mock.user.findMany.mock.calls[0]?.[0]).toMatchObject({
      where: {
        id: { not: "actor" },
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
        AND: [
          {
            OR: [
              { schoolDeparture: null },
              { schoolDeparture: { reason: null } },
            ],
          },
          {
            OR: [
              {
                tutorId: { in: ["a"] },
                role: { not: "VIEWER" },
                tutorAccessRevoked: false,
                tutor: { status: "ACTIVE" },
              },
              { role: { in: ["HEAD", "ADMIN", "COORDINATOR", "VIEWER"] } },
            ],
          },
        ],
      },
    });
    // Future roster mutations cannot alter the persisted identity array.
    mock.tutor.findMany.mockResolvedValue([]);
    expect(result.recipientTutorIds).toEqual(["a"]);
    expect(mock.notification.createMany).toHaveBeenCalledWith({
      data: [
        {
          userId: "student-a",
          title: "📣 Grade 12",
          body: "Private",
          link: "/dashboard",
          event: "announcement_published",
          context: {
            announcementAction: "published",
            announcementTitle: "Grade 12",
            inAppDetail: {
              en: "New announcement: “Grade 12”.",
              zh: "新公告：“Grade 12”。",
            },
          },
        },
      ],
    });
  });
  it("blocks empty, deleted and missing-active-term recipients without writes", async () => {
    const { caller, mock } = fixture();
    await expect(
      caller.admin.createAnnouncement({
        title: "Empty",
        body: "Body",
        audience: { mode: "specific" },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      caller.admin.createAnnouncement({
        title: "Deleted",
        body: "Body",
        audience: { mode: "specific", includeTutorIds: ["gone"] },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    mock.term.findFirst.mockResolvedValue(null);
    await expect(
      caller.admin.createAnnouncement({
        title: "Term",
        body: "Body",
        audience: { mode: "filtered", assignment: "without" },
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(mock.announcement.create).not.toHaveBeenCalled();
    expect(mock.notification.createMany).not.toHaveBeenCalled();
  });
  it("enforces the same predicate for reads and acknowledgements", async () => {
    const { caller, mock } = fixture("TUTOR", "b");
    await caller.tutor.myAnnouncements();
    expect(mock.announcement.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { active: true, ...announcementVisibility("b") },
      }),
    );
    await expect(
      caller.tutor.acknowledgeAnnouncement({ announcementId: "private" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(mock.announcement.findFirst).toHaveBeenCalledWith({
      where: { id: "private", active: true, ...announcementVisibility("b") },
      select: { id: true },
    });
    expect(mock.announcementAck.upsert).not.toHaveBeenCalled();
    mock.announcement.findFirst.mockResolvedValue({ id: "allowed" });
    await caller.tutor.acknowledgeAnnouncement({ announcementId: "allowed" });
    expect(mock.announcementAck.upsert).toHaveBeenCalledOnce();
  });
  it("rejects tutor access to recipient rosters and publication", async () => {
    const { caller, mock } = fixture("TUTOR", "a");
    await expect(caller.admin.announcementCandidates()).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      caller.admin.createAnnouncement({ title: "Test", body: "Body" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(mock.announcement.create).not.toHaveBeenCalled();
  });
  it("restores snapshot audiences and keeps old audit payloads compatible", async () => {
    const { db, mock } = fixture();
    const payload = {
      id: "old",
      title: "Test",
      body: "Body",
      active: true,
      pinned: false,
      createdById: null,
    };
    await applyUndo(
      {
        kind: "announcement.restore",
        payload: {
          ...payload,
          audienceRestricted: true,
          recipientTutorIds: ["a"],
        },
      },
      db,
    );
    expect(mock.announcement.create.mock.calls.at(-1)?.[0]).toMatchObject({
      data: {
        audienceRestricted: true,
        recipientTutorIds: ["a"],
      },
    });
    await applyUndo({ kind: "announcement.restore", payload }, db);
    expect(mock.announcement.create.mock.calls.at(-1)?.[0]).toMatchObject({
      data: {
        audienceRestricted: false,
        recipientTutorIds: [],
      },
    });
  });

  it("routes dual-role revoked/inactive staff and viewers to /admin/announcements and excludes departed, revoked, inactive, suspended, merged, and voided accounts (#1399)", async () => {
    const { caller, mock } = fixture();
    const base = {
      suspendedAt: null as Date | null,
      mergedIntoId: null as string | null,
      recoveryVoidedAt: null as Date | null,
      schoolDeparture: null as { reason: string | null } | null,
      tutorAccessRevoked: false,
      tutor: { status: "ACTIVE" } as { status: string } | null,
    };
    mock.user.findMany.mockResolvedValue([
      // Eligible tutor recipients -> /dashboard
      { ...base, id: "active-tutor", role: "TUTOR", tutorId: "a" },
      {
        ...base,
        id: "returned-tutor",
        role: "TUTOR",
        tutorId: "b",
        schoolDeparture: { reason: null },
      },
      { ...base, id: "active-admin-tutor", role: "ADMIN", tutorId: "a" },
      // Eligible management/observer recipients -> /admin/announcements
      {
        ...base,
        id: "admin-revoked-tutor",
        role: "ADMIN",
        tutorId: "a",
        tutorAccessRevoked: true,
      },
      {
        ...base,
        id: "admin-inactive-tutor",
        role: "ADMIN",
        tutorId: "a",
        tutor: { status: "OPTED_OUT" },
      },
      {
        ...base,
        id: "viewer-with-tutor",
        role: "VIEWER",
        tutorId: "a",
      },
      {
        ...base,
        id: "returned-viewer",
        role: "VIEWER",
        tutorId: null,
        tutor: null,
        schoolDeparture: { reason: null },
      },
      {
        ...base,
        id: "active-coordinator",
        role: "COORDINATOR",
        tutorId: null,
        tutor: null,
      },
      // Ineligible accounts -> MUST receive neither notification
      {
        ...base,
        id: "revoked-tutor",
        role: "TUTOR",
        tutorId: "a",
        tutorAccessRevoked: true,
      },
      {
        ...base,
        id: "revoked-student",
        role: "STUDENT",
        tutorId: "a",
        tutorAccessRevoked: true,
      },
      {
        ...base,
        id: "archived-tutor",
        role: "TUTOR",
        tutorId: "a",
        tutor: { status: "ARCHIVED" },
      },
      {
        ...base,
        id: "opted-out-tutor",
        role: "TUTOR",
        tutorId: "a",
        tutor: { status: "OPTED_OUT" },
      },
      {
        ...base,
        id: "graduated-tutor",
        role: "TUTOR",
        tutorId: "a",
        tutor: { status: "GRADUATED" },
      },
      {
        ...base,
        id: "transferred-tutor",
        role: "TUTOR",
        tutorId: "a",
        tutor: { status: "TRANSFERRED" },
      },
      {
        ...base,
        id: "departed-tutor",
        role: "TUTOR",
        tutorId: "a",
        schoolDeparture: { reason: "GRADUATED" },
      },
      {
        ...base,
        id: "departed-viewer",
        role: "VIEWER",
        tutorId: null,
        tutor: null,
        schoolDeparture: { reason: "GRADUATED" },
      },
      {
        ...base,
        id: "departed-admin",
        role: "ADMIN",
        tutorId: null,
        tutor: null,
        schoolDeparture: { reason: "TRANSFERRED" },
      },
      {
        ...base,
        id: "suspended-tutor",
        role: "TUTOR",
        tutorId: "a",
        suspendedAt: new Date(),
      },
      {
        ...base,
        id: "suspended-admin",
        role: "ADMIN",
        tutorId: null,
        tutor: null,
        suspendedAt: new Date(),
      },
      {
        ...base,
        id: "merged-admin",
        role: "ADMIN",
        tutorId: null,
        tutor: null,
        mergedIntoId: "survivor",
      },
      {
        ...base,
        id: "voided-tutor",
        role: "TUTOR",
        tutorId: "a",
        recoveryVoidedAt: new Date(),
      },
    ]);

    await caller.admin.createAnnouncement({
      title: "Team Notice",
      body: "Confidential body",
    });

    const delivered = mock.notification.createMany.mock.calls.flatMap(
      (call) =>
        (call[0] as { data: Array<{ userId: string; link: string }> }).data,
    );
    const byLink = (link: string) =>
      delivered
        .filter((row) => row.link === link)
        .map((row) => row.userId)
        .sort();
    expect(byLink("/dashboard")).toEqual([
      "active-admin-tutor",
      "active-tutor",
      "returned-tutor",
    ]);
    expect(byLink("/admin/announcements")).toEqual([
      "active-coordinator",
      "admin-inactive-tutor",
      "admin-revoked-tutor",
      "returned-viewer",
      "viewer-with-tutor",
    ]);
    expect(delivered).toHaveLength(8);
  });
});
