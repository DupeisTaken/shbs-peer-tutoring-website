import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainDb } from "~/server/transactions";

const {
  reconsiderSessionFlagMock,
  syncPunishmentRemovalMock,
  getFeaturesMock,
  managementNotificationRecipientsMock,
  notifyUsersMock,
  withAutomaticRecoveryCheckpointMock,
  withRecoveryDeliverySourceMock,
} = vi.hoisted(() => ({
  reconsiderSessionFlagMock: vi.fn(async () => undefined),
  syncPunishmentRemovalMock: vi.fn(async () => undefined),
  getFeaturesMock: vi.fn(async () => ({
    DISCIPLINE: true,
    CREW: true,
    SERVICE_HOURS: true,
  })),
  managementNotificationRecipientsMock: vi.fn(async () => []),
  notifyUsersMock: vi.fn(async () => undefined),
  withAutomaticRecoveryCheckpointMock: vi.fn(
    async (
      _tx: unknown,
      _target: unknown,
      _actor: unknown,
      work: () => Promise<unknown>,
    ) => work(),
  ),
  withRecoveryDeliverySourceMock: vi.fn(
    async (_tx: unknown, _source: unknown, work: () => Promise<unknown>) =>
      work(),
  ),
}));

vi.mock("~/server/crew/flags", () => ({
  reconsiderSessionFlag: reconsiderSessionFlagMock,
}));

vi.mock("~/server/discipline/removal", () => ({
  syncPunishmentRemoval: syncPunishmentRemovalMock,
}));

vi.mock("~/server/program/features", () => ({
  getFeatures: getFeaturesMock,
}));

vi.mock("~/server/notifications/core", () => ({
  managementNotificationRecipients: managementNotificationRecipientsMock,
  notifyUsers: notifyUsersMock,
}));

vi.mock("~/server/recovery/checkpoint", () => ({
  withAutomaticRecoveryCheckpoint: withAutomaticRecoveryCheckpointMock,
}));

vi.mock("~/server/recovery/delivery-effects", () => ({
  withRecoveryDeliverySource: withRecoveryDeliverySourceMock,
}));

import { correctAttendance } from "./attendance";

const baseDate = new Date("2026-10-10T00:00:00.000Z");
const expectedUpdatedAt = new Date("2026-10-10T10:00:00.000Z");
const nextUpdatedAt = new Date("2026-10-10T10:05:00.000Z");

type CardFixture = {
  id: string;
  tuteeId: string;
  source: "AUTO" | "TUTOR";
  reviewStatus: "PENDING" | "VALID" | "INVALID";
  reviewNote?: string | null;
};

type SessionFixture = {
  id: string;
  mergeGroupId: string | null;
  tutorId: string;
  date: Date;
  startMin: number;
  endMin: number;
  tutorStatus: "PRESENT" | "RESCHEDULED" | "EXTRA" | "TUTOR_ABSENT";
  tutorAbsentReason: string | null;
  comments: string | null;
  online: boolean;
  actualRoomId: string | null;
  ratingPreparedness: number | null;
  ratingParticipation: number | null;
  ratingUnderstanding: number | null;
  ratingBehavior: number | null;
  ratingProgress: number | null;
  updatedAt: Date;
  tutees: {
    tuteeId: string;
    status: "PRESENT" | "EXCUSED_ABSENT" | "UNEXCUSED_ABSENT";
    absenceReason: string | null;
    tutee: { englishName: string };
  }[];
  cards: CardFixture[];
  flags: { id: string }[];
  planningCohort?: { startMin: number; endMin: number } | null;
  timeSlot?: { startMin: number; endMin: number } | null;
  pairing?: { startMin: number; endMin: number } | null;
};

function makeSessionFixture(
  overrides?: Partial<SessionFixture>,
): SessionFixture {
  return {
    id: "sess-1",
    mergeGroupId: null,
    tutorId: "tutor-1",
    date: baseDate,
    startMin: 900,
    endMin: 960,
    tutorStatus: "PRESENT",
    tutorAbsentReason: null,
    comments: null,
    online: false,
    actualRoomId: "room-1",
    ratingPreparedness: 5,
    ratingParticipation: 5,
    ratingUnderstanding: 5,
    ratingBehavior: 5,
    ratingProgress: 5,
    updatedAt: expectedUpdatedAt,
    tutees: [
      {
        tuteeId: "tutee-1",
        status: "UNEXCUSED_ABSENT",
        absenceReason: null,
        tutee: { englishName: "Alice Tutee" },
      },
    ],
    cards: [],
    flags: [],
    ...overrides,
  };
}

function makeHarness(sessions: SessionFixture[], requestedId?: string) {
  const requested =
    sessions.find((s) => s.id === (requestedId ?? sessions[0]!.id)) ??
    sessions[0]!;
  const tx = {
    $executeRaw: vi.fn(async () => 1),
    $queryRaw: vi.fn(async () => [{ id: "admin-1" }]),
    user: {
      findUnique: vi.fn(async () => ({
        name: "Admin User",
        username: "admin",
        role: "ADMIN",
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
      })),
    },
    session: {
      findUniqueOrThrow: vi.fn(async () => requested),
      findMany: vi.fn(async () => sessions),
      findFirst: vi.fn(async () => null),
      update: vi.fn(async () => ({ updatedAt: nextUpdatedAt })),
      findUnique: vi.fn(async () => ({ updatedAt: nextUpdatedAt })),
    },
    sessionTutee: {
      update: vi.fn(async () => ({})),
    },
    disciplinaryCard: {
      updateMany: vi.fn(async () => ({ count: 1 })),
      create: vi.fn(async () => ({ id: "card-new" })),
    },
    auditLog: {
      create: vi.fn(async () => ({ id: "audit-1" })),
    },
    tutor: {
      findUnique: vi.fn(async () => ({
        englishName: "Tutor One",
        user: { id: "tutor-user-1" },
      })),
    },
    room: {
      findMany: vi.fn(async () => [{ id: "room-1", name: "Room 101" }]),
    },
  };

  const db = {
    $transaction: vi.fn(async (work: (client: unknown) => Promise<unknown>) =>
      work(tx),
    ),
  } as unknown as DomainDb;

  return { db, tx };
}

beforeEach(() => {
  vi.clearAllMocks();
  getFeaturesMock.mockResolvedValue({
    DISCIPLINE: true,
    CREW: true,
    SERVICE_HOURS: true,
  });
});

describe("correctAttendance (#1040)", () => {
  it("invalidates active AUTO red cards with reviewer metadata, never creates new cards, and triggers reconsiderSessionFlag on PRESENT -> TUTOR_ABSENT", async () => {
    const session = makeSessionFixture({
      cards: [
        {
          id: "card-valid-auto",
          tuteeId: "tutee-1",
          source: "AUTO",
          reviewStatus: "VALID",
        },
        {
          id: "card-invalid-auto",
          tuteeId: "tutee-1",
          source: "AUTO",
          reviewStatus: "INVALID",
          reviewNote: "Approved appeal note",
        },
        {
          id: "card-tutor-manual",
          tuteeId: "tutee-1",
          source: "TUTOR",
          reviewStatus: "VALID",
        },
      ],
    });
    const { db, tx } = makeHarness([session]);

    await correctAttendance(
      db,
      {
        id: "sess-1",
        expectedUpdatedAt,
        reason: "Tutor was sick",
        date: baseDate,
        startMin: 900,
        endMin: 960,
        tutorStatus: "TUTOR_ABSENT",
        tutorAbsentReason: "Sick",
        comments: null,
        online: false,
        actualRoomId: "room-1",
        ratingPreparedness: null,
        ratingParticipation: null,
        ratingUnderstanding: null,
        ratingBehavior: null,
        ratingProgress: null,
        tutees: [
          {
            tuteeId: "tutee-1",
            status: "UNEXCUSED_ABSENT",
            absenceReason: null,
          },
        ],
      },
      { id: "admin-1", name: "Admin User" },
    );

    expect(tx.disciplinaryCard.updateMany).toHaveBeenCalledTimes(1);
    const firstUpdateCall = (
      tx.disciplinaryCard.updateMany.mock.calls[0] as unknown[] | undefined
    )?.[0] as
      | {
          where: { id: { in: string[] }; reviewStatus: { not: string } };
          data: {
            reviewStatus: string;
            reviewNote: string;
            reviewedById: string;
            reviewedAt: unknown;
          };
        }
      | undefined;
    expect(firstUpdateCall?.where).toEqual({
      id: { in: ["card-valid-auto"] },
      reviewStatus: { not: "INVALID" },
    });
    expect(firstUpdateCall?.data.reviewStatus).toBe("INVALID");
    expect(firstUpdateCall?.data.reviewNote).toBe(
      "Attendance correction: Tutor was sick",
    );
    expect(firstUpdateCall?.data.reviewedById).toBe("admin-1");
    expect(firstUpdateCall?.data.reviewedAt).toBeInstanceOf(Date);
    expect(tx.disciplinaryCard.create).not.toHaveBeenCalled();
    expect(syncPunishmentRemovalMock).toHaveBeenCalledWith(tx, "tutee-1", {
      prelockedProfiles: true,
    });
    expect(reconsiderSessionFlagMock).toHaveBeenCalledWith(tx, "sess-1");
  });

  it("never overwrites reviewNote when only already-INVALID AUTO cards exist", async () => {
    const session = makeSessionFixture({
      cards: [
        {
          id: "card-appealed",
          tuteeId: "tutee-1",
          source: "AUTO",
          reviewStatus: "INVALID",
          reviewNote: "Approved appeal",
        },
      ],
    });
    const { db, tx } = makeHarness([session]);

    await correctAttendance(
      db,
      {
        id: "sess-1",
        expectedUpdatedAt,
        reason: "Fix comments",
        date: baseDate,
        startMin: 900,
        endMin: 960,
        tutorStatus: "PRESENT",
        tutorAbsentReason: null,
        comments: "Updated comment only",
        online: false,
        actualRoomId: "room-1",
        ratingPreparedness: 5,
        ratingParticipation: 5,
        ratingUnderstanding: 5,
        ratingBehavior: 5,
        ratingProgress: 5,
        tutees: [
          {
            tuteeId: "tutee-1",
            status: "EXCUSED_ABSENT",
            absenceReason: "Doctor note",
          },
        ],
      },
      { id: "admin-1" },
    );

    expect(tx.disciplinaryCard.updateMany).not.toHaveBeenCalled();
    expect(tx.disciplinaryCard.create).not.toHaveBeenCalled();
  });

  it("creates an AUTO red card and runs reconsiderSessionFlag on TUTOR_ABSENT -> PRESENT with UNEXCUSED_ABSENT tutee", async () => {
    const session = makeSessionFixture({
      tutorStatus: "TUTOR_ABSENT",
      tutorAbsentReason: "Mistake",
      cards: [],
    });
    const { db, tx } = makeHarness([session]);

    await correctAttendance(
      db,
      {
        id: "sess-1",
        expectedUpdatedAt,
        reason: "Session actually occurred",
        date: baseDate,
        startMin: 900,
        endMin: 960,
        tutorStatus: "PRESENT",
        tutorAbsentReason: null,
        comments: null,
        online: false,
        actualRoomId: "room-1",
        ratingPreparedness: null,
        ratingParticipation: null,
        ratingUnderstanding: null,
        ratingBehavior: null,
        ratingProgress: null,
        tutees: [
          {
            tuteeId: "tutee-1",
            status: "UNEXCUSED_ABSENT",
            absenceReason: null,
          },
        ],
      },
      { id: "admin-1" },
    );

    expect(tx.disciplinaryCard.create).toHaveBeenCalledWith({
      data: {
        tuteeId: "tutee-1",
        sessionId: "sess-1",
        color: "RED",
        source: "AUTO",
        reason: "Unexcused absence (corrected attendance).",
        reviewStatus: "VALID",
        issuedByTutorId: "tutor-1",
      },
    });
    expect(syncPunishmentRemovalMock).toHaveBeenCalledWith(tx, "tutee-1", {
      prelockedProfiles: true,
    });
    expect(reconsiderSessionFlagMock).toHaveBeenCalledWith(tx, "sess-1");
  });

  it("skips AUTO card creation on TUTOR_ABSENT -> PRESENT when DISCIPLINE feature is disabled", async () => {
    getFeaturesMock.mockResolvedValue({
      DISCIPLINE: false,
      CREW: true,
      SERVICE_HOURS: true,
    });
    const session = makeSessionFixture({
      tutorStatus: "TUTOR_ABSENT",
      tutorAbsentReason: "Mistake",
    });
    const { db, tx } = makeHarness([session]);

    await correctAttendance(
      db,
      {
        id: "sess-1",
        expectedUpdatedAt,
        reason: "Session held",
        date: baseDate,
        startMin: 900,
        endMin: 960,
        tutorStatus: "PRESENT",
        tutorAbsentReason: null,
        comments: null,
        online: false,
        actualRoomId: "room-1",
        ratingPreparedness: null,
        ratingParticipation: null,
        ratingUnderstanding: null,
        ratingBehavior: null,
        ratingProgress: null,
        tutees: [
          {
            tuteeId: "tutee-1",
            status: "UNEXCUSED_ABSENT",
            absenceReason: null,
          },
        ],
      },
      { id: "admin-1" },
    );

    expect(tx.disciplinaryCard.create).not.toHaveBeenCalled();
    expect(reconsiderSessionFlagMock).toHaveBeenCalledWith(tx, "sess-1");
  });

  it("handles combined mergeGroupId blocks across primary and sibling sessions and skips reconsiderSessionFlag on comments-only edits", async () => {
    const primary = makeSessionFixture({
      id: "sess-primary",
      mergeGroupId: "sess-primary",
      cards: [
        {
          id: "card-p-valid",
          tuteeId: "tutee-1",
          source: "AUTO",
          reviewStatus: "VALID",
        },
        {
          id: "card-p-invalid",
          tuteeId: "tutee-1",
          source: "AUTO",
          reviewStatus: "INVALID",
        },
      ],
    });
    const sibling = makeSessionFixture({
      id: "sess-sibling",
      mergeGroupId: "sess-primary",
      tutees: [
        {
          tuteeId: "tutee-2",
          status: "UNEXCUSED_ABSENT",
          absenceReason: null,
          tutee: { englishName: "Bob Tutee" },
        },
      ],
      cards: [
        {
          id: "card-s-pending",
          tuteeId: "tutee-2",
          source: "AUTO",
          reviewStatus: "PENDING",
        },
      ],
    });
    const { db, tx } = makeHarness([primary, sibling], "sess-sibling");

    await correctAttendance(
      db,
      {
        id: "sess-sibling",
        expectedUpdatedAt,
        reason: "Tutor absent for whole block",
        date: baseDate,
        startMin: 900,
        endMin: 960,
        tutorStatus: "TUTOR_ABSENT",
        tutorAbsentReason: "Emergency",
        comments: null,
        online: false,
        actualRoomId: "room-1",
        ratingPreparedness: null,
        ratingParticipation: null,
        ratingUnderstanding: null,
        ratingBehavior: null,
        ratingProgress: null,
        tutees: [
          { tuteeId: "tutee-1", status: "UNEXCUSED_ABSENT", absenceReason: null },
          { tuteeId: "tutee-2", status: "UNEXCUSED_ABSENT", absenceReason: null },
        ],
      },
      { id: "admin-1" },
    );

    expect(tx.disciplinaryCard.updateMany).toHaveBeenCalledTimes(2);
    const calls = tx.disciplinaryCard.updateMany.mock.calls.map(
      (call) =>
        (call as unknown[])[0] as {
          where: { id: { in: string[] }; reviewStatus: { not: string } };
          data: { reviewStatus: string; reviewedById: string; reviewedAt: unknown };
        },
    );
    expect(calls[0]?.where).toEqual({
      id: { in: ["card-p-valid"] },
      reviewStatus: { not: "INVALID" },
    });
    expect(calls[0]?.data.reviewStatus).toBe("INVALID");
    expect(calls[0]?.data.reviewedById).toBe("admin-1");
    expect(calls[0]?.data.reviewedAt).toBeInstanceOf(Date);
    expect(calls[1]?.where).toEqual({
      id: { in: ["card-s-pending"] },
      reviewStatus: { not: "INVALID" },
    });
    expect(calls[1]?.data.reviewStatus).toBe("INVALID");
    expect(calls[1]?.data.reviewedById).toBe("admin-1");
    expect(calls[1]?.data.reviewedAt).toBeInstanceOf(Date);
    expect(reconsiderSessionFlagMock).toHaveBeenCalledWith(tx, "sess-primary");

    // Comments-only edit with unchanged evidence should NOT run reconsiderSessionFlag or touch cards
    vi.clearAllMocks();
    const unchanged = makeSessionFixture({
      cards: [
        {
          id: "card-appealed",
          tuteeId: "tutee-1",
          source: "AUTO",
          reviewStatus: "INVALID",
          reviewNote: "Keep this appeal note",
        },
      ],
    });
    const harness2 = makeHarness([unchanged]);
    await correctAttendance(
      harness2.db,
      {
        id: "sess-1",
        expectedUpdatedAt,
        reason: "Typo fix in comments",
        date: baseDate,
        startMin: 900,
        endMin: 960,
        tutorStatus: "PRESENT",
        tutorAbsentReason: null,
        comments: "Fixed typo",
        online: false,
        actualRoomId: "room-1",
        ratingPreparedness: 5,
        ratingParticipation: 5,
        ratingUnderstanding: 5,
        ratingBehavior: 5,
        ratingProgress: 5,
        tutees: [
          { tuteeId: "tutee-1", status: "UNEXCUSED_ABSENT", absenceReason: null },
        ],
      },
      { id: "admin-1" },
    );
    expect(harness2.tx.disciplinaryCard.updateMany).not.toHaveBeenCalled();
    expect(harness2.tx.disciplinaryCard.create).not.toHaveBeenCalled();
    expect(reconsiderSessionFlagMock).not.toHaveBeenCalled();
  });

  it("allows 00:00–00:00 on non-held corrections, skips overlap checks, preserves 1x planned credit on unexcused no-show, and rejects 00:00–00:00 when held", async () => {
    const heldSession = makeSessionFixture({
      startMin: 900,
      endMin: 945,
      tutorStatus: "PRESENT",
      pairing: { startMin: 900, endMin: 945 },
      tutees: [
        {
          tuteeId: "tutee-1",
          status: "PRESENT",
          absenceReason: null,
          tutee: { englishName: "Alice Tutee" },
        },
      ],
    });
    const { db, tx } = makeHarness([heldSession]);
    // Simulate another session on the same day; 00:00–00:00 must skip overlap checks completely.
    tx.session.findFirst.mockResolvedValue({ id: "other-sess" } as never);

    await correctAttendance(
      db,
      {
        id: "sess-1",
        expectedUpdatedAt,
        reason: "Student was a no-show",
        date: baseDate,
        startMin: 0,
        endMin: 0,
        tutorStatus: "PRESENT",
        tutorAbsentReason: null,
        comments: "No-show",
        online: false,
        actualRoomId: "room-1",
        ratingPreparedness: null,
        ratingParticipation: null,
        ratingUnderstanding: null,
        ratingBehavior: null,
        ratingProgress: null,
        tutees: [
          {
            tuteeId: "tutee-1",
            status: "UNEXCUSED_ABSENT",
            absenceReason: null,
          },
        ],
      },
      { id: "admin-1" },
    );
    expect(tx.session.findFirst).not.toHaveBeenCalled();
    const updateArg = (
      tx.session.update.mock.calls[0] as unknown[] | undefined
    )?.[0] as
      | {
          data: {
            startMin: number;
            endMin: number;
            durationMin: number;
            shFactor: number;
            shCount: number;
          };
        }
      | undefined;
    expect(updateArg?.data).toMatchObject({
      startMin: 0,
      endMin: 0,
      durationMin: 0,
      shFactor: 1,
      shCount: 1,
    });

    await expect(
      correctAttendance(
        db,
        {
          id: "sess-1",
          expectedUpdatedAt,
          reason: "Invalid zero window for held session",
          date: baseDate,
          startMin: 0,
          endMin: 0,
          tutorStatus: "PRESENT",
          tutorAbsentReason: null,
          comments: "Held",
          online: false,
          actualRoomId: "room-1",
          ratingPreparedness: 4,
          ratingParticipation: 4,
          ratingUnderstanding: 4,
          ratingBehavior: 4,
          ratingProgress: 4,
          tutees: [
            {
              tuteeId: "tutee-1",
              status: "PRESENT",
              absenceReason: null,
            },
          ],
        },
        { id: "admin-1" },
      ),
    ).rejects.toThrow("End time must be after start time.");

    // Correcting an EXCUSED_ABSENT tutee session to TUTOR_ABSENT with null tutee absenceReason is accepted.
    await expect(
      correctAttendance(
        db,
        {
          id: "sess-1",
          expectedUpdatedAt,
          reason: "Tutor was absent",
          date: baseDate,
          startMin: 0,
          endMin: 0,
          tutorStatus: "TUTOR_ABSENT",
          tutorAbsentReason: "Sick",
          comments: null,
          online: false,
          actualRoomId: null,
          ratingPreparedness: null,
          ratingParticipation: null,
          ratingUnderstanding: null,
          ratingBehavior: null,
          ratingProgress: null,
          tutees: [
            {
              tuteeId: "tutee-1",
              status: "EXCUSED_ABSENT",
              absenceReason: null,
            },
          ],
        },
        { id: "admin-1" },
      ),
    ).resolves.toBeDefined();
  });
});
